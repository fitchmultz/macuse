import AppKit
import ApplicationServices
import Darwin
import os

func processExists(_ pid: pid_t) -> Bool {
  pid > 0 && (kill(pid, 0) == 0 || errno == EPERM)
}

func processBirthToken(pid: pid_t) throws -> String {
  var info = proc_bsdinfo()
  let size = Int32(MemoryLayout.size(ofValue: info))
  guard pid > 0, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
    info.pbi_pid == UInt32(pid), info.pbi_start_tvsec != 0
  else {
    throw RPCError(.targetChanged, "Cannot verify the birth identity of process \(pid).")
  }
  return "\(info.pbi_start_tvsec):\(info.pbi_start_tvusec)"
}

func axResult(_ element: AXUIElement, _ key: String) -> (AXError, CFTypeRef?) {
  var result: CFTypeRef?
  let rc = AXUIElementCopyAttributeValue(element, key as CFString, &result)
  return (rc, result)
}
func ax(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
  let (rc, value) = axResult(element, key)
  return rc == .success ? value : nil
}
func readAX(_ element: AXUIElement, _ key: String) throws -> CFTypeRef? {
  let (rc, value) = axResult(element, key)
  if rc == .attributeUnsupported || rc == .noValue { return nil }
  guard rc == .success else {
    throw RPCError(
      rc == .apiDisabled ? .permissionDenied : .actionFailed,
      "Reading \(key) returned AX error \(rc.rawValue).",
      axError: rc)
  }
  return value
}
protocol AXObject: AnyObject {
  static var axTypeID: CFTypeID { get }
}

extension AXUIElement: AXObject {
  static var axTypeID: CFTypeID { AXUIElementGetTypeID() }
}

extension AXValue: AXObject {
  static var axTypeID: CFTypeID { AXValueGetTypeID() }
}

// The Swift runtime accepts arbitrary CF objects in a conditional cast to an AX type.
// Check the type ID before asking Swift for the corresponding reference.
func checkedCF<T: AXObject>(_ raw: CFTypeRef?, as type: T.Type) -> T? {
  guard let raw, CFGetTypeID(raw) == type.axTypeID else { return nil }
  return raw as? T
}

func checkedAXElements(_ raw: CFTypeRef?) -> [AXUIElement]? {
  guard let raw, CFGetTypeID(raw) == CFArrayGetTypeID(), let values = raw as? [CFTypeRef] else {
    return nil
  }
  var elements = [AXUIElement]()
  elements.reserveCapacity(values.count)
  for value in values {
    guard let element = checkedCF(value, as: AXUIElement.self) else { return nil }
    elements.append(element)
  }
  return elements
}

private func readAXElements(_ el: AXUIElement, _ key: String) throws -> [AXUIElement] {
  guard let value = try readAX(el, key) else { return [] }
  guard let children = checkedAXElements(value) else {
    throw RPCError(.actionFailed, "\(key) did not contain elements.")
  }
  return children
}
func childrenAX(_ el: AXUIElement) throws -> [AXUIElement] {
  try readAXElements(el, kAXChildrenAttribute)
}
func axElement(_ element: AXUIElement, _ key: String) -> AXUIElement? {
  checkedCF(ax(element, key), as: AXUIElement.self)
}
func axFrame(_ element: AXUIElement) -> CGRect? {
  axFrame(check: {}) { ax(element, $0) }
}
func axFrame(check: () throws -> Void, read: (String) -> CFTypeRef?) rethrows -> CGRect? {
  try check()
  guard let p = checkedCF(read(kAXPositionAttribute), as: AXValue.self) else { return nil }
  try check()
  guard let s = checkedCF(read(kAXSizeAttribute), as: AXValue.self) else { return nil }
  var pos = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p, .cgPoint, &pos), AXValueGetValue(s, .cgSize, &size),
    pos.x.isFinite, pos.y.isFinite, size.width.isFinite, size.height.isFinite
  else { return nil }
  return CGRect(origin: pos, size: size)
}
private typealias WindowLookup =
  @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let windowLookup = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
  .map { unsafeBitCast($0, to: WindowLookup.self) }
func axWindowId(for el: AXUIElement) -> CGWindowID? {
  axWindowLookup(el).id
}
private func axWindowLookup(_ el: AXUIElement) -> (status: AXError?, id: CGWindowID?) {
  var id: CGWindowID = 0
  let status = windowLookup?(el, &id)
  return (status, status == .success && id != 0 ? id : nil)
}
func appAX(_ pid: pid_t) -> AXUIElement {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 2)
  return app
}
enum PermissionPrompt {
  case check, firstUse, explicit

  // Concurrent RPCs can come from interactive and non-interactive clients of the same daemon.
  @TaskLocal static var request: PermissionPrompt?

  static func override(_ p: Object) -> Self? {
    (p["promptOnFirstUse"] as? Bool).map { $0 ? .firstUse : .check }
  }

  static var onUse: Self {
    if let request { return request }
    guard CommandLine.arguments.contains("--prompt-on-first-use"),
      let session = CGSessionCopyCurrentDictionary() as? [String: Any],
      session[kCGSessionOnConsoleKey as String] as? Bool == true,
      session[kCGSessionLoginDoneKey as String] as? Bool == true
    else { return .check }
    return .firstUse
  }

  // Unlike Screen Recording and Automation, AX can warn again after dismissal.
  // The installer swaps this directory on rebuild, so even an ad-hoc identity
  // gets a fresh first use. XATTR_CREATE claims it atomically across CLI calls.
  func accessibility(
    trusted: () -> Bool = AXIsProcessTrusted,
    bundle: URL = Bundle.main.bundleURL,
    request: () -> Bool = {
      AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
    }
  ) -> Bool {
    if trusted() { return true }
    if self == .check { return false }
    let first = setxattr(
      bundle.path, "com.fitchmultz.macuse.accessibility-requested", nil, 0, 0,
      XATTR_CREATE | XATTR_NOFOLLOW) == 0
    return (first || self == .explicit) && request()
  }

