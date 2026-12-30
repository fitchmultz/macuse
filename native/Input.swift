import AppKit
import ApplicationServices

struct FocusChange: Equatable {
  var any = false
  var user: Bool? = false

  mutating func include(_ other: FocusChange) {
    any = any || other.any
    // A confirmed move wins over an incomplete sample, which wins over no change.
    if user != true && other.user != false { user = other.user }
  }
}

struct FocusState {
  let pid: pid_t?, app: String?, window: CGWindowID?
  @OptionalAXReference var recipient: AXUIElement?
  let target: pid_t?, targetWindow: CGWindowID?

  var json: Object {
    [
      "frontmostPid": nullable(pid), "frontmostApp": nullable(app),
      "frontmostWindowId": nullable(window), "targetFocusedWindowId": nullable(targetWindow),
    ]
  }

  func change(to next: FocusState) -> FocusChange {
    // A missing ID changes the legacy snapshot but doesn't prove the user moved.
    let appDiff = pid != next.pid
    let windowDiff = window != next.window
    if (appDiff && pid != nil && next.pid != nil)
      || (windowDiff && window != nil && next.window != nil)
    {
      return FocusChange(any: true, user: true)
    }
    let local = target == next.target && targetWindow != next.targetWindow
    let any = appDiff || windowDiff || local
    guard let recipient, let other = next.recipient else { return FocusChange(any: any, user: nil) }
    if !CFEqual(recipient, other) { return FocusChange(any: true, user: true) }
    let complete = !appDiff && !windowDiff && pid != nil && window != nil
    return FocusChange(any: any, user: complete ? false : nil)
  }
}

struct BatchFocus {
  private(set) var first: FocusState?, last: FocusState?
  private var observed = FocusChange()

  var change: FocusChange? {
    guard let first, let last else { return nil }
    var result = observed
    result.include(first.change(to: last))
    return result
  }

  mutating func record(_ before: FocusState?, _ after: FocusState) -> FocusChange? {
    let step = before.map { $0.change(to: after) }
    if let last { observed.include(last.change(to: before ?? after)) } else { first = before }
    if let step { observed.include(step) }
    last = after
    return step
  }
}

private func appFocus(_ pid: pid_t, frontmost: Bool) -> (CGWindowID?, AXUIElement?) {
  let app = appAX(pid)
  guard frontmost else {
    return (axElement(app, kAXFocusedWindowAttribute).flatMap { axWindowId(for: $0) }, nil)
  }
  let attrs = AXBatch(app, [kAXFocusedWindowAttribute, kAXFocusedUIElementAttribute])
  func element(_ key: String) -> AXUIElement? {
    checkedCF(attrs[key], as: AXUIElement.self)
  }
  return (
    element(kAXFocusedWindowAttribute).flatMap { axWindowId(for: $0) },
    element(kAXFocusedUIElementAttribute)
  )
}

func focusState(
  _ target: pid_t?, frontmost app: NSRunningApplication? = NSWorkspace.shared.frontmostApplication,
  lookup: (pid_t, Bool) -> (CGWindowID?, AXUIElement?) = appFocus
) -> FocusState {
  let pid = app?.processIdentifier
  let (window, recipient) = pid.map { lookup($0, true) } ?? (nil, nil)
  let targetWindow = target == pid ? window : target.flatMap { lookup($0, false).0 }
  return FocusState(
    pid: pid, app: app?.localizedName, window: window, recipient: recipient,
    target: target, targetWindow: targetWindow)
}

private func checkAX(_ rc: AXError, _ label: String) throws {
  guard rc != .success else { return }
  let code: ErrorCode
  switch rc {
  case .cannotComplete: code = .unknownOutcome
  case .apiDisabled: code = .permissionDenied
  case .actionUnsupported, .attributeUnsupported, .notImplemented: code = .unsupportedAction
  default: code = .actionFailed
  }
  throw RPCError(code, "\(label) returned \(describeAXError(rc))")
}
func isPassiveStep(_ kind: String) -> Bool {
  kind == "sleep" || kind == "wait" || isReadAction(kind)
}

private enum KeyboardStep {
  case passthrough, targeted, dependent, other

