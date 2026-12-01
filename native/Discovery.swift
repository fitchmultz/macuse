import AppKit
import ApplicationServices
import Darwin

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
      "Reading \(key) returned AX error \(rc.rawValue).")
  }
  return value
}
func childrenAX(_ el: AXUIElement) throws -> [AXUIElement] {
  guard let value = try readAX(el, kAXChildrenAttribute) else { return [] }
  guard let children = value as? [AXUIElement] else {
    throw RPCError(.actionFailed, "AXChildren did not contain elements.")
  }
  return children
}
func axElement(_ element: AXUIElement, _ key: String) -> AXUIElement? {
  guard let v = ax(element, key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func axFrame(_ element: AXUIElement) -> CGRect? {
  guard let p = ax(element, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
    let s = ax(element, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID()
  else { return nil }
  var pos = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &pos),
    AXValueGetValue(s as! AXValue, .cgSize, &size)
  else { return nil }
  return CGRect(origin: pos, size: size)
}
private typealias WindowLookup =
  @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let windowLookup = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
  .map { unsafeBitCast($0, to: WindowLookup.self) }
func axWindowId(for el: AXUIElement) -> CGWindowID? {
  var id: CGWindowID = 0
  guard windowLookup?(el, &id) == .success, id != 0 else { return nil }
  return id
}
func appAX(_ pid: pid_t) -> AXUIElement {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 2)
  return app
}
func requireAX() throws {
  guard AXIsProcessTrusted() else {
    throw RPCError(.permissionDenied, "Accessibility access is required for Macuse Helper.")
  }
}
func permissions(promptAccessibility: Bool, promptScreenCapture: Bool = false) -> Object {
  let accessibility = AXIsProcessTrustedWithOptions(
    [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: promptAccessibility]
      as CFDictionary)
  let screenCapture =
    promptScreenCapture ? CGRequestScreenCaptureAccess() : CGPreflightScreenCaptureAccess()
  return ["accessibility": accessibility, "screenCapture": screenCapture]
}

struct CGEntry {
  let id: CGWindowID, pid: pid_t, frame: CGRect, layer: Int, zOrder: Int, onScreen: Bool
  static func inventory() -> [Self] {
    let info =
      CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID)
      as? [Object] ?? []
    return info.enumerated().compactMap { z, item in
      guard let pid = item[kCGWindowOwnerPID as String] as? pid_t,
        let id = item[kCGWindowNumber as String] as? CGWindowID,
        let raw = item[kCGWindowBounds as String] as? [String: CGFloat],
        let frame = CGRect(dictionaryRepresentation: raw as CFDictionary),
        let layer = item[kCGWindowLayer as String] as? Int
      else { return nil }
      return Self(
        id: id, pid: pid, frame: frame, layer: layer, zOrder: z,
        onScreen: item[kCGWindowIsOnscreen as String] as? Bool ?? false)
    }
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
    guard proc_name(processIdentifier, &bytes, UInt32(bytes.count)) > 0 else { return nil }
    return bytes.withUnsafeBufferPointer { $0.baseAddress.flatMap(String.init(validatingUTF8:)) }
  }
}
struct NativeWindow {
  let app: NativeApp, birth: String, el: AXUIElement, id: CGWindowID?, cg: CGEntry?
  let title: String?, document: String?, frame: CGRect?, minimized: Bool, focused: Bool, main: Bool
  var pid: pid_t { app.processIdentifier }
  var candidate: Object {
    [
      "windowId": nullable(id), "pid": pid, "title": nullable(title),
      "document": nullable(document),
      "isFocused": focused, "isMain": main, "isMinimized": minimized,
    ]
  }
  var json: Object {
    candidate.merging([
      "processBirthToken": birth, "appName": nullable(app.localizedName),
      "bundleId": nullable(app.bundleIdentifier),
      "role": nullable(ax(el, kAXRoleAttribute) as? String),
      "subrole": nullable(ax(el, kAXSubroleAttribute) as? String),
      "frame": nullable(frame?.json), "isOnScreen": nullable(cg?.onScreen),
      "zOrder": nullable(cg?.zOrder), "layer": nullable(cg?.layer),
      "isFrontmostApp": pid == NSWorkspace.shared.frontmostApplication?.processIdentifier,
    ]) { a, _ in a }
  }
}

struct ExtrasOwner {
  let pid: pid_t, birth: String, bundleId: String?, appName: String?, root: AXUIElement
}
func extrasItems(under root: AXUIElement) throws -> [AXUIElement] {
  var items = [AXUIElement]()
  var seen: Set<AXUIElement> = [root]
  func collect(_ parent: AXUIElement) throws {
    for child in try childrenAX(parent) where seen.insert(child).inserted {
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

struct Discovery {
  let apps = NSWorkspace.shared.runningApplications.filter {
    !$0.isTerminated && [.regular, .accessory].contains($0.activationPolicy)
  }.map(NativeApp.init)
  let cg = CGEntry.inventory()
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
  func resolveApp(_ p: Object) throws -> NativeApp {
    var matches = apps
    if p["pid"] != nil {
      let pid: pid_t = try p.integer("pid")
      guard pid > 0, kill(pid, 0) == 0 || errno == EPERM else {
        throw RPCError(.targetNotFound, "PID does not exist.")
      }
      matches = [NativeApp(pid: pid)]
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
    } else if p["pid"] == nil {
      throw RPCError(.invalidArgument, "Specify app or pid.")
    }
    guard !matches.isEmpty else {
      throw RPCError(.targetNotFound, "No matching running application.")
    }
    guard matches.count == 1 else {
      throw RPCError(
        .ambiguousTarget, "Multiple processes match. Specify pid.", matches.map(appCandidate))
    }
    return matches[0]
  }
  func windows(_ app: NativeApp) throws -> [NativeWindow] {
    let pid = app.processIdentifier
    let a = appAX(pid)
    let birth = try processBirthToken(pid: pid)
    func read(_ key: String) throws -> [AXUIElement] {
      var raw: CFTypeRef?
      let rc = AXUIElementCopyAttributeValue(a, key as CFString, &raw)
      if rc == .attributeUnsupported || rc == .noValue { return [] }
      guard rc == .success, let items = raw as? [AXUIElement] else {
        throw RPCError(.actionFailed, "AX \(key) unavailable for pid \(pid) (\(rc.rawValue)).")
      }
      return items
    }
    var elements = try read(kAXWindowsAttribute)
    for el in try read(kAXChildrenAttribute)
    where ax(el, kAXRoleAttribute) as? String == "AXWindow"
      && !elements.contains(where: { CFEqual($0, el) })
    { elements.append(el) }
    let ids = elements.map { axWindowId(for: $0) }
    let fallback = ids.allSatisfy { $0 == nil }
    let frames = elements.map(axFrame)
    let entries = cg.filter { $0.pid == pid }
    let focused = axElement(a, kAXFocusedWindowAttribute)
    return elements.enumerated().map { index, el in
      let frame = frames[index]
      var id = ids[index]
      if fallback, let frame, frames.filter({ $0 == frame }).count == 1 {
        let candidates = entries.filter { $0.layer == 0 && $0.frame == frame }
        if candidates.count == 1 { id = candidates[0].id }
      }
      return NativeWindow(
        app: app, birth: birth, el: el, id: id, cg: entries.first { $0.id == id },
        title: ax(el, kAXTitleAttribute) as? String,
        document: (ax(el, kAXDocumentAttribute) as? String), frame: frame,
        minimized: ax(el, kAXMinimizedAttribute) as? Bool ?? false,
        focused: focused.map { CFEqual($0, el) } ?? false,
        main: ax(el, kAXMainAttribute) as? Bool ?? false)
    }
  }
  func extrasOwners(_ p: Object) throws -> (owners: [ExtrasOwner], unavailable: [Object]) {
    let targets = try p["pid"] != nil || p["app"] != nil ? [resolveApp(p)] : apps
    var owners = [ExtrasOwner]()
    var unavailable = [Object]()
    for app in targets {
      let pid = app.processIdentifier
      do {
        guard let value = try readAX(appAX(pid), kAXExtrasMenuBarAttribute) else { continue }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else {
          throw RPCError(.actionFailed, "Invalid AXExtrasMenuBar root.")
        }
        owners.append(
          try ExtrasOwner(
            pid: pid, birth: processBirthToken(pid: pid),
            bundleId: app.bundleIdentifier, appName: app.localizedName, root: value as! AXUIElement)
        )
      } catch let error as RPCError {
        unavailable.append(["pid": pid, "error": error.json])
      }
    }
    return (owners, unavailable)
  }
  func resolveWindow(_ p: Object) throws -> NativeWindow {
    try requireAX()
    let id: CGWindowID? = try p["windowId"] == nil ? nil : p.integer("windowId")
    var targets = apps
    if let id, let owner = cg.first(where: { $0.id == id })?.pid {
      if p["pid"] != nil, try p.integer("pid", as: pid_t.self) != owner {
        throw RPCError(.targetChanged, "Window belongs to another PID.")
      }
      if p["app"] != nil {
        var pinned = p
        pinned["pid"] = owner
        targets = [try resolveApp(pinned)]
      } else {
        targets = [NativeApp(pid: owner)]
      }
    } else if p["pid"] != nil || p["app"] != nil {
      targets = [try resolveApp(p)]
    } else if id == nil {
      throw RPCError(.invalidArgument, "Specify windowId, pid, or app.")
    }
    var matches = [NativeWindow]()
    var unavailable = [Object]()
    for app in targets {
      let found: [NativeWindow]
      do { found = try windows(app) } catch let e as RPCError {
        if targets.count == 1 { throw e }
        unavailable.append(["pid": app.processIdentifier, "error": e.json])
        continue
      }
      matches += found.filter { w in id.map { w.id == $0 } ?? !w.minimized }
    }
    if matches.isEmpty && !unavailable.isEmpty {
      throw RPCError(
        .actionFailed, "WindowServer did not identify the owner and AX inventory was incomplete.",
        unavailable)
    }
    guard !matches.isEmpty else {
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
func listDisplays() -> [Object] {
  NSScreen.screens.compactMap { screen in
    guard
      let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
        as? CGDirectDisplayID
    else { return nil }
    return [
      "displayId": id, "frame": screen.frame.json, "visibleFrame": screen.visibleFrame.json,
      "scaleFactor": screen.backingScaleFactor, "isMain": id == CGMainDisplayID(),
    ]
  }
}
func list(_ p: Object) throws -> Object {
  let access = try permissions(
    promptAccessibility: p.flag("promptAccessibility"),
    promptScreenCapture: p.flag("promptScreenCapture"))
  let discovery = Discovery()
  let kind = p["kind"] as? String
  let apps = try p["app"] != nil || p["pid"] != nil ? [discovery.resolveApp(p)] : discovery.apps
  var result: Object = ["permissions": access]
  if try p.flag("includeApps", kind == nil || kind == "apps") {
    result["apps"] = apps.map(discovery.appInfo)
  }
  if try p.flag("includeWindows", kind == nil || kind == "windows") {
    try requireAX()
    let minimized = try p.flag("includeMinimized", true)
    var windows = [NativeWindow]()
    var unavailable = [Object]()
    for app in apps {
      do { windows += try discovery.windows(app) } catch let e as RPCError {
        if p["app"] != nil || p["pid"] != nil { throw e }
        unavailable.append(["pid": app.processIdentifier, "error": e.json])
      }
    }
    result["windows"] = windows.filter { minimized || !$0.minimized }.sorted {
      ($0.cg?.zOrder ?? .max) < ($1.cg?.zOrder ?? .max)
    }.map(\.json)
    if !unavailable.isEmpty { result["unavailable"] = unavailable }
  }
  if try p.flag("includeDisplays", kind == "displays") { result["displays"] = listDisplays() }
  return result
}
