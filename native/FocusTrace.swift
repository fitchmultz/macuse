import AppKit
import ApplicationServices

// Set the per-element timeout before publishing a handle to the probe. Never
// set it on the system-wide element, which would change the process default.
private func focusElement(_ element: AXUIElement) -> AXUIElement {
  if axPid(element) != nil { AXUIElementSetMessagingTimeout(element, 0.25) }
  return element
}

/// Never serialize an AX object or a custom role supplied by an application.
struct FocusTarget: Equatable, Sendable {
  private static let roles: Set<String> = [
    kAXApplicationRole, kAXWindowRole, kAXSheetRole, kAXDrawerRole, kAXImageRole,
    kAXButtonRole, kAXRadioButtonRole, kAXCheckBoxRole, kAXPopUpButtonRole, kAXMenuButtonRole,
    kAXTabGroupRole, kAXTableRole, kAXColumnRole, kAXRowRole, kAXOutlineRole, kAXBrowserRole,
    kAXScrollAreaRole, kAXScrollBarRole, kAXRadioGroupRole, kAXListRole, kAXGroupRole,
    kAXValueIndicatorRole, kAXComboBoxRole, kAXSliderRole, kAXIncrementorRole,
    kAXBusyIndicatorRole, kAXProgressIndicatorRole, kAXRelevanceIndicatorRole, kAXToolbarRole,
    kAXDisclosureTriangleRole, kAXTextFieldRole, kAXTextAreaRole, kAXStaticTextRole, kAXHeadingRole,
    kAXMenuBarRole, kAXMenuBarItemRole, kAXMenuRole, kAXMenuItemRole, kAXSplitGroupRole,
    kAXSplitterRole, kAXColorWellRole, kAXTimeFieldRole, kAXDateFieldRole, kAXHelpTagRole,
    kAXDockItemRole, kAXGridRole, kAXLevelIndicatorRole, kAXCellRole, kAXLayoutAreaRole,
    kAXLayoutItemRole, kAXHandleRole, kAXPopoverRole, "AXWebArea", "AXLink", "AXTab",
    "AXSearchField", "AXSecureTextField", "AXSecureTextArea",
  ]

  let pid: pid_t?, app: String?, windowId: CGWindowID?, role: String?

  init(pid: pid_t? = nil, app: String? = nil, windowId: CGWindowID? = nil, role: String? = nil) {
    self.pid = pid
    self.app = app
    self.windowId = windowId
    self.role = role.flatMap { Self.roles.contains($0) ? $0 : nil }
  }

  init(_ element: AXUIElement?) {
    guard let element else {
      self.init()
      return
    }
    let pid = axPid(element)
    let window =
      axWindowId(for: element)
      ?? axElement(element, kAXWindowAttribute).flatMap { axWindowId(for: $0) }
    self.init(
      pid: pid, app: pid.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName },
      windowId: window, role: ax(element, kAXRoleAttribute) as? String)
  }

  var json: Object {
    [
      "pid": nullable(pid), "app": nullable(app), "windowId": nullable(windowId),
      "role": nullable(role),
    ]
  }
}

private func focusRow(_ at: Date, _ event: String) -> Object {
  [
    "at": at.ISO8601Format(.init(includingFractionalSeconds: true)), "source": "focus",
    "event": event,
  ]
}

struct FocusLog {
  private var previous: FocusState?
  private var lastKeyboard = FocusTarget(), lastPointer = FocusTarget()
  private var recipient = 0

  mutating func sample(
    _ focus: FocusState, keyboard: FocusTarget, pointer: FocusTarget, at: Date = .now
  ) -> sending Object? {
    let moved = previous?.recipient != focus.recipient
    let initial = previous == nil
    guard
      initial || moved || previous?.pid != focus.pid || previous?.app != focus.app
        || keyboard != lastKeyboard || pointer != lastPointer
    else { return nil }
    if moved, focus.recipient != nil { recipient += 1 }
    previous = focus
    lastKeyboard = keyboard
    lastPointer = pointer
    var key = keyboard.json
    key["recipient"] = nullable(focus.recipient == nil ? nil : recipient)
    var row = focusRow(at, initial ? "initial" : "sample")
    row["frontmost"] = ["pid": nullable(focus.pid), "app": nullable(focus.app)]
    row["keyboard"] = key
    row["pointer"] = pointer.json
    return row
  }
}

struct FocusNotice: Sendable {
  static let notifications = [
    kAXWindowCreatedNotification, kAXSheetCreatedNotification,
    kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification,
  ]
  private enum Subject: Sendable {
    case element(AXReference)
    case app(FocusTarget)
    case dropped(Int)
  }
  private let at: Date
  private let name: String
  private let subject: Subject

  init?(_ notification: String, element: AXUIElement, at: Date = .now) {
    guard let name = Self.notifications.first(where: { $0 == notification }) else { return nil }
    self.at = at
    self.name = name
    subject = .element(AXReference(wrappedValue: focusElement(element)))
  }

  init(activated: FocusTarget, at: Date = .now) {
    self.at = at
    name = "activated"
    subject = .app(activated)
  }

  private init(dropped: Int, at: Date) {
    self.at = at
    name = "dropped"
    subject = .dropped(dropped)
  }

