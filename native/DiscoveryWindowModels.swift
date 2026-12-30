import AppKit
import ApplicationServices
import Darwin
import os

struct CGEntry {
  let id: CGWindowID, pid: pid_t, frame: CGRect, layer: Int, zOrder: Int?, onScreen: Bool
  let name: String?
  var alpha: Double = 1.0
  var sharingState: Int? = nil
  var storeType: Int? = nil
  static func inventory(onlyOnScreen: Bool = false) -> [Self] {
    let info =
      CGWindowListCopyWindowInfo(
        [onlyOnScreen ? .optionOnScreenOnly : .optionAll, .excludeDesktopElements], kCGNullWindowID)
      as? [Object] ?? []
    return info.enumerated().compactMap { z, item in
      if onlyOnScreen, item[kCGWindowAlpha as String] as? Double == 0 { return nil }
      return parse(item, z: z)
    }
  }

  static func pinned(_ id: CGWindowID) -> Self? {
    guard let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [Object],
      let item = info.first(where: { $0[kCGWindowNumber as String] as? CGWindowID == id })
    else { return nil }
    // An including-window query has no global z-order.
    return parse(item, z: nil)
  }

  var windowTitle: String? {
    guard let title = name?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty
    else { return nil }
    return title
  }

  func windowJSON(
    app: NativeApp, birth: String?, displays: [ActiveDisplay],
    frontmostPid: pid_t? = NSWorkspace.shared.frontmostApplication?.processIdentifier
  ) -> Object {
    let placement = displayPlacement(for: frame, displays: displays)
    return windowRecordJSON(
      app: app, birth: birth, id: id, cg: self, title: windowTitle, frame: frame,
      displayId: placement.displayId, isOnDisplay: placement.isOnDisplay,
      frontmostPid: frontmostPid, ax: nil)
  }

  private static func parse(_ item: Object, z: Int?) -> Self? {
    guard let pid = item[kCGWindowOwnerPID as String] as? pid_t,
      let id = item[kCGWindowNumber as String] as? CGWindowID,
      let raw = item[kCGWindowBounds as String] as? [String: CGFloat],
      let frame = CGRect(dictionaryRepresentation: raw as CFDictionary),
      let layer = item[kCGWindowLayer as String] as? Int
    else { return nil }
    return Self(
      id: id, pid: pid, frame: frame, layer: layer, zOrder: z,
      onScreen: item[kCGWindowIsOnscreen as String] as? Bool ?? false,
      name: item[kCGWindowName as String] as? String,
      alpha: item[kCGWindowAlpha as String] as? Double ?? 1.0,
      sharingState: item[kCGWindowSharingState as String] as? Int,
      storeType: item[kCGWindowStoreType as String] as? Int)
  }
}

struct ActiveDisplay {
  let id: CGDirectDisplayID
  let bounds: CGRect
}

func activeDisplayBounds() -> [ActiveDisplay] {
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
  guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
  return ids.prefix(Int(count)).map { ActiveDisplay(id: $0, bounds: CGDisplayBounds($0)) }
}

func displayPlacement(
  for frame: CGRect?, displays: [ActiveDisplay]
) -> (displayId: CGDirectDisplayID?, isOnDisplay: Bool) {
  guard let frame, frame.isMeasurable else { return (nil, false) }
  var bestId: CGDirectDisplayID?
  var bestArea: CGFloat = 0
  for display in displays {
    let intersection = frame.intersection(display.bounds)
    if !intersection.isNull && intersection.width > 0 && intersection.height > 0 {
      let area = intersection.width * intersection.height
      if area > bestArea {
        bestArea = area
        bestId = display.id
      }
    }
  }
  return (bestId, bestId != nil)
}

enum WindowVisibility: String {
  case onScreen = "on_screen"
  case minimized = "minimized"
  case appHidden = "app_hidden"
  case offSpace = "off_space"
  case offDisplay = "off_display"
  case invisible = "invisible"
  case unknown = "unknown"
}

