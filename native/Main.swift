import AppKit
import Darwin

struct ObserveGeometry {
  let cropRef: String?, cropRect: CGRect?, annotate: Bool

  init(_ p: Object) throws {
    cropRef = try p["cropRef"].map { _ in try p.string("cropRef") }
    cropRect = try p["cropRect"].map { raw in
      guard let rect = raw as? Object, rect.count == 4 else {
        throw RPCError(.invalidArgument, "cropRect requires x, y, width and height.")
      }
      let width = try rect.number("width")
      let height = try rect.number("height")
      guard width > 0, height > 0 else {
        throw RPCError(.invalidArgument, "cropRect width and height must be positive.")
      }
      return try CGRect(x: rect.number("x"), y: rect.number("y"), width: width, height: height)
    }
    annotate = try p.flag("annotate")
    guard cropRef == nil || cropRect == nil else {
      throw RPCError(.invalidArgument, "Pass only one of cropRef or cropRect.")
    }
    let scope = p["scope"] as? String
    if scope == "menubar" || scope.flatMap(SurfaceScope.init(rawValue:)) != nil,
      cropRef != nil || cropRect != nil || annotate
    {
      throw RPCError(
        .invalidArgument,
        "Menu bar and non-window surface scopes do not support image geometry.")
    }
    if scope == "display" || p["displayId"] != nil, cropRef != nil || annotate {
      throw RPCError(.invalidArgument, "cropRef and annotate: true require a window target.")
    }
    if let cropRef {
      guard !cropRef.isEmpty, let id = p["snapshotId"] as? String, !id.isEmpty else {
        throw RPCError(
          .invalidArgument, "cropRef and a previous window snapshotId must be nonempty.")
      }
    }
    if annotate, try !p.flag("includeAx", true) {
      throw RPCError(.invalidArgument, "annotate: true requires includeAx: true.")
    }
  }
}

private struct TextRangeRequest {
  let rootRef: String, snapshotId: String, location: Int, length: Int

  init?(_ p: Object) throws {
    guard let raw = p["textRange"] else { return nil }
    let scope = try p["scope"] == nil ? "window" : p.string("scope")
    guard scope == "window", p["displayId"] == nil else {
      throw RPCError(.invalidArgument, "textRange requires window scope without displayId.")
    }
    guard let rootRef = p["rootRef"] as? String, !rootRef.isEmpty,
      let snapshotId = p["snapshotId"] as? String, !snapshotId.isEmpty
    else {
      throw RPCError(.invalidArgument, "textRange requires non-empty rootRef and snapshotId.")
    }
    guard let obj = raw as? Object, obj.count == 2 else {
      throw RPCError(.invalidArgument, "textRange requires location and length.")
    }
    let location = try obj.integer("location", as: Int.self)
    let length = try obj.integer("length", as: Int.self)
    guard location >= 0, length >= 0 else {
      throw RPCError(.invalidArgument, "textRange location and length must be non-negative.")
    }
    let (_, overflow) = location.addingReportingOverflow(length)
    guard !overflow else {
      throw RPCError(.invalidArgument, "textRange location + length overflows.")
    }
    self.rootRef = rootRef
    self.snapshotId = snapshotId
    self.location = location
    self.length = length
  }
}

private func diffBaseline(_ p: Object, _ store: SnapshotStore) throws -> (
  id: String, snapshot: WindowSnapshot
)? {
  guard p["diffFromSnapshotId"] != nil else { return nil }
  let id = try p.string("diffFromSnapshotId")
  let scope = try p["scope"] == nil ? "window" : p.string("scope")
  guard scope == "window" || scope == "menubar", p["displayId"] == nil,
    try p.flag("includeAx", true)
  else {
    throw RPCError(
      .invalidArgument, "diffFromSnapshotId requires a window or menu bar AX observation.")
  }
  return (id, try store.get(id).requireWindow())
}

