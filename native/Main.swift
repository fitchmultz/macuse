import AppKit
import Darwin

private struct ObserveGeometry {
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
    if scope == "menubar" || scope == "extras", cropRef != nil || cropRect != nil || annotate {
      throw RPCError(.invalidArgument, "Menu bar and extras scopes do not support image geometry.")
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

private func diffBaseline(_ p: Object, _ store: SnapshotStore) throws -> (
  id: String, snapshot: WindowSnapshot
)? {
  guard p["diffFromSnapshotId"] != nil else { return nil }
  let id = try p.string("diffFromSnapshotId")
  let scope = try p["scope"] == nil ? "window" : p.string("scope")
  guard (scope == "window" || scope == "menubar"), p["displayId"] == nil,
    try p.flag("includeAx", true)
  else {
    throw RPCError(
      .invalidArgument, "diffFromSnapshotId requires a window or menu bar AX observation.")
  }
  return (id, try store.get(id).requireWindow())
}

@MainActor private func observe(
  _ p: Object, _ store: SnapshotStore, geometry: ObserveGeometry? = nil
) async throws -> Object {
  let baseline = try diffBaseline(p, store)
  let scope = p["scope"] as? String ?? "window"
  let display = scope == "display" || p["displayId"] != nil
  let includeBrowserMetadata = try p.flag("includeBrowserMetadata")
  if includeBrowserMetadata && (scope != "window" || display) {
    throw RPCError(
      .invalidArgument, "includeBrowserMetadata requires window scope without displayId.")
  }
  if scope == "extras" {
    var result = try extrasSnapshot(p, store)
    result["axText"] = result.removeValue(forKey: "text")
    return result
  }
  let w = try display ? nil : Discovery().resolveWindow(p)
  let annotate = geometry?.annotate == true
  let cropRef = geometry?.cropRef
  var crop = geometry?.cropRect
  var marks: [ScreenshotMark]?
  var result: Object = [:]
  if let w {
    if let cropRef {
      // Resolve before the new AX snapshot can evict the previous one.
      let prior = try store.get(p.string("snapshotId")).requireWindow()
      crop = try prior.cropBounds(cropRef, w)
    }
    let browser = try includeBrowserMetadata ? browserMetadata(p, w) : nil
    result["window"] = w.json
    if try p.flag("includeAx", true) {
      result = try snapshot(
        p, w, store, collectMarks: annotate ? { marks = $0 } : nil, baseline: baseline)
      result["axText"] = result.removeValue(forKey: "text")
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
private func errorFor(_ e: Error) -> RPCError {
  e as? RPCError ?? RPCError(.actionFailed, e.localizedDescription)
}
private func failedStep(_ error: RPCError) -> String {
  switch error.code {
  case .unknownOutcome: return "unknown"
  case .actionFailed, .verificationFailed: return "failed"
  default: return "refused"
  }
}
@MainActor private func act(_ p: Object, _ store: SnapshotStore) async throws -> Object {
  guard try p.flag("allowMutating"), let note = p["safetyNote"] as? String,
    !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  else {
    throw RPCError(
      .permissionDenied, "Mutations require allowMutating: true and a concrete safetyNote.")
  }
  let actions: [Object]
  if let batch = p["actions"] as? [Object] {
    actions = batch
  } else if let single = p["action"] as? Object {
    actions = [single]
  } else if let flat = p["action"] as? String {
    var single = p
    single["type"] = flat
    actions = [single]
  } else {
    throw RPCError(.invalidArgument, "Expected actions.")
  }
  guard !actions.isEmpty else { throw RPCError(.invalidArgument, "Empty actions.") }
  let typedActions = try actions.map { action in (try action.string("type"), action) }
  var steps = [Object]()
  var target = p
  var pinned: NativeWindow?
  var extras: ExtrasSnapshot?
  if let id = p["snapshotId"] as? String {
    switch try store.get(id) {
    case .window(let prior):
      if target["windowId"] == nil {
        target["windowId"] = prior.windowId
        if target["pid"] == nil { target["pid"] = prior.pid }
      }
    case .extras(let snapshot):
      guard target["windowId"] == nil, target["displayId"] == nil,
        try !p.flag("screenshotAfter"), try !p.flag("ocrAfter")
      else {
        throw RPCError(
          .invalidArgument, "Extras actions cannot target a window or capture a screenshot.")
      }
      extras = snapshot
      target["scope"] = "extras"
    }
  }
  func report(completed: Int) -> Object {
    let before = steps.first?["focusBefore"] as? Object
    let after = steps.last?["focusAfter"] as? Object
    return [
      "steps": steps, "completedCount": completed, "totalCount": actions.count,
      "focusBefore": nullable(before), "focusAfter": nullable(after),
      "focusChanged": nullable(
        before.flatMap { start in
          after.map { !NSDictionary(dictionary: start).isEqual(to: $0) }
        }),
    ]
  }
  for (kind, action) in typedActions {
    var pid: pid_t?
    var before: Object?
    do {
      let details: Object
      if let extras {
        guard ["press", "action"].contains(kind) else {
          throw RPCError(
            .invalidArgument, "Extras support only press or action on an observed ref.")
        }
        let ref = try action.string("ref")
        pid = extras.elements[ref]?.owner.pid
        before = focusState(pid)
        let filter: pid_t? = try p["pid"] == nil ? nil : p.integer("pid")
        let extra = try extras.resolveExtra(ref, pidFilter: filter)
        if let app = p["app"] {
          _ = try Discovery().resolveApp(["app": app, "pid": extra.owner.pid])
        }
        details = try dispatchExtra(kind, action, extra)
      } else {
        var w: NativeWindow?
        if kind != "sleep" && kind != "launch_app" {
          let live = try Discovery().resolveWindow(target)
          if let pinned, live.birth != pinned.birth || !CFEqual(live.el, pinned.el) {
            throw RPCError(.targetChanged, "Target window changed during batch.")
          }
          w = live
          pinned = live
          pid = live.pid
          target["pid"] = live.pid
          target["windowId"] = live.id
        }
        before = focusState(pid)
        var args = action
        args["allowFocus"] = p["allowFocus"]
        args["snapshotId"] = p["snapshotId"]
        details = try await dispatchAction(kind, args, w, store)
      }
      let after = focusState(pid)
      steps.append(
        details.merging([
          "type": kind, "status": "ok", "focusBefore": nullable(before), "focusAfter": after,
          "focusChanged": !NSDictionary(dictionary: before ?? [:]).isEqual(to: after),
        ]) { a, _ in a })
    } catch {
      let e = errorFor(error)
      let after = focusState(pid)
      steps.append([
        "type": kind, "status": failedStep(e), "error": e.json, "focusBefore": nullable(before),
        "focusAfter": after,
        "focusChanged": nullable(before.map { !NSDictionary(dictionary: $0).isEqual(to: after) }),
      ])
      return report(completed: steps.count - 1).merging([
        "isError": true, "error": e.json, "summary": e.message,
      ]) { a, _ in a }
    }
  }
  var result = report(completed: steps.count)
  result["isError"] = false
  if try p.flag("observeAfter") || p.flag("screenshotAfter") || p.flag("ocrAfter") {
    do {
      if pinned == nil, let pid = steps.last?["pid"] { target["pid"] = pid }
      target["includeAx"] = try p.flag("observeAfter")
      target["screenshot"] = try p.flag("screenshotAfter")
      target["ocr"] = try p.flag("ocrAfter")
      var observation = try await observe(target, store)
      result.merge(observation) { a, _ in a }
      if var image = observation["screenshot"] as? Object {
        image.removeValue(forKey: "base64")
        observation["screenshot"] = image
      }
      result["observationAfter"] = observation
    } catch {
      result["isError"] = true
      result["error"] = errorFor(error).json
    }
  }
  return result
}

private func matchesElement(_ condition: Object, _ item: Object, _ kind: String) throws -> Bool {
  for key in ["role", "title"] where condition[key] != nil {
    if try item[key] as? String != condition.string(key) { return false }
  }
  if let text = condition["text"] as? String,
    !["title", "description", "value", "identifier"].contains(where: {
      (item[$0] as? String)?.contains(text) == true
    })
  {
    return false
  }
  if kind == "element_value" {
    guard let v = condition["value"] else {
      throw RPCError(.invalidArgument, "element_value needs value.")
    }
    return sameValue(v, item["value"])
  }
  if kind == "element_enabled" { return item["enabled"] as? Bool == true }
  return true
}
@MainActor private func waitFor(_ p: Object, _ store: SnapshotStore) async throws -> Object {
  guard let condition = p["condition"] as? Object else {
    throw RPCError(.invalidArgument, "Expected condition object.")
  }
  let kind = try condition.string("kind")
  let clock = ContinuousClock()
  let start = clock.now
  let timeout = try p.int("timeoutMs", 10_000)
  let interval = max(50, try p.int("intervalMs", 150))
  guard timeout >= 0 else { throw RPCError(.invalidArgument, "Negative timeout.") }
  let deadline = start.advanced(by: .milliseconds(timeout))
  let transient = SnapshotStore()
  if let id = p["snapshotId"] as? String { _ = try store.get(id).requireWindow() }
  if let id = condition["snapshotId"] as? String { _ = try store.get(id).requireWindow() }
  var expected: (WindowSnapshot, StoredElement)?
  if condition["ref"] != nil {
    let s = try store.get(condition.string("snapshotId")).requireWindow()
    guard let e = try s.elements[condition.string("ref")] else {
      throw RPCError(.staleSnapshot, "Unknown condition ref.")
    }
    expected = (s, e)
  }
  var target = p
  if let expected, target["windowId"] == nil {
    target["windowId"] = expected.0.windowId
    if target["pid"] == nil { target["pid"] = expected.0.pid }
  }
  var identity: NativeWindow?
  while true {
    var observation: Object = [:]
    var matched = false
    var matchedAx: AXUIElement?
    var window: NativeWindow?
    do { window = try Discovery().resolveWindow(target) } catch let e as RPCError
      where e.code == .targetNotFound
    { observation["window"] = NSNull() }
    if let w = window {
      if let identity, w.birth != identity.birth || !CFEqual(w.el, identity.el) {
        throw RPCError(.targetChanged, "Window identity changed while waiting.")
      }
      identity = w
      target["windowId"] = w.id
      target["pid"] = w.pid
      observation["window"] = w.json
    }
    switch kind {
    case "window_present": matched = window != nil
    case "window_absent": matched = window == nil
    case "title_contains", "document_contains":
      let text = try condition.string("text")
      matched =
        (kind == "title_contains" ? window?.title : window?.document)?.contains(text) == true
    case "element_present", "element_absent", "element_value", "element_enabled":
      if let w = window {
        if let expected { try expected.0.validate(w) }
        let scan = try snapshot(["compact": false], w, transient)
        let s = try transient.get(scan.string("snapshotId")).requireWindow()
        let items = scan["elements"] as? [Object] ?? []
        let item = try items.first { item in
          if let expected {
            guard let ref = item["ref"] as? String, let actual = s.elements[ref],
              CFEqual(actual.el, expected.1.el)
            else { return false }
          }
          return try matchesElement(condition, item, kind)
        }
        if var found = item {
          if let ref = found.removeValue(forKey: "ref") as? String {
            matchedAx = s.elements[ref]?.el
          }
          observation["element"] = found
        } else {
          observation["element"] = NSNull()
        }
        matched =
          kind == "element_absent"
          ? (item == nil && scan["truncated"] as? Bool == false) : item != nil
      }
    default: throw RPCError(.invalidArgument, "Unknown wait condition \(kind).")
    }
    var observationError: Object?
    if matched, window != nil,
      try p.flag("includeAx", true) || p.flag("screenshot") || p.flag("ocr")
    {
      do {
        observation.merge(try await observe(target, store)) { _, new in new }
        if let matchedAx, let postId = observation["snapshotId"] as? String,
          let postSnap = try? store.get(postId).requireWindow(),
          let postItems = observation["elements"] as? [Object],
          let rebound = postItems.first(where: { item in
            guard let ref = item["ref"] as? String, let actual = postSnap.elements[ref] else {
              return false
            }
            return CFEqual(actual.el, matchedAx)
          })
        {
          observation["element"] = rebound
        }
      } catch {
        observationError = errorFor(error).json
        observation["error"] = observationError
      }
    }
    let now = clock.now
    let duration = start.duration(to: now).components
    if matched || now >= deadline {
      var result: Object = [
        "matched": matched,
        "elapsedMs": duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000,
        "observation": observation,
      ]
      if let observationError {
        result["isError"] = true
        result["error"] = observationError
      }
      result["screenshot"] = observation.removeValue(forKey: "screenshot")
      result["observation"] = observation
      result["axText"] = observation["axText"]
      return result
    }
    try await clock.sleep(until: min(deadline, now.advanced(by: .milliseconds(interval))))
  }
}

@MainActor private func dispatch(_ method: String, _ params: Object, _ store: SnapshotStore)
  async throws -> Object
{
  switch method {
  case "ping": return ["pong": true, "pid": getpid(), "version": "1.0"]
  case "permissions":
    return try permissions(
      promptAccessibility: params.flag("promptAccessibility"),
      promptScreenCapture: params.flag("promptScreenCapture"))
  case "list": return try list(params)
  case "observe": return try await observe(params, store, geometry: ObserveGeometry(params))
  case "snapshot":
    let baseline = try diffBaseline(params, store)
    if params["scope"] as? String == "extras" { return try extrasSnapshot(params, store) }
    return try snapshot(params, Discovery().resolveWindow(params), store, baseline: baseline)
  case "screenshot":
    let w =
      try params["scope"] as? String == "display" || params["displayId"] != nil
      ? nil : Discovery().resolveWindow(params)
    return try await screenshot(params, w)
  case "act": return try await act(params, store)
  case "wait": return try await waitFor(params, store)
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
private func lines(_ fd: Int32) -> AsyncStream<Data> {
  AsyncStream { continuation in
    DispatchQueue.global().async {
      var buffer = Data()
      var bytes = [UInt8](repeating: 0, count: 8192)
      while true {
        let n = Darwin.read(fd, &bytes, bytes.count)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { exit(0) }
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
      guard n > 0 else { exit(0) }
      offset += n
    }
  }
}
@main enum MacuseHelper {
  @MainActor static func main() {
    signal(SIGPIPE, SIG_IGN)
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
    app.run()
  }
}
