import AppKit

func hasTransientScanFailure(_ reasons: [TruncationReason]) -> Bool {
  reasons.contains(.timeout) || reasons.contains(.axError) || reasons.contains(.webContentNotReady)
}

extension PendingObservation {
  // Observe describes the whole window conservatively. A wait compares the same
  // projection twice, so a repeatable limit still gives usable membership evidence.
  func projectedDiff(from baseline: WindowSnapshot) -> (
    added: [Object]?, removed: [Object]?, changed: [Object]
  )? {
    guard let diff = fields["diff"] as? Object, case .window(let current) = snapshot else {
      return nil
    }
    let changed = diff["changed"] as? [Object] ?? []
    if hasTransientScanFailure(current.truncatedReasons) { return (nil, nil, changed) }
    let added =
      hasTransientScanFailure(baseline.truncatedReasons) ? nil : diff["added"] as? [Object]
    let removed = current.truncated ? current.removed(from: baseline) : diff["removed"] as? [Object]
    return (added, removed, changed)
  }
}

struct ResolvedWaitBranch {
  let parsed: ParsedWaitBranch
  let expected: WaitRef?
  var baseline: (id: String, snapshot: WindowSnapshot)?

  var index: Int { parsed.index }
  var raw: Object { parsed.raw }
  var predicate: WaitPredicate { parsed.predicate }
  var childRole: String? { parsed.childRole }

  func matchesChange(_ candidate: PendingObservation, from baseline: WindowSnapshot) -> Bool {
    if parsed.ref == nil, predicate.role == nil,
      let before = baseline.windowMetadata, let after = candidate.fields["window"] as? Object
    {
      for key in [
        "title", "document", "frame", "isFocused", "isMain", "isMinimized", "isOnScreen",
        "visibility", "isFullScreen",
      ] {
        if !CFEqual((before[key] ?? NSNull()) as CFTypeRef, (after[key] ?? NSNull()) as CFTypeRef) {
          return true
        }
      }
    }
    guard let diff = candidate.projectedDiff(from: baseline) else { return false }
    func accepts(_ record: Object, oldRef: String?) -> Bool {
      (parsed.ref == nil || parsed.ref == oldRef)
        && (predicate.role == nil || predicate.role == record["role"] as? String)
    }
    for change in diff.changed {
      if let element = change["element"] as? Object,
        accepts(element, oldRef: change["beforeRef"] as? String)
      {
        return true
      }
    }
    // Refs are local to a snapshot. A new element can reuse a removed element's ref.
    if diff.added?.contains(where: { accepts($0, oldRef: nil) }) == true { return true }
    return diff.removed?.contains { accepts($0, oldRef: $0["ref"] as? String) } == true
  }
}

extension PendingObservation {
  // A predicate walk can reach past the preview. Keep its actual handle and process pin
  // without expanding the projected records (which also form the baseline for later diffs).
  fileprivate mutating func waitRecord(for element: WaitElement, witness: Object?) -> Object? {
    guard let records = fields["elements"] as? [Object], let current = snapshot else { return nil }
    for record in records {
      guard let key = record["ref"] as? String else { continue }
      let actual: AXUIElement?
      switch current {
      case .window(let window): actual = window.elements[key]?.el
      case .surface(let surface): actual = surface.elements[key]?.stored.el
      }
      if actual == element.el { return record }
    }
    guard var witness else { return nil }
    let ref = "e\(records.count + 1)"
    switch (current, element) {
    case (.window(var window), .window(let stored, let menuBar)) where window.menuBar == menuBar:
      window.elements[ref] = stored
      snapshot = .window(window)
    case (.surface(var surface), .surface(let item)):
      surface.elements[ref] = item
      snapshot = .surface(surface)
    default: return nil
    }
    witness["ref"] = ref
    return witness
  }
}

enum WaitPostMatch {
  case surface(
    scope: SurfaceScope, params: Object, scan: SurfaceObservation?, element: WaitElement?)
  case window(window: NativeWindow, target: Object, childRole: String?, element: WaitElement?)
  case change(window: NativeWindow, pending: PendingObservation)
  case visual(window: NativeWindow, page: OCRPage)
}