  struct Buffer {
    // Allow a burst of eight sets of all four AX notices, bounding both retained
    // elements and the number of lookups a slow reader can trigger on its next pull.
    static let capacity = 32
    private var notices = [FocusNotice]()
    private var dropped = 0
    private var firstDroppedAt: Date?

    mutating func append(_ note: FocusNotice) {
      if notices.count < Self.capacity {
        notices.append(note)
        return
      }
      let oldest = dropped % Self.capacity
      if dropped == 0 { firstDroppedAt = notices[oldest].at }
      notices[oldest] = note
      dropped += 1
    }

    mutating func drain() -> [FocusNotice] {
      defer { self = Self() }
      guard let firstDroppedAt else { return notices }
      let oldest = dropped % Self.capacity
      var result = [FocusNotice(dropped: dropped, at: firstDroppedAt)]
      result.append(contentsOf: notices[oldest...])
      result.append(contentsOf: notices[..<oldest])
      return result
    }
  }

  // Only the event subject was seen at callback time. Never backdate a later focus sample.
  func row(resolve: (AXUIElement) -> FocusTarget) -> sending Object {
    var row = focusRow(at, name)
    switch subject {
    case .app(let target): row["changed"] = target.json
    case .element(let element): row["changed"] = resolve(element.wrappedValue).json
    case .dropped(let count): row["count"] = count
    }
    return row
  }
}

/// Registration, teardown, hit testing and attribute reads can all block on other processes.
private actor FocusProbe {
  nonisolated let executor = DispatchSerialQueue(label: "macuse.focus", qos: .utility)
  nonisolated var unownedExecutor: UnownedSerialExecutor { executor.asUnownedSerialExecutor() }
  private var subscriptions: AXSubscriptions? = AXSubscriptions()
  private var log = FocusLog()

  func stop() {
    subscriptions?.invalidate()
    subscriptions = nil
  }

  func sample(_ wake: AXWake, notices: [FocusNotice]) throws -> sending [Object] {
    guard let subscriptions else { throw CancellationError() }
    let system = AXIsProcessTrusted() ? AXUIElementCreateSystemWide() : nil
    var pids = Set<pid_t>()
    if system != nil {
      if let front = NSWorkspace.shared.frontmostApplication {
        pids.insert(front.processIdentifier)
      }
      for id in BrowserFamily.linkedBundleIDs {
        pids.formUnion(
          NSRunningApplication.runningApplications(withBundleIdentifier: id).map(
            \.processIdentifier))
      }
    }
    subscriptions.setWatches(
      pids.flatMap { pid in
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        return AXWatch.on(pid, app, FocusNotice.notifications)
      }, wake: wake)
    try Task.checkCancellation()
    var rows = [Object]()
    for note in notices {
      try Task.checkCancellation()
      rows.append(note.row { FocusTarget(system == nil ? nil : $0) })
    }
    // Sample again after registration and event resolution, which may have stalled on another app.
    let front = NSWorkspace.shared.frontmostApplication
    let element = system.flatMap { axElement($0, kAXFocusedUIElementAttribute) }
    let at = Date()
    var hit: AXUIElement?
    if let system, let point = CGEvent(source: nil)?.location {
      AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit)
    }
    try Task.checkCancellation()
    let keyboard = FocusTarget(element.map(focusElement))
    let focus = FocusState(
      pid: front?.processIdentifier, app: front?.localizedName,
      window: keyboard.pid == front?.processIdentifier ? keyboard.windowId : nil,
      recipient: element, target: nil, targetWindow: nil)
    let pointer = FocusTarget(hit.map(focusElement))
    if let row = log.sample(focus, keyboard: keyboard, pointer: pointer, at: at) {
      rows.append(row)
    }
    return rows
  }
}

@MainActor final class FocusTrace {
  private let wake = AXWake()
  private let probe = FocusProbe()
  private var pending = FocusNotice.Buffer()
  private var waiting = false

  init() {
    wake.onNotification = { [weak self] element, notification in
      if let note = FocusNotice(notification, element: element) { self?.pending.append(note) }
    }
    wake.onActivation = { [weak self] app in
      let target = FocusTarget(pid: app.processIdentifier, app: app.localizedName)
      self?.pending.append(FocusNotice(activated: target))
    }
    wake.watchWorkspaceLifecycle(pid: nil)
  }

  func next() async throws -> Object {
    guard !waiting else { throw RPCError(.invalidArgument, "A focus read is already pending.") }
    waiting = true
    defer { waiting = false }
    while true {
      try Task.checkCancellation()
      guard !wake.invalidated else { throw CancellationError() }
      let seen = wake.revision
      let notices = pending.drain()
      let rows = try await probe.sample(wake, notices: notices)
      try Task.checkCancellation()
      guard !wake.invalidated else { throw CancellationError() }
      if !rows.isEmpty { return ["events": rows] }
      try await wake.wait(after: seen, until: .now + .milliseconds(200))
    }
  }

  func invalidate() async {
    wake.invalidate()
    pending = FocusNotice.Buffer()
    // Every caller must await the probe, even if another invalidation is in flight.
    await probe.stop()
  }
}