@MainActor func observe(
  _ p: Object, _ store: SnapshotStore, geometry: ObserveGeometry? = nil, pinned: NativeWindow? = nil,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  let requestDeadline = try requestDeadline ?? requestWorkDeadline(optionalTimeoutMs(p))
  if p["scope"] as? String == "clipboard" {
    guard let note = p["safetyNote"] as? String,
      !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { throw RPCError(.permissionDenied, "Clipboard reads require a concrete safetyNote.") }
    guard Set(p.keys).isSubset(of: ["scope", "clipboard", "safetyNote", "timeoutMs"]),
      let request = p["clipboard"] as? Object
    else {
      throw RPCError(
        .invalidArgument,
        "Clipboard scope requires clipboard options and no window or image parameters.")
    }
    return try readClipboard(request, from: .general)
  }
  let textRange = try TextRangeRequest(p)
  let baseline = try diffBaseline(p, store)
  let scope = try p["scope"] == nil ? "window" : p.string("scope")
  let display = scope == "display" || p["displayId"] != nil
  let includeBrowserMetadata = try p.flag("includeBrowserMetadata")
  if includeBrowserMetadata && (scope != "window" || display) {
    throw RPCError(
      .invalidArgument, "includeBrowserMetadata requires window scope without displayId.")
  }
  if let surfaceScope = SurfaceScope(rawValue: scope) {
    var result = try surfaceSnapshot(surfaceScope, p, store)
    result["axText"] = result.removeValue(forKey: "text")
    return result
  }
  guard ["window", "menubar", "display"].contains(scope) else {
    throw RPCError(.invalidArgument, "Unknown observe scope \(scope).")
  }
  let w = try display ? nil : Discovery().resolveWindow(p)
  if let pinned, let w, !sameWindow(w, pinned) {
    throw RPCError(.targetChanged, "Post-action window or process identity changed.")
  }
  let annotate = geometry?.annotate == true
  let cropRef = geometry?.cropRef
  var crop = geometry?.cropRect
  var marks: [ScreenshotMark]?
  var result: Object = [:]
  if let w {
    let textSlice: (data: Object, text: String, section: String)?
    if let textRange {
      // Resolve before any new AX snapshot can evict the previous one.
      let prior = try store.get(textRange.snapshotId).requireWindow()
      textSlice = try readTextSlice(
        textRange.rootRef,
        range: CFRange(location: textRange.location, length: textRange.length),
        from: prior, in: w)
    } else {
      textSlice = nil
    }
    if let cropRef {
      // Resolve before the new AX snapshot can evict the previous one.
      let prior = try store.get(p.string("snapshotId")).requireWindow()
      crop = try prior.cropBounds(cropRef, w)
    }
    let browser: Object?
    if includeBrowserMetadata {
      let depth = try p.int("maxDepth", 24)
      guard depth >= 0 else { throw RPCError(.invalidArgument, "maxDepth must be nonnegative.") }
      let siblings = (try? Discovery().windows(w.app)) ?? []
      let scripting = await scriptedBrowserMetadata(
        for: [w], siblings: siblings, requestDeadline: requestDeadline)
      browser = browserMetadata(w, maxDepth: depth, scripting: w.id.flatMap { scripting[$0] } ?? [:])
    } else {
      browser = nil
    }
    result["window"] = w.json
    if try p.flag("includeAx", true) {
      result = try snapshot(
        p, w, store, collectMarks: annotate ? { marks = $0 } : nil, baseline: baseline)
      result["axText"] = result.removeValue(forKey: "text")
    }
    if let textSlice {
      result["textSlice"] = textSlice.data
      if let existing = result["axText"] as? String, !existing.isEmpty {
        result["axText"] = existing + "\n" + textSlice.section
      } else {
        result["axText"] = textSlice.text
      }
    }
    if let browser, var window = result["window"] as? Object {
      window["browser"] = browser
      result["window"] = window
    }
  }
  if try display || crop != nil || annotate || p.flag("screenshot") || p.flag("ocr") {
    let image = try await screenshot(p, w, crop: crop, marks: marks)
    if cropRef != nil, let w, axFrame(w.el) != w.frame {
      throw RPCError(.targetChanged, "Window frame changed while capturing cropRef. Observe again.")
    }
    result["screenshot"] = image
    result["ocr"] = image["ocr"]
  }
  return result
}
private func failedStep(_ error: RPCError) -> String {
  switch error.code {
  case .unknownOutcome: return "unknown"
  case .actionFailed, .verificationFailed: return "failed"
  default: return "refused"
  }
}
let treeChanges = [
  kAXCreatedNotification, kAXUIElementDestroyedNotification,
  kAXLayoutChangedNotification, kAXValueChangedNotification, kAXTitleChangedNotification,
  kAXSelectedChildrenChangedNotification,
]

