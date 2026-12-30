import AppKit
import ApplicationServices
import Carbon.HIToolbox
import os

extension RecorderApp {
  fileprivate init?(_ app: NSRunningApplication?) {
    guard let app else { return nil }
    self.init(pid: app.processIdentifier, name: app.localizedName, bundleId: app.bundleIdentifier)
  }
}

private struct RecorderEvent: Sendable {
  static let mask: NSEvent.EventTypeMask = [.keyDown, RecorderPointer.mask, .scrollWheel]

  let type: NSEvent.EventType, time: Double, app: RecorderApp?, flags: NSEvent.ModifierFlags
  let location: CGPoint, pointer: RecorderPointer?, targetPid: pid_t?
  let scrollX: Double, scrollY: Double, secureInput: Bool

  init(_ event: NSEvent, _ cg: CGEvent?, app: RecorderApp?) {
    type = event.type
    time = event.timestamp
    self.app = app
    flags = event.modifierFlags
    let point = event.locationInWindow
    location =
      cg?.location ?? CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
    targetPid = cg.flatMap { pid_t(exactly: $0.getIntegerValueField(.eventTargetUnixProcessID)) }
    pointer = RecorderPointer(event)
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
    var fields: Object = [
      "keyCode": code, "charactersIgnoringModifiers": base, "characters": characters,
    ]
    let shortcut = !flags.intersection([.command, .control, .option]).isEmpty
    if !shortcut, Self.keys[code] == nil, !characters.isEmpty,
      characters.unicodeScalars.allSatisfy({
        !CharacterSet.controlCharacters.contains($0) && $0.properties.generalCategory != .privateUse
      })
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
  setAXMessagingTimeout(el, 0.25)
  return el
}

private func recorderAttributes(_ el: AXUIElement, _ keys: [String]) -> [String: CFTypeRef] {
  var values: CFArray?
  guard
    AXUIElementCopyMultipleAttributeValues(recorderAX(el), keys as CFArray, [], &values)
      == .success,
    let read = values as? [CFTypeRef], read.count == keys.count
  else { return [:] }
  return Dictionary(uniqueKeysWithValues: zip(keys, read))
}

private func pointJSON(_ point: CGPoint) -> [String: Double] { ["x": point.x, "y": point.y] }

private func recorderHit(at point: CGPoint, in owner: RecorderApp? = nil) -> (
  app: RecorderApp, locator: Object
)? {
  // The system-wide root uses AX's default messaging timeout. Setting a timeout
  // on that root would change it for unrelated helper actions across the process.
  let root =
    owner.map { recorderAX(AXUIElementCreateApplication($0.pid)) } ?? AXUIElementCreateSystemWide()
  var found: AXUIElement?
  guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &found) == .success,
    let found, let pid = axPid(found)
  else { return nil }
  let app =
    owner ?? RecorderApp(NSRunningApplication(processIdentifier: pid))
    ?? RecorderApp(pid: pid, name: nil, bundleId: nil)
  return (app, recorderLocator(recorderAX(found), point: point))
}

