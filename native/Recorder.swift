import AppKit
import ApplicationServices
import Carbon.HIToolbox

private extension RecorderApp {
  init?(_ app: NSRunningApplication?) {
    guard let app else { return nil }
    self.init(pid: app.processIdentifier, name: app.localizedName, bundleId: app.bundleIdentifier)
  }
}

private struct RecorderEvent {
  static let mask: NSEvent.EventTypeMask = [
    .keyDown, .leftMouseDown, .leftMouseDragged, .leftMouseUp,
    .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .scrollWheel,
  ]

  let type: NSEvent.EventType, time: Double, app: RecorderApp?, flags: NSEvent.ModifierFlags
  let location: CGPoint, button: String?, clickCount: Int?, targetPid: pid_t?
  let scrollX: Double, scrollY: Double, secureInput: Bool

  init(_ event: NSEvent, _ cg: CGEvent?, app: RecorderApp?) {
    type = event.type
    time = event.timestamp
    self.app = app
    flags = event.modifierFlags
    let point = event.locationInWindow
    location = cg?.location ?? CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
    targetPid = cg.flatMap { pid_t(exactly: $0.getIntegerValueField(.eventTargetUnixProcessID)) }
    switch type {
    case .leftMouseDown, .leftMouseDragged, .leftMouseUp: button = "left"
    case .rightMouseDown, .rightMouseUp: button = "right"
    case .otherMouseDown, .otherMouseUp: button = event.buttonNumber == 2 ? "middle" : nil
    default: button = nil
    }
    clickCount = button == nil ? nil : event.clickCount
    scrollX = type == .scrollWheel ? event.scrollingDeltaX : 0
    scrollY = type == .scrollWheel ? event.scrollingDeltaY : 0
    secureInput = type == .keyDown && IsSecureEventInputEnabled()
  }

  private static let keys: [Int: String] = [
    kVK_Return: "enter", kVK_ANSI_KeypadEnter: "enter", kVK_Tab: "tab", kVK_Escape: "escape",
    kVK_Delete: "delete", kVK_ForwardDelete: "forwarddelete", kVK_LeftArrow: "left",
    kVK_RightArrow: "right", kVK_UpArrow: "up", kVK_DownArrow: "down", kVK_Home: "home",
    kVK_End: "end", kVK_PageUp: "pageup", kVK_PageDown: "pagedown", kVK_F1: "f1", kVK_F2: "f2",
    kVK_F3: "f3", kVK_F4: "f4", kVK_F5: "f5", kVK_F6: "f6", kVK_F7: "f7", kVK_F8: "f8",
    kVK_F9: "f9", kVK_F10: "f10", kVK_F11: "f11", kVK_F12: "f12",
  ]

  @MainActor func keyFields(_ event: NSEvent) -> Object {
    let code = Int(event.keyCode)
    let base = event.charactersIgnoringModifiers ?? ""
    let characters = event.characters ?? ""
    var fields: Object = ["keyCode": code, "charactersIgnoringModifiers": base, "characters": characters]
    let shortcut = !flags.intersection([.command, .control, .option]).isEmpty
    if !shortcut, Self.keys[code] == nil, !characters.isEmpty,
      characters.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) && $0.properties.generalCategory != .privateUse })
    {
      fields["kind"] = "type"
      fields["text"] = characters
    } else {
      let names: [(NSEvent.ModifierFlags, String)] = [
        (.command, "command"), (.control, "control"), (.option, "option"),
        (.shift, "shift"), (.function, "function"),
      ]
      fields["kind"] = "key"
      fields["key"] = Self.keys[code] ?? (code == kVK_Space ? "space" : base.lowercased())
      if fields["key"] as? String == "" { fields["key"] = "keycode_\(code)" }
      fields["modifiers"] = names.compactMap { flags.contains($0.0) ? $0.1 : nil }
    }
    return fields
  }
}

private func recorderAX(_ el: AXUIElement) -> AXUIElement {
  AXUIElementSetMessagingTimeout(el, 0.25)
  return el
}