private let actionChanges =
  treeChanges + [
    kAXWindowCreatedNotification, kAXWindowMovedNotification,
    kAXWindowResizedNotification, kAXFocusedUIElementChangedNotification,
    kAXSelectedTextChangedNotification, kAXSelectedRowsChangedNotification,
    kAXRowCountChangedNotification, kAXRowExpandedNotification, kAXRowCollapsedNotification,
    kAXWindowMiniaturizedNotification, kAXWindowDeminiaturizedNotification,
  ]

@MainActor private func act(_ p: Object, _ store: SnapshotStore) async throws -> Object {
  guard try p.flag("allowMutating"), let note = p["safetyNote"] as? String,
    !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  else {
    throw RPCError(
      .permissionDenied, "Mutations require allowMutating: true and a concrete safetyNote.")
  }
  let settleMs = try p.int("settleMs", 0)
  guard (0...5000).contains(settleMs) else {
    throw RPCError(.invalidArgument, "settleMs must be 0...5000.")
  }
  let requestDeadline = requestWorkDeadline(try optionalTimeoutMs(p))
  let observeAfter = try p.flag("observeAfter")
  let screenshotAfter = try p.flag("screenshotAfter")
  let ocrAfter = try p.flag("ocrAfter")
  let captureAfter = observeAfter || screenshotAfter || ocrAfter
  let wake = settleMs > 0 && captureAfter ? AXWake() : nil
  defer { wake?.invalidate() }
  var watches = Set<AXWatch>()
  func arm(_ pid: pid_t, _ elements: [AXUIElement]) {
    guard let wake else { return }
    for el in elements { watches.formUnion(AXWatch.on(axPid(el) ?? pid, el, actionChanges)) }
    wake.setWatches(Array(watches))
  }
  var surfaceOwners = [pid_t: String]()
  var lastLaunch: (pid: pid_t, birth: String?)?
  let actions: [Object]
  if let batch = p["actions"] as? [Object] {
    actions = batch
  } else if let single = p["action"] as? Object {
    actions = [single]
  } else if let flat = p["action"] as? String {
    var single = p
    single["type"] = flat
    // The legacy flat form's windowId selects post-action observation for global open_url.
    if flat == GlobalAction.openURL.rawValue { single.removeValue(forKey: "windowId") }
    actions = [single]
  } else {
    throw RPCError(.invalidArgument, "Expected actions.")
  }
  guard !actions.isEmpty else { throw RPCError(.invalidArgument, "Empty actions.") }
  let typedActions = try actions.map { action in (try action.string("type"), action) }
  var steps = [Object]()
  var target = p
  var pinned: NativeWindow?
  var surface: SurfaceSnapshot?
  if let id = p["snapshotId"] as? String {
    switch try store.get(id) {
    case .window(let prior):
      if target["windowId"] == nil {
        target["windowId"] = prior.windowId
        if target["pid"] == nil { target["pid"] = prior.pid }
      }
    case .surface(let snapshot):
      guard target["windowId"] == nil, target["displayId"] == nil,
        p["saveImagePath"] == nil,
        try !p.flag("screenshotAfter"), try !p.flag("ocrAfter")
      else {
        throw RPCError(
          .invalidArgument,
          "Surface actions cannot target a window, display, or capture a screenshot.")
      }
      if (snapshot.scope == .dock || snapshot.scope == .notifications)
        && (p["pid"] != nil || p["app"] != nil)
      {
        throw RPCError(
          .invalidArgument,
          "scope: \"\(snapshot.scope.rawValue)\" actions do not take app or pid.")
      }
      surface = snapshot
      target["scope"] = snapshot.scope.rawValue
    }
  }
  let hasTarget =
    target["windowId"] != nil || target["pid"] != nil || target["app"] != nil
    || target["displayId"] != nil || surface != nil
  if captureAfter, !hasTarget, typedActions.allSatisfy({ GlobalAction.match($0.0, $0.1) != nil }),
    !typedActions.contains(where: { $0.0 == GlobalAction.launchApp.rawValue })
  {
    throw RPCError(
      .invalidArgument,
      "Targetless global actions have no post-action window to observe. Pass windowId, pid, app, or snapshotId.")
  }
  var dispatched = false
  func report(completed: Int) -> Object {
    let before = steps.first?["focusBefore"] as? Object
    let after = steps.last?["focusAfter"] as? Object
    return [
      "steps": steps, "completedCount": completed, "totalCount": actions.count,
      "dispatched": dispatched,
      "focusBefore": nullable(before), "focusAfter": nullable(after),
      "focusChanged": nullable(
        before.flatMap { start in
          after.map { !NSDictionary(dictionary: start).isEqual(to: $0) }
        }),
    ]
  }
  for (kind, action) in typedActions {
    let dispatch = ActionDispatch()
    var pid: pid_t?
    var before: Object?
    do {
      let details: Object
      if let surface {
        if kind == "sleep" {
          before = focusState(nil)
          try await delay(ms: min(5000, max(0, try action.integer("ms"))))
          details = [:]
        } else {
          let allowed: Set<String> =
            surface.scope == .notifications
            ? [
              "press", "action", "set_value", "set_selected_text", "focus_element",
              "scroll_to_visible",
            ]
            : ["press", "action"]
          guard allowed.contains(kind) else {
            throw RPCError(
              .invalidArgument,
              surface.scope == .notifications
                ? "Notifications support only press, action, set_value, set_selected_text, focus_element, scroll_to_visible, or sleep."
                : "Surface scope \(surface.scope.rawValue) supports only press, action, or sleep.")
          }
          let ref = try action.string("ref")
          pid = surface.elements[ref]?.owner.pid
          before = focusState(pid)
          let filter: pid_t? = try p["pid"] == nil ? nil : p.integer("pid")
          let item = try surface.resolve(ref, pidFilter: filter)
          if let app = p["app"] {
            _ = try Discovery().resolveApp(["app": app, "pid": item.owner.pid])
          }
          if captureAfter { surfaceOwners[item.owner.pid] = item.owner.birth }
          if wake != nil {
            arm(item.owner.pid, [item.owner.root, item.stored.el, appAX(item.owner.pid)])
          }
          details = try await dispatchSurfaceAction(kind, action, item, dispatch)
        }
      } else {
        var w: NativeWindow?
        if GlobalAction.match(kind, action) == nil {
          if kind == GlobalAction.openURL.rawValue {
            let explicit: CGWindowID = try action.integer("windowId")
            if target["windowId"] != nil, try target.integer("windowId", as: CGWindowID.self) != explicit {
              throw RPCError(.invalidArgument, "open_url.windowId must match the action batch's windowId.")
            }
            target["windowId"] = explicit
          }
          let live = try Discovery().resolveWindow(target)
          if let pinned, !sameWindow(live, pinned) {
            throw RPCError(.targetChanged, "Target window changed during batch.")
          }
          w = live
          pinned = live
          pid = live.pid
          target["pid"] = live.pid
          target["windowId"] = live.id
          if wake != nil { arm(live.pid, [live.el, appAX(live.pid)]) }
        }
        before = focusState(pid)
        var args = action
        args["allowFocus"] = p["allowFocus"]
        args["snapshotId"] = p["snapshotId"]
        details = try await dispatchAction(
          kind, args, w, store, dispatch, requestDeadline: requestDeadline
        ) { el in
          if let w, wake != nil { arm(w.pid, [el]) }
        }
        if captureAfter, kind == "launch_app", let launched = details["pid"] as? pid_t {
          lastLaunch = (launched, try? processBirthToken(pid: launched))
          if wake != nil { arm(launched, [appAX(launched)]) }
        }
      }
      let after = focusState(pid)
      let sent = dispatch.sent || details["dispatched"] as? Bool == true
      dispatched = dispatched || sent
      steps.append(
        details.merging([
          "dispatched": sent,
          "type": kind, "status": "ok", "focusBefore": nullable(before), "focusAfter": after,
          "focusChanged": !NSDictionary(dictionary: before ?? [:]).isEqual(to: after),
        ]) { a, _ in a })
    } catch {
      let e = errorFor(error)
      let after = focusState(pid)
      var failure: Object = [
        "type": kind, "status": failedStep(e), "error": e.json, "focusBefore": nullable(before),
        "focusAfter": after,
        "focusChanged": nullable(before.map { !NSDictionary(dictionary: $0).isEqual(to: after) }),
      ]
      let sent = dispatch.sent || (e.details as? Object)?["dispatched"] as? Bool == true
      failure["dispatched"] = sent
      dispatched = dispatched || sent
      steps.append(failure)
      var result = report(completed: steps.count - 1).merging([
        "isError": true, "error": e.json, "summary": e.message,
      ]) { a, _ in a }
      if e.code == .unknownOutcome { result["outcome"] = "unknown" }
      else if !dispatched { result["outcome"] = "not_dispatched" }
      return result
    }
  }
  var result = report(completed: steps.count)
  result["isError"] = false
  if captureAfter && steps.contains(where: { $0["closed"] as? Bool == true }) {
    result["observationSkipped"] = "window_closed"
  } else if captureAfter {
    do {
      if pinned == nil, let lastLaunch { target["pid"] = lastLaunch.pid }
      if let wake {
        // A sleep-only batch has no action recipient; pin the observation before settling.
        if pinned == nil && surface == nil && lastLaunch == nil {
          let live = try Discovery().resolveWindow(target)
          pinned = live
          target["windowId"] = live.id
          target["pid"] = live.pid
          arm(live.pid, [live.el, appAX(live.pid)])
        }
        result["settle"] = try await wake.settle(milliseconds: settleMs)
      }
      if pinned == nil, let lastLaunch {
        guard let birth = lastLaunch.birth, (try? processBirthToken(pid: lastLaunch.pid)) == birth
        else {
          throw RPCError(.targetChanged, "Launched process identity changed before observation.")
        }
      }
      for (pid, birth) in surfaceOwners where (try? processBirthToken(pid: pid)) != birth {
        throw RPCError(.targetChanged, "Post-action process identity changed.")
      }
      target["includeAx"] = observeAfter
      target["screenshot"] = screenshotAfter
      target["ocr"] = ocrAfter
      var observation = try await observe(
        target, store, pinned: pinned, requestDeadline: requestDeadline)
      result.merge(observation) { a, _ in a }
      if var image = observation["screenshot"] as? Object {
        image.removeValue(forKey: "base64")
        observation["screenshot"] = image
      }
      result["observationAfter"] = observation
    } catch {
      let e = errorFor(error)
      result["isError"] = true
      result["error"] = e.json
      result["summary"] = e.message
    }
  }
  return result
}