  init(_ kind: String, _ action: Object) {
    if isPassiveStep(kind) || (kind == "key" && systemKeyCode(action) != nil) {
      self = .passthrough
    } else if kind == "key" || kind == "type" || kind == "paste" {
      self = action["ref"] == nil ? .dependent : .targeted
    } else {
      self = .other
    }
  }
}

/// Only an uninterrupted keyboard sequence inherits a live ref's attached window.
struct KeyboardRecipient {
  private var child: NativeWindow?

  mutating func followUp(
    _ kind: String, _ action: Object, liveChild: NativeWindow?,
    resolve: (String) throws -> NativeWindow
  ) throws -> NativeWindow? {
    switch KeyboardStep(kind, action) {
    case .passthrough: break
    case .targeted: child = liveChild
    case .other: child = nil
    case .dependent:
      guard let child, let role = child.role else { return nil }
      let live = try resolve(role)
      guard sameWindow(live, child), live.parentEl == child.parentEl,
        child.document == nil || live.document == child.document
      else { throw RPCError(.targetChanged, "Attached \(role) changed before keyboard input.") }
      return live
    }
    return nil
  }
}

@MainActor final class ActionDispatch {
  var sent = false
  // An interrupted chord or drag can throw before returning its delivery details.
  var postedBackgroundInput = false
  var liveDeadline: ContinuousClock.Instant?

  func beginLiveLookup(
    _ kind: String, requestDeadline: DispatchTime?, now: ContinuousClock.Instant = .now
  ) -> ContinuousClock.Instant {
    let request = browserScanDeadline(from: requestDeadline)
    let lookup = request ?? now + .seconds(10)
    // The default wait bounds discovery, not a subsequent scan of a resolved table.
    liveDeadline = kind == "select_rows" || kind == "read_rows" ? request : lookup
    return lookup
  }

  func checkBeforeInput() throws {
    try Task.checkCancellation()
    guard !sent, let liveDeadline else { return }
    guard ContinuousClock.now < liveDeadline else {
      throw RPCError(.targetNotFound, "Live ref expired before dispatch.")
    }
  }

  func setAX(_ el: AXUIElement, _ key: String, _ value: CFTypeRef) throws {
    guard isSettable(el, key) else { throw RPCError(.unsupportedAction, "\(key) is not settable.") }
    try checkBeforeInput()
    sent = true
    try checkAX(AXUIElementSetAttributeValue(el, key as CFString, value), key)
  }

  func performAX(_ el: AXUIElement, _ name: String) throws {
    try checkBeforeInput()
    sent = true
    try checkAX(AXUIElementPerformAction(el, name as CFString), name)
  }

  func changeChecked(_ el: AXUIElement, _ checked: Bool) throws {
    // Standard checkboxes own their state and send their action on AXPress.
    if actionNames(el).contains(kAXPressAction) {
      try performAX(el, kAXPressAction)
    } else {
      try setAX(el, kAXValueAttribute, checked ? kCFBooleanTrue : kCFBooleanFalse)
    }
  }

  let needsKeyboardRecipient: Bool

  init(following actions: ArraySlice<(String, Object)> = []) {
    // An unreferenced keyboard action uses the focus established by the preceding input.
    let next = actions.lazy.map { KeyboardStep($0.0, $0.1) }.first { $0 != .passthrough }
    needsKeyboardRecipient = next == .dependent
  }
}

@MainActor func dispatchSurfaceAction(
  _ kind: String, _ p: Object, _ item: SurfaceItem, _ dispatch: ActionDispatch,
  toItem: SurfaceItem? = nil, requestDeadline: DispatchTime? = nil
) async throws -> Object {
  let ref = item.stored
  let el = ref.el
  switch kind {
  case "click", "hover", "mouse_down", "mouse_up", "drag", "scroll":
    return try await pointer(kind, p, dispatch, window: nil, fromRef: ref, toRef: toItem?.stored)
  case "key", "type", "paste":
    return try await keyboard(kind, p, dispatch, window: nil, ref: ref)
  case "press", "action":
    let name = try kind == "press" ? kAXPressAction : p.string("name")
    guard actionNames(el).contains(name) else {
      throw RPCError(.unsupportedAction, "Surface element does not advertise \(name).")
    }
    try dispatch.performAX(el, name)
    return ["verified": false]
  case "focus_element":
    try dispatch.setAX(el, kAXFocusedAttribute, kCFBooleanTrue)
    return [:]
  case "scroll_to_visible":
    try dispatch.performAX(el, "AXScrollToVisible")
    return [:]
  case "read_value", "read_text", "find_text":
    return try await performElementRead(kind, p, ref: ref, deadline: requestDeadline)
  case "set_checked":
    return try await performSetChecked(
      p, pid: item.owner.pid, ref: ref, write: dispatch.changeChecked)
  case "set_selected_text":
    return try await setSelectedText(
      p.string("text"), pid: item.owner.pid, ref: ref, dispatch: dispatch)
  case "select_text", "replace_text":
    return try await performTextEdit(
      kind, p, pid: item.owner.pid, ref: ref, dispatch: dispatch, requestDeadline: requestDeadline)
  case "set_value":
    return try await performSetValue(p, pid: item.owner.pid, ref: ref, dispatch: dispatch)
  default:
    throw RPCError(.unsupportedAction, "Unsupported surface action \(kind).")
  }
}