struct WaitProbe {
  var observation: Object = [:]
  var matched = false
  var matchedIndex: Int?
  var timedOut = false
  var postMatch: WaitPostMatch?
  var waitPrefix: [AXUIElement: AXBatch]?
  var watches: [AXWatch] = []
  var watchLifecycle = false
  var pid: pid_t?

  mutating func recordTruncation(_ reason: TruncationReason) {
    observation["truncated"] = true
    var reasons = (observation["truncatedReasons"] as? [String]) ?? []
    if !reasons.contains(reason.rawValue) { reasons.append(reason.rawValue) }
    observation["truncatedReasons"] = reasons
  }

  mutating func settle(
    deadline: ContinuousClock.Instant?, waitEnd: ContinuousClock.Instant,
    now: ContinuousClock.Instant, isAnyOf: Bool
  ) -> Bool {
    let missedDeadline = deadline.map { now >= $0 || timedOut } ?? false
    if missedDeadline && matched {
      matched = false
      matchedIndex = nil
      timedOut = true
      postMatch = nil
      observation.removeValue(forKey: "url")
      observation.removeValue(forKey: "urlSource")
      observation.removeValue(forKey: "ocrMatch")
      observation.removeValue(forKey: "ocrMatchCount")
      if isAnyOf {
        observation.removeValue(forKey: "element")
      }
      recordTruncation(.timeout)
    } else if timedOut {
      recordTruncation(.timeout)
    }
    return matched || timedOut || now >= waitEnd
  }

  @MainActor mutating func attachChange(
    _ pending: PendingObservation, target: Object, store: SnapshotStore
  )
    throws
  {
    // includeAx controls delivery only. Matching always needs the full, unretained candidate.
    if try target.flag("includeAx", true) {
      observation = try pending.withAXText().retain(in: store)
    } else {
      try Task.checkCancellation()
      for key in ["screenshot", "ocr", "error"] { observation[key] = pending.fields[key] }
    }
  }

  @MainActor mutating func attach(
    _ pending: PendingObservation, element: WaitElement?, store: SnapshotStore
  )
    throws
  {
    var pending = pending
    if let element,
      let record = pending.waitRecord(for: element, witness: observation["element"] as? Object)
    {
      observation["element"] = record
    }
    let fresh = try pending.retain(in: store)
    observation.merge(fresh) { _, new in new }
  }
}

struct ResolvedWaitSnapshots {
  let scope: String?
  let pinnedSnapshot: WindowSnapshot?
  let branches: [ResolvedWaitBranch]
}

@MainActor func resolveWaitSnapshots(
  _ p: Object, parsed: ParsedWaitCondition, store: SnapshotStore
) throws -> ResolvedWaitSnapshots {
  let topId = try p["snapshotId"].map { _ in try p.string("snapshotId") }
  var scope = try p["scope"].map { _ in try p.string("scope") }
  var pinnedSnapshot: WindowSnapshot?

  func inspectSnapshot(_ id: String, enforceSameWindow: Bool) throws -> Snapshot {
    let snapshot = try store.get(id)
    let snapshotScope: String
    switch snapshot {
    case .window(let s):
      snapshotScope = "window"
      if enforceSameWindow, let existing = pinnedSnapshot,
        existing.windowId != s.windowId || existing.pid != s.pid
      {
        throw RPCError(.invalidArgument, "Wait snapshots must belong to the same window.")
      }
      pinnedSnapshot = s
    case .surface(let s):
      snapshotScope = s.scope.rawValue
    }
    guard scope == nil || scope == snapshotScope else {
      throw RPCError(.invalidArgument, "Wait scope does not match the snapshot scope.")
    }
    scope = snapshotScope
    return snapshot
  }

  let topSnapshot = try topId.map { try inspectSnapshot($0, enforceSameWindow: parsed.isAnyOf) }
  var resolvedBranches = [ResolvedWaitBranch]()
  resolvedBranches.reserveCapacity(parsed.branches.count)
  for branch in parsed.branches {
    // Single-condition waits preserve leaf snapshotId precedence over top-level snapshotId
    // (checking scope agreement while letting the leaf snapshot pin the target window).
    let branchSnapshot =
      try branch.snapshotId.map { try inspectSnapshot($0, enforceSameWindow: parsed.isAnyOf) }
      ?? topSnapshot
    let expected: WaitRef?
    if let ref = branch.ref {
      guard let branchSnapshot else {
        throw RPCError(.invalidArgument, "A wait ref requires a snapshotId.")
      }
      expected = try WaitRef(snapshot: branchSnapshot, ref: ref)
    } else {
      expected = nil
    }
    var resolved = ResolvedWaitBranch(parsed: branch, expected: expected)
    if branch.predicate.kind == "ui_changed", let id = branch.snapshotId ?? topId,
      let snapshot = try branchSnapshot?.requireWindow()
    {
      try snapshot.validatePreDispatchDiff(
        snapshot.projection, menuBarScope: snapshot.menuBar != nil,
        expectedRoot: snapshot.rootEntry?.el, target: p)
      resolved.baseline = (id, snapshot)
    }
    resolvedBranches.append(resolved)
  }
  return ResolvedWaitSnapshots(
    scope: scope, pinnedSnapshot: pinnedSnapshot, branches: resolvedBranches)
}