@MainActor func list(_ p: Object) async throws -> Object {
  let requestDeadline = requestWorkDeadline(try optionalTimeoutMs(p))
  var access = try permissions(
    promptAccessibility: p.flag("promptAccessibility"),
    promptScreenCapture: p.flag("promptScreenCapture"))
  let discovery = Discovery()
  let kind = p["kind"] as? String
  let apps = try p["app"] != nil || p["pid"] != nil ? [discovery.resolveApp(p)] : discovery.apps
  let promptAutomation = try p.flag("promptAutomation")
  let includeBrowserTabs = try p.flag("includeBrowserTabs")
  if promptAutomation {
    access.merge(
      await browserAutomationPermissionReport(apps, prompt: true, requestDeadline: requestDeadline)
    ) {
      _, status in status
    }
  }
  var result: Object = ["permissions": access]
  if try p.flag("includeApps", kind == nil || kind == "apps") {
    result["apps"] = apps.map(discovery.appInfo)
  }
  if try p.flag("includeWindows", kind == nil || kind == "windows") {
    try requireAX()
    let minimized = try p.flag("includeMinimized", true)
    var windows = [NativeWindow]()
    var unavailable = [Object]()
    var browser = [pid_t: [CGWindowID: Object]]()
    for app in apps {
      do {
        let siblings = try discovery.windows(app)
        let shown = siblings.filter { minimized || !$0.minimized }
        windows += shown
        if includeBrowserTabs, BrowserFamily(app: app) != nil {
          browser[app.processIdentifier] = await scriptedBrowserMetadata(
            for: shown, siblings: siblings, requestDeadline: requestDeadline)
        }
      } catch let e as RPCError {
        if p["app"] != nil || p["pid"] != nil { throw e }
        unavailable.append(["pid": app.processIdentifier, "error": e.json])
      }
    }
    result["windows"] = windows.sorted {
      ($0.cg?.zOrder ?? .max) < ($1.cg?.zOrder ?? .max)
    }.map { window in
      var json = window.json
      if let scripted = browser[window.pid], window.role == kAXWindowRole {
        json["browser"] = browserMetadata(window, scripting: window.id.flatMap { scripted[$0] } ?? [:])
      }
      return json
    }
    if !unavailable.isEmpty { result["unavailable"] = unavailable }
  }
  if try p.flag("includeDisplays", kind == "displays") { result["displays"] = listDisplays() }
  return result
}

