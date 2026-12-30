import AppKit
import Darwin
import os

@MainActor private func captureAlongsideAX(
  _ params: JSONPayload, _ window: NativeWindow, deadline: ContinuousClock.Instant?
) async throws -> JSONPayload {
  try await JSONPayload(screenshot(params.object, window, deadline: deadline))
}

@MainActor func observe(
  _ p: Object, _ store: SnapshotStore, geometry: ObserveGeometry? = nil,
  pinned: NativeWindow? = nil,
  requestDeadline: DispatchTime? = nil
) async throws -> PendingObservation {
  let requestDeadline = try requestDeadline ?? requestWorkDeadline(optionalTimeoutMs(p))
  let deadline = browserScanDeadline(from: requestDeadline)
  if let deadline, ContinuousClock.now >= deadline {
    throw RPCError(.actionFailed, "Request deadline expired before observation.")
  }
  if p["scope"] as? String == "clipboard" {
    let allowed = [
      "scope", "clipboard", "safetyNote", "timeoutMs", "cwd", "overwrite", "saveImagePath",
      "includeAx", "screenshot", "ocr", "promptOnFirstUse",
    ]
    guard Set(p.keys).isSubset(of: allowed), try !p.flag("includeAx"),
      try !p.flag("screenshot"), try !p.flag("ocr"), var request = p["clipboard"] as? Object
    else {
      throw RPCError(
        .invalidArgument,
        "Clipboard scope requires clipboard options and no window or image parameters.")
    }
    if let cwd = p["cwd"] { request["cwd"] = cwd }
    if let overwrite = p["overwrite"] { request["overwrite"] = overwrite }
    return try PendingObservation(fields: readClipboard(request, from: .general), snapshot: nil)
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
    return try await scanSurfaceAsync(surfaceScope, p, deadline: deadline)
      .observationWithCapture(p, deadline: deadline)
  }
  guard ["window", "menubar", "display"].contains(scope) else {
    throw RPCError(.invalidArgument, "Unknown observe scope \(scope).")
  }
  if display {
    var result = PendingObservation(fields: [:], snapshot: nil)
    result.attachScreenshot(
      try await screenshot(p, nil, crop: geometry?.cropRect, deadline: deadline))
    return result
  }
  let prior = try windowReferenceSnapshot(p, store, baseline: baseline)
  let includeAx = try p.flag("includeAx", true)
  let annotate = geometry?.annotate == true
  let wantScreenshot = try CaptureRequest(p).requested
  if scope == "window", p["windowId"] != nil, !includeAx, wantScreenshot,
    !includeBrowserMetadata, !annotate, pinned == nil, prior == nil, baseline == nil,
    textRange == nil, p["snapshotId"] == nil, geometry?.cropRef == nil
  {
    let capture = try await AXWorker.run { [params = JSONPayload(p)] in
      try Discovery(deadline: deadline).resolveCaptureWindow(params.object)
    }
    var result = PendingObservation(fields: ["window": capture.json], snapshot: nil)
    result.attachScreenshot(
      try await screenshot(p, capture.window, crop: geometry?.cropRect, deadline: deadline))
    return result
  }
  let w = try await AXWorker.run { [params = JSONPayload(p)] in
    try Discovery(deadline: deadline).resolveWindow(params.object)
  }
  if let pinned, !sameWindow(w, pinned) {
    throw RPCError(.targetChanged, "Post-action window or process identity changed.")
  }
  let (textSlice, crop) = try await resolveWindowReferences(
    w, prior: prior, textRange: textRange, geometry: geometry)
  let browser: Object?
  if includeBrowserMetadata {
    let depth = try p.int("maxDepth", 24)
    let scripting = try await scriptedBrowserMetadata(for: [w], requestDeadline: requestDeadline)
    browser =
      (await AXWorker.run {
        browserMetadata(
          w, maxDepth: depth, scripting: w.id.flatMap { scripting[$0] } ?? JSONPayload([:]),
          deadline: deadline)
      })?.object
  } else {
    browser = nil
  }
  var result: PendingObservation
  if includeAx && wantScreenshot && !annotate && crop == nil && geometry?.cropRef == nil {
    let params = JSONPayload(p)
    async let image = captureAlongsideAX(params, w, deadline: deadline)
    result = try await snapshot(p, w, prior: prior, baseline: baseline, deadline: deadline)
      .withAXText()
    result.attachScreenshot(try await image.object)
  } else {
    var marks: [ScreenshotMark]?
    if includeAx {
      result = try await snapshot(
        p, w, prior: prior, collectMarks: annotate ? { marks = $0 } : nil,
        baseline: baseline, deadline: deadline
      ).withAXText()
    } else {
      result = PendingObservation(fields: ["window": w.json], snapshot: nil)
    }
    if wantScreenshot {
      // Measure live elements after the batch and any AX projection, right before capture.
      let bounds: CGRect?
      if case .live(let selector, let manual) = geometry?.cropRef {
        bounds = try await selector.cropBounds(
          in: w, manual: manual, requestDeadline: requestDeadline)
      } else {
        bounds = crop
      }
      let image = try await screenshot(p, w, crop: bounds, marks: marks, deadline: deadline)
      if geometry?.cropRef != nil {
        try await AXWorker.run {
          guard axFrame(w.el) == w.frame else {
            throw RPCError(
              .targetChanged, "Window frame changed while capturing cropRef. Observe again.")
          }
        }
      }
      result.attachScreenshot(image)
    }
  }
  if let textSlice {
    result.fields["textSlice"] = textSlice.data
    if let existing = result.fields["axText"] as? String, !existing.isEmpty {
      result.fields["axText"] = existing + "\n" + textSlice.section
    } else {
      result.fields["axText"] = textSlice.text
    }
  }
  if let browser, var window = result.fields["window"] as? Object {
    window["browser"] = browser
    result.fields["window"] = window
  }
  return result
}