private func recorderAttributes(_ el: AXUIElement, _ keys: [String]) -> [String: CFTypeRef] {
  var values: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(recorderAX(el), keys as CFArray, [], &values) == .success,
    let read = values as? [CFTypeRef], read.count == keys.count
  else { return [:] }
  return Dictionary(uniqueKeysWithValues: zip(keys, read))
}

private func pointJSON(_ point: CGPoint) -> [String: Double] { ["x": point.x, "y": point.y] }

private func recorderHit(at point: CGPoint, in owner: RecorderApp? = nil) -> (app: RecorderApp, locator: Object)? {
  // The system-wide root uses AX's default messaging timeout. Setting a timeout
  // on that root would change it for unrelated helper actions across the process.
  let root = owner.map { recorderAX(AXUIElementCreateApplication($0.pid)) } ?? AXUIElementCreateSystemWide()
  var found: AXUIElement?
  guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &found) == .success,
    let found, let pid = axPid(found)
  else { return nil }
  let app = owner ?? RecorderApp(NSRunningApplication(processIdentifier: pid))
    ?? RecorderApp(pid: pid, name: nil, bundleId: nil)
  return (app, recorderLocator(recorderAX(found), point: point))
}

private func recorderLocator(_ found: AXUIElement, point: CGPoint) -> Object {
  let attributes = [
    "role": kAXRoleAttribute, "subrole": kAXSubroleAttribute, "title": kAXTitleAttribute,
    "identifier": kAXIdentifierAttribute, "description": kAXDescriptionAttribute,
  ]
  let values = recorderAttributes(found, Array(attributes.values))
  let role = values[kAXRoleAttribute] as? String, subrole = values[kAXSubroleAttribute] as? String
  var locator: Object = [:]
  if isSecureAXRole(role, subrole) {
    locator["role"] = role
    locator["subrole"] = subrole
  } else {
    for (name, key) in attributes { locator[name] = values[key] as? String }
  }
  guard let window = axElement(found, kAXWindowAttribute).map(recorderAX) else { return locator }
  locator["windowTitle"] = ax(window, kAXTitleAttribute) as? String
  locator["windowId"] = axWindowId(for: window)
  if let frame = axFrame(window) {
    locator["fallbackWindowPoint"] = pointJSON(CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
  }
  return locator
}

private func recorderMenuPath(_ element: AXUIElement) -> [String]? {
  let el = recorderAX(element)
  let role = ax(el, kAXRoleAttribute) as? String
  var current: AXUIElement? = el
  if role == kAXMenuRole {
    current = (ax(el, kAXSelectedChildrenAttribute) as? [AXUIElement])?.first
  }
  var path = [String](), seen = Set<AXUIElement>()
  while let item = current.map(recorderAX), seen.insert(item).inserted {
    let role = ax(item, kAXRoleAttribute) as? String
    if role == kAXMenuBarRole { return path.count >= 2 ? path.reversed() : nil }
    guard let role, [kAXMenuBarItemRole, kAXMenuItemRole, kAXMenuRole].contains(role) else { break }
    if role != kAXMenuRole {
      guard let title = ax(item, kAXTitleAttribute) as? String, !title.isEmpty else { break }
      path.append(title)
    }
    current = axElement(item, kAXParentAttribute)
  }
  return nil
}

/// The serial worker owns pointer/menu AX enrichment and file writes so the main actor
/// only runs fast event-time keydown focus checks before decoding NSEvent characters.
private final class RecordingCapture: @unchecked Sendable {
  let artifacts: RecorderArtifacts
  private let lock = NSLock(), artifactLock = NSLock(), pending = DispatchGroup()
  private let worker = DispatchQueue(label: "macuse.recorder.ax", qos: .utility)
  private let deadline: Double
  private var accepting = true, finalized = false
  private var captureError: String?
  private var observer: AXObserver?
  private var observedApp: RecorderApp?  // Worker queue only.
  private var pointerApps = [String: RecorderApp]()  // Worker queue only.
  @MainActor private var eventMonitor: Any?, workspaceMonitor: NSObjectProtocol?
  private let timer = DispatchSource.makeTimerSource(queue: .global())

  init(_ artifacts: RecorderArtifacts) {
    self.artifacts = artifacts
    deadline = artifacts.startedUptime + Double(artifacts.maxDurationSec)
  }

  @MainActor func attach(onTimeout: @escaping @Sendable () -> Void) throws {
    guard let monitor = NSEvent.addGlobalMonitorForEvents(matching: RecorderEvent.mask, handler: {
      [weak self] event in
      MainActor.assumeIsolated { self?.receive(event) }
    }) else { throw RPCError(.actionFailed, "Could not install the recording event monitor.") }
    eventMonitor = monitor
    workspaceMonitor = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
    ) { [weak self] note in
      guard let app = RecorderApp(note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
      else { return }
      self?.activate(app, record: true)
    }
    if let app = RecorderApp(NSWorkspace.shared.frontmostApplication) { activate(app, record: false) }
    timer.setEventHandler(handler: onTimeout)
    timer.schedule(deadline: .now() + max(0, deadline - ProcessInfo.processInfo.systemUptime))
  }

  func armTimer() { timer.activate() }

  @MainActor private func detach() {
    if let eventMonitor { NSEvent.removeMonitor(eventMonitor) }
    if let workspaceMonitor { NSWorkspace.shared.notificationCenter.removeObserver(workspaceMonitor) }
    eventMonitor = nil
    workspaceMonitor = nil
  }

  private func submit(at time: Double, _ work: @escaping () -> Void) {
    lock.withLock {
      guard accepting, time >= artifacts.startedUptime, time <= deadline else { return }
      pending.enter()
      worker.async { [self] in
        defer { pending.leave() }
        guard lock.withLock({ !finalized }) else { return }
        work()
      }
    }
  }

  private func append(_ event: Object, app: RecorderApp, at time: Double) {
    artifactLock.withLock {
      guard lock.withLock({ !finalized }), captureError == nil else { return }
      do { try artifacts.append(event, app: app, at: time) }
      catch { captureError = error.localizedDescription }
    }
  }

  @MainActor private func receive(_ event: NSEvent) {
    let cg = event.cgEvent
    guard !isMacuseSyntheticEvent(cg) else { return }
    let raw = RecorderEvent(event, cg, app: RecorderApp(NSWorkspace.shared.frontmostApplication))
    if raw.type == .keyDown {
      guard let app = raw.app else { return }
      // Check live secure input and live focused AX role at event time on MainActor (NSEvent
      // global monitors are asynchronous, so bounded AX reads cannot stall WindowServer input).
      let fields = recordedKey(
        secureInput: raw.secureInput,
        focus: raw.secureInput ? .unchecked : liveFocusPrivacy(app.pid)
      ) { raw.keyFields(event) }
      submit(at: raw.time) { [self] in append(fields, app: app, at: raw.time) }
    } else {
      submit(at: raw.time) { [self] in recordPointer(raw) }
    }
  }

  private func liveFocusPrivacy(_ pid: pid_t) -> FocusPrivacy {
    let app = recorderAX(AXUIElementCreateApplication(pid))
    guard let el = axElement(app, kAXFocusedUIElementAttribute) else { return .unchecked }
    let values = recorderAttributes(el, [kAXRoleAttribute, kAXSubroleAttribute])
    let role = values[kAXRoleAttribute] as? String, subrole = values[kAXSubroleAttribute] as? String
    if isSecureAXRole(role, subrole) { return .secure }
    return role == nil ? .unchecked : .normal
  }

  private func recordPointer(_ raw: RecorderEvent) {
    let pinned: RecorderApp?
    switch raw.type {
    case .leftMouseUp, .rightMouseUp, .otherMouseUp:
      pinned = raw.button.flatMap { pointerApps.removeValue(forKey: $0) }
    case .leftMouseDragged: pinned = pointerApps["left"]
    default: pinned = nil
    }
    let recipient = raw.targetPid.flatMap { $0 > 0 ? RecorderApp(NSRunningApplication(processIdentifier: $0)) : nil }
    let hit = raw.type == .leftMouseDragged ? nil : recorderHit(at: raw.location, in: pinned)
    guard let app = pinned ?? hit?.app ?? recipient ?? raw.app else { return }
    var fields: Object = ["location": pointJSON(raw.location)]
    fields["locator"] = hit?.locator
    if raw.type == .scrollWheel {
      let horizontal = abs(raw.scrollX) > abs(raw.scrollY)
      let delta = horizontal ? raw.scrollX : raw.scrollY
      guard delta != 0, delta.isFinite else { return }
      fields["kind"] = "scroll"
      fields["direction"] = horizontal ? (delta > 0 ? "left" : "right") : (delta > 0 ? "up" : "down")
      fields["amount"] = abs(delta)
      fields["deltaX"] = raw.scrollX
      fields["deltaY"] = raw.scrollY
    } else {
      guard let button = raw.button else { return }
      fields["button"] = button
      fields["clickCount"] = raw.clickCount
      switch raw.type {
      case .leftMouseDown, .rightMouseDown, .otherMouseDown:
        pointerApps[button] = app
        fields["kind"] = "pointer_down"
      case .leftMouseDragged: fields["kind"] = "pointer_dragged"
      default: fields["kind"] = "pointer_up"
      }
    }
    append(fields, app: app, at: raw.time)
  }

  private func activate(_ app: RecorderApp, record: Bool) {
    let time = ProcessInfo.processInfo.systemUptime
    let shouldRecord = record && !WorkflowRecorder.shared.isHelperActionActive
    submit(at: time) { [self] in
      if shouldRecord { append(["kind": "activate_app"], app: app, at: time) }
      observedApp = app
      let application = recorderAX(AXUIElementCreateApplication(app.pid))
      installObserver(app, application: application)
    }
  }

  private func installObserver(_ app: RecorderApp, application: AXUIElement) {
    var newObserver: AXObserver?
    let result = AXObserverCreate(app.pid, { _, el, name, context in
      guard let context else { return }
      Unmanaged<RecordingCapture>.fromOpaque(context).takeUnretainedValue().receiveAX(el, name as String)
    }, &newObserver)
    guard result == .success, let newObserver else { return }
    let context = Unmanaged.passUnretained(self).toOpaque()
    for name in [kAXMenuItemSelectedNotification, kAXValueChangedNotification, kAXFocusedUIElementChangedNotification] {
      AXObserverAddNotification(newObserver, application, name as CFString, context)
    }
    lock.withLock {
      guard accepting else { return }
      if let observer { CFRunLoopSourceInvalidate(AXObserverGetRunLoopSource(observer)) }
      observer = newObserver
      CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(newObserver), .commonModes)
      CFRunLoopWakeUp(CFRunLoopGetMain())
    }
  }

  private func receiveAX(_ element: AXUIElement, _ name: String) {
    let time = ProcessInfo.processInfo.systemUptime
    let suppressed = WorkflowRecorder.shared.isHelperActionActive
    submit(at: time) { [self] in
      guard let app = observedApp else { return }
      var pid: pid_t = 0
      guard AXUIElementGetPid(element, &pid) == .success, pid == app.pid else { return }
      switch name {
      case kAXMenuItemSelectedNotification:
        if !suppressed, let path = recorderMenuPath(element) {
          append(["kind": "select_menu", "path": path], app: app, at: time)
        }
      case kAXValueChangedNotification:
        if !suppressed { append(["kind": "value_changed"], app: app, at: time) }
      case kAXFocusedUIElementChangedNotification:
        if !suppressed { append(["kind": "focus_changed"], app: app, at: time) }
      default: break
      }
    }
  }

  func status() -> Object { artifactLock.withLock { artifacts.summary(active: true) } }

  func stopAccepting() {
    timer.cancel()
    lock.withLock {
      accepting = false
      if let observer {
        CFRunLoopSourceInvalidate(AXObserverGetRunLoopSource(observer))
        CFRunLoopWakeUp(CFRunLoopGetMain())
      }
      observer = nil
    }
    if Thread.isMainThread { MainActor.assumeIsolated { detach() } }
    else { DispatchQueue.main.async { [self] in detach() } }
  }

  func drainAndFinish(reason: String) -> Object {
    let date = Date(), uptime = min(deadline, ProcessInfo.processInfo.systemUptime)
    let drained = pending.wait(timeout: .now() + .milliseconds(900)) == .success
    // append uses this same lock and checks finalized before touching the artifacts.
    // If the drain times out, even an in-flight AX lookup cannot write after close.
    return artifactLock.withLock {
      lock.withLock { finalized = true }
      do {
        var result = try artifacts.finish(at: date, uptime: uptime, reason: reason)
        if !drained { result["enrichmentIncomplete"] = true }
        if let captureError { result["error"] = ["code": "action_failed", "message": captureError]; result["isError"] = true }
        return result
      } catch {
        var result = artifacts.summary(active: false, stoppedAt: date, reason: reason, uptime: uptime)
        result["isError"] = true
        result["error"] = ["code": "action_failed", "message": error.localizedDescription]
        return result
      }
    }
  }
}