@MainActor private func dispatch(_ method: String, _ params: Object, _ store: SnapshotStore)
  async throws -> Object
{
  switch method {
  case "ping": return ["pong": true, "pid": getpid(), "version": "1.0"]
  case "permissions":
    let requestDeadline = requestWorkDeadline(try optionalTimeoutMs(params))
    var access = try permissions(
      promptAccessibility: params.flag("promptAccessibility"),
      promptScreenCapture: params.flag("promptScreenCapture"))
    access.merge(
      try await browserAutomationPermissionReport(
        Discovery().apps, prompt: params.flag("promptAutomation"),
        requestDeadline: requestDeadline)
    ) { _, status in status }
    return access
  case "list": return try await list(params)
  case "observe": return try await observe(params, store, geometry: ObserveGeometry(params))
  case "snapshot":
    let baseline = try diffBaseline(params, store)
    if let raw = params["scope"] as? String, let surface = SurfaceScope(rawValue: raw) {
      return try surfaceSnapshot(surface, params, store)
    }
    return try snapshot(params, Discovery().resolveWindow(params), store, baseline: baseline)
  case "screenshot":
    let w =
      try params["scope"] as? String == "display" || params["displayId"] != nil
      ? nil : Discovery().resolveWindow(params)
    return try await screenshot(params, w)
  case "act": return try await WorkflowRecorder.shared.withHelperAction { try await act(params, store) }
  case "wait": return try await waitFor(params, store)
  case "record_start":
    guard (try? params.flag("allowRecording")) == true,
      let note = params["safetyNote"] as? String,
      !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      throw RPCError(
        .permissionDenied, "Recording requires allowRecording: true and a non-empty safetyNote.")
    }
    let duration = try params.int("maxDurationSec", 1800)
    guard (1...1800).contains(duration) else {
      throw RPCError(.invalidArgument, "maxDurationSec must be an integer from 1 to 1800.")
    }
    try requireAX()
    return try WorkflowRecorder.shared.start(maxDurationSec: duration)
  case "record_status": return WorkflowRecorder.shared.status()
  case "record_stop": return WorkflowRecorder.shared.stop(reason: "requested")
  case "reset_snapshots":
    return ["reset": true, "cleared": store.clear()]
  default: throw RPCError(.invalidArgument, "Unknown RPC method \(method).")
  }
}
private func connect(_ path: String) -> Int32 {
  let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { exit(1) }
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(path.utf8) + [UInt8(0)]
  guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { exit(1) }
  withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
  let length = socklen_t(MemoryLayout<sockaddr_un>.size)
  let rc = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, length) }
  }
  guard rc == 0 else { exit(1) }
  return fd
}
private func disconnectAndExit() -> Never {
  // EOF and SIGTERM must still interrupt the helper when the main thread is busy.
  PendingPasteRestore.shared.restoreOnDisconnect()
  WorkflowRecorder.shared.stop(reason: "disconnect")
  Shortcut.terminateAndExit()
}