func classifyWindowVisibility(
  minimized: Bool, isAppHidden: Bool, cg: CGEntry?, frame: CGRect?, isOnDisplay: Bool
) -> WindowVisibility {
  if minimized { return .minimized }
  if isAppHidden { return .appHidden }
  guard let cg else { return .unknown }
  if cg.alpha <= 0 { return .invisible }
  if cg.onScreen && isOnDisplay { return .onScreen }
  if cg.onScreen && !isOnDisplay { return .offDisplay }
  if !cg.onScreen && cg.layer == 0 && (frame ?? cg.frame).isMeasurable { return .offSpace }
  return .unknown
}

func windowCaptureBlockReason(
  visibility: WindowVisibility, cg: CGEntry?, frame: CGRect?, isOnDisplay: Bool
) -> String? {
  let measurable = frame?.isMeasurable ?? false
  let sharingNone = cg?.sharingState == 0
  if visibility == .onScreen && measurable && !sharingNone { return nil }
  switch visibility {
  case .minimized: return "minimized"
  case .appHidden: return "app_hidden"
  case .offSpace: return "off_space"
  case .offDisplay: return "off_display"
  case .invisible: return "invisible"
  case .onScreen:
    return measurable ? "sharing_none" : "empty_frame"
  case .unknown:
    if cg == nil { return "no_cg_window" }
    if !measurable { return "empty_frame" }
    return sharingNone ? "sharing_none" : nil
  }
}

struct NativeWindow: Sendable {
  let app: NativeApp, birth: String
  @AXReference var el: AXUIElement
  let id: CGWindowID?, cg: CGEntry?
  let role: String?, title: String?, document: String?, frame: CGRect?
  let minimized: Bool, focused: Bool, main: Bool
  let parentWindowId: CGWindowID?
  @OptionalAXReference var parentEl: AXUIElement?
  var subrole: String? = nil
  var fullScreen: Bool? = nil
  var displayId: UInt32? = nil
  var isOnDisplay: Bool = false
  var pid: pid_t { app.processIdentifier }
  var isAppHidden: Bool { app.running?.isHidden ?? false }
  var visibility: WindowVisibility {
    classifyWindowVisibility(
      minimized: minimized, isAppHidden: isAppHidden, cg: cg, frame: frame, isOnDisplay: isOnDisplay
    )
  }
  var isLikelyOffSpace: Bool { visibility == .offSpace }
  var candidate: Object {
    json.filter {
      ["windowId", "pid", "title", "document", "isFocused", "isMain", "isMinimized"].contains(
        $0.key)
    }
  }
  var json: Object {
    windowRecordJSON(
      app: app, birth: birth, id: id, cg: cg, title: title, frame: frame,
      displayId: displayId, isOnDisplay: isOnDisplay,
      frontmostPid: NSWorkspace.shared.frontmostApplication?.processIdentifier, ax: self)
  }
}