@MainActor func list(_ p: Object) async throws -> Object {
  let requestDeadline = requestWorkDeadline(try optionalTimeoutMs(p))
  let query = try ListQuery(p)
  let discovery = Discovery(deadline: browserScanDeadline(from: requestDeadline))
  let kind = p["kind"] as? String
  let apps = try discovery.listApps(p)
  let targeted = p["app"] != nil || p["pid"] != nil
  let singleTarget = targeted && apps.count == 1
  let includeWindows = try p.flag("includeWindows", kind == nil || kind == "windows")
  let includeOffSpace = try p.flag("includeOffSpace")
  let includeBrowserTabs = try p.flag("includeBrowserTabs")
  let prompts = try PermissionRequests(p, onUse: includeWindows ? .onUse : nil)
  var access = prompts.report
  if prompts.automation == .explicit {
    access.merge(
      try await browserAutomationPermissionReport(
        apps, prompt: true, requestDeadline: requestDeadline)
    ) {
      _, status in status
    }
  }
  var result: Object = ["permissions": access]
  if try p.flag("includeApps", kind == nil || kind == "apps") {
    result["apps"] = apps.map(discovery.appInfo)
  }
  if includeWindows {
    try requireAX(.check)
    let minimized = try p.flag("includeMinimized", true)
    var windows = [NativeWindow]()
    var allAxWindowIds = Set<CGWindowID>()
    var unavailable = [(pid: pid_t, error: RPCError)]()
    var browserApps = [(pid: pid_t, windows: [NativeWindow])]()
    guard
      let inventories = await AXWorker.run({
        discovery.windows(for: apps, includeOffSpace: includeOffSpace, targeted: targeted)
      })
    else { throw CancellationError() }
    for (app, inventory) in zip(apps, inventories) {
      try Task.checkCancellation()
      let siblings: [NativeWindow]
      do {
        siblings = try inventory.get()
      } catch let timeout as WindowDiscoveryTimeout {
        unavailable.append((app.processIdentifier, errorFor(timeout)))
        siblings = timeout.partial
      } catch let e as RPCError {
        if !singleTarget, discovery.isSilentSystemDaemon(app, axError: e.axError) { continue }
        unavailable.append((app.processIdentifier, e))
        continue
      }
      allAxWindowIds.formUnion(siblings.compactMap(\.id))
      let shown = siblings.filter {
        (minimized || !$0.minimized) && (includeOffSpace || !$0.isLikelyOffSpace)
      }
      windows += shown
      if includeBrowserTabs, !shown.isEmpty, BrowserFamily(app: app) != nil {
        browserApps.append((app.processIdentifier, shown))
      }
    }
    let cgOnly = discovery.cgOnlyWindows(
      apps: apps, existingWindowIds: allAxWindowIds, includeOffSpace: includeOffSpace)
    if singleTarget, windows.isEmpty, let failure = unavailable.first,
      failure.error.axError == nil
        || !cgOnly.contains(where: {
          $0["visibility"] as? String == WindowVisibility.onScreen.rawValue
        })
    {
      throw failure.error
    }
    typealias BrowserWindows = (
      pid: pid_t, windows: [NativeWindow], scripted: [CGWindowID: JSONPayload]
    )
    let scripted = try await withThrowingTaskGroup(of: BrowserWindows.self) { group in
      for app in browserApps {
        group.addTask {
          let metadata = try await scriptedBrowserMetadata(
            for: app.windows, promptOnFirstUse: prompts.automation == .firstUse,
            requestDeadline: requestDeadline)
          return (app.pid, app.windows, metadata)
        }
      }
      var results: [BrowserWindows] = []
      for try await result in group { results.append(result) }
      return results
    }
    let deadline = browserScanDeadline(from: requestDeadline)
    let browser = try await browserMetadataForApps(scripted, deadline: deadline)
    try Task.checkCancellation()
    var records = cgOnly.filter { $0["isOnScreen"] as? Bool == true }
    for window in windows {
      var json = window.json
      if includeBrowserTabs, window.role == kAXWindowRole {
        if let id = window.id {
          json["browser"] = browser[id]?.object
        } else if BrowserFamily(app: window.app) != nil {
          // AX can expose a browser window without a matching Core Graphics ID.
          json["browser"] =
            (await AXWorker.run { browserMetadata(window, deadline: deadline) })?.object
        }
      }
      records.append(json)
    }
    records.sort { ($0["zOrder"] as? Int ?? .max) < ($1["zOrder"] as? Int ?? .max) }
    if includeOffSpace { records += cgOnly.filter { $0["isOnScreen"] as? Bool == false } }
    result["windows"] = records
    if !unavailable.isEmpty {
      result["unavailable"] = unavailable.map { ["pid": $0.pid, "error": $0.error.json] as Object }
    }
  }
  if try p.flag("includeDisplays", kind == "displays") { result["displays"] = listDisplays() }
  query?.apply(to: &result)
  return result
}