private func lines(_ fd: Int32) -> AsyncStream<Data> {
  AsyncStream { continuation in
    DispatchQueue.global().async {
      var buffer = Data()
      var bytes = [UInt8](repeating: 0, count: 8192)
      while true {
        let n = Darwin.read(fd, &bytes, bytes.count)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { disconnectAndExit() }
        buffer.append(contentsOf: bytes[..<n])
        while let newline = buffer.firstIndex(of: 10) {
          continuation.yield(Data(buffer[..<newline]))
          buffer.removeSubrange(...newline)
        }
      }
    }
  }
}
private func emit(_ response: Object, _ fd: Int32) {
  guard
    var data = try? JSONSerialization.data(
      withJSONObject: response, options: [.withoutEscapingSlashes])
  else { exit(1) }
  data.append(10)
  data.withUnsafeBytes { raw in
    var offset = 0
    while offset < raw.count {
      let n = Darwin.write(fd, raw.baseAddress?.advanced(by: offset), raw.count - offset)
      if n < 0 && errno == EINTR { continue }
      guard n > 0 else { disconnectAndExit() }
      offset += n
    }
  }
}
@main enum MacuseHelper {
  @MainActor static func main() {
    signal(SIGPIPE, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termination.setEventHandler { disconnectAndExit() }
    termination.resume()
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let args = CommandLine.arguments
    let input: Int32
    let output: Int32
    if let i = args.firstIndex(of: "--socket"), args.indices.contains(i + 1) {
      input = connect(args[i + 1])
      output = input
    } else if args.contains("--stdio") {
      input = STDIN_FILENO
      output = STDOUT_FILENO
    } else {
      exit(1)
    }
    let requests = lines(input)
    let store = SnapshotStore()
    Task { @MainActor in
      for await line in requests {
        var id = ""
        do {
          guard let request = (try? JSONSerialization.jsonObject(with: line)) as? Object else {
            throw RPCError(.invalidArgument, "Expected RPC object.")
          }
          id = try request.string("id")
          guard let params = request["params"] as? Object else {
            throw RPCError(.invalidArgument, "Expected params object.")
          }
          let result = try await dispatch(request.string("method"), params, store)
          emit(["id": id, "ok": true, "result": result], output)
        } catch { emit(["id": id, "ok": false, "error": errorFor(error).json], output) }
      }
    }
    withExtendedLifetime(termination) { app.run() }
  }
}