private func windowRecordJSON(
  app: NativeApp, birth: String?, id: CGWindowID?, cg: CGEntry?, title: String?, frame: CGRect?,
  displayId: CGDirectDisplayID?, isOnDisplay: Bool, frontmostPid: pid_t?, ax: NativeWindow?
) -> Object {
  let hidden = app.running?.isHidden ?? false
  let minimized = ax?.minimized ?? false
  let visibility = classifyWindowVisibility(
    minimized: minimized, isAppHidden: hidden, cg: cg, frame: frame, isOnDisplay: isOnDisplay)
  let reason = windowCaptureBlockReason(
    visibility: visibility, cg: cg, frame: frame, isOnDisplay: isOnDisplay)
  var out: Object = [
    "windowId": nullable(id), "pid": app.processIdentifier, "title": nullable(title),
    "document": nullable(ax?.document), "isFocused": ax?.focused ?? false,
    "isMain": ax?.main ?? false, "isMinimized": minimized,
    "processBirthToken": nullable(birth), "appName": nullable(app.localizedName),
    "bundleId": nullable(app.bundleIdentifier),
    "role": ax == nil ? kAXWindowRole : nullable(ax?.role), "subrole": nullable(ax?.subrole),
    "frame": nullable(frame?.json), "isOnScreen": nullable(cg?.onScreen),
    "zOrder": nullable(cg?.zOrder), "layer": nullable(cg?.layer),
    "isFrontmostApp": app.processIdentifier == frontmostPid,
    "parentWindowId": nullable(ax?.parentWindowId), "isAppHidden": hidden,
    "isOnDisplay": isOnDisplay, "visibility": visibility.rawValue,
    "isLikelyOffSpace": visibility == .offSpace,
    "isLikelyCapturable": visibility == .onScreen && reason == nil, "axAccessible": ax != nil,
  ]
  if let fullScreen = ax?.fullScreen { out["isFullScreen"] = fullScreen }
  if let alpha = cg?.alpha { out["alpha"] = alpha }
  if let displayId { out["displayId"] = displayId }
  if let reason { out["captureBlockReason"] = reason }
  return out
}

func sameWindow(_ live: NativeWindow, _ pinned: NativeWindow) -> Bool {
  live.pid == pinned.pid && live.id == pinned.id && live.birth == pinned.birth
    && CFEqual(live.el, pinned.el)
}

// AppKit can drop an inactive tab from AXWindows while its original AXWindow
// remains usable. Never retain document contents, titles, frames or child refs.
struct WindowHandles {
  enum Lookup: Equatable {
    case listing, title
    case parent(CGWindowID)

    static func target(id: CGWindowID?, hasTitle: Bool, includeChildren: Bool) -> Self? {
      // A child inventory cannot use the single-window fast path, but its
      // parent is still pinned even after an initial title lookup.
      if let id { return includeChildren ? .parent(id) : nil }
      return hasTitle ? .title : nil
    }
  }

  let pid: pid_t, birth: String
  private(set) var refs = [CGWindowID: AXReference]()
  var elements: [CGWindowID: AXUIElement] { refs.mapValues(\.wrappedValue) }

  init(pid: pid_t, birth: String) {
    self.pid = pid
    self.birth = birth
  }

  mutating func remember(_ window: NativeWindow) -> Bool {
    guard window.pid == pid, window.role == kAXWindowRole,
      window.parentEl == nil, let id = window.id, window.cg?.pid == pid, window.cg?.id == id
    else { return false }
    return remember(window.el, id: id, birth: window.birth)
  }

  mutating func remember(_ el: AXUIElement, id: CGWindowID, birth: String) -> Bool {
    guard self.birth == birth, refs[id]?.wrappedValue != el else { return false }
    // A window can acquire a new WindowServer ID when moving between tab groups.
    forget(el)
    refs[id] = AXReference(wrappedValue: el)
    return true
  }

  mutating func forget(_ element: AXUIElement) {
    if let id = refs.first(where: { $0.value.wrappedValue == element })?.key { refs[id] = nil }
  }

  func missing(
    from current: [NativeWindow], entries: [CGEntry], birth: String, lookup: Lookup? = nil,
    identify: (AXUIElement) throws -> (pid_t?, CGWindowID?, String?)
  ) rethrows -> [(AXUIElement, CGEntry)] {
    guard self.birth == birth else { return [] }
    let seen = Set(current.compactMap(\.id))
    let active = Set(current.map(\.el))
    return try entries.compactMap { entry in
      if case .parent(let id) = lookup, entry.id != id { return nil }
      guard entry.pid == pid, !seen.contains(entry.id), let el = refs[entry.id]?.wrappedValue,
        !active.contains(el)
      else { return nil }
      do {
        let (owner, id, role) = try identify(el)
        guard owner == pid, id == entry.id, role == kAXWindowRole else { return nil }
        return (el, entry)
      } catch let error as RPCError where lookup == .listing && error.isTransientAXReadFailure {
        // An optional off-Space candidate must not discard the app's visible AX windows.
        return nil
      }
    }
  }
}

