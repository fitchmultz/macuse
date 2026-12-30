import AppKit
import ApplicationServices

private typealias SetLocal = @convention(c) (CGEvent, CGPoint) -> Void
// Safety: CGEventSetWindowLocation has C ABI void(CGEventRef, CGPoint). The public SDK
// has no window-local setter, so optional.map casts only a non-null private symbol.
// Background delivery requires this setter and a pinned window's bounds, ID, and PID;
// it stamps that window's local coordinates before posting the event to the same PID.
private let setWindowLocation = dlsym(
  UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation"
).map { unsafeBitCast($0, to: SetLocal.self) }
private struct PointerTarget {
  let pid: pid_t, id: CGWindowID, frame: CGRect, setLocal: SetLocal

  init?(_ window: NativeWindow) {
    guard !window.minimized,
      !(window.app.running?.isHidden ?? false),
      window.cg?.onScreen != false,
      let id = window.id, let frame = window.frame, !frame.isEmpty, let setLocal = setWindowLocation
    else { return nil }
    self.pid = window.pid
    self.id = id
    self.frame = frame
    self.setLocal = setLocal
  }

  func route(_ event: CGEvent, at point: CGPoint) {
    setLocal(event, CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
    stampTarget(event, pid: pid, windowId: id)
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
    event.setIntegerValueField(
      .mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(id))
  }
}

private func pointerPoint(
  _ p: Object, prefix: String, ref: StoredElement?, window: NativeWindow?,
  frameOf: (AXUIElement) -> CGRect?
) throws -> CGPoint? {
  let point: CGPoint
  if let ref {
    guard let rect = frameOf(ref.el), !rect.isEmpty else { return nil }
    point = CGPoint(x: rect.midX, y: rect.midY)
  } else {
    var origin = CGPoint.zero
    if let window {
      guard let frame = window.frame else {
        throw RPCError(.targetChanged, "Target window has no bounds.")
      }
      origin = frame.origin
    } else if p["displayId"] != nil {
      let id: CGDirectDisplayID = try p.integer("displayId")
      guard CGDisplayIsActive(id) != 0 else {
        throw RPCError(.targetNotFound, "Display is not active.")
      }
      origin = CGDisplayBounds(id).origin
    }
    point = try CGPoint(
      x: origin.x + p.number(prefix.isEmpty ? "x" : prefix + "X"),
      y: origin.y + p.number(prefix.isEmpty ? "y" : prefix + "Y"))
  }
  return point
}

@MainActor func sessionPointVisible(
  _ point: CGPoint, in window: NativeWindow, windows: [CGEntry],
  hitWindow: (@MainActor (CGPoint) -> CGEntry?)? = nil
) -> Bool {
  // AppKit skips mouse-transparent overlays that CGWindowList still reports as full-screen.
  guard
    let front = hitWindow?(point)
      ?? windows.first(where: { $0.onScreen && $0.frame.contains(point) })
  else {
    return false
  }
  if front.id == window.id { return front.pid == window.pid }
  // A sheet or remote view can have its own WindowServer ID. Only accept it if
  // the actual hit belongs to the pinned AX subtree, never by process alone.
  var hit: AXUIElement?
  guard
    AXUIElementCopyElementAtPosition(
      AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
    let hit, axWindowId(for: hit) == front.id
  else { return false }
  return isDescendant(hit, of: window.el)
}

@MainActor private func dragWindow(at point: CGPoint) -> CGEntry? {
  // AppKit hit testing skips mouse-transparent windows such as the drag image.
  let screen = CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
  let number = NSWindow.windowNumber(at: screen, belowWindowWithWindowNumber: 0)
  guard number > 0, let id = CGWindowID(exactly: number) else { return nil }
  return CGEntry.pinned(id)
}

@MainActor func pointer(
  _ action: String, _ p: Object, _ dispatch: ActionDispatch,
  dragHit: @escaping @MainActor (CGPoint) -> CGEntry? = dragWindow(at:), window: NativeWindow?,
  fromRef: StoredElement?, toRef: StoredElement?, toWindow: NativeWindow? = nil,
  menuBar: Bool = false,
  visual: VisualPointer? = nil, liveDrag: ResolvedDrag? = nil,
  frameOf: (AXUIElement) -> CGRect? = axFrame,
  resolveDrop: @MainActor (pid_t, CGWindowID) async throws -> NativeWindow = { pid, id in
    try await AXWorker.run { try Discovery().resolveWindow(["pid": pid, "windowId": id]) }
  },
  raiseWindow: @MainActor (NativeWindow, ActionDispatch) async throws -> Void = {
    try await focusWindow($0, $1, raise: true)
  },
  pressButton: (AXUIElement, ActionDispatch) throws -> Bool = { el, dispatch in
    guard actionNames(el).contains(kAXPressAction) else { return false }
    try dispatch.performAX(el, kAXPressAction)
    return true
  },
  isSDL3: @MainActor (pid_t) -> Bool = isSDL3Process,
  isFreeRDPSDL3: @MainActor (pid_t) -> Bool = isFreeRDPSDL3Process,
  post: (CGEvent, pid_t?) -> Void = postInput
) async throws -> Object {
  let dragging = action == "drag"
  let from = try pointerPoint(
    p, prefix: dragging ? "from" : "", ref: fromRef, window: window, frameOf: frameOf)
  let sourceOutside = from.map { window?.frame?.contains($0) == false } ?? false
  let allowOutside =
    liveDrag.map { !$0.explicitDestination && $0.to.selector == nil } ?? (toWindow == nil)
  let to =
    try dragging
    ? pointerPoint(p, prefix: "to", ref: toRef, window: toWindow ?? window, frameOf: frameOf)
    : from
  let delivery = try InputDelivery(p)
  func remote() -> Bool {
    guard let window else { return false }
    if remoteHostPID(for: window, element: fromRef?.el, checkFocusedElement: false) != nil {
      return true
    }
    guard let toRef else { return false }
    return remoteHostPID(for: toWindow ?? window, element: toRef.el, checkFocusedElement: false)
      != nil
  }
  let allow = try p.flag("allowFocus", true)
  let flags = try inputModifiers(p)
  let button: CGMouseButton
  let down: CGEventType
  let up: CGEventType
  let dragged: CGEventType
  switch p["button"] as? String ?? "left" {
  case "left":
    (button, down, up, dragged) = (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
  case "right":
    (button, down, up, dragged) = (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
  case "middle":
    (button, down, up, dragged) = (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
  default: throw RPCError(.invalidArgument, "Unknown mouse button.")
  }
  let duration = try p.int("durationMs", dragging ? 150 : 0)
  let count = try p.int("clickCount", 1)
  // A targeted mouse-down can make another window key. Choose once, before posting any input.
  if action == "click", delivery == .auto, button == .left, flags.isEmpty, count == 1,
    duration == 0,
    p["x"] == nil, p["y"] == nil, let window, !menuBar, let ref = fromRef,
    ref.role == kAXButtonRole,
    // Resolution rejected disabled buttons and permits false → true. Only unknown remains to exclude.
    ref.enabled != nil,
    from == nil || sourceOutside
      || NSWorkspace.shared.frontmostApplication?.processIdentifier != window.pid
      || !hasKeyFocus(window, in: appAX(window.pid)),
    try pressButton(ref.el, dispatch)
  {
    return ["verified": false, "delivery": "background", "method": kAXPressAction]
  }
  guard let from, let to else {
    throw RPCError(
      .targetChanged,
      "Referenced element has no bounds. Use scroll_to_visible, press, or page_click.")
  }
  guard from.x.isFinite, from.y.isFinite, to.x.isFinite, to.y.isFinite,
    (to.x - from.x).isFinite, (to.y - from.y).isFinite
  else {
    throw RPCError(.invalidArgument, "Invalid pointer coordinates.")
  }
  if sourceOutside || (!allowOutside && (toWindow ?? window)?.frame?.contains(to) == false) {
    throw RPCError(.invalidArgument, "Pointer point is outside target window.")
  }
  let needsSession = action != "scroll" && window.map { isFreeRDPSDL3($0.pid) } == true
  if needsSession {
    guard allow else {
      throw RPCError(
        .focusRequired,
        "FreeRDP SDL3 windows ignore or self-activate on background pointer input and read the live pointer on macOS 26+; pass allowFocus: true for session delivery."
      )
    }
    guard delivery != .background else {
      throw RPCError(
        .unsupportedAction, "FreeRDP SDL3 windows require session delivery for pointer input.")
    }
  }
  let local = window.flatMap(PointerTarget.init)
  // The source tracks the entire drag, even when its screen coordinates leave the window.
  let session = try delivery.session(
    required: needsSession || local == nil || (delivery != .session && remote()), allowFocus: allow)
  let target = session ? nil : local
  let skipMotionPrimer = target.map { isSDL3($0.pid) } ?? false
  let result: Object = ["verified": false, "delivery": session ? "session" : "background"]
  if let window, !allow,
    dragging || (button == .left && (action == "click" || action == "mouse_down")),
    NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid,
    !hasKeyFocus(window, in: appAX(window.pid))
  {
    throw RPCError(
      .focusRequired, "Mouse input may change key focus. Use press or allowFocus: true.")
  }

  let destination =
    allowOutside
    ? (toWindow ?? window).flatMap { $0.frame?.contains(to) == true ? $0 : nil }
    : toWindow
  let backgroundCrossing = !session && dragging && destination?.id != window?.id
  func validateTargets() async throws {
    if let visual {
      try dispatch.checkBeforeInput()
      try await AXWorker.run { try visual.validate() }
    }
    if let liveDrag {
      try dispatch.checkBeforeInput()
      try await AXWorker.run { try liveDrag.validate(from: from, to: to) }
    }
  }
  func ensureBackgroundDrop() async throws {
    guard backgroundCrossing, let destination else { return }
    var hit = dragHit(to)
    if !dispatch.sent, delivery == .auto, allow, let id = destination.id, hit?.id != id {
      // Only an obstruction can be fixed by raising. Never follow a moved or replaced window.
      func checkPin() async throws {
        let live = try await resolveDrop(destination.pid, id)
        guard sameOCRWindow(live, destination) else {
          throw RPCError(.targetChanged, "Drag destination changed before input.")
        }
      }
      try await checkPin()
      try await raiseWindow(destination, dispatch)
      try await validateTargets()
      try await checkPin()
      hit = dragHit(to)
    }
    guard let hit, hit.onScreen, hit.id == destination.id, hit.pid == destination.pid,
      hit.frame == (destination.cg?.frame ?? destination.frame),
      (try? processBirthToken(pid: hit.pid)) == destination.birth
    else { throw RPCError(.targetChanged, "Drag destination changed or is obscured.") }
  }
  func preparePointer() async throws {
    // Raising a window can move a control, replace a sheet or navigate.
    try await validateTargets()
    try await ensureBackgroundDrop()
    guard session, window != nil || destination != nil else { return }
    var windows = CGEntry.inventory(onlyOnScreen: true)
    func ensureVisible(_ point: CGPoint, _ w: NativeWindow, requireKey: Bool = false) async throws {
      if sessionPointVisible(point, in: w, windows: windows, hitWindow: dragHit),
        !requireKey
          || (NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid
            && hasKeyFocus(w, in: appAX(w.pid)))
      {
        return
      }
      guard allow else { throw RPCError(.focusRequired, "Target window is obscured.") }
      try await raiseWindow(w, dispatch)
      try await validateTargets()
      windows = CGEntry.inventory(onlyOnScreen: true)
      guard sessionPointVisible(point, in: w, windows: windows, hitWindow: dragHit),
        frameOf(w.el) == w.frame
      else {
        throw RPCError(
          .targetChanged, "Target window moved or is still obscured at the pointer point.")
      }
    }
    // Raising either end of a cross-window drag can cover the other.
    if dragging, let destination { try await ensureVisible(to, destination) }
    if let window { try await ensureVisible(from, window, requireKey: needsSession) }
    if dragging, let destination,
      !sessionPointVisible(to, in: destination, windows: windows, hitWindow: dragHit)
    {
      throw RPCError(.targetChanged, "Drag destination is obscured.")
    }
  }

  func send(_ event: CGEvent, at point: CGPoint) {
    event.location = point
    event.flags = CGEventFlags(rawValue: UInt64(flags.rawValue))
    target?.route(event, at: point)
    dispatch.sent = true
    if target != nil { dispatch.postedBackgroundInput = true }
    post(event, target?.pid)
  }
  func mouse(_ type: CGEventType, _ point: CGPoint, _ count: Int) throws -> CGEvent {
    guard
      let event = CGEvent(
        mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    else { throw RPCError(.actionFailed, "Cannot construct mouse event.") }
    event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
    event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
    return event
  }
  if action == "hover" {
    try await preparePointer()
    try dispatch.checkBeforeInput()
    send(try mouse(.mouseMoved, from, 0), at: from)
    return result
  }
  if action == "scroll" {
    let direction = try p.string("direction")
    let amount = try p["amount"] == nil ? 120.0 : p.number("amount")
    guard ["up", "down", "left", "right"].contains(direction),
      let delta = Int32(exactly: amount.rounded()), delta > 0
    else { throw RPCError(.invalidArgument, "Invalid scroll direction or amount.") }
    let vertical: Int32 = direction == "up" ? delta : (direction == "down" ? -delta : 0)
    let horizontal: Int32 = direction == "left" ? delta : (direction == "right" ? -delta : 0)
    guard
      let event = CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: vertical,
        wheel2: horizontal, wheel3: 0)
    else { throw RPCError(.actionFailed, "Cannot construct scroll event.") }
    try await preparePointer()
    try dispatch.checkBeforeInput()
    // A motion primer can cause SDL3 clients to activate themselves before the wheel event.
    if !skipMotionPrimer {
      send(try mouse(.mouseMoved, from, 0), at: from)
      try dispatch.checkBeforeInput()
    }
    send(event, at: from)
    return result
  }
  let steps = try p.int("steps", max(2, duration / 16))
  guard duration >= 0, count > 0, steps > 0 else {
    throw RPCError(.invalidArgument, "Invalid click count, steps or duration.")
  }
  // FreeRDP reads the last processed motion position at button edges. Give SDL
  // one frame to consume the move before pressing or releasing at a new point.
  let motionSettleMs = 16
  func primeDown() async throws {
    try dispatch.checkBeforeInput()
    send(try mouse(.mouseMoved, from, 0), at: from)
    try await delay(ms: motionSettleMs)
    if let window,
      !sessionPointVisible(
        from, in: window, windows: CGEntry.inventory(onlyOnScreen: true), hitWindow: dragHit)
        || frameOf(window.el) != window.frame
    {
      throw RPCError(.targetChanged, "Target window moved or became obscured at the pointer point.")
    }
  }
  if action == "mouse_down" || action == "mouse_up" {
    try await preparePointer()
    if needsSession && action == "mouse_up" {
      let end = try mouse(up, to, count)
      try dispatch.checkBeforeInput()
      defer {
        end.timestamp = DispatchTime.now().uptimeNanoseconds
        send(end, at: to)
      }
      send(try mouse(dragged, to, 0), at: to)
      try await delay(ms: motionSettleMs)
      return result
    }
    if needsSession { try await primeDown() }
    if action == "mouse_down" || visual != nil { try dispatch.checkBeforeInput() }
    send(try mouse(action == "mouse_down" ? down : up, from, count), at: from)
    return result
  }
  for n in 1...count {
    try await preparePointer()
    if needsSession { try await primeDown() }
    // Some canvas views hit-test the last motion event rather than the down event's coordinates.
    let move =
      try action == "click" && target != nil && down == .leftMouseDown && !skipMotionPrimer
      ? mouse(.mouseMoved, from, 0) : nil
    let start = try mouse(down, from, n)
    let end = try mouse(up, to, n)
    var release = from
    try dispatch.checkBeforeInput()
    // Session delivery can already have raised a window, but the drag hasn't begun.
    if let liveDrag, ContinuousClock.now >= liveDrag.deadline {
      throw RPCError(.targetNotFound, "Live drag expired before input.")
    }
    if let move { send(move, at: from) }
    send(start, at: from)
    defer {
      end.timestamp = DispatchTime.now().uptimeNanoseconds
      send(end, at: release)
    }
    if dragging {
      var last = from
      let began = ContinuousClock.now
      for i in 1...steps {
        let t = Double(i) / Double(steps)
        if duration > 0 {
          try await Task.sleep(
            until: began + .milliseconds(Double(duration) * t), clock: .continuous)
        }
        if i == steps { try await ensureBackgroundDrop() }
        if session, i == steps, let destination,
          !sessionPointVisible(
            to, in: destination, windows: CGEntry.inventory(onlyOnScreen: true), hitWindow: dragHit)
        {
          throw RPCError(.targetChanged, "Drag destination became obscured.")
        }
        let point = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        let event = try mouse(dragged, point, n)
        event.setDoubleValueField(.mouseEventDeltaX, value: point.x - last.x)
        event.setDoubleValueField(.mouseEventDeltaY, value: point.y - last.y)
        try Task.checkCancellation()
        send(event, at: point)
        last = point
        // Never release a cancelled background drag over an unchecked intermediate window.
        if !backgroundCrossing || i == steps { release = point }
      }
      if needsSession {
        release = to
        try await delay(ms: motionSettleMs)
      }
    } else if duration > 0 {
      try await delay(ms: duration)
    }
  }
  return result
}