final class WorkflowRecorder: @unchecked Sendable {
  static let shared = WorkflowRecorder()
  // Each RPC connection retains only its own last result. Access is serialized by lock,
  // including completion from the duration timer after the start RPC has returned.
  final class Session: @unchecked Sendable {
    fileprivate var completed: Object = ["active": false]
  }

  private let lock = NSLock()
  private let finalization = DispatchQueue(label: "macuse.recorder.finalize")
  private var current: (capture: RecordingCapture, owner: Session)?
  private var helperActionDepth = 0

  var isRecording: Bool { lock.withLock { current != nil } }
  var isHelperActionActive: Bool { lock.withLock { helperActionDepth > 0 } }

  @MainActor private func drainMainRunLoop() {
    _ = CFRunLoopRunInMode(.defaultMode, 0, false)
  }

  @MainActor func withHelperAction<T>(_ body: () async throws -> T) async rethrows -> T {
    lock.withLock { helperActionDepth += 1 }
    defer {
      // Drain already-queued main-runloop workspace/AX notifications before re-enabling ingestion.
      drainMainRunLoop()
      lock.withLock { helperActionDepth = max(0, helperActionDepth - 1) }
    }
    return try await body()
  }

  @MainActor func start(maxDurationSec: Int, owner: Session) throws -> Object {
    try lock.withLock {
      guard current == nil else { throw RPCError(.alreadyRecording, "A recording is already active.") }
      let capture = RecordingCapture(try RecorderArtifacts(maxDurationSec: maxDurationSec))
      let id = capture.artifacts.id
      do {
        try capture.attach { [self] in
          finalization.sync { _ = finish(reason: "duration_limit", owner: owner, sessionId: id) }
        }
      }
      catch {
        try? FileManager.default.removeItem(at: capture.artifacts.directory)
        throw error
      }
      current = (capture, owner)
      capture.armTimer()
      return capture.status()
    }
  }