final class RetainedWindows: Sendable {
  static let shared = RetainedWindows()
  private struct Entry: Sendable {
    let process: Process
    var handles: WindowHandles
    var creations: CreationWatch?
  }
  private let processes = OSAllocatedUnfairLock(initialState: [pid_t: Entry]())

  private struct Registration: ~Copyable {
    let observer: AXObserver
    deinit { CFRunLoopSourceInvalidate(AXObserverGetRunLoopSource(observer)) }
  }

  // Creation observation must already be live when targeted discovery takes
  // its first inventory. A process may already have close watches from a list,
  // so give the app subscription an independent, synchronously installed source.
  private enum CreationWatch: Sendable {
    case installing(ObjectIdentifier, DispatchGroup)
    case active(CreationSource)

    var id: ObjectIdentifier {
      switch self {
      case .installing(let id, _): return id
      case .active(let source): return source.id
      }
    }

    func wait() {
      if case .installing(_, let ready) = self { ready.wait() }
    }
  }

  private actor CreationSource {
    nonisolated let id: ObjectIdentifier
    private let registration: Registration

    init?(pid: pid_t, app: AXReference, publish: (ObjectIdentifier) -> Bool) {
      var raw: AXObserver?
      guard
        AXObserverCreate(
          pid,
          { observer, element, _, _ in
            RetainedWindows.shared.created(
              ObjectIdentifier(observer), AXReference(wrappedValue: element))
          }, &raw) == .success, let raw
      else { return nil }
      let status = AXObserverAddNotification(
        raw, app.wrappedValue, kAXWindowCreatedNotification as CFString, nil)
      guard status == .success || status == .notificationAlreadyRegistered else { return nil }
      id = ObjectIdentifier(raw)
      registration = Registration(observer: raw)
      guard publish(id) else { return nil }
      let source = AXObserverGetRunLoopSource(raw)
      let loop = CFRunLoopGetMain()
      CFRunLoopAddSource(loop, source, .commonModes)
      guard CFRunLoopContainsSource(loop, source, .defaultMode) else { return nil }
    }
  }