func nextWaitPoll(
  after now: ContinuousClock.Instant, idleSince: ContinuousClock.Instant,
  deadline: ContinuousClock.Instant, interval: Duration, explicitInterval: Bool,
  hasAXWatches: Bool, branches: [ResolvedWaitBranch]
) -> ContinuousClock.Instant {
  let normal = min(deadline, now + interval)
  // A canvas can repaint without changing any Accessibility attribute.
  guard !explicitInterval, hasAXWatches, !branches.contains(where: { $0.predicate.ocr != nil })
  else { return normal }
  // macOS has no AXEnabledChanged notification.
  let backoff: Duration =
    branches.contains { $0.predicate.kind == "element_enabled" }
    ? .milliseconds(300) : .seconds(1)
  // Registration doesn't guarantee a useful notification. Back off only after a quiet
  // period and leave time for another normal probe before the deadline.
  let next = now + max(interval, backoff)
  guard now - idleSince >= backoff, next + interval <= deadline else { return normal }
  return next
}

struct ClipboardWait {
  let changeCount: Int?

  static func matches(_ condition: Any?) -> Bool {
    (condition as? Object)?["kind"] as? String == "clipboard_changed"
  }

  init?(_ condition: Object) throws {
    guard Self.matches(condition) else { return nil }
    guard Set(condition.keys).isSubset(of: ["kind", "changeCount"]) else {
      throw RPCError(.invalidArgument, "clipboard_changed accepts only an optional changeCount.")
    }
    changeCount = try condition["changeCount"].map { _ in try condition.integer("changeCount") }
  }

  static func validateTarget(_ p: Object) throws {
    let allowed = [
      "scope", "condition", "timeoutMs", "intervalMs", "promptOnFirstUse", "includeAx",
      "screenshot", "ocr",
    ]
    guard p["scope"] == nil || p["scope"] as? String == "clipboard",
      Set(p.keys).isSubset(of: allowed),
      try !p.flag("includeAx"), try !p.flag("screenshot"), try !p.flag("ocr")
    else {
      throw RPCError(
        .invalidArgument,
        "clipboard_changed requires clipboard scope without window or image parameters.")
    }
  }
}

struct WaitPlan {
  let parsed: ParsedWaitCondition
  let snapshots: ResolvedWaitSnapshots
  let surface: SurfaceScope?
  let timeoutMs: Int
  let interval: Duration
  let explicitInterval: Bool