@MainActor func dispatch(
  _ request: RPCRequest, _ session: RPCSession
) async throws -> Object {
  let method = request.method
  let params = request.params
  let store = session.store
  // Reject invalid options before any AX lookup, capture or action dispatch.
  if ["observe", "snapshot", "screenshot", "act", "wait"].contains(method) {
    try params.validateImageLimits()
  }
  if method == "observe" || method == "snapshot" { try params.validateWalkLimits() }
  switch method {
  case "ping": return session.info.merging(["pong": true, "version": "1.0"]) { a, _ in a }
  case "permissions":
    let requestDeadline = requestWorkDeadline(try optionalTimeoutMs(params))
    let prompts = try PermissionRequests(params, onUse: nil)
    var access = prompts.report
    access.merge(
      try await browserAutomationPermissionReport(
        Discovery().apps, prompt: prompts.automation == .explicit,
        requestDeadline: requestDeadline)
    ) { _, status in status }
    return access
  case "list": return try await list(params)
  case "browser_page":
    if request.isRead { return try await browserPage(params) }
    return try await WorkflowRecorder.shared.withHelperAction {
      try await browserPage(params)
    }
  case "observe":
    return try await observe(params, store, geometry: ObserveGeometry(params))
      .retain(in: store)
  case "snapshot":
    let deadline = try observeScanDeadline(params)
    let baseline = try diffBaseline(params, store)
    if let raw = params["scope"] as? String, let surface = SurfaceScope(rawValue: raw) {
      return try await scanSurfaceAsync(surface, params, deadline: deadline).observation.retain(
        in: store)
    }
    let prior = try windowReferenceSnapshot(params, store, baseline: baseline)
    let window = try await AXWorker.run { [params = JSONPayload(params)] in
      try Discovery(deadline: deadline).resolveWindow(params.object)
    }
    return try await snapshot(params, window, prior: prior, baseline: baseline, deadline: deadline)
      .retain(in: store)
  case "screenshot":
    let deadline = browserScanDeadline(from: requestWorkDeadline(try optionalTimeoutMs(params)))
    let display = params["scope"] as? String == "display" || params["displayId"] != nil
    let w =
      try await display
      ? nil
      : AXWorker.run { [params = JSONPayload(params)] in
        try Discovery(deadline: deadline).resolveCaptureWindow(params.object).window
      }
    return try await screenshot(params, w, deadline: deadline)
  case "act":
    if request.isRead { return try await act(request, store) }
    return try await WorkflowRecorder.shared.withHelperAction {
      try await act(request, store)
    }
  case "wait":
    return try await waitFor(params, store, barrier: session.barrier)
  case "focus_next":
    let trace = session.focus ?? FocusTrace()
    session.focus = trace
    do { return try await trace.next() } catch is CancellationError {
      session.focus = nil
      await trace.invalidate()
      throw CancellationError()
    }
  case "record_start":
    let duration = try params.recordingDurationSec()
    try requireAX()
    return try WorkflowRecorder.shared.start(maxDurationSec: duration, owner: session.recording)
  case "record_status": return WorkflowRecorder.shared.status(owner: session.recording)
  case "record_stop":
    return await WorkflowRecorder.shared.stopAsync(reason: "requested", owner: session.recording)
  case "reset_snapshots":
    return ["reset": true, "cleared": store.clear()]
  default: throw RPCError(.invalidArgument, "Unknown RPC method \(method).")
  }
}