  // Close registrations are serialized off the main thread. Only the immutable
  // observer identity is shared with the registry and the run-loop callback.
  private actor Process {
    nonisolated let executor = DispatchSerialQueue(label: "macuse.window-watch", qos: .utility)
    nonisolated var unownedExecutor: UnownedSerialExecutor { executor.asUnownedSerialExecutor() }
    nonisolated let id: ObjectIdentifier
    private struct Exit: ~Copyable {
      let source: DispatchSourceProcess
      deinit { source.cancel() }
    }
    private let exitWatch: Exit
    private let registration: Registration

    init?(pid: pid_t) {
      var raw: AXObserver?
      guard
        AXObserverCreate(
          pid,
          { observer, element, _, _ in
            RetainedWindows.shared.destroyed(
              ObjectIdentifier(observer), AXReference(wrappedValue: element))
          }, &raw) == .success, let raw
      else { return nil }
      id = ObjectIdentifier(raw)
      let exit = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit)
      registration = Registration(observer: raw)
      exitWatch = Exit(source: exit)
      exit.setEventHandler { [weak self] in
        if let self { RetainedWindows.shared.remove(pid, self) }
      }
      exit.activate()
      CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(raw), .commonModes)
    }

    func watchClose(_ ref: AXReference) -> Bool {
      let status = AXObserverAddNotification(
        registration.observer, ref.wrappedValue, kAXUIElementDestroyedNotification as CFString, nil)
      return status == .success || status == .notificationAlreadyRegistered
    }
  }

  func invalidate() {
    let old = processes.withLock { entries in
      defer { entries.removeAll() }
      return entries
    }
    withExtendedLifetime(old) {}
  }

  private func remove(_ pid: pid_t, _ process: Process) {
    let old = processes.withLock { entries -> Entry? in
      guard entries[pid]?.process === process else { return nil }
      return entries.removeValue(forKey: pid)
    }
    withExtendedLifetime(old) {}
  }

  private func process(_ pid: pid_t, birth: String) -> Process? {
    let existing = processes.withLock { $0[pid] }
    if let existing, existing.handles.birth == birth { return existing.process }
    guard (try? processBirthToken(pid: pid)) == birth, let candidate = Process(pid: pid),
      (try? processBirthToken(pid: pid)) == birth
    else { return nil }
    return withExtendedLifetime(existing) {
      processes.withLock { entries in
        if let current = entries[pid], current.handles.birth == birth { return current.process }
        guard entries[pid]?.process.id == existing?.process.id else { return nil }
        entries[pid] = Entry(process: candidate, handles: WindowHandles(pid: pid, birth: birth))
        return candidate
      }
    }
  }

  func watchCreations(_ app: AXUIElement, pid: pid_t, birth: String) {
    if let current = processes.withLock({ $0[pid] }), current.handles.birth == birth,
      let watch = current.creations
    {
      watch.wait()
      return
    }
    guard let process = process(pid, birth: birth) else { return }
    let ready = DispatchGroup()
    ready.enter()
    defer { ready.leave() }
    // Publish the callback identity before enabling delivery. Concurrent
    // discoveries join the winning registration outside the registry lock.
    let source = CreationSource(pid: pid, app: AXReference(wrappedValue: app)) { id in
      let installed = processes.withLock { entries -> CreationWatch? in
        guard entries[pid]?.process === process else { return nil }
        if let existing = entries[pid]?.creations { return existing }
        let watch = CreationWatch.installing(id, ready)
        entries[pid]?.creations = watch
        return watch
      }
      if installed?.id == id { return true }
      installed?.wait()
      return false
    }
    processes.withLock { entries in
      if case .installing(_, let group) = entries[pid]?.creations, group === ready {
        entries[pid]?.creations = source.map(CreationWatch.active)
      }
    }
  }

  private func created(_ id: ObjectIdentifier, _ ref: AXReference) {
    // Keep the sender alive through the asynchronous lookup. An observer address
    // alone can be reused when an application exits and opens again.
    guard
      let sender = processes.withLock({ entries in
        entries.values.first { $0.creations?.id == id }?.process
      })
    else { return }
    Task { await AXWorker.run { self.rememberCreation(sender, ref) } }
  }

  private func rememberCreation(_ sender: Process, _ ref: AXReference) {
    let el = ref.wrappedValue
    guard let pid = axPid(el), ax(el, kAXRoleAttribute) as? String == kAXWindowRole,
      let window = axWindowId(for: el), let birth = try? processBirthToken(pid: pid)
    else { return }
    let added = processes.withLock { entries in
      entries[pid]?.process === sender
        && entries[pid]?.handles.remember(ref.wrappedValue, id: window, birth: birth) == true
    }
    if added { watchClose(sender, ref) }
  }

  private func destroyed(_ id: ObjectIdentifier, _ ref: AXReference) {
    let old = processes.withLock { entries -> Entry? in
      guard let pid = entries.first(where: { $0.value.process.id == id })?.key else { return nil }
      entries[pid]?.handles.forget(ref.wrappedValue)
      guard entries[pid]?.handles.refs.isEmpty == true, entries[pid]?.creations == nil
      else { return nil }
      return entries.removeValue(forKey: pid)
    }
    withExtendedLifetime(old) {}
  }

  func remember(_ window: NativeWindow) {
    guard window.role == kAXWindowRole, window.parentEl == nil, window.cg != nil,
      let process = process(window.pid, birth: window.birth),
      processes.withLock({ entries in
        entries[window.pid]?.process === process
          && entries[window.pid]?.handles.remember(window) == true
      })
    else { return }
    watchClose(process, AXReference(wrappedValue: window.el))
  }

  private func watchClose(_ process: Process, _ ref: AXReference) {
    Task {
      if await !process.watchClose(ref) {
        destroyed(process.id, ref)
      }
    }
  }

  func handles(_ pid: pid_t) -> WindowHandles? {
    processes.withLock { $0[pid]?.handles }
  }

  func identify(_ el: AXUIElement, in handles: WindowHandles) throws -> (
    pid_t?, CGWindowID?, String?
  ) {
    do {
      let role = try readAX(el, kAXRoleAttribute) as? String
      let lookup = axWindowLookup(el)
      if lookup.status == .cannotComplete {
        throw RPCError(.actionFailed, "Could not read AX window ID.", axError: .cannotComplete)
      }
      return (axPid(el), lookup.id, role)
    } catch let error as RPCError where error.axError == .invalidUIElement {
      let ref = AXReference(wrappedValue: el)
      processes.withLock { entries in
        if entries[handles.pid]?.handles.birth == handles.birth {
          entries[handles.pid]?.handles.forget(ref.wrappedValue)
        }
      }
      return (nil, nil, nil)
    }
  }
}