  func status(owner: Session) -> Object {
    lock.withLock {
      if let current {
        return current.owner === owner ? current.capture.status() : ["active": false]
      }
      return owner.completed.filter { $0.key != "stepsPreview" && $0.key != "previewTruncated" }
    }
  }

  // Close submission and detach the capture together, then drain off the main actor.
  private func finish(reason: String, owner: Session?, sessionId: String? = nil) -> Object {
    let detached = lock.withLock { () -> (capture: RecordingCapture, owner: Session)? in
      guard let current, owner == nil || current.owner === owner,
        sessionId == nil || current.capture.artifacts.id == sessionId else { return nil }
      current.capture.stopAccepting()
      self.current = nil
      current.owner.completed = ["sessionId": current.capture.artifacts.id, "active": false, "state": "stopping"]
      return current
    }
    guard let detached else {
      return lock.withLock { current == nil ? owner?.completed ?? ["active": false] : ["active": false] }
    }
    let result = detached.capture.drainAndFinish(reason: reason)
    lock.withLock { detached.owner.completed = result }
    return result
  }

  func stopAsync(reason: String, owner: Session) async -> Object {
    await withCheckedContinuation { continuation in
      finalization.async { [self] in
        continuation.resume(returning: finish(reason: reason, owner: owner))
      }
    }
  }

  func disconnect(_ owner: Session? = nil) {
    finalization.sync { _ = finish(reason: "disconnect", owner: owner) }
  }
}