  @MainActor init(
    _ p: Object, store: SnapshotStore, batchTarget: Object? = nil,
    priorWindow: WindowSnapshot? = nil
  )
    throws
  {
    timeoutMs = try optionalTimeoutMs(p) ?? 10_000
    try p.validateInteger("intervalMs", in: 50...5000)
    explicitInterval = p["intervalMs"] != nil
    interval = .milliseconds(try p.int("intervalMs", 150))
    guard let condition = p["condition"] as? Object else {
      throw RPCError(.invalidArgument, "Expected condition object.")
    }
    parsed = try ParsedWaitCondition(condition)
    if parsed.clipboard != nil {
      if batchTarget == nil { try ClipboardWait.validateTarget(p) }
      snapshots = ResolvedWaitSnapshots(scope: "clipboard", pinnedSnapshot: nil, branches: [])
      surface = nil
      return
    }
    let target = batchTarget ?? p
    snapshots = try resolveWaitSnapshots(target, parsed: parsed, store: store)
    surface = snapshots.scope.flatMap(SurfaceScope.init(rawValue:))
    if let surface {
      try parsed.validateSurfaceScope(surface, target: target)
    } else if snapshots.scope != nil && snapshots.scope != "window" {
      throw RPCError(.invalidArgument, "Unknown wait scope.")
    }
    if parsed.containsOCR {
      guard snapshots.pinnedSnapshot?.menuBar == nil,
        snapshots.pinnedSnapshot != nil || target["windowId"] != nil || target["pid"] != nil
          || target["app"] != nil
      else { throw RPCError(.invalidArgument, "OCR waits require a window target.") }
    }
    if let snapshot = snapshots.pinnedSnapshot {
      guard target["windowTitle"] == nil else {
        throw RPCError(
          .invalidArgument, "windowTitle cannot be combined with condition.snapshotId.")
      }
      try snapshot.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
      if let app = target["app"], priorWindow == nil {
        _ = try Discovery().resolveApp(["app": app, "pid": snapshot.pid])
      }
    } else if surface == nil && target["windowId"] == nil && target["pid"] == nil
      && target["app"] == nil
    {
      throw RPCError(.invalidArgument, "A wait step requires windowId, pid, app or a snapshot.")
    }
  }

  // An absence match may have no live window. Keep its snapshot's identity for later steps
  // instead of falling back to whichever document is now the only one in the app.
  func advanceTarget(_ target: inout Object, pinned: NativeWindow? = nil) {
    guard parsed.clipboard == nil else { return }
    guard let id = pinned?.id ?? snapshots.pinnedSnapshot?.windowId else { return }
    target["windowId"] = id
    target["pid"] = pinned?.pid ?? snapshots.pinnedSnapshot?.pid
  }

  @MainActor func runStep(
    pasteboard: NSPasteboard? = nil,
    readOCR: @escaping WaitOCRReader = ocrPage,
    target: Object, pinned: inout NativeWindow?, requestDeadline: DispatchTime?,
    details: inout Object,
    resolveWindow: (@Sendable (Object, String?, WindowTitleMatch?) throws -> NativeWindow)? = nil
  ) async throws {
    try snapshots.pinnedSnapshot?.validatePreDispatchTarget(
      target: target, priorWindow: nil, pinned: pinned)
    var params = target.filter {
      ["app", "pid", "windowId", "windowTitle", "windowTitleMatchMode"].contains($0.key)
    }
    params["includeAx"] = false
    var state = WindowWaitState(
      identity: pinned, expectedSnapshot: snapshots.pinnedSnapshot, isStep: true)
    let start = ContinuousClock.now
    let probe = try await waitForMatch(
      self, target: &params, state: &state, start: start, barrier: nil,
      requestDeadline: browserScanDeadline(from: requestDeadline), pasteboard: pasteboard,
      readOCR: readOCR,
      resolveWindow: resolveWindow)
    pinned = state.identity
    details = [
      "matched": probe.matched, "elapsedMs": elapsedMilliseconds(since: start),
      "observation": probe.stepObservation,
    ]
    guard probe.matched else {
      details["timedOut"] = true
      throw RPCError(.verificationFailed, "Timed out waiting for the expected condition.")
    }
    if parsed.isAnyOf { details["matchedIndex"] = probe.matchedIndex }
  }
}