/// An image target never grants an AX action or reference. A WindowServer-only
/// target takes its geometry from the current lookup, not a prior observation.
struct CaptureWindow {
  let id: CGWindowID, pid: pid_t, birth: String, frame: CGRect
  let cg: CGEntry?, displayId: CGDirectDisplayID?
  @OptionalAXReference var element: AXUIElement?

  init(_ w: NativeWindow) throws {
    guard !w.minimized else {
      throw RPCError(.captureUnavailable, "Cannot capture a minimized window.")
    }
    guard let id = w.id, let frame = w.frame, frame.isMeasurable else {
      throw RPCError(.captureUnavailable, "Window has no measurable frame or ID.")
    }
    self.id = id
    pid = w.pid
    birth = w.birth
    self.frame = frame
    cg = w.cg
    displayId = w.visibility == .onScreen ? w.displayId : nil
    _element = OptionalAXReference(wrappedValue: w.el)
  }

  init(_ entry: CGEntry, birth: String, displayId: CGDirectDisplayID) {
    id = entry.id
    pid = entry.pid
    self.birth = birth
    frame = entry.frame
    cg = entry
    self.displayId = displayId
    _element = OptionalAXReference(wrappedValue: nil)
  }
}

func topLeftDisplayRect(_ rect: CGRect, primaryHeight: CGFloat) -> CGRect {
  CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
}

struct DisplayArea {
  let display: ActiveDisplay, visibleFrame: CGRect, scaleFactor: CGFloat, isMain: Bool
}

func displayAreas() -> [DisplayArea] {
  let screens = NSScreen.screens
  let mainID = CGMainDisplayID()
  let screenNumber = NSDeviceDescriptionKey("NSScreenNumber")
  let primaryHeight =
    screens.first { ($0.deviceDescription[screenNumber] as? CGDirectDisplayID) == mainID }?
    .frame.height ?? CGDisplayBounds(mainID).height
  return screens.compactMap { screen in
    guard let id = screen.deviceDescription[screenNumber] as? CGDirectDisplayID else { return nil }
    return DisplayArea(
      display: ActiveDisplay(id: id, bounds: CGDisplayBounds(id)),
      visibleFrame: topLeftDisplayRect(screen.visibleFrame, primaryHeight: primaryHeight),
      scaleFactor: screen.backingScaleFactor, isMain: id == mainID)
  }
}

func listDisplays() -> [Object] {
  displayAreas().map { area in
    [
      "displayId": area.display.id, "frame": area.display.bounds.json,
      "visibleFrame": area.visibleFrame.json, "scaleFactor": area.scaleFactor,
      "isMain": area.isMain,
    ]
  }
}