@MainActor func dispatchAction(
  _ kind: String, _ p: Object, _ w: NativeWindow?, _ store: SnapshotStore,
  _ dispatch: ActionDispatch,
  liveMatch: LiveActionRef.Match? = nil, liveDrag: ResolvedDrag? = nil,
  keyboardChild: NativeWindow? = nil,
  requestDeadline: DispatchTime? = nil, onElement: (AXUIElement) -> Void
) async throws -> Object {
  let allow = try p.flag("allowFocus", true)
  if !allow {
    switch kind {
    case "window_focus", "app_activate":
      throw RPCError(.focusRequired, "\(kind) requires allowFocus.")
    case "launch_app", "open_url", "open_file":
      if try p.flag("activate") {
        throw RPCError(
          .focusRequired, "Activation requires allowFocus. Omit activate to open in the background."
        )
      }
    default: break
    }
  }
  if let global = GlobalAction.match(kind, p) {
    return try await global.dispatch(p, dispatch, requestDeadline: requestDeadline)
  }
  if let liveDrag {
    try dispatch.checkBeforeInput()
    var args = p
    for (prefix, endpoint) in [("from", liveDrag.from), ("to", liveDrag.to)] {
      if let element = endpoint.element { onElement(element.el) }
      if let visual = endpoint.visual {
        args[prefix + "X"] = visual.match.frame.midX
        args[prefix + "Y"] = visual.match.frame.midY
      }
    }
    var result = try await pointer(
      kind, args, dispatch, window: liveDrag.from.window,
      fromRef: liveDrag.from.element, toRef: liveDrag.to.element,
      toWindow: liveDrag.to.window, liveDrag: liveDrag)
    result["fromOcrMatch"] = liveDrag.from.visual?.match.json
    result["toOcrMatch"] = liveDrag.to.visual?.match.json
    return result
  }
  if case .visual(let visual) = liveMatch {
    var result = try await pointer(
      kind, visual.coordinates(p), dispatch, window: visual.window, fromRef: nil, toRef: nil,
      visual: visual)
    result["ocrMatch"] = visual.match.json
    return result
  }
  let prior =
    try liveMatch == nil || kind == "select_rows"
    ? (p["snapshotId"] as? String).map { try store.get($0).requireWindow() } : nil
  if let w, liveMatch == nil { try prior?.validate(w) }
  let snapshotReference: @Sendable (String) throws -> StoredElement = { id in
    guard let prior, let w else {
      throw RPCError(.staleSnapshot, "Element refs require snapshotId.")
    }
    return try prior.resolve(id, w, access: ElementAccess(kind))
  }
  func reference(_ key: String) throws -> StoredElement {
    if case .element(let liveElement) = liveMatch {
      onElement(liveElement.el)
      try dispatch.checkBeforeInput()
      return liveElement
    }
    let entry = try snapshotReference(p.string(key))
    onElement(entry.el)
    return entry
  }
  switch kind {
  case "click", "hover", "mouse_down", "mouse_up", "drag", "scroll":
    if let prior, prior.windowFrame != w?.frame {
      throw RPCError(.targetChanged, "Window frame changed since snapshot.")
    }
    let fromKey = kind == "drag" ? "fromRef" : "ref"
    let fromRef = try p[fromKey].map { _ in try reference(fromKey) }
    var toWindow: NativeWindow?
    var toRef: StoredElement?
    if kind == "drag" {
      let request = try DragDestination(p, store: store)
      let destination = request.snapshot
      if let id = request.id {
        let live = try Discovery().resolveWindow(["windowId": id])
        try destination?.validate(live)
        toWindow = live
        if let destination, destination.windowFrame != live.frame {
          throw RPCError(.targetChanged, "Destination frame changed since snapshot.")
        }
      }
      if p["toRef"] != nil {
        guard let snapshot = destination ?? prior, let target = toWindow ?? w else {
          throw RPCError(.staleSnapshot, "Drag destination needs a snapshot.")
        }
        let entry = try snapshot.resolve(p.string("toRef"), target)
        onElement(entry.el)
        toRef = entry
      }
    }
    return try await pointer(
      kind, p, dispatch, window: w, fromRef: fromRef, toRef: toRef, toWindow: toWindow,
      menuBar: prior?.menuBar != nil)
  case "type", "key", "paste":
    let ref = try p["ref"].map { _ in try reference("ref") }
    return try await keyboard(kind, p, dispatch, window: keyboardChild ?? w, ref: ref)
  default: break
  }
  guard let w else { throw RPCError(.invalidArgument, "Action needs an exact window target.") }
  if isReadAction(kind) {
    let ref: StoredElement
    if liveMatch == nil {
      // Snapshot validation traverses live AX parents. Arm settle watches back on
      // the main actor only after validation, before reading the element.
      let id = try p.string("ref")
      ref = try await AXWorker.run {
        try checkReadDeadline(requestDeadline)
        return try snapshotReference(id)
      }
      onElement(ref.el)
    } else {
      ref = try reference("ref")
    }
    return try await performElementRead(kind, p, ref: ref, deadline: requestDeadline)
  }
  switch kind {
  case "switch_tab", "close_tab", "reload_tab":
    let index: Int? = try p["tabIndex"].map { _ in try p.integer("tabIndex") }
    let id = try p["tabId"].map { _ in try p.string("tabId") }
    let control = kind == "switch_tab" ? switchTab : (kind == "close_tab" ? closeTab : reloadTab)
    return try await control(w, index, id, dispatch, requestDeadline)
  case "navigate_url", "open_url":
    guard p["application"] == nil else {
      throw RPCError(.invalidArgument, "Pinned browser navigation does not accept application.")
    }
    return try await navigateBrowserWindow(
      w, url: actionURL(p), newTab: p.flag("newTab", kind == "open_url"), dispatch: dispatch,
      requestDeadline: try requestDeadline ?? requestWorkDeadline(optionalTimeoutMs(p)))
  case "select_menu":
    let path = try p.strings("path")
    guard path.count >= 2, path.allSatisfy({ !$0.isEmpty }) else {
      throw RPCError(.invalidArgument, "Expected a menu path with at least two nonempty titles.")
    }
    try await checkRecipient(w, dispatch, allowFocus: allow)
    let cmd = try resolveMenuCommand(path: path, pid: w.pid)
    onElement(cmd.el)
    try await checkRecipient(w, dispatch, allowFocus: false)
    try dispatch.performAX(cmd.el, kAXPressAction)
    return ["matchedPath": cmd.matchedPath, "verified": false]
  case "press", "action":
    var ref = try reference("ref")
    let menuCommand =
      try prior?.menuBar != nil && ref.role == kAXMenuItemRole && submenu(of: ref.el) == nil
    if menuCommand {
      try await checkRecipient(w, dispatch, allowFocus: allow)
      ref = try reference("ref")
    }
    let name = try kind == "press" ? kAXPressAction : p.string("name")
    let advertised = actionNames(ref.el)
    guard name == kAXPressAction || advertised.contains(name) else {
      throw RPCError(.unsupportedAction, "Unlisted AX action.")
    }
    if menuCommand { try await checkRecipient(w, dispatch, allowFocus: false) }
    do {
      try dispatch.performAX(ref.el, name)
    } catch let error as RPCError
      where ref.inWebArea && name == kAXPressAction && !advertised.contains(name)
    {
      throw RPCError(
        error.code,
        "\(error.message) The web element did not advertise AXPress. Use a background browser/CDP tool for a DOM click, or click with allowFocus: true if a focus change is authorized.",
        ["actions": advertised])
    }
    return ["verified": false]
  case "set_checked":
    return try await performSetChecked(
      p, pid: w.pid, ref: reference("ref"), write: dispatch.changeChecked)
  case "set_value", "set_selected_text", "focus_element", "scroll_to_visible":
    let ref = try reference("ref")
    let el = ref.el
    switch kind {
    case "focus_element": try dispatch.setAX(el, kAXFocusedAttribute, kCFBooleanTrue)
    case "scroll_to_visible": try dispatch.performAX(el, "AXScrollToVisible")
    case "set_selected_text":
      return try await setSelectedText(p.string("text"), pid: w.pid, ref: ref, dispatch: dispatch)
    default:
      return try await performSetValue(p, pid: w.pid, ref: ref, dispatch: dispatch)
    }
  case "select_text", "replace_text":
    return try await performTextEdit(
      kind, p, pid: w.pid, ref: reference("ref"), dispatch: dispatch,
      requestDeadline: requestDeadline)
  case "set_selected_range":
    let ref = try reference("ref")
    let location: Int = try p.integer("location")
    let length: Int = try p.integer("length")
    try await setSelectedRange(
      location: location, length: length, pid: w.pid, ref: ref, dispatch: dispatch)
    return ["selectedRange": ["location": location, "length": length]]
  case "select_rows":
    let tableRef = try reference("ref")
    // Resolve the entire replacement before either the container write or any per-row toggle.
    let reader = AXTableRows(table: tableRef.el, deadline: requestDeadline)
    // Snapshot refs skip live lookup. Keep the caller's deadline through setAX's settable check.
    if liveMatch == nil { dispatch.liveDeadline = browserScanDeadline(from: requestDeadline) }
    let (rows, named) = try await AXWorker.run { [params = JSONPayload(p)] in
      let p = params.object
      guard let rowRefs = p["rowRefs"] as? [Any] else {
        throw RPCError(.invalidArgument, "Expected an array of rowRefs.")
      }
      let selection = try resolveSelectedRows(rowRefs, reader: reader, snapshot: prior, window: w)
      if liveMatch != nil || !selection.named.isEmpty {
        // A long scan may outlive the original document or table. Recheck the pinned
        // handles and selector, never search for a replacement or replay the scan.
        let selector = try LiveActionRef(p)
        var target: Object = ["pid": w.pid]
        target["windowId"] = selector?.childRole == nil ? w.id : w.parentWindowId
        let current = try Discovery().resolveWindow(target, childRole: selector?.childRole)
        guard sameWindow(current, w), current.parentEl == w.parentEl,
          w.document == nil || current.document == w.document
        else { throw RPCError(.targetChanged, "Window or document changed while resolving rows.") }
        try WindowSnapshot.validateElement(
          tableRef, current, menuBar: prior?.menuBar, selector: selector,
          deadline: browserScanDeadline(from: requestDeadline))
      }
      return selection
    }
    for row in rows { onElement(row) }
    let expectedSet = Set(rows)
    let changes: [(AXUIElement, Bool)]?
    if isSettable(tableRef.el, kAXSelectedRowsAttribute) {
      changes = nil
    } else {
      let unsupported = RPCError(
        .unsupportedAction,
        "AXSelectedRows is not settable on the container "
          + "and exact per-row AXSelected replacement is unavailable.")
      guard let current = checkedAXElements(ax(tableRef.el, kAXSelectedRowsAttribute)) else {
        throw unsupported
      }
      let currentSet = Set(current)
      let toggles =
        current.filter { !expectedSet.contains($0) }.map { ($0, false) }
        + rows.filter { !currentSet.contains($0) }.map { ($0, true) }
      guard toggles.allSatisfy({ isSettable($0.0, kAXSelectedAttribute) }) else {
        throw unsupported
      }
      changes = toggles
    }
    var actualSet = Set<AXUIElement>()
    let verified = try await writeAndVerifyAX(
      pid: w.pid, element: tableRef.el, waitForReadback: tableRef.inWebArea,
      notifications: [kAXSelectedRowsChangedNotification, kAXSelectedChildrenChangedNotification],
      write: {
        try await writeSelectedRows(
          rows, changes: changes, reader: reader, named: named, write: dispatch.setAX)
      },
      matches: {
        actualSet = Set(checkedAXElements(ax(tableRef.el, kAXSelectedRowsAttribute)) ?? [])
        return actualSet == expectedSet
      })
    guard verified else {
      throw RPCError(
        .actionFailed,
        "AXSelectedRows readback did not match requested rows "
          + "(expected \(expectedSet.count), got \(actualSet.count)).")
    }
    if !named.isEmpty {
      // Selection can sort the table. The original handles must still satisfy their exact guards.
      try await AXWorker.run { try reader.recheck(named, verifyPosition: false) }
    }
    return ["selectedCount": actualSet.count]
  case "set_disclosing":
    let ref = try reference("ref")
    guard p["disclosing"] != nil else {
      throw RPCError(.invalidArgument, "Expected a boolean for disclosing.")
    }
    let disclosing = try p.flag("disclosing")
    guard isSettable(ref.el, kAXDisclosingAttribute) else {
      throw RPCError(.unsupportedAction, "AXDisclosing is not settable.")
    }
    var actualDisclosing: Bool?
    let verified = try await writeAndVerifyAX(
      pid: w.pid, element: ref.el, waitForReadback: ref.inWebArea,
      notifications: [
        kAXRowExpandedNotification, kAXRowCollapsedNotification, kAXRowCountChangedNotification,
      ],
      write: {
        try dispatch.setAX(
          ref.el, kAXDisclosingAttribute, disclosing ? kCFBooleanTrue : kCFBooleanFalse)
      },
      matches: {
        actualDisclosing = ax(ref.el, kAXDisclosingAttribute) as? Bool
        return actualDisclosing == disclosing
      })
    guard verified, let actual = actualDisclosing else {
      throw RPCError(
        .actionFailed,
        "AXDisclosing readback did not match requested state (\(disclosing)).")
    }
    return ["disclosing": actual]
  case "window_focus":
    try await focusWindow(w, dispatch)
  case "window_fullscreen":
    let current = ax(w.el, "AXFullScreen") as? Bool
    let requested = try p["fullscreen"].map { _ in try p.flag("fullscreen") }
    if let requested, requested == current { return ["fullscreen": requested, "verified": true] }
    if let value = requested ?? current.map({ !$0 }), isSettable(w.el, "AXFullScreen") {
      try dispatch.setAX(w.el, "AXFullScreen", value ? kCFBooleanTrue : kCFBooleanFalse)
    } else if let button = axElement(w.el, "AXFullScreenButton") {
      try dispatch.performAX(button, kAXPressAction)
    } else {
      throw RPCError(.unsupportedAction, "Window has no full-screen control.")
    }
    return ["verified": false]
  case "window_zoom":
    guard let button = axElement(w.el, kAXZoomButtonAttribute) else {
      throw RPCError(.unsupportedAction, "Window has no zoom button.")
    }
    try dispatch.performAX(button, kAXPressAction)
  case "window_close":
    return try await closeWindow(
      w, confirmSheet: p.flag("confirmSheet"),
      confirmButton: p["confirmButton"].map { _ in try p.string("confirmButton") },
      allowFocus: allow, dispatch: dispatch)
  case "window_minimize":
    try dispatch.setAX(
      w.el, kAXMinimizedAttribute, p.flag("minimized", true) ? kCFBooleanTrue : kCFBooleanFalse)
  case "window_tile":
    let tile = try WindowTile(p)
    try requireWindowLayout(w, "tile")
    return try tile.apply(
      on: displayAreas(), readFrame: { AXBatch(w.el, AXBatch.geometry).frame },
      canSet: { isSettable(w.el, $0) }, write: { try dispatch.setAX(w.el, $0, $1) })
  case "window_move":
    let v = try windowPositionValue(CGPoint(x: p.number("x"), y: p.number("y")))
    try requireWindowLayout(w, "move")
    try dispatch.setAX(w.el, kAXPositionAttribute, v)
  case "window_resize":
    let v = try windowSizeValue(CGSize(width: p.number("width"), height: p.number("height")))
    try requireWindowLayout(w, "resize")
    try dispatch.setAX(w.el, kAXSizeAttribute, v)
  default: throw RPCError(.unsupportedAction, "Unsupported action \(kind).")
  }
  return [:]
}