extension WaitProbe {
  fileprivate var stepObservation: Object {
    // Return the actual witness, not an unretained ref, a full AX tree or an echoed predicate.
    func preview(_ value: Any?) -> Any? {
      guard let text = value as? String else { return value }
      let clipped = truncatedUTF16(text, limit: 200)
      return clipped.truncated ? clipped.text + "…" : text
    }
    var result: Object = [:]
    for key in [
      "scope", "changeCount", "diff", "url", "urlSource", "visitedCount", "truncated",
      "truncatedReasons",
      "ocrMatchCount", "ocrMatch",
    ] {
      result[key] = preview(observation[key])
    }
    for (key, fields) in [
      ("window", ["windowId", "pid", "role", "title", "document", "parentWindowId"]),
      ("element", ["role", "title", "description", "identifier", "value", "enabled"]),
    ] {
      if let record = observation[key] as? Object {
        var selected: Object = [:]
        for field in fields where !(record[field] is NSNull) {
          selected[field] = preview(record[field])
        }
        result[key] = selected
      } else if observation[key] is NSNull {
        result[key] = NSNull()
      }
    }
    return result
  }
}

private func elapsedMilliseconds(since start: ContinuousClock.Instant) -> Int64 {
  let duration = start.duration(to: .now).components
  return duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000
}

@MainActor private func waitForMatch(
  _ plan: WaitPlan, target: inout Object, state: inout WindowWaitState,
  start: ContinuousClock.Instant, barrier: RPCQueue.Barrier?,
  requestDeadline: ContinuousClock.Instant? = nil,
  pasteboard: NSPasteboard?,
  readOCR: @escaping WaitOCRReader,
  resolveWindow: (@Sendable (Object, String?, WindowTitleMatch?) throws -> NativeWindow)? = nil
) async throws -> WaitProbe {
  if plan.surface != nil { try requireAX() }
  if let s = plan.snapshots.pinnedSnapshot, target["windowId"] == nil {
    target["windowId"] = s.windowId
    if target["pid"] == nil { target["pid"] = s.pid }
  }
  let resolvedBranches = plan.snapshots.branches
  let clock = ContinuousClock()
  let end = start.advanced(by: .milliseconds(plan.timeoutMs))
  let deadline = min(end, requestDeadline ?? end)
  let wake = AXWake()
  defer { wake.invalidate() }
  var nextEventProbe: ContinuousClock.Instant?
  var idleSince = start
  var baseline = plan.parsed.clipboard?.changeCount

  func readProbe() async throws -> WaitProbe {
    try Task.checkCancellation()
    if plan.parsed.clipboard != nil {
      // Establish an omitted baseline at the first probe, not during batch preflight.
      let count = (pasteboard ?? .general).changeCount
      if baseline == nil { baseline = count }
      return WaitProbe(
        observation: ["scope": "clipboard", "changeCount": count], matched: count != baseline)
    }
    if let surface = plan.surface {
      return try await AXWorker.run { [params = JSONPayload(target)] in
        try surfaceWaitProbe(
          surface, target: params.object, branches: resolvedBranches, deadline: deadline)
      }
    }
    return try await windowWaitProbe(
      target: &target, branches: resolvedBranches, state: &state, deadline: deadline,
      resolveWindow: resolveWindow, readOCR: readOCR)
  }

  var probe = WaitProbe()
  while true {
    try Task.checkCancellation()
    let revision = wake.revision
    if clock.now >= deadline {
      // The final wake can be the deadline itself. Preserve the last actual observation.
      probe.timedOut = true
    } else if let barrier {
      if let fresh = try await barrier.withSharedRead(until: deadline, readProbe) {
        probe = fresh
      } else {
        try Task.checkCancellation()
        probe.timedOut = true
      }
    } else {
      // An act request already owns the exclusive lease; re-entering it would deadlock.
      probe = try await readProbe()
    }
    let probeNow = clock.now
    if probe.settle(
      deadline: deadline, waitEnd: deadline, now: probeNow, isAnyOf: plan.parsed.isAnyOf)
    {
      return probe
    }
    var added = wake.setWatches(probe.watches)
    if probe.watchLifecycle {
      if wake.watchWorkspaceLifecycle(pid: probe.pid ?? (target["pid"] as? pid_t)) { added = true }
    } else {
      wake.stopWatchingWorkspace()
    }
    if added {
      idleSince = clock.now
      continue  // Re-read state that may have changed during registration.
    }
    let nextPoll = nextWaitPoll(
      after: probeNow, idleSince: idleSince, deadline: deadline,
      interval: plan.interval, explicitInterval: plan.explicitInterval,
      hasAXWatches: wake.hasInstalledWatches, branches: resolvedBranches)
    try await wake.wait(after: revision, notBefore: nextEventProbe, until: nextPoll)
    if wake.revision != revision {
      idleSince = clock.now
      nextEventProbe = idleSince + plan.interval
    } else {
      nextEventProbe = nil
    }
  }
}