private func recorderLocator(_ found: AXUIElement, point: CGPoint) -> Object {
  let values = recorderAttributes(found, [kAXRoleAttribute, kAXSubroleAttribute])
  let role = values[kAXRoleAttribute] as? String
  let subrole = values[kAXSubroleAttribute] as? String
  var locator: Object = [:]
  locator["role"] = role
  locator["subrole"] = subrole
  if role != nil, !isSecureAXRole(role, subrole) {
    let details = recorderAttributes(
      found, [kAXTitleAttribute, kAXIdentifierAttribute, kAXDescriptionAttribute])
    locator["title"] = details[kAXTitleAttribute] as? String
    locator["identifier"] = details[kAXIdentifierAttribute] as? String
    locator["description"] = details[kAXDescriptionAttribute] as? String
  }
  guard let window = axElement(found, kAXWindowAttribute).map(recorderAX) else { return locator }
  locator["windowTitle"] = ax(window, kAXTitleAttribute) as? String
  locator["windowId"] = axWindowId(for: window)
  if let frame = axFrame(window) {
    locator["fallbackWindowPoint"] = pointJSON(
      CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
  }
  return locator
}

private func recorderMenuPath(_ element: AXUIElement) -> [String]? {
  let el = recorderAX(element)
  let role = ax(el, kAXRoleAttribute) as? String
  var current: AXUIElement? = el
  if role == kAXMenuRole {
    current = checkedAXElements(ax(el, kAXSelectedChildrenAttribute))?.first
  }
  var path = [String]()
  var seen = Set<AXUIElement>()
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

/// Register on the worker, then transfer the registration to the main run loop.
/// Only that run loop delivers callbacks, replaces the source, or invalidates it.
private final class RecordingObserver {
  private final class Context {
    weak var capture: RecordingCapture?
    init(_ capture: RecordingCapture) { self.capture = capture }
  }

  private let observer: AXObserver
  private let context: Unmanaged<Context>

  init?(_ app: RecorderApp, capture: RecordingCapture) {
    var created: AXObserver?
    let result = AXObserverCreate(
      app.pid,
      { _, element, notification, refcon in
        guard let refcon,
          let capture = Unmanaged<Context>.fromOpaque(refcon).takeUnretainedValue().capture
        else { return }
        let reference = AXReference(wrappedValue: element)
        let name = notification as String
        MainActor.assumeIsolated { capture.receiveAX(reference, name) }
      }, &created)
    guard result == .success, let created else { return nil }
    observer = created
    context = .passRetained(Context(capture))
    let application = recorderAX(AXUIElementCreateApplication(app.pid))
    for name in [
      kAXMenuItemSelectedNotification, kAXValueChangedNotification,
      kAXFocusedUIElementChangedNotification,
    ] {
      AXObserverAddNotification(observer, application, name as CFString, context.toOpaque())
    }
  }

  @MainActor func install() {
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
  }

  @MainActor func invalidate() {
    let source = AXObserverGetRunLoopSource(observer)
    CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
    CFRunLoopSourceInvalidate(source)
    context.release()
  }
}

/// The serial worker owns pointer/menu AX enrichment and file writes so the main actor
/// only runs fast event-time keydown focus checks before decoding NSEvent characters.
private final class RecordingCapture: Sendable {
  let artifacts: RecorderArtifacts
  private let pending = DispatchGroup()
  private let worker = DispatchQueue(
    label: "macuse.recorder.ax", qos: .utility, autoreleaseFrequency: .workItem)
  private let deadline: Double
  private struct State: Sendable {
    var finalized = false
    var captureError: String?
    var pointerApps = [String: RecorderApp]()
  }
  private let state = OSAllocatedUnfairLock(initialState: State())
  private let artifactLock = OSAllocatedUnfairLock()
  @MainActor private var accepting = true
  @MainActor private var observer: RecordingObserver?
  @MainActor private var observedApp: RecorderApp?
  @MainActor private var eventMonitor: Any?, workspaceMonitor: NSObjectProtocol?
  @MainActor private var timer: DispatchSourceTimer?

  init(_ artifacts: RecorderArtifacts) {
    self.artifacts = artifacts
    deadline = artifacts.startedUptime + Double(artifacts.maxDurationSec)
  }

  @MainActor func attach() throws {
    guard
      let monitor = NSEvent.addGlobalMonitorForEvents(
        matching: RecorderEvent.mask,
        handler: {
          [weak self] event in
          MainActor.assumeIsolated { self?.receive(event) }
        })
    else { throw RPCError(.actionFailed, "Could not install the recording event monitor.") }
    eventMonitor = monitor
    workspaceMonitor = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
    ) { [weak self] note in
      guard
        let app = RecorderApp(
          note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
      else { return }
      MainActor.assumeIsolated { self?.activate(app, record: true) }
    }
    if let app = RecorderApp(NSWorkspace.shared.frontmostApplication) {
      activate(app, record: false)
    }
  }

  @MainActor func armTimer(onTimeout: @escaping @MainActor @Sendable () -> Void) {
    let timer = DispatchSource.makeTimerSource(queue: .main)
    self.timer = timer
    timer.setEventHandler { MainActor.assumeIsolated { onTimeout() } }
    timer.schedule(deadline: .now() + max(0, deadline - ProcessInfo.processInfo.systemUptime))
    timer.activate()
  }

  @MainActor func stopAccepting() {
    accepting = false
    timer?.cancel()
    timer = nil
    observer?.invalidate()
    observer = nil
    if let eventMonitor { NSEvent.removeMonitor(eventMonitor) }
    if let workspaceMonitor {
      NSWorkspace.shared.notificationCenter.removeObserver(workspaceMonitor)
    }
    eventMonitor = nil
    workspaceMonitor = nil
  }

  @MainActor private func submit(at time: Double, _ work: @escaping @Sendable () -> Void) {
    guard accepting, time >= artifacts.startedUptime, time <= deadline else { return }
    worker.async(group: pending) { [self] in
      autoreleasepool {
        guard !state.withLock({ $0.finalized }) else { return }
        work()
      }
    }
  }

  private func append(_ event: Object, app: RecorderApp, at time: Double) {
    // Keep a failed write and publication of its error in the same critical section.
    artifactLock.lock()
    defer { artifactLock.unlock() }
    guard state.withLock({ !$0.finalized && $0.captureError == nil }) else { return }
    do { try artifacts.append(event, app: app, at: time) } catch {
      state.withLock { $0.captureError = errorFor(error).message }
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
      let payload = JSONPayload(fields)
      submit(at: raw.time) { [self] in append(payload.object, app: app, at: raw.time) }
    } else {
      submit(at: raw.time) { [self] in recordPointer(raw) }
    }
  }

  private func liveFocusPrivacy(_ pid: pid_t) -> FocusPrivacy {
    let app = recorderAX(AXUIElementCreateApplication(pid))
    guard let el = axElement(app, kAXFocusedUIElementAttribute) else { return .unchecked }
    let values = recorderAttributes(el, [kAXRoleAttribute, kAXSubroleAttribute])
    let role = values[kAXRoleAttribute] as? String
    let subrole = values[kAXSubroleAttribute] as? String
    if isSecureAXRole(role, subrole) { return .secure }
    return role == nil ? .unchecked : .normal
  }

  private func recordPointer(_ raw: RecorderEvent) {
    guard raw.pointer != nil || raw.type == .scrollWheel else { return }
    let pinned = raw.pointer.flatMap { pointer -> RecorderApp? in
      switch pointer.phase {
      case .down: return nil
      case .dragged: return state.withLock { $0.pointerApps[pointer.button] }
      case .up: return state.withLock { $0.pointerApps.removeValue(forKey: pointer.button) }
      }
    }
    let recipient = raw.targetPid.flatMap {
      $0 > 0 ? RecorderApp(NSRunningApplication(processIdentifier: $0)) : nil
    }
    let hit = raw.pointer?.phase == .dragged ? nil : recorderHit(at: raw.location, in: pinned)
    guard let app = pinned ?? hit?.app ?? recipient ?? raw.app else { return }
    var fields = raw.pointer?.fields ?? [:]
    fields["location"] = pointJSON(raw.location)
    fields["locator"] = hit?.locator
    if let pointer = raw.pointer {
      if pointer.phase == .down { state.withLock { $0.pointerApps[pointer.button] = app } }
    } else {
      let horizontal = abs(raw.scrollX) > abs(raw.scrollY)
      let delta = horizontal ? raw.scrollX : raw.scrollY
      guard delta != 0, delta.isFinite else { return }
      fields["kind"] = "scroll"
      fields["direction"] =
        horizontal ? (delta > 0 ? "left" : "right") : (delta > 0 ? "up" : "down")
      fields["amount"] = abs(delta)
      fields["deltaX"] = raw.scrollX
      fields["deltaY"] = raw.scrollY
    }
    append(fields, app: app, at: raw.time)
  }

  @MainActor private func activate(_ app: RecorderApp, record: Bool) {
    let time = ProcessInfo.processInfo.systemUptime
    let shouldRecord = record && !WorkflowRecorder.shared.isHelperActionActive
    observedApp = app
    submit(at: time) { [self] in
      if shouldRecord { append(["kind": "activate_app"], app: app, at: time) }
      guard let registration = RecordingObserver(app, capture: self) else { return }
      DispatchQueue.main.async { [self] in
        // Stop or a newer activation may have won while AX registration was blocked.
        guard accepting, observedApp == app else {
          registration.invalidate()
          return
        }
        observer?.invalidate()
        observer = registration
        registration.install()
      }
    }
  }

  @MainActor fileprivate func receiveAX(_ reference: AXReference, _ name: String) {
    guard accepting, let app = observedApp, !WorkflowRecorder.shared.isHelperActionActive else {
      return
    }
    let time = ProcessInfo.processInfo.systemUptime
    submit(at: time) { [self] in
      let element = reference.wrappedValue
      guard axPid(element) == app.pid else { return }
      switch name {
      case kAXMenuItemSelectedNotification:
        if let path = recorderMenuPath(element) {
          append(["kind": "select_menu", "path": path], app: app, at: time)
        }
      case kAXValueChangedNotification:
        append(["kind": "value_changed"], app: app, at: time)
      case kAXFocusedUIElementChangedNotification:
        append(["kind": "focus_changed"], app: app, at: time)
      default: break
      }
    }
  }

  func drainAndFinish(reason: String) -> Object {
    let date = Date()
    let uptime = min(deadline, ProcessInfo.processInfo.systemUptime)
    let drained = pending.wait(timeout: .now() + .milliseconds(900)) == .success
    state.withLock { $0.finalized = true }
    // If the drain timed out, wait for an in-flight flush, but not a stalled AX query.
    let captureError = artifactLock.withLock { state.withLock { $0.captureError } }
    do {
      var result = try artifacts.finish(at: date, uptime: uptime, reason: reason)
      if !drained { result["enrichmentIncomplete"] = true }
      if let captureError {
        result["error"] = ["code": "action_failed", "message": captureError]
        result["isError"] = true
      }
      return result
    } catch {
      var result = artifacts.summary(active: false, stoppedAt: date, reason: reason, uptime: uptime)
      result["isError"] = true
      result["error"] = ["code": "action_failed", "message": errorFor(error).message]
      return result
    }
  }
}

final class WorkflowRecorder: Sendable {
  static let shared = WorkflowRecorder()

  final class Session: Sendable {
    fileprivate let completed = OSAllocatedUnfairLock(initialState: JSONPayload(["active": false]))
  }

  private struct Recording: Sendable {
    let capture: RecordingCapture
    let owner: Session

    func finish(reason: String) -> JSONPayload {
      let result = JSONPayload(capture.drainAndFinish(reason: reason))
      owner.completed.withLock { $0 = result }
      return result
    }
  }

  private enum Phase: Sendable {
    case idle, starting
    case active(Recording)
  }

  private let phase = OSAllocatedUnfairLock(initialState: Phase.idle)
  private let finalization = DispatchQueue(
    label: "macuse.recorder.finalize", autoreleaseFrequency: .workItem)
  @MainActor private var helperActionDepth = 0

  var isRecording: Bool {
    phase.withLock {
      if case .idle = $0 { return false }
      return true
    }
  }

  @MainActor var isHelperActionActive: Bool { helperActionDepth > 0 }

  @MainActor private func drainMainRunLoop() {
    _ = CFRunLoopRunInMode(.defaultMode, 0, false)
  }

  @MainActor func withHelperAction<T>(_ body: @MainActor () async throws -> T) async rethrows -> T {
    helperActionDepth += 1
    defer {
      // Drain already-queued main-runloop workspace/AX notifications before re-enabling ingestion.
      drainMainRunLoop()
      helperActionDepth -= 1
    }
    return try await body()
  }

  @MainActor func start(maxDurationSec: Int, owner: Session) throws -> Object {
    try phase.withLock { phase in
      guard case .idle = phase else {
        throw RPCError(.alreadyRecording, "A recording is already active.")
      }
      phase = .starting
    }
    // AppKit and AX setup can reenter the main run loop. Never call them under the phase lock.
    do {
      let capture = RecordingCapture(try RecorderArtifacts(maxDurationSec: maxDurationSec))
      do { try capture.attach() } catch {
        capture.stopAccepting()
        try capture.artifacts.discard(after: error)
        throw error
      }
      phase.withLock { $0 = .active(Recording(capture: capture, owner: owner)) }
      let id = capture.artifacts.id
      capture.armTimer { [self] in
        Task { @MainActor in
          _ = await finish(reason: "duration_limit", owner: owner, sessionId: id)
        }
      }
      return capture.artifacts.summary(active: true)
    } catch {
      phase.withLock { $0 = .idle }
      throw error
    }
  }

  @MainActor func status(owner: Session) -> Object {
    switch phase.withLock({ $0 }) {
    case .starting: return ["active": false]
    case .active(let current):
      return current.owner === owner
        ? current.capture.artifacts.summary(active: true) : ["active": false]
    case .idle:
      return owner.completed.withLock { $0 }.object.filter {
        $0.key != "stepsPreview" && $0.key != "previewTruncated"
      }
    }
  }

  @MainActor private func detach(owner: Session?, sessionId: String? = nil) -> Recording? {
    let recording = phase.withLock { phase -> Recording? in
      guard case .active(let current) = phase, owner == nil || current.owner === owner,
        sessionId == nil || current.capture.artifacts.id == sessionId
      else { return nil }
      phase = .idle
      return current
    }
    guard let recording else { return nil }
    recording.owner.completed.withLock {
      $0 = JSONPayload([
        "sessionId": recording.capture.artifacts.id, "active": false, "state": "stopping",
      ])
    }
    recording.capture.stopAccepting()
    return recording
  }

  @MainActor private func finish(reason: String, owner: Session, sessionId: String? = nil) async
    -> Object
  {
    let detached = detach(owner: owner, sessionId: sessionId)
    let otherRecording = isRecording
    let result: JSONPayload = await withCheckedContinuation { continuation in
      finalization.async {
        autoreleasepool {
          if let detached {
            continuation.resume(returning: detached.finish(reason: reason))
          } else {
            continuation.resume(
              returning: otherRecording
                ? JSONPayload(["active": false]) : owner.completed.withLock { $0 })
          }
        }
      }
    }
    return result.object
  }

  @MainActor func stopAsync(reason: String, owner: Session) async -> Object {
    await finish(reason: reason, owner: owner)
  }

  @MainActor func disconnect(_ owner: Session? = nil) {
    let detached = detach(owner: owner)
    // Also wait for any already-enqueued stop before the daemon exits.
    finalization.sync {
      autoreleasepool { _ = detached?.finish(reason: "disconnect") }
    }
  }
}
