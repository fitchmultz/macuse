import AppKit
import Darwin
import os

@MainActor func observe(
  _ p: Object, _ store: SnapshotStore, geometry: ObserveGeometry? = nil, pinned: NativeWindow? = nil,
  requestDeadline: DispatchTime? = nil
) async throws -> PendingObservation {
  let requestDeadline = try requestDeadline ?? requestWorkDeadline(optionalTimeoutMs(p))
  let deadline = browserScanDeadline(from: requestDeadline)
  if let deadline, ContinuousClock.now >= deadline {
    throw RPCError(.actionFailed, "Request deadline expired before observation.")
  }
  if p["scope"] as? String == "clipboard" {
    let allowed = ["scope", "clipboard", "safetyNote", "timeoutMs", "cwd", "overwrite", "saveImagePath",
      "includeAx", "screenshot", "ocr", "promptOnFirstUse"]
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
    result.attachScreenshot(try await screenshot(p, nil, crop: geometry?.cropRect, deadline: deadline))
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
    let capture = try await AXWorker.run { try Discovery(deadline: deadline).resolveCaptureWindow(p) }
    var result = PendingObservation(fields: ["window": capture.json], snapshot: nil)
    result.attachScreenshot(try await screenshot(p, capture.window, crop: geometry?.cropRect, deadline: deadline))
    return result
  }
  let w = try await AXWorker.run { try Discovery(deadline: deadline).resolveWindow(p) }
  if let pinned, !sameWindow(w, pinned) {
    throw RPCError(.targetChanged, "Post-action window or process identity changed.")
  }
  let (textSlice, crop) = try await resolveWindowReferences(
    w, prior: prior, textRange: textRange, geometry: geometry)
  let browser: Object?
  if includeBrowserMetadata {
    let depth = try p.int("maxDepth", 24)
    let scripting = try await scriptedBrowserMetadata(for: [w], requestDeadline: requestDeadline)
    browser = await AXWorker.run {
      browserMetadata(
        w, maxDepth: depth, scripting: w.id.flatMap { scripting[$0] } ?? [:],
        deadline: deadline)
    }
  } else {
    browser = nil
  }
  var result: PendingObservation
  if includeAx && wantScreenshot && !annotate && crop == nil && geometry?.cropRef == nil {
    async let ax = snapshot(p, w, prior: prior, baseline: baseline, deadline: deadline)
    async let image = screenshot(p, w, deadline: deadline)
    result = try await ax.withAXText()
    result.attachScreenshot(try await image)
  } else {
    var marks: [ScreenshotMark]?
    if includeAx {
      result = try await snapshot(
        p, w, prior: prior, collectMarks: annotate ? { marks = $0 } : nil,
        baseline: baseline, deadline: deadline).withAXText()
    } else {
      result = PendingObservation(fields: ["window": w.json], snapshot: nil)
    }
    if wantScreenshot {
      // Measure live elements after the batch and any AX projection, right before capture.
      let bounds: CGRect?
      if case .live(let selector, let manual) = geometry?.cropRef {
        bounds = try await selector.cropBounds(in: w, manual: manual, requestDeadline: requestDeadline)
      } else {
        bounds = crop
      }
      let image = try await screenshot(p, w, crop: bounds, marks: marks, deadline: deadline)
      if geometry?.cropRef != nil {
        try await AXWorker.run {
          guard axFrame(w.el) == w.frame else {
            throw RPCError(.targetChanged, "Window frame changed while capturing cropRef. Observe again.")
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
private let actionChanges =
  treeChanges + [
    kAXWindowCreatedNotification, kAXWindowMovedNotification,
    kAXWindowResizedNotification, kAXFocusedUIElementChangedNotification,
    kAXSelectedTextChangedNotification, kAXSelectedRowsChangedNotification,
    kAXRowCountChangedNotification, kAXRowExpandedNotification, kAXRowCollapsedNotification,
    kAXWindowMiniaturizedNotification, kAXWindowDeminiaturizedNotification,
  ]

@MainActor private func act(_ request: RPCRequest, _ sessionStore: SnapshotStore) async throws -> Object {
  let p = request.params
  let allowFocus = try p.flag("allowFocus", true)
  let settleMs = try p["settleMs"] == nil ? 0 : p.milliseconds("settleMs")
  let requestDeadline = requestWorkDeadline(try optionalTimeoutMs(p))
  let windowDeadline = browserScanDeadline(from: requestDeadline)
  let observePlan = try ActObservePlan(p)
  try observePlan.options.validateWalkLimits()
  let captureAfter = observePlan.captureAfter
  let actions = try request.actions.get()
  let wake = settleMs > 0 ? AXWake() : nil
  let watchesFocus = actions.contains { GlobalAction.rawInput.contains($0.0) }
  let focusWake = watchesFocus ? (wake ?? AXWake()) : nil
  focusWake?.watchWorkspaceLifecycle(pid: nil)
  defer { (wake ?? focusWake)?.invalidate() }
  var watches = Set<AXWatch>()
  func arm(_ entries: [(pid: pid_t, elements: [AXUIElement])]) {
    guard let wake else { return }
    for entry in entries {
      for el in entry.elements {
        watches.formUnion(AXWatch.on(axPid(el) ?? entry.pid, el, actionChanges))
      }
    }
    wake.setWatches(Array(watches))
  }
  func arm(_ pid: pid_t, _ elements: [AXUIElement]) { arm([(pid: pid, elements: elements)]) }
  var surfaceOwners = [pid_t: String]()
  var launches = [BatchLaunch]()
  var launchTarget: BatchLaunch?
  let store = sessionStore.actionInputs(for: request, observeOptions: observePlan.options)
  let sharedRead = request.isRead
  @MainActor func lookup<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
    guard sharedRead else { return try work() }
    let result = try await AXWorker.run(work)
    try Task.checkCancellation()
    return result
  }
  @MainActor func resolveActionWindow(_ target: Object) async throws -> NativeWindow {
    try await lookup { try Discovery(deadline: windowDeadline).resolveWindow(target) }
  }
  @MainActor func sampleFocus(_ pid: pid_t?) async throws -> FocusState {
    try await lookup { focusState(pid) }
  }
  let typedActions = actions.map { kind, action -> (String, Object) in
    var args = action
    args["allowFocus"] = allowFocus
    args["snapshotId"] = p["snapshotId"]
    if let cwd = p["cwd"] { args["cwd"] = cwd }
    // A tile's destination belongs to that step, not the batch's pointer coordinate space.
    if kind != "window_tile", let display = p["displayId"] { args["displayId"] = display }
    if ["app_activate", "app_hide", "app_unhide", "app_quit"].contains(kind),
      args["app"] == nil, args["pid"] == nil
    {
      args["app"] = p["app"]
      args["pid"] = p["pid"]
    }
    return (kind, args)
  }
  let liveRefs = try typedActions.map { try LiveActionRef($0.1) }
  let hasLaunchApp = typedActions.contains(where: { $0.0 == GlobalAction.launchApp.rawValue })
  let launchBeforeWindow = GlobalAction.launchesBeforeWindowAction(typedActions)
  let needsLiveWindow =
    observePlan.captureAfter || settleMs > 0
    || typedActions.contains(where: { $0.0 != "wait" && GlobalAction.needsWindow($0.0, $0.1, target: p) })
  var steps = [Object]()
  var target = p
  var pinned: NativeWindow?
  var priorWindow: WindowSnapshot?
  var surface: SurfaceSnapshot?
  if p["snapshotId"] != nil {
    let id = try p.string("snapshotId")
    switch try store.get(id) {
    case .window(let prior):
      priorWindow = prior
      try prior.validateExplicitTarget(target)
      target["windowId"] = prior.windowId
      target["pid"] = prior.pid
      if let app = target["app"] {
        _ = try Discovery().resolveApp(["app": app, "pid": prior.pid])
      }
    case .surface(let snapshot):
      if (snapshot.scope == .dock || snapshot.scope == .notifications)
        && (p["pid"] != nil || p["app"] != nil)
      {
        throw RPCError(
          .invalidArgument,
          "scope: \"\(snapshot.scope.rawValue)\" actions do not take app or pid.")
      }
      if p["pid"] != nil { _ = try p.integer("pid", as: pid_t.self) }
      if p["app"] != nil {
        guard try !p.string("app").isEmpty else {
          throw RPCError(.invalidArgument, "Empty app selector.")
        }
      }
      surface = snapshot
      target["scope"] = snapshot.scope.rawValue
    }
  }
  if (surface != nil || priorWindow?.menuBar != nil), liveRefs.contains(where: { $0 != nil }) {
    throw RPCError(.invalidArgument, "Live refs require a window snapshot.")
  }
  let (preflightTarget, waits, drags) = try GlobalAction.preflightTarget(
    for: typedActions, baseTarget: target, store: store, priorWindow: priorWindow)
  if surface != nil, preflightTarget["windowId"] != nil || target["displayId"] != nil {
    throw RPCError(.invalidArgument, "Surface actions cannot target a window or display.")
  }
  if let priorWindow, !launchBeforeWindow, needsLiveWindow, liveRefs[0] == nil, drags[0] == nil,
    typedActions[0].0 != "wait"
  {
    let live = try await resolveActionWindow(target)
    try priorWindow.validate(live)
    pinned = live
  }
  try observePlan.preflightLiveWindow(
    topParams: p, actions: typedActions, preflightTarget: preflightTarget, target: &target,
    pinned: &pinned, surface: surface, priorWindow: priorWindow, store: store)
  let displayTarget = observePlan.targetsDisplay(preflightTarget)
  let hasTarget =
    target["windowId"] != nil || target["pid"] != nil || target["app"] != nil
    || surface != nil || displayTarget
  if (captureAfter || wake != nil), !hasTarget,
    typedActions.allSatisfy({ !GlobalAction.needsWindow($0.0, $0.1, target: target) }),
    !hasLaunchApp
  {
    throw RPCError(
      .invalidArgument,
      "Targetless global actions have no post-action target to observe or settle. Pass windowId, pid, app, displayId, or snapshotId.")
  }
  var dispatched = false
  var focus = BatchFocus()
  func report(completed: Int) -> Object {
    let change = focus.change
    return [
      "steps": steps, "completedCount": completed, "totalCount": actions.count,
      "dispatched": dispatched,
      "focusBefore": nullable(focus.first?.json), "focusAfter": nullable(focus.last?.json),
      "focusChanged": nullable(change?.any), "userFocusChanged": nullable(change?.user),
    ]
  }
  var keyboardRecipient = KeyboardRecipient()
  var pendingFocusCheck:
    (stepIndex: Int, pid: pid_t?, before: FocusState, revision: UInt64, deadline: ContinuousClock.Instant)?
  func applyFocusUpdate(_ sampled: FocusState, toStep index: Int, before: FocusState) {
    let change = before.change(to: sampled)
    steps[index]["focusAfter"] = sampled.json
    steps[index]["focusChanged"] = nullable(change.any)
    steps[index]["userFocusChanged"] = nullable(change.user)
  }
  @MainActor func awaitPendingFocus(
    pid: pid_t?, before: FocusState, revision startRevision: UInt64,
    deadline end: ContinuousClock.Instant
  ) async throws -> FocusState? {
    guard let focusWake else { return nil }
    var revision = startRevision
    let requestDeadline = browserScanDeadline(from: requestDeadline)
    let deadline = min(requestDeadline ?? end, end)
    var latest: FocusState?
    while !Task.isCancelled && ContinuousClock.now < deadline {
      do { try await focusWake.wait(after: revision, until: deadline) }
      catch is CancellationError { break }
      revision = focusWake.revision
      let sampled = try await sampleFocus(pid)
      latest = sampled
      if before.change(to: sampled).user == true { break }
    }
    return latest
  }
  @MainActor func flushPendingFocus() async {
    guard let pending = pendingFocusCheck, focus.change?.user != true,
      let delayed = try? await awaitPendingFocus(
        pid: pending.pid, before: pending.before, revision: pending.revision,
        deadline: pending.deadline)
    else { return }
    // A background event can activate its recipient shortly after postToPid returns.
    // Waiting at most once at batch exit avoids stalling every step in a multi-step batch.
    _ = focus.record(nil, delayed)
    if pending.stepIndex == steps.count - 1 {
      applyFocusUpdate(delayed, toStep: pending.stepIndex, before: pending.before)
    }
  }
  for ((kind, input), liveRef) in zip(typedActions, liveRefs) {
    var action = input
    try Task.checkCancellation()
    let dispatch = ActionDispatch(following: typedActions.dropFirst(steps.count + 1))
    defer { if !isPassiveStep(kind) { Screenshot.invalidateCache(afterAction: true) } }
    var pid: pid_t?
    var before: FocusState?
    var details: Object = [:]
    var focusRev: UInt64?
    func isPendingBackgroundInput(sent: Bool, after: FocusState?) -> Bool {
      guard sent, focusWake != nil, focusRev != nil, let before, let after, before.pid != pid,
        details["method"] == nil,
        details["delivery"] as? String == "background" || dispatch.postedBackgroundInput
      else { return false }
      return before.change(to: after).user != true
    }
    do {
      if !launches.isEmpty, kind != "launch_app", action["windowId"] == nil {
        if GlobalAction.needsWindow(kind, action, target: target) {
          if pinned == nil, launchTarget == nil {
            launchTarget = try BatchLaunch.bind(&target, from: launches)
          }
        } else if action["app"] != nil {
          try BatchLaunch.bind(&action, from: launches)
        }
      }
      if let wait = waits[steps.count] {
        pid = pinned?.pid ?? wait.snapshots.pinnedSnapshot?.pid ?? target["pid"] as? pid_t
        before = focusState(pid)
        try await wait.runStep(
          target: target, pinned: &pinned, requestDeadline: requestDeadline, details: &details)
        wait.advanceTarget(&target, pinned: pinned)
      } else if let surface {
        if kind == "sleep" {
          before = focusState(nil)
          try await delay(ms: action.integer("ms"))
          details = [:]
        } else {
          let ref = try action.string(kind == "drag" ? "fromRef" : "ref")
          pid = surface.elements[ref]?.owner.pid
          before = try await sampleFocus(pid)
          let filter: pid_t? = try p["pid"] == nil ? nil : p.integer("pid")
          @MainActor func resolve(_ ref: String) async throws -> SurfaceItem {
            let item = try await lookup {
              try surface.resolve(ref, pidFilter: filter, access: ElementAccess(kind))
            }
            if let app = p["app"] {
              _ = try Discovery().resolveApp(["app": app, "pid": item.owner.pid])
            }
            if captureAfter { surfaceOwners[item.owner.pid] = item.owner.birth }
            if wake != nil {
              arm(item.owner.pid, item.owner.watchElements(element: item.stored.el))
            }
            return item
          }
          let item = try await resolve(ref)
          let toItem = try await kind == "drag" && action["toRef"] != nil
            ? resolve(action.string("toRef")) : nil
          if GlobalAction.rawInput.contains(kind) { focusRev = focusWake?.revision }
          details = try await dispatchSurfaceAction(
            kind, action, item, dispatch, toItem: toItem, requestDeadline: requestDeadline)
        }
      } else {
        var w: NativeWindow?
        var liveMatch: LiveActionRef.Match?
        var liveDrag: ResolvedDrag?
        if let drag = drags[steps.count] {
          let deadline = dispatch.beginLiveLookup(kind, requestDeadline: requestDeadline)
          let found = try await drag.resolve(
            target: target, pinned: pinned, deadline: deadline,
            resolveWindow: { try Discovery(deadline: deadline).resolveWindow($0, childRole: $1) })
          pinned = found.from.parent
          w = found.from.window
          liveDrag = found
        } else if let liveRef {
          let deadline = dispatch.beginLiveLookup(kind, requestDeadline: requestDeadline)
          let found = try await liveRef.resolve(
            target: target, pinned: pinned, prior: priorWindow, deadline: deadline,
            resolveWindow: { try Discovery(deadline: deadline).resolveWindow($0, childRole: $1) })
          pinned = found.parent
          w = found.window
          liveMatch = found.match
        } else if GlobalAction.needsWindow(kind, action, target: target) {
          if kind == GlobalAction.openURL.rawValue {
            let explicit: CGWindowID = try action.integer("windowId")
            if target["windowId"] != nil, try target.integer("windowId", as: CGWindowID.self) != explicit {
              throw RPCError(.invalidArgument, "open_url.windowId must match the action batch's windowId.")
            }
            target["windowId"] = explicit
          }
          let live = try await resolveActionWindow(target)
          if let pinned, !sameWindow(live, pinned) {
            throw RPCError(.targetChanged, "Target window changed during batch.")
          }
          w = live
          pinned = live
        }
        // Keep snapshot validation and subsequent actions pinned to the parent.
        let keyboardChild = try keyboardRecipient.followUp(
          kind, action, liveChild: liveRef?.childRole == nil ? nil : w
        ) { role in
          try Discovery(deadline: windowDeadline).resolveWindow(target, childRole: role)
        }
        if let w = keyboardChild ?? w, let pinned {
          pid = w.pid
          target["pid"] = pinned.pid
          target["windowId"] = pinned.id
          if wake != nil { arm(w.pid, [w.el, appAX(w.pid)]) }
        }
        before = try await sampleFocus(pid)
        if GlobalAction.rawInput.contains(kind) { focusRev = focusWake?.revision }
        details = try await dispatchAction(
          kind, action, w, store, dispatch, liveMatch: liveMatch, liveDrag: liveDrag,
          keyboardChild: keyboardChild,
          requestDeadline: requestDeadline
        ) { el in
          if let w, wake != nil { arm(w.pid, [el]) }
        }
        if let openedPid = details["pid"] as? pid_t {
          if kind == "launch_app" {
            launches.append(BatchLaunch(pid: openedPid, selector: try action.string("app"), result: details))
          }
          if wake != nil, ["launch_app", "open_url", "open_file"].contains(kind) {
            arm(openedPid, [appAX(openedPid)])
          }
        }
      }
      let sent = dispatch.sent || details["dispatched"] as? Bool == true
      let after = try await sampleFocus(pid)
      let change = focus.record(before, after)
      if isPendingBackgroundInput(sent: sent, after: after), let before, let rev = focusRev {
        pendingFocusCheck = (
          steps.count, pid, before, rev, ContinuousClock.now + .milliseconds(40)
        )
      }
      dispatched = dispatched || sent
      steps.append(
        details.merging([
          "dispatched": sent,
          "type": kind, "status": "ok", "focusBefore": nullable(before?.json), "focusAfter": after.json,
          "focusChanged": nullable(change?.any), "userFocusChanged": nullable(change?.user),
        ]) { a, _ in a })
    } catch {
      let e = errorFor(error)
      let step = e.stepFailure(sent: dispatch.sent || details["dispatched"] as? Bool == true)
      // A cancelled focus lookup must not replace the action's error or dispatch evidence.
      let after = try? await sampleFocus(pid)
      let change = after.flatMap { focus.record(before, $0) }
      if isPendingBackgroundInput(sent: step.dispatched, after: after), let before, let rev = focusRev {
        pendingFocusCheck = (
          steps.count, pid, before, rev, ContinuousClock.now + .milliseconds(40)
        )
      }
      var failure: Object = [
        "type": kind, "status": step.status, "dispatched": step.dispatched, "error": e.json,
        "focusBefore": nullable(before?.json), "focusAfter": nullable(after?.json),
        "focusChanged": nullable(change?.any), "userFocusChanged": nullable(change?.user),
      ]
      failure.merge(details) { existing, _ in existing }
      dispatched = dispatched || step.dispatched
      steps.append(failure)
      await flushPendingFocus()
      var result = report(completed: steps.count - 1).merging([
        "isError": true, "error": e.json, "summary": e.message,
      ]) { a, _ in a }
      if e.code == .unknownOutcome { result["outcome"] = "unknown" }
      else if !dispatched { result["outcome"] = "not_dispatched" }
      return result
    }
  }
  var result: Object = ["isError": false]
  let windowClosed = steps.contains(where: { $0["closed"] as? Bool == true })
  if windowClosed && captureAfter {
    result["observationSkipped"] = "window_closed"
  }
  let runCapture = captureAfter && !windowClosed
  if wake != nil || runCapture {
    do {
      if !displayTarget, pinned == nil, launchTarget == nil {
        launchTarget = try BatchLaunch.bind(&target, from: launches, defaultToLast: true)
      }
      if let wake {
        if let surface {
          if surfaceOwners.isEmpty {
            arm(try surface.settleWatchTargets(filterParams: p))
          }
        } else if let pinned {
          arm(pinned.pid, windowClosed ? [appAX(pinned.pid)] : [pinned.el, appAX(pinned.pid)])
        } else if !displayTarget && launchTarget == nil && !windowClosed {
          // A sleep-only or global-action batch has no pinned window yet; pin and watch the requested target.
          let live = try Discovery(deadline: windowDeadline).resolveWindow(target)
          pinned = live
          target["windowId"] = live.id
          target["pid"] = live.pid
          arm(live.pid, [live.el, appAX(live.pid)])
        }
        result["settle"] = try await wake.settle(milliseconds: settleMs)
      }
      if runCapture {
        if pinned == nil { try launchTarget?.validate() }
        for (pid, birth) in surfaceOwners where (try? processBirthToken(pid: pid)) != birth {
          throw RPCError(.targetChanged, "Post-action process identity changed.")
        }
        let observeParams = observePlan.buildObserveParams(
          topParams: p, target: target, surface: surface, priorWindow: priorWindow)
        let geometry = try ObserveGeometry(observeParams)
        let observation = try await observe(
          observeParams, store, geometry: geometry, pinned: pinned,
          requestDeadline: requestDeadline).retain(in: sessionStore)
        result.merge(observation) { a, _ in a }
        var metadata = observation.filter {
          ["snapshotId", "scope", "truncated", "truncatedReasons", "visitedCount"].contains($0.key)
        }
        if var image = observation["screenshot"] as? Object {
          image.removeValue(forKey: "base64")
          image.removeValue(forKey: "data")
          metadata["screenshot"] = image
        }
        result["observationAfter"] = metadata
      }
    } catch {
      let e = errorFor(error)
      result["isError"] = true
      result["error"] = e.json
      result["summary"] = e.message
    }
    // The app may take focus after dispatch, even if the follow-up observation failed.
    if let after = try? await sampleFocus(focus.last?.target) {
      _ = focus.record(nil, after)
      if let pending = pendingFocusCheck, pending.stepIndex == steps.count - 1,
        pending.before.change(to: after).user == true
      {
        applyFocusUpdate(after, toStep: pending.stepIndex, before: pending.before)
      }
    }
  } else {
    await flushPendingFocus()
  }
  return report(completed: steps.count).merging(result) { a, _ in a }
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
      try await browserAutomationPermissionReport(apps, prompt: true, requestDeadline: requestDeadline)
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
    guard let inventories = await AXWorker.run({
      discovery.windows(for: apps, includeOffSpace: includeOffSpace, targeted: targeted)
    }) else { throw CancellationError() }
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
        || !cgOnly.contains(where: { $0["visibility"] as? String == WindowVisibility.onScreen.rawValue })
    {
      throw failure.error
    }
    typealias BrowserWindows = (pid: pid_t, windows: [NativeWindow], scripted: [CGWindowID: Object])
    let scripted = try await withThrowingTaskGroup(of: BrowserWindows.self) { group in
      for app in browserApps {
        group.addTask {
          let metadata = try await scriptedBrowserMetadata(
            for: app.windows, promptOnFirstUse: prompts.automation == .firstUse,
            requestDeadline: requestDeadline)
          return (app.pid, app.windows, metadata)
        }
      }
      return try await group.reduce(into: [BrowserWindows]()) { $0.append($1) }
    }
    let deadline = browserScanDeadline(from: requestDeadline)
    let browser = await browserMetadataForApps(scripted, deadline: deadline)
    try Task.checkCancellation()
    var records = cgOnly.filter { $0["isOnScreen"] as? Bool == true }
    for window in windows {
      var json = window.json
      if includeBrowserTabs, window.role == kAXWindowRole {
        if let id = window.id {
          json["browser"] = browser[id]
        } else if BrowserFamily(app: window.app) != nil {
          // AX can expose a browser window without a matching Core Graphics ID.
          json["browser"] = await AXWorker.run { browserMetadata(window, deadline: deadline) }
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

@MainActor private func dispatch(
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
  case "shutdown": return ["shutdown": true]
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
      return try await scanSurfaceAsync(surface, params, deadline: deadline).observation.retain(in: store)
    }
    let prior = try windowReferenceSnapshot(params, store, baseline: baseline)
    let window = try await AXWorker.run { try Discovery(deadline: deadline).resolveWindow(params) }
    return try await snapshot(params, window, prior: prior, baseline: baseline, deadline: deadline)
      .retain(in: store)
  case "screenshot":
    let deadline = browserScanDeadline(from: requestWorkDeadline(try optionalTimeoutMs(params)))
    let display = params["scope"] as? String == "display" || params["displayId"] != nil
    let w = try await display ? nil : AXWorker.run {
      try Discovery(deadline: deadline).resolveCaptureWindow(params).window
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
    do { return try await trace.next() }
    catch is CancellationError {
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

private func helperBuildTag() -> String {
  let bundle = Bundle.main
  if let tag = ProcessInfo.processInfo.environment["MACUSE_BUILD_TAG"]
    ?? bundle.object(forInfoDictionaryKey: "MacuseBuildTag") as? String
  { return tag }
  let attribute = "com.fitchmultz.macuse.build-hash"
  let length = getxattr(bundle.bundlePath, attribute, nil, 0, 0, XATTR_NOFOLLOW)
  if length > 0 {
    var bytes = [UInt8](repeating: 0, count: length)
    if getxattr(bundle.bundlePath, attribute, &bytes, length, 0, XATTR_NOFOLLOW) == length {
      return String(decoding: bytes, as: UTF8.self)
    }
  }
  return bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "development"
}

private func disconnectAndExit() -> Never {
  PendingPasteRestore.shared.restoreOnDisconnect()
  WorkflowRecorder.shared.disconnect()
  Shortcut.terminateAndExit()
}

// Matches MAX_RPC_FRAME_BYTES in lib/native-client.mjs (above Node's constants.MAX_STRING_LENGTH
// for Apple Events browser_page payloads in lib/browser-pages.mjs) while bounding untrusted input.
private let maxRPCFrameBytes = 512 * 1024 * 1024

/// A single serial input source owns the frame buffer. Only the new chunk is
/// searched for delimiters, even when a request spans many reads.
private final class RPCSession: @unchecked Sendable {
  let store = SnapshotStore()
  @MainActor var focus: FocusTrace?
  let info: Object
  let recording = WorkflowRecorder.Session()
  var barrier: RPCQueue.Barrier { requests.barrier }
  private let requests: RPCQueue
  private let writer: ResponseWriter
  private let daemon: Daemon?
  private var frame = Data()
  private var bytes = [UInt8](repeating: 0, count: 64 * 1024)

  init(input: Int32, output: Int32, info: Object, daemon: Daemon? = nil) {
    self.info = info
    self.daemon = daemon
    requests = RPCQueue(barrier: daemon?.barrier ?? RPCQueue.Barrier())
    writer = ResponseWriter(output)
    if input == output {
      writer.send(info.merging(["hello": true]) { a, _ in a })
    }
    let queue = DispatchQueue(label: "macuse.rpc.read", qos: .userInitiated)
    let source = DispatchSource.makeReadSource(fileDescriptor: input, queue: queue)
    source.setEventHandler { [self] in
      let n = Darwin.read(input, &bytes, bytes.count)
      if n < 0 && (errno == EINTR || errno == EAGAIN) { return }
      guard n > 0 else { source.cancel(); return }
      var start = 0
      for i in 0..<n where bytes[i] == 10 {
        if i - start > maxRPCFrameBytes - frame.count {
          rejectOversizedFrame(source)
          return
        }
        frame.append(contentsOf: bytes[start..<i])
        receive(frame)
        frame.removeAll(keepingCapacity: true)
        start = i + 1
      }
      if n - start > maxRPCFrameBytes - frame.count {
        rejectOversizedFrame(source)
        return
      }
      frame.append(contentsOf: bytes[start..<n])
    }
    source.setCancelHandler { [self] in
      guard let daemon else { disconnectAndExit() }
      let tasks = requests.cancelAll()
      writer.close()
      Task { @MainActor in
        for task in tasks { await task.value }
        await focus?.invalidate()
        _ = store.clear()
        daemon.disconnected(recording)
      }
    }
    source.resume()
  }

  private func rejectOversizedFrame(_ source: DispatchSourceRead) {
    frame.removeAll(keepingCapacity: false)
    source.suspend()
    let finished = OSAllocatedUnfairLock(initialState: false)
    let finish = {
      guard finished.withLock({ let first = !$0; $0 = true; return first }) else { return }
      source.cancel()
      source.resume()
    }
    let error = RPCError(
      .invalidArgument,
      "RPC frame exceeds maximum size of \(maxRPCFrameBytes) bytes.")
    writer.send(["id": "", "ok": false, "error": error.json], completion: finish)
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(100), execute: finish)
  }

  private func receive(_ line: Data) {
    var id = ""
    do {
      guard let request = (try? JSONSerialization.jsonObject(with: line)) as? Object else {
        throw RPCError(.invalidArgument, "Expected RPC object.")
      }
      if let cancel = request["cancel"] as? String {
        requests.cancel(cancel)
        return
      }
      id = try request.string("id")
      let method = try request.string("method")
      guard let params = request["params"] as? Object else {
        throw RPCError(.invalidArgument, "Expected params object.")
      }
      let rpc = RPCRequest(method, params)
      requests.enqueue(id: id, request: rpc) { [self, id] in
        do {
          try Task.checkCancellation()
          let result = try await PermissionPrompt.$request.withValue(PermissionPrompt.override(params)) {
            try await dispatch(rpc, self)
          }
          let response: Object = ["id": id, "ok": true, "result": result]
          if method == "shutdown" {
            await withCheckedContinuation { done in
              writer.send(response) { done.resume() }
            }
            daemon?.stop()
            disconnectAndExit()
          }
          writer.send(response)
        } catch { writer.send(["id": id, "ok": false, "error": errorFor(error).json]) }
      }
    } catch { writer.send(["id": id, "ok": false, "error": errorFor(error).json]) }
  }
}

private struct BoundSocket {
  let fd: Int32
  let dev: dev_t
  let ino: ino_t
}

private func withUnixAddress<T>(
  _ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T
) -> T {
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(path.utf8) + [UInt8(0)]
  guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { exit(1) }
  withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
  let length = socklen_t(MemoryLayout<sockaddr_un>.size)
  address.sun_len = UInt8(length)
  return withUnsafePointer(to: &address) { pointer in
    pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, length) }
  }
}

private func withParentDirectoryLock<T>(_ path: String, _ body: () -> T) -> T? {
  let parent = URL(fileURLWithPath: path).deletingLastPathComponent()
  let directory = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
  guard directory >= 0 else { return nil }
  defer { close(directory) }
  var result: Int32
  repeat {
    result = flock(directory, LOCK_EX)
  } while result < 0 && errno == EINTR
  guard result == 0 else { return nil }
  return body()
}

private func unlinkSocketIfMatching(_ path: String, dev: dev_t, ino: ino_t) {
  _ = withParentDirectoryLock(path) {
    var entry = stat()
    guard lstat(path, &entry) == 0,
      entry.st_mode & S_IFMT == S_IFSOCK,
      entry.st_dev == dev,
      entry.st_ino == ino
    else { return }
    _ = unlink(path)
  }
}

private func connectUnixSocket(_ path: String) -> Int32 {
  let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { exit(1) }
  withUnixAddress(path) { addr, length in
    guard Darwin.connect(fd, addr, length) == 0 else { exit(1) }
  }
  return fd
}

private func bindUnixSocket(_ path: String) -> BoundSocket {
  let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { exit(1) }
  let identity = withUnixAddress(path) { addr, length in
    // Serialize simultaneous launches through bind/listen, including stale
    // socket recovery. Never replace a regular file or a live endpoint.
    withParentDirectoryLock(path) {
      var entry = stat()
      if lstat(path, &entry) == 0 {
        guard entry.st_mode & S_IFMT == S_IFSOCK else { exit(1) }
        let probe = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard probe >= 0 else { exit(1) }
        defer { close(probe) }
        guard Darwin.connect(probe, addr, length) < 0, errno == ECONNREFUSED,
          unlink(path) == 0 else { exit(1) }
      }
      let mask = umask(0o177)
      let bound = Darwin.bind(fd, addr, length)
      umask(mask)
      var boundStat = stat()
      guard bound == 0, chmod(path, 0o600) == 0, listen(fd, SOMAXCONN) == 0,
        fcntl(fd, F_SETFL, O_NONBLOCK) == 0,
        lstat(path, &boundStat) == 0, boundStat.st_mode & S_IFMT == S_IFSOCK
      else { exit(1) }
      return (boundStat.st_dev, boundStat.st_ino)
    }
  }
  guard let identity else { exit(1) }
  return BoundSocket(fd: fd, dev: identity.0, ino: identity.1)
}

private final class Daemon: @unchecked Sendable {
  let barrier = RPCQueue.Barrier()
  private let queue = DispatchQueue(label: "macuse.daemon")
  private let cancelGroup = DispatchGroup()
  private let fd: Int32
  private let listener: DispatchSourceRead
  private let idleMs = Int(ProcessInfo.processInfo.environment["MACUSE_DAEMON_IDLE_MS"] ?? "") ?? 300_000
  private var idle: DispatchWorkItem?
  private var clients = 0

  init(path: String, info: Object) {
    let bound = bindUnixSocket(path)
    fd = bound.fd
    listener = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
    let cancelGroup = self.cancelGroup
    cancelGroup.enter()
    listener.setEventHandler { [self] in
      let peer = accept(fd, nil, nil)
      guard peer >= 0 else { return }
      var uid: uid_t = 0, gid: gid_t = 0
      guard getpeereid(peer, &uid, &gid) == 0, uid == getuid() else {
        close(peer)
        return
      }
      idle?.cancel()
      idle = nil
      clients += 1
      _ = RPCSession(input: peer, output: peer, info: info, daemon: self)
    }
    listener.setCancelHandler {
      close(bound.fd)
      unlinkSocketIfMatching(path, dev: bound.dev, ino: bound.ino)
      cancelGroup.leave()
    }
    scheduleIdleExit()
    listener.resume()
  }

  func disconnected(_ recording: WorkflowRecorder.Session) {
    queue.async { [self] in
      WorkflowRecorder.shared.disconnect(recording)
      clients -= 1
      if clients == 0 { scheduleIdleExit() }
    }
  }

  private func scheduleIdleExit() {
    guard idleMs > 0, !WorkflowRecorder.shared.isRecording else { return }
    let work = DispatchWorkItem { [self] in
      guard clients == 0, !WorkflowRecorder.shared.isRecording else { return }
      listener.cancel()
      DispatchQueue.global().async { [self] in
        cancelGroup.wait()
        disconnectAndExit()
      }
    }
    idle = work
    queue.asyncAfter(deadline: .now() + .milliseconds(idleMs), execute: work)
  }

  func stop() {
    listener.cancel()
    cancelGroup.wait()
  }
}

@main enum MacuseHelper {
  @MainActor static func main() {
    signal(SIGPIPE, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    _ = NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: nil
    ) { _ in Screenshot.invalidateCache() }
    let args = CommandLine.arguments
    let daemonMode = args.contains("--daemon-socket")
    let info: Object = [
      "pid": getpid(), "buildTag": helperBuildTag(), "daemon": daemonMode,
      "transport": args.contains("--stdio") ? "stdio" : "socket",
      "appPath": Bundle.main.bundlePath,
    ]
    let daemon: Daemon?
    if let i = args.firstIndex(of: "--daemon-socket"), args.indices.contains(i + 1) {
      daemon = Daemon(path: args[i + 1], info: info)
    } else if let i = args.firstIndex(of: "--socket"), args.indices.contains(i + 1) {
      daemon = nil
      let socket = connectUnixSocket(args[i + 1])
      _ = RPCSession(input: socket, output: socket, info: info)
    } else if args.contains("--stdio") {
      daemon = nil
      _ = RPCSession(input: STDIN_FILENO, output: STDOUT_FILENO, info: info)
    } else {
      exit(1)
    }
    let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termination.setEventHandler {
      daemon?.stop()
      disconnectAndExit()
    }
    termination.resume()
    withExtendedLifetime(termination) { app.run() }
  }
}