@MainActor func waitFor(
  _ p: Object, _ store: SnapshotStore, barrier: RPCQueue.Barrier,
  pasteboard: NSPasteboard? = nil,
  readOCR: @escaping WaitOCRReader = ocrPage,
  resolveWindow: (@Sendable (Object, String?, WindowTitleMatch?) throws -> NativeWindow)? = nil
) async throws -> Object {
  let plan = try WaitPlan(p, store: store)
  var target = p
  if try plan.parsed.validateCaptureArgs(p) != nil { target["screenshot"] = true }
  let start = ContinuousClock.now
  var state = WindowWaitState(expectedSnapshot: plan.snapshots.pinnedSnapshot)
  var probe = try await waitForMatch(
    plan, target: &target, state: &state, start: start, barrier: barrier,
    pasteboard: pasteboard, readOCR: readOCR, resolveWindow: resolveWindow)
  if probe.matched, let postMatch = probe.postMatch {
    try await barrier.withSharedRead(cancellable: true) {
      try Task.checkCancellation()
      switch postMatch {
      case .surface(let scope, let observeParams, let scan, let element):
        do {
          let surface: SurfaceObservation
          if let scan {
            surface = scan
          } else {
            surface = try await scanSurfaceAsync(scope, observeParams)
          }
          let fresh = try await surface.observationWithCapture(observeParams)
          try probe.attach(fresh, element: element, store: store)
        } catch is CancellationError {
          throw CancellationError()
        } catch { probe.observation["error"] = errorFor(error).json }
      case .change(let window, var pending):
        if try CaptureRequest(target).requested {
          do {
            pending.attachScreenshot(try await screenshot(target, window))
          } catch is CancellationError {
            throw CancellationError()
          } catch { pending.fields["error"] = errorFor(error).json }
        }
        try probe.attachChange(pending, target: target, store: store)
      case .visual(let window, let page):
        do {
          var pending = PendingObservation(fields: [:], snapshot: nil)
          if try target.flag("includeAx") {
            var params = target
            params.removeValue(forKey: "timeoutMs")
            pending = try await snapshot(params, window).withAXText()
          }
          pending.attachScreenshot(try await page.result(target))
          try probe.attach(pending, element: nil, store: store)
        } catch is CancellationError {
          throw CancellationError()
        } catch { probe.observation["error"] = errorFor(error).json }
      case .window(let window, let baseTarget, let childRole, let element):
        do {
          var observeTarget = baseTarget
          observeTarget.removeValue(forKey: "timeoutMs")
          if childRole != nil {
            observeTarget["windowId"] = window.id
            observeTarget["pid"] = window.pid
          }
          let pending: PendingObservation
          if try canReuseWindowScan(observeTarget) {
            pending = try await snapshot(
              observeTarget, window, waitPrefix: probe.waitPrefix
            ).withAXText()
          } else {
            pending = try await observe(observeTarget, store, pinned: window)
          }
          try probe.attach(pending, element: element, store: store)
        } catch is CancellationError {
          throw CancellationError()
        } catch { probe.observation["error"] = errorFor(error).json }
      }
    }
  }
  try Task.checkCancellation()
  var observation = probe.observation
  let capturedScreenshot = observation.removeValue(forKey: "screenshot")
  var result: Object = [
    "matched": probe.matched, "observation": observation,
    "elapsedMs": elapsedMilliseconds(since: start),
  ]
  if plan.parsed.isAnyOf {
    if probe.matched, let matchedIndex = probe.matchedIndex {
      result["matchedIndex"] = matchedIndex
      result["matchedCondition"] = plan.snapshots.branches[matchedIndex].raw
    } else {
      result["timedOut"] = true
    }
  }
  result["screenshot"] = capturedScreenshot
  result["axText"] = observation["axText"]
  if let error = observation["error"] {
    result["isError"] = true
    result["error"] = error
  }
  return result
}
