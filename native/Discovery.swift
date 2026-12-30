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

func readAXElements(_ el: AXUIElement, _ key: String) throws -> [AXUIElement] {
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
  axFrame(check: {}, read: { ax(element, $0) })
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
// Safety: _AXUIElementGetWindow has C ABI AXError(AXUIElementRef, CGWindowID *).
// The private symbol maps AX windows to WindowServer IDs; the public AX SDK declares no
// equivalent. Optional.map casts only a non-null dlsym result to the matching ABI.
private let windowLookup = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
  .map { unsafeBitCast($0, to: WindowLookup.self) }
func axWindowId(for el: AXUIElement) -> CGWindowID? {
  axWindowLookup(el).id
}
func axWindowLookup(_ el: AXUIElement) -> (status: AXError?, id: CGWindowID?) {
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
    let first =
      setxattr(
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
    let implicit: PermissionPrompt =
      ax || screen || browser
      ? .check
      : onUse.map { PermissionPrompt.override(p) ?? $0 } ?? .check
    accessibility = ax ? .explicit : p["promptAccessibility"] == nil ? implicit : .check
    screenCapture = screen ? .explicit : .check
    automation = browser ? .explicit : p["promptAutomation"] == nil ? implicit : .check
  }

  var report: Object {
    [
      "accessibility": accessibility.accessibility(),
      "screenCapture": screenCapture.screenCapture(),
    ]
  }
}

func requireAX(_ prompt: PermissionPrompt = .onUse) throws {
  guard prompt.accessibility() else {
    throw RPCError(
      .permissionDenied,
      "Enable Macuse Helper in System Settings > Privacy & Security > Accessibility.")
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
    return String(
      bytes: bytes.prefix(length).prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), encoding: .utf8)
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

/// Per-request inventory. AX work never runs while the inventory lock is held.
final class Discovery: Sendable {
  private let inventory: OSAllocatedUnfairLock<[CGEntry]?>
  private let applications: OSAllocatedUnfairLock<[NativeApp]?>
  private let activeDisplays: OSAllocatedUnfairLock<[ActiveDisplay]?>
  let deadline: ContinuousClock.Instant?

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
        !$0.isTerminated
          && ($0.activationPolicy != .prohibited || visible.contains($0.processIdentifier))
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
      let buffer = OSAllocatedUnfairLock(
        initialState: [Result<SurfaceOwner?, Error>](repeating: .success(nil), count: targets.count)
      )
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

}