  func screenCapture(
    granted: () -> Bool = CGPreflightScreenCaptureAccess,
    request: () -> Bool = CGRequestScreenCaptureAccess
  ) -> Bool {
    granted() || (self != .check && request())
  }
}

struct PermissionRequests {
  let accessibility, screenCapture, automation: PermissionPrompt

  init(_ p: Object, onUse: PermissionPrompt? = .onUse) throws {
    let ax = try p.flag("promptAccessibility")
    let screen = try p.flag("promptScreenCapture")
    let browser = try p.flag("promptAutomation")
    // An explicit request must not also prompt for unrelated default list fields.
    let implicit: PermissionPrompt = ax || screen || browser ? .check
      : onUse.map { PermissionPrompt.override(p) ?? $0 } ?? .check
    accessibility = ax ? .explicit : p["promptAccessibility"] == nil ? implicit : .check
    screenCapture = screen ? .explicit : .check
    automation = browser ? .explicit : p["promptAutomation"] == nil ? implicit : .check
  }

  var report: Object {
    ["accessibility": accessibility.accessibility(), "screenCapture": screenCapture.screenCapture()]
  }
}

func requireAX(_ prompt: PermissionPrompt = .onUse) throws {
  guard prompt.accessibility() else {
    throw RPCError(.permissionDenied, "Enable Macuse Helper in System Settings > Privacy & Security > Accessibility.")
  }
}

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

  fileprivate var windowTitle: String? {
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
struct NativeApp {
  let processIdentifier: pid_t, running: NSRunningApplication?
  init(_ running: NSRunningApplication) {
    self.processIdentifier = running.processIdentifier
    self.running = running
  }
  init(pid: pid_t) {
    self.processIdentifier = pid
    self.running = NSRunningApplication(processIdentifier: pid)
  }
  var bundleURL: URL? { running?.bundleURL }
  var bundleIdentifier: String? { running?.bundleIdentifier }
  var localizedName: String? {
    if let name = running?.localizedName { return name }
    var bytes = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    let length = Int(proc_name(processIdentifier, &bytes, UInt32(bytes.count)))
    guard length > 0, length <= bytes.count else { return nil }
    return String(bytes: bytes.prefix(length).prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), encoding: .utf8)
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
      minimized: minimized, isAppHidden: isAppHidden, cg: cg, frame: frame, isOnDisplay: isOnDisplay)
  }
  var isLikelyOffSpace: Bool { visibility == .offSpace }
  var candidate: Object {
    json.filter {
      ["windowId", "pid", "title", "document", "isFocused", "isMain", "isMinimized"].contains($0.key)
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
    case listing, title, parent(CGWindowID)

    static func target(id: CGWindowID?, hasTitle: Bool, includeChildren: Bool) -> Self? {
      // A child inventory cannot use the single-window fast path, but its
      // parent is still pinned even after an initial title lookup.
      if let id { return includeChildren ? .parent(id) : nil }
      return hasTitle ? .title : nil
    }
  }

  let pid: pid_t, birth: String
  fileprivate private(set) var refs = [CGWindowID: AXReference]()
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
    let seen = Set(current.compactMap(\.id)), active = Set(current.map(\.el))
    return try entries.compactMap { entry in
      if case .parent(let id) = lookup, entry.id != id { return nil }
      guard entry.pid == pid, !seen.contains(entry.id), let el = refs[entry.id]?.wrappedValue, !active.contains(el)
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
      guard AXObserverCreate(pid, { observer, element, _, _ in
        RetainedWindows.shared.created(ObjectIdentifier(observer), AXReference(wrappedValue: element))
      }, &raw) == .success, let raw else { return nil }
      let status = AXObserverAddNotification(raw, app.wrappedValue, kAXWindowCreatedNotification as CFString, nil)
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
      guard AXObserverCreate(pid, { observer, element, _, _ in
        RetainedWindows.shared.destroyed(ObjectIdentifier(observer), AXReference(wrappedValue: element))
      }, &raw) == .success, let raw else { return nil }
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
      (try? processBirthToken(pid: pid)) == birth else { return nil }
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
      let watch = current.creations {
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
    guard let sender = processes.withLock({ entries in
      entries.values.first { $0.creations?.id == id }?.process
    }) else { return }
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
      let process = process(window.pid, birth: window.birth), processes.withLock({ entries in
        entries[window.pid]?.process === process && entries[window.pid]?.handles.remember(window) == true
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

  func identify(_ el: AXUIElement, in handles: WindowHandles) throws -> (pid_t?, CGWindowID?, String?) {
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

struct SurfaceOwner {
  let pid: pid_t, birth: String, bundleId: String?, appName: String?
  @AXReference var root: AXUIElement
}
func extrasItems(under root: AXUIElement, check: () throws -> Void = Task.checkCancellation)
  throws -> [AXUIElement]
{
  var items = [AXUIElement]()
  var seen: Set<AXUIElement> = [root]
  func collect(_ parent: AXUIElement) throws {
    try check()
    for child in try childrenAX(parent) where seen.insert(child).inserted {
      try check()
      switch try readAX(child, kAXRoleAttribute) as? String {
      case kAXMenuBarItemRole: items.append(child)
      case kAXGroupRole: try collect(child)
      default: break
      }
    }
  }
  try collect(root)
  return items
}

func isKnownAXInaccessibleSystemDaemon(bundleIdentifier: String?) -> Bool {
  guard let bundleIdentifier else { return false }
  return [
    "com.apple.RemoteDesktopAgent",
    "com.apple.universalcontrol",
  ].contains(bundleIdentifier)
}

func shouldIgnoreUnfilteredSurfaceFailure(
  bundleIdentifier: String?, activationPolicy: NSApplication.ActivationPolicy?,
  hasMeasurableCGWindow: Bool, axError: AXError?
) -> Bool {
  activationPolicy == .accessory && !hasMeasurableCGWindow && axError == .cannotComplete
    && isKnownAXInaccessibleSystemDaemon(bundleIdentifier: bundleIdentifier)
}

typealias WindowTitleMatch = @Sendable (String?) -> Bool

// A title selects an initial window. Once pinned, edits and navigation may change it.
func windowTitleSelector(_ target: Object) throws -> WindowTitleMatch? {
  guard target["windowId"] == nil, target["windowTitle"] != nil else { return nil }
  let title = try target.string("windowTitle")
  guard !title.isEmpty else { throw RPCError(.invalidArgument, "windowTitle must not be empty.") }
  let mode = try TextMatchMode(target["windowTitleMatchMode"] ?? "exact")
  return { matchesText([$0], query: title, mode: mode, caseSensitive: true) }
}

struct ListQuery {
  private let query: String, mode: TextMatchMode

  init?(_ p: Object) throws {
    guard p["query"] != nil else {
      if p["matchMode"] != nil { throw RPCError(.invalidArgument, "matchMode requires query.") }
      return nil
    }
    query = try p.string("query")
    guard !query.isEmpty else { throw RPCError(.invalidArgument, "query must not be empty.") }
    mode = try TextMatchMode(p["matchMode"])
  }

  private func matches(_ record: Object, _ fields: String...) -> Bool {
    matchesText(fields.map { record[$0] as? String }, query: query, mode: mode)
  }

  // Filter the completed inventory, never the apps used for AX discovery or permission checks.
  func apply(to result: inout Object) {
    if let apps = result["apps"] as? [Object] {
      result["apps"] = apps.filter { matches($0, "name", "bundleId") }
    }
    if let windows = result["windows"] as? [Object] {
      result["windows"] = windows.compactMap(matchingWindow)
    }
  }

  private func matchingWindow(_ window: Object) -> Object? {
    if matches(window, "appName", "bundleId", "title", "document") { return window }
    guard var browser = window["browser"] as? Object, let tabs = browser["tabs"] as? [Object]
    else { return nil }
    // AX can expose the active URL through the web area but not on the tab itself.
    let activeMatch = matches(browser, "url")
    let matching = tabs.filter {
      matches($0, "title", "url") || (activeMatch && $0["selected"] as? Bool == true)
    }
    guard activeMatch || !matching.isEmpty else { return nil }
    browser["tabs"] = matching
    var record = window
    record["browser"] = browser
    return record
  }
}

private let surfaceRoles: Set<String> = [kAXWindowRole, kAXSheetRole, kAXPopoverRole]

struct WindowDiscoveryTimeout: LocalizedError {
  var partial: [NativeWindow] = []
  var errorDescription: String? { "Window discovery timed out." }
}

struct WindowDiscoveryDeadlineExceeded: Error {}

// Popovers can hang from controls deep in the view hierarchy. Scan only while
// WindowServer still has unaccounted-for windows, without a tree preview limit.
func scanNestedSurfaces(
  windows: [AXUIElement], statusItems: [AXUIElement], unmatched: Set<CGWindowID>,
  deadline: ContinuousClock.Instant?, check: () throws -> Void = Task.checkCancellation,
  role: (AXUIElement) throws -> String?, children: (AXUIElement) throws -> [AXUIElement],
  add: (AXUIElement, String, AXUIElement?) throws -> CGWindowID?
) throws -> Bool {
  let deadline = deadline ?? .now + .milliseconds(AXWalkDefaults.observeScanBudgetMs)
  var remaining = unmatched
  let skipRoles: Set<String> = ["AXWebArea", kAXMenuBarRole, kAXTableRole, kAXOutlineRole]
  var visited = Set<AXUIElement>()
  var queue: [(AXUIElement, AXUIElement?)] = []
  for window in windows where visited.insert(window).inserted { queue.append((window, window)) }
  for item in statusItems where visited.insert(item).inserted { queue.append((item, nil)) }
  let roots = queue.count
  var head = 0
  while head < queue.count && !remaining.isEmpty {
    try check()
    guard ContinuousClock.now < deadline else { return false }
    let (node, owner) = queue[head]
    head += 1
    let nodeRole = try role(node)
    if head > roots, let nodeRole {
      if surfaceRoles.contains(nodeRole), let id = try add(node, nodeRole, owner) {
        remaining.remove(id)
        if remaining.isEmpty { return true }
      }
      if skipRoles.contains(nodeRole) { continue }
    }
    let nextOwner = nodeRole == kAXWindowRole ? node : owner
    for child in try children(node) {
      try check()
      guard ContinuousClock.now < deadline else { return false }
      if visited.insert(child).inserted { queue.append((child, nextOwner)) }
    }
  }
  return true
}

/// Per-request inventory. AX work never runs while the inventory lock is held.
final class Discovery: Sendable {
  private let inventory: OSAllocatedUnfairLock<[CGEntry]?>
  private let applications: OSAllocatedUnfairLock<[NativeApp]?>
  private let activeDisplays: OSAllocatedUnfairLock<[ActiveDisplay]?>
  private let deadline: ContinuousClock.Instant?

  init(
    inventory: [CGEntry]? = nil, displays: [ActiveDisplay]? = nil, applications: [NativeApp]? = nil,
    deadline: ContinuousClock.Instant? = nil
  ) {
    self.inventory = OSAllocatedUnfairLock(initialState: inventory)
    self.activeDisplays = OSAllocatedUnfairLock(initialState: displays)
    self.applications = OSAllocatedUnfairLock(initialState: applications)
    self.deadline = deadline
  }

  private func cached<T: Sendable>(_ slot: OSAllocatedUnfairLock<T?>, load: () -> T) -> T {
    if let value = slot.withLock({ $0 }) { return value }
    let value = load()
    return slot.withLock { current in
      if let current { return current }
      current = value
      return value
    }
  }
  var displays: [ActiveDisplay] { cached(activeDisplays, load: activeDisplayBounds) }
  var cg: [CGEntry] { cached(inventory) { CGEntry.inventory() } }

  var apps: [NativeApp] {
    cached(applications) {
      let visible = Set(cg.lazy.filter { $0.onScreen && $0.frame.isMeasurable }.map(\.pid))
      return NSWorkspace.shared.runningApplications.filter {
        !$0.isTerminated && ($0.activationPolicy != .prohibited || visible.contains($0.processIdentifier))
      }.map(NativeApp.init)
    }
  }
  func appCandidate(_ app: NativeApp) -> Object {
    [
      "pid": app.processIdentifier, "name": nullable(app.localizedName),
      "bundleId": nullable(app.bundleIdentifier),
      "windowCount": cg.filter { $0.pid == app.processIdentifier && $0.layer == 0 }.count,
    ]
  }
  func appInfo(_ app: NativeApp) -> Object {
    appCandidate(app).merging([
      "path": nullable(app.bundleURL?.path),
      "processBirthToken": nullable(try? processBirthToken(pid: app.processIdentifier)),
      "isFrontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier
        == app.processIdentifier, "isHidden": nullable(app.running?.isHidden),
    ]) { a, _ in a }
  }
  func listApps(_ p: Object) throws -> [NativeApp] {
    var matches: [NativeApp]
    if p["pid"] != nil {
      let pid: pid_t = try p.integer("pid")
      guard processExists(pid) else {
        throw RPCError(.targetNotFound, "PID does not exist.")
      }
      matches = [NativeApp(pid: pid)]
    } else {
      matches = apps
    }
    if p["app"] != nil {
      let app = try p.string("app")
      guard !app.isEmpty else { throw RPCError(.invalidArgument, "Empty app selector.") }
      func identities(_ a: NativeApp) -> [String] {
        [a.bundleIdentifier, a.bundleURL?.path, a.localizedName].compactMap { $0 }
      }
      let exact = matches.filter { identities($0).contains(app) }
      matches =
        exact.isEmpty
        ? matches.filter {
          identities($0).contains { $0.caseInsensitiveCompare(app) == .orderedSame }
        } : exact
    }
    if p["pid"] != nil, matches.isEmpty {
      throw RPCError(.targetNotFound, "No matching running application.")
    }
    return matches
  }
  func resolveApp(_ p: Object) throws -> NativeApp {
    guard p["app"] != nil || p["pid"] != nil else {
      throw RPCError(.invalidArgument, "Specify app or pid.")
    }
    let matches = try listApps(p)
    guard !matches.isEmpty else {
      throw RPCError(.targetNotFound, "No matching running application.")
    }
    guard matches.count == 1 else {
      throw RPCError(
        .ambiguousTarget, "Multiple processes match. Specify pid.", matches.map(appCandidate))
    }
    return matches[0]
  }
  func windows(for targets: [NativeApp], includeOffSpace: Bool = false, targeted: Bool = false)
    -> [Result<[NativeWindow], Error>]
  {
    let cancelled = AXWorker.cancellationCheck
    @Sendable func inventory(_ app: NativeApp) -> Result<[NativeWindow], Error> {
      Result {
        try windows(app, retained: includeOffSpace ? .listing : nil, targeted: targeted) {
          if cancelled() { throw CancellationError() }
        }
      }
    }
    guard targets.count > 1 else { return targets.map(inventory) }
    let cgPids = Set(cg.map(\.pid))
    // A worker can finish in any order. Keep failures alongside their original PID.
    let results = OSAllocatedUnfairLock(initialState:
      Array<Result<[NativeWindow], Error>>(repeating: .success([]), count: targets.count))
    DispatchQueue.concurrentPerform(iterations: targets.count) { i in
      let app = targets[i]
      if !targeted, app.running?.activationPolicy != .regular && !cgPids.contains(app.processIdentifier) {
        return
      }
      let result = inventory(app)
      results.withLock { $0[i] = result }
    }
    return results.withLock { $0 }
  }

  func windows(
    _ app: NativeApp, pinned: CGEntry? = nil, retained: WindowHandles.Lookup? = nil, targeted: Bool = true,
    check checkCancellation: () throws -> Void = Task.checkCancellation
  ) throws
    -> [NativeWindow]
  {
    var results = [NativeWindow]()
    do {
      let complete = try scanWindows(
        app, pinned: pinned, retained: retained, targeted: targeted,
        checkCancellation: checkCancellation, results: &results)
      guard complete else { throw WindowDiscoveryTimeout(partial: results) }
      return results
    } catch is WindowDiscoveryDeadlineExceeded {
      throw WindowDiscoveryTimeout(partial: results)
    }
  }

  private func scanWindows(
    _ app: NativeApp, pinned: CGEntry?, retained: WindowHandles.Lookup?, targeted: Bool,
    checkCancellation: () throws -> Void, results: inout [NativeWindow]
  ) throws -> Bool {
    func check() throws {
      try checkCancellation()
      if let deadline, ContinuousClock.now >= deadline {
        throw WindowDiscoveryDeadlineExceeded()
      }
    }
    func checked<T>(_ read: @autoclosure () -> T) throws -> T {
      try check()
      return read()
    }
    try check()
    let pid = app.processIdentifier
    let a = appAX(pid)
    let birth = try processBirthToken(pid: pid)
    let cachedDisplays = self.displays
    func readOptionalList(_ el: AXUIElement, _ key: String) throws -> [AXUIElement] {
      try check()
      let (rc, raw) = axResult(el, key)
      if rc == .attributeUnsupported || rc == .noValue { return [] }
      guard rc == .success, let items = checkedAXElements(raw) else { return [] }
      return items
    }
    // Reuse direct roles, but reread lists: AX can publish a sheet or child
    // between the initial inventory and the scan for unmatched windows.
    var directRoles = [AXUIElement: String]()
    func directRole(_ el: AXUIElement) throws -> String? {
      if let cached = directRoles[el] { return cached }
      let role = try checked(ax(el, kAXRoleAttribute)) as? String
      directRoles[el] = role
      return role
    }
    let childSurfaceRoles: Set<String> = [kAXSheetRole, kAXPopoverRole]
    let extrasChildRoles: Set<String> = [kAXWindowRole, kAXPopoverRole]

    struct Candidate {
      let el: AXUIElement
      let role: String?
      let id: CGWindowID?
      var parentEl: AXUIElement?
    }
    var candidates = [Candidate]()
    var indices = [AXUIElement: Int]()
    var windowIdsByElement = [AXUIElement: CGWindowID?]()
    func lookup(_ el: AXUIElement) throws -> CGWindowID? {
      if let cached = windowIdsByElement[el] { return cached }
      let id = try checked(axWindowId(for: el))
      windowIdsByElement.updateValue(id, forKey: el)
      return id
    }
    func addCandidate(_ el: AXUIElement, role: String? = nil, parentEl: AXUIElement? = nil) throws {
      try check()
      let safeParent = parentEl.flatMap { CFEqual($0, el) ? nil : $0 }
      if let idx = indices[el] {
        if candidates[idx].parentEl == nil, let safeParent {
          candidates[idx].parentEl = safeParent
        }
        return
      }
      indices[el] = candidates.count
      candidates.append(
        Candidate(
          el: el, role: role ?? (ax(el, kAXRoleAttribute) as? String),
          id: try lookup(el), parentEl: safeParent))
    }

    try check()
    if targeted { RetainedWindows.shared.watchCreations(a, pid: pid, birth: birth) }
    try check()
    let appWindows = try readAXElements(a, kAXWindowsAttribute)
    if let pinned {
      for el in appWindows where try lookup(el) == pinned.id {
        try addCandidate(el)
        if let i = indices[el], candidates[i].role == kAXWindowRole {
          let focused = try checked(axElement(a, kAXFocusedWindowAttribute))
          let window = try makeWindow(candidates[i], pinned.id, pinned, nil, focused)
          RetainedWindows.shared.remember(window)
          results.append(window)
          return true
        }
      }
    }
    for el in appWindows { try addCandidate(el) }
    try check()
    for el in try childrenAX(a) where indices[el] == nil {
      if let role = try directRole(el), surfaceRoles.contains(role) {
        try addCandidate(el, role: role)
      }
    }

    let entries = cg.filter { $0.pid == pid }
    let allCGIds = Set(entries.filter { $0.frame.width > 0 && $0.frame.height > 0 }.map(\.id))

    let topWindows = candidates.filter { $0.role == kAXWindowRole }.map(\.el)
    for win in topWindows {
      for sheet in try readOptionalList(win, "AXSheets") {
        try addCandidate(sheet, parentEl: win)
      }
    }

    var knownIds = Set(candidates.compactMap(\.id))
    let hasPotentialExtraSurfaces = !allCGIds.subtracting(knownIds).isEmpty
    if hasPotentialExtraSurfaces {
      for win in topWindows {
        for child in try readOptionalList(win, kAXChildrenAttribute) {
          if let role = try directRole(child),
            childSurfaceRoles.contains(role)
          {
            try addCandidate(child, role: role, parentEl: win)
          }
        }
      }
    }

    var statusItems = [AXUIElement]()
    if hasPotentialExtraSurfaces,
      let extrasRoot = try checked(axElement(a, kAXExtrasMenuBarAttribute)),
      let items = try? extrasItems(under: extrasRoot, check: check)
    {
      statusItems = items
      for item in items {
        for child in try readOptionalList(item, kAXChildrenAttribute) {
          if let role = try directRole(child),
            extrasChildRoles.contains(role)
          {
            try addCandidate(child, role: role)
          }
        }
      }
    }

    knownIds = Set(candidates.compactMap(\.id))
    for item in statusItems where indices[item] == nil {
      if let id = try lookup(item) { knownIds.insert(id) }
    }
    var unmatchedCG = Set(
      entries.filter { $0.onScreen && $0.frame.width > 0 && $0.frame.height > 0 }.map(\.id)
    ).subtracting(knownIds)

    if let pinned { unmatchedCG.formIntersection([pinned.id]) }
    var complete = true
    if !unmatchedCG.isEmpty {
      complete = try scanNestedSurfaces(
        windows: topWindows, statusItems: statusItems, unmatched: unmatchedCG,
        deadline: deadline, check: checkCancellation,
        role: { node in
          try indices[node].flatMap { candidates[$0].role } ?? directRoles[node]
            ?? checked(ax(node, kAXRoleAttribute)) as? String
        },
        children: { node in
          var children = try readOptionalList(node, kAXChildrenAttribute)
          if let index = indices[node], candidates[index].role == kAXWindowRole {
            children += try readOptionalList(node, "AXSheets")
          }
          return children
        },
        add: { node, role, owner in
          try addCandidate(node, role: role, parentEl: owner)
          return try lookup(node)
        })
    }
    try check()

    let knownWindows = candidates.filter { $0.role == kAXWindowRole }.map(\.el)
    for idx in candidates.indices
    where candidates[idx].parentEl == nil && childSurfaceRoles.contains(candidates[idx].role ?? "")
    {
      var cursor = try checked(axElement(candidates[idx].el, kAXParentAttribute))
      var seenParents = Set<AXUIElement>()
      while let node = cursor, seenParents.insert(node).inserted {
        if let match = knownWindows.first(where: { CFEqual($0, node) }) {
          candidates[idx].parentEl = match
          break
        }
        cursor = try checked(axElement(node, kAXParentAttribute))
      }
    }

    let ids = candidates.map(\.id)
    let fallback = ids.allSatisfy { $0 == nil }
    func makeWindow(
      _ cand: Candidate, _ id: CGWindowID?, _ entry: CGEntry?, _ parentWindowId: CGWindowID?,
      _ focused: AXUIElement?, frame: CGRect? = nil
    ) throws -> NativeWindow {
      try check()
      var keys = [kAXSubroleAttribute, kAXTitleAttribute, kAXDocumentAttribute,
        kAXMinimizedAttribute, kAXMainAttribute, "AXFullScreen"]
      if frame == nil { keys += [kAXPositionAttribute, kAXSizeAttribute] }
      let values = AXBatch(cand.el, keys)
      if retained == .title, cand.role == kAXWindowRole {
        try values.checkSelectorMetadata(kAXTitleAttribute)
      }
      let resolvedFrame = frame ?? values.frame
      let placement = displayPlacement(for: resolvedFrame ?? entry?.frame, displays: cachedDisplays)
      return NativeWindow(
        app: app, birth: birth, el: cand.el, id: id, cg: entry, role: cand.role,
        title: values[kAXTitleAttribute] as? String,
        document: values[kAXDocumentAttribute] as? String, frame: resolvedFrame,
        minimized: values[kAXMinimizedAttribute] as? Bool ?? false,
        focused: focused.map { CFEqual($0, cand.el) } ?? false,
        main: values[kAXMainAttribute] as? Bool ?? false,
        parentWindowId: parentWindowId, parentEl: cand.parentEl,
        subrole: values[kAXSubroleAttribute] as? String,
        fullScreen: values["AXFullScreen"] as? Bool,
        displayId: placement.displayId,
        isOnDisplay: placement.isOnDisplay)
    }
    let frames = try candidates.map { candidate -> CGRect? in
      guard fallback else { return nil }
      try check()
      return AXBatch(candidate.el, [kAXPositionAttribute, kAXSizeAttribute]).frame
    }
    var resolvedIds = [CGWindowID?](repeating: nil, count: candidates.count)
    for index in candidates.indices {
      var id = ids[index]
      if fallback, candidates[index].role == kAXWindowRole, let frame = frames[index],
        frames.filter({ $0 == frame }).count == 1
      {
        let matching = entries.filter { $0.layer == 0 && $0.frame == frame }
        if matching.count == 1 { id = matching[0].id }
      }
      resolvedIds[index] = id
    }
    let windowIds = Set(
      candidates.indices.compactMap { i -> CGWindowID? in
        candidates[i].role == kAXWindowRole ? resolvedIds[i] : nil
      })

    let focused = try checked(axElement(a, kAXFocusedWindowAttribute))
    for (index, cand) in candidates.enumerated() {
      try check()
      let id = resolvedIds[index]
      if let pinned, id != pinned.id { continue }
      let parentWindowId = cand.parentEl.flatMap { indices[$0] }.flatMap { resolvedIds[$0] }
      if let role = cand.role, childSurfaceRoles.contains(role) {
        guard let id else { continue }
        if let parentWindowId, id == parentWindowId { continue }
        if windowIds.contains(id) { continue }
      }
      results.append(
        try makeWindow(cand, id, entries.first { $0.id == id }, parentWindowId, focused,
          frame: frames[index]))
    }
    // A frame-only match cannot establish the identity of overlapping tabs.
    if !fallback {
      for window in results {
        try check()
        RetainedWindows.shared.remember(window)
      }
    }
    if (retained != nil || (pinned != nil && results.isEmpty)),
      let handles = RetainedWindows.shared.handles(pid)
    {
      let missing = try handles.missing(
        from: results, entries: pinned.map { [$0] } ?? entries, birth: birth, lookup: retained
      ) { el in
        try check()
        return try RetainedWindows.shared.identify(el, in: handles)
      }
      for (el, entry) in missing {
        let cand = Candidate(el: el, role: kAXWindowRole, id: entry.id)
        let window = try makeWindow(cand, entry.id, entry, nil, focused)
        guard RetainedWindows.shared.handles(pid)?.refs[entry.id]?.wrappedValue == el,
          try processBirthToken(pid: pid) == birth else { continue }
        results.append(window)
      }
    }
    // Listing can show already discovered windows, but selection cannot infer
    // uniqueness or absence from a partial scan.
    return complete
  }
  func dockApp() throws -> NativeApp {
    guard
      let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock")
        .first(where: { !$0.isTerminated })
    else {
      throw RPCError(.targetNotFound, "Dock (com.apple.dock) is not running.")
    }
    return NativeApp(dock)
  }
  func notificationCenterApp() throws -> NativeApp {
    for bundleId in ["com.apple.notificationcenterui", "com.apple.NotificationCenter"] {
      if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
        .first(where: { !$0.isTerminated })
      {
        return NativeApp(running)
      }
    }
    throw RPCError(.targetNotFound, "Notification Center is not running.")
  }
  func hasMeasurableCGWindow(_ pid: pid_t) -> Bool {
    cg.contains { $0.pid == pid && $0.frame.width > 0 && $0.frame.height > 0 }
  }
  func isSilentSystemDaemon(_ app: NativeApp, axError: AXError?) -> Bool {
    shouldIgnoreUnfilteredSurfaceFailure(
      bundleIdentifier: app.bundleIdentifier,
      activationPolicy: app.running?.activationPolicy,
      hasMeasurableCGWindow: hasMeasurableCGWindow(app.processIdentifier),
      axError: axError)
  }
  func menuTargets(_ p: Object) throws -> [NativeApp] {
    if p["pid"] != nil || p["app"] != nil { return [try resolveApp(p)] }
    var targets = apps
    if let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock")
      .first(where: { !$0.isTerminated }),
      !targets.contains(where: { $0.processIdentifier == dock.processIdentifier })
    {
      targets.append(NativeApp(dock))
    }
    return targets
  }
  func cgOnlyWindows(
    apps: [NativeApp], existingWindowIds: Set<CGWindowID>, includeOffSpace: Bool
  ) -> [Object] {
    let appsByPid = Dictionary(
      apps.map { ($0.processIdentifier, $0) }, uniquingKeysWith: { first, _ in first })
    let cachedDisplays = self.displays
    let frontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    var birthTokens = [pid_t: String?]()
    var records = [Object]()
    for entry in cg {
      guard !existingWindowIds.contains(entry.id),
        entry.layer == 0,
        entry.frame.isMeasurable,
        entry.alpha > 0,
        let app = appsByPid[entry.pid]
      else { continue }
      // AXWindows may omit a visible window even when the rest of the app is accessible.
      // Keep the stricter opt-in filter for ordered-out windows and backing stores.
      if !entry.onScreen {
        guard includeOffSpace, (entry.storeType ?? 0) != 0, entry.windowTitle != nil else { continue }
      }
      let birth: String?
      if let cached = birthTokens[entry.pid] {
        birth = cached
      } else {
        let token = try? processBirthToken(pid: entry.pid)
        birthTokens[entry.pid] = token
        birth = token
      }
      records.append(
        entry.windowJSON(
          app: app, birth: birth, displays: cachedDisplays, frontmostPid: frontmostPid))
    }
    return records
  }

  func extrasOwners(_ p: Object) throws -> (owners: [SurfaceOwner], unavailable: [Object]) {
    let singleTarget = p["pid"] != nil || p["app"] != nil
    let targets = try singleTarget ? [resolveApp(p)] : apps
    let cancelled = AXWorker.cancellationCheck
    @Sendable func probe(_ app: NativeApp) -> Result<SurfaceOwner?, Error> {
      let pid = app.processIdentifier
      return Result {
        if cancelled() { throw CancellationError() }
        guard let value = try readAX(appAX(pid), kAXExtrasMenuBarAttribute) else { return nil }
        guard let root = checkedCF(value, as: AXUIElement.self) else {
          throw RPCError(.actionFailed, "Invalid AXExtrasMenuBar root.")
        }
        return try SurfaceOwner(
          pid: pid, birth: processBirthToken(pid: pid),
          bundleId: app.bundleIdentifier, appName: app.localizedName, root: root)
      }
    }
    let probed: [Result<SurfaceOwner?, Error>]
    if targets.count <= 1 {
      probed = targets.map(probe)
    } else {
      let buffer = OSAllocatedUnfairLock(initialState:
        Array<Result<SurfaceOwner?, Error>>(repeating: .success(nil), count: targets.count))
      DispatchQueue.concurrentPerform(iterations: targets.count) { i in
        let res = probe(targets[i])
        buffer.withLock { $0[i] = res }
      }
      probed = buffer.withLock { $0 }
    }
    var owners = [SurfaceOwner]()
    var unavailable = [Object]()
    for (app, result) in zip(targets, probed) {
      try Task.checkCancellation()
      do {
        if let owner = try result.get() {
          owners.append(owner)
        }
      } catch let error as RPCError {
        if singleTarget { throw error }
        if isSilentSystemDaemon(app, axError: error.axError) { continue }
        unavailable.append(["pid": app.processIdentifier, "error": error.json])
      }
    }
    return (owners, unavailable)
  }
  func pinnedWindow(_ id: CGWindowID, lookup: (CGWindowID) -> CGEntry? = CGEntry.pinned) -> CGEntry? {
    // A single-window query can miss ordered-out windows. Keep the full entry for AX matching.
    lookup(id) ?? cg.first { $0.id == id }
  }

  private func windowOwner(_ p: Object, entry: CGEntry) throws -> NativeApp {
    if p["pid"] != nil, try p.integer("pid", as: pid_t.self) != entry.pid {
      throw RPCError(.targetChanged, "Window belongs to another PID.")
    }
    guard p["app"] != nil else { return NativeApp(pid: entry.pid) }
    var pinned = p
    pinned["pid"] = entry.pid
    return try resolveApp(pinned)
  }

  // Only explicit, image-only requests can use WindowServer identity without AX.
  func resolveCaptureWindow(_ p: Object) throws -> (window: CaptureWindow, json: Object) {
    guard p["windowId"] != nil, let entry = try pinnedWindow(p.integer("windowId")) else {
      let window = try resolveWindow(p)
      return try (CaptureWindow(window), window.json)
    }
    return try captureWindow(p, entry: entry) { app in
      guard AXIsProcessTrusted() else { return [] }
      return try windows(app, pinned: entry)
    }
  }

  func captureWindow(
    _ p: Object, entry: CGEntry, axWindows: (NativeApp) throws -> [NativeWindow]
  ) throws -> (window: CaptureWindow, json: Object) {
    let app = try windowOwner(p, entry: entry)
    let matches: [NativeWindow]
    do {
      matches = try axWindows(app).filter { $0.id == entry.id }
    } catch let error as RPCError where error.axError != nil {
      matches = []
    }
    guard matches.count <= 1 else {
      throw RPCError(.ambiguousTarget, "Multiple windows match. Specify windowId.", matches.map(\.candidate))
    }
    if let window = matches.first { return try (CaptureWindow(window), window.json) }
    let placement = displayPlacement(for: entry.frame, displays: displays)
    guard let display = placement.displayId, entry.onScreen, entry.alpha > 0,
      app.running?.isHidden != true
    else { throw RPCError(.captureUnavailable, "Window is not visible on an active display.") }
    let birth = try processBirthToken(pid: entry.pid)
    return (
      CaptureWindow(entry, birth: birth, displayId: display),
      entry.windowJSON(app: app, birth: birth, displays: displays))
  }

  struct WindowInventory {
    let targets: [NativeApp], windows: [Result<[NativeWindow], Error>]
    let pinned: CGEntry?
  }

  func windowInventory(_ p: Object, includeChildren: Bool, hasParentMatcher: Bool) throws -> WindowInventory {
    try requireAX()
    let id: CGWindowID? = try p["windowId"] == nil ? nil : p.integer("windowId")
    let targets: [NativeApp]
    let pinned = id.flatMap { pinnedWindow($0) }
    if let pinned {
      targets = [try windowOwner(p, entry: pinned)]
    } else if p["pid"] != nil || p["app"] != nil {
      targets = [try resolveApp(p)]
    } else if id != nil {
      targets = apps
      if !includeChildren, !cg.isEmpty {
        throw RPCError(.targetNotFound, "No matching window. Use list to inspect windows.")
      }
    } else {
      throw RPCError(.invalidArgument, "Specify windowId, pid, or app.")
    }
    let inventories = targets.count == 1
      ? [Result {
        try windows(targets[0], pinned: includeChildren ? nil : pinned,
          retained: .target(id: id, hasTitle: p["windowTitle"] != nil || hasParentMatcher,
            includeChildren: includeChildren),
          targeted: pinned != nil || p["pid"] != nil || p["app"] != nil)
      }]
      : windows(for: targets)
    return WindowInventory(targets: targets, windows: inventories, pinned: pinned)
  }

  func resolveWindow(
    _ p: Object, childRole: String? = nil, matchingTitle: WindowTitleMatch? = nil,
    inventory: WindowInventory? = nil
  ) throws -> NativeWindow {
    let found = try inventory ?? windowInventory(
      p, includeChildren: childRole != nil, hasParentMatcher: childRole == nil && matchingTitle != nil)
    let id: CGWindowID? = try p["windowId"] == nil ? nil : p.integer("windowId")
    return try selectWindow(
      found.windows, for: found.targets, id: id, pinned: found.pinned, childRole: childRole,
      includeMinimized: p["windowTitle"] != nil,
      matchingTitle: childRole == nil ? matchingTitle ?? windowTitleSelector(p) : matchingTitle)
  }

  func selectWindow(
    _ inventories: [Result<[NativeWindow], Error>], for targets: [NativeApp],
    id: CGWindowID?, pinned: CGEntry?, childRole: String?,
    includeMinimized: Bool, matchingTitle: WindowTitleMatch?
  ) throws -> NativeWindow {
    var matches = [NativeWindow]()
    var unavailable = [Object]()
    for (app, inventory) in zip(targets, inventories) {
      let found: [NativeWindow]
      do { found = try inventory.get() } catch let e as RPCError {
        if targets.count == 1 { throw e }
        if !isSilentSystemDaemon(app, axError: e.axError) {
          unavailable.append(["pid": app.processIdentifier, "error": e.json])
        }
        continue
      }
      matches += found.filter { w in
        if let childRole {
          return w.role == childRole && (id == nil || w.parentWindowId == id || w.id == id)
            && (matchingTitle?(w.title) ?? true)
        }
        if let id { return w.id == id }
        return w.role == kAXWindowRole && (includeMinimized || !w.minimized)
          && (matchingTitle?(w.title) ?? true)
      }
    }
    if matches.isEmpty && !unavailable.isEmpty {
      throw RPCError(
        .actionFailed, "WindowServer did not identify the owner and AX inventory was incomplete.",
        unavailable)
    }
    guard !matches.isEmpty else {
      if let id, childRole == nil, let entry = pinned,
        entry.layer == 0, !entry.onScreen
      {
        let app = targets.first(where: { $0.processIdentifier == entry.pid }) ?? NativeApp(pid: entry.pid)
        let isHidden = app.running?.isHidden ?? false
        let placement = displayPlacement(for: entry.frame, displays: displays)
        let vis = classifyWindowVisibility(
          minimized: false, isAppHidden: isHidden, cg: entry, frame: entry.frame,
          isOnDisplay: placement.isOnDisplay)
        throw RPCError(
          .targetNotFound,
          "Window #\(id) is not currently exposed via Accessibility (it may be closed/ordered-out, hidden, or on another Space).",
          ["windowId": id, "pid": entry.pid, "visibility": vis.rawValue])
      }
      throw RPCError(.targetNotFound, "No matching window. Use list to inspect windows.")
    }
    guard matches.count == 1 else {
      throw RPCError(
        .ambiguousTarget, "Multiple windows match. Specify windowId.", matches.map(\.candidate))
    }
    guard matches[0].id != nil else {
      throw RPCError(.targetChanged, "Cannot establish a unique native window identity.")
    }
    return matches[0]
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
      "visibleFrame": area.visibleFrame.json, "scaleFactor": area.scaleFactor, "isMain": area.isMain,
    ]
  }
}
