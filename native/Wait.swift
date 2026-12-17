import AppKit

struct ResolvedWaitBranch {
  let parsed: ParsedWaitBranch
  let expected: WaitRef?

  var index: Int { parsed.index }
  var raw: Object { parsed.raw }
  var predicate: WaitPredicate { parsed.predicate }
  var childRole: String? { parsed.childRole }
}

private func childWindowWatches(pid: pid_t, parent: AXUIElement?, child: AXUIElement?) -> [AXWatch] {
  let notifications = [
    kAXSheetCreatedNotification, kAXWindowCreatedNotification,
    kAXCreatedNotification, kAXUIElementDestroyedNotification,
  ]
  return AXWatch.on(pid, appAX(pid), notifications)
    + [parent, child].compactMap { $0 }.flatMap { AXWatch.on(axPid($0) ?? pid, $0, notifications) }
}

private func waitWatches(_ kind: String, pid: pid_t, window: NativeWindow?, ref: AXUIElement?)
  -> [AXWatch]
{
  let app = appAX(pid)
  guard let window else {
    return AXWatch.on(
      pid, app, [kAXWindowCreatedNotification, kAXWindowDeminiaturizedNotification])
  }
  let windowPid = axPid(window.el) ?? pid
  switch kind {
  case "window_absent": return AXWatch.on(windowPid, window.el, [kAXUIElementDestroyedNotification])
  case "title_contains", "window_title":
    return AXWatch.on(windowPid, window.el, [kAXTitleChangedNotification])
  case "document_contains", "window_url":
    return AXWatch.on(
      windowPid, window.el,
      [kAXTitleChangedNotification, kAXValueChangedNotification, kAXLayoutChangedNotification])
      + AXWatch.on(pid, app, [kAXTitleChangedNotification])
  default:
    // App registrations also receive notifications from descendants that don't exist yet.
    return AXWatch.on(pid, app, treeChanges)
      + (ref.map { AXWatch.on(axPid($0) ?? pid, $0, treeChanges) } ?? [])
  }
}

enum WaitPostMatch {
  case surface(scope: SurfaceScope, params: Object, scan: SurfaceObservation?, element: AXUIElement?)
  case window(window: NativeWindow, target: Object, childRole: String?, element: AXUIElement?)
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

  mutating func recordTimeoutTruncation() {
    observation["truncated"] = true
    var reasons = (observation["truncatedReasons"] as? [String]) ?? []
    if !reasons.contains(TruncationReason.timeout.rawValue) {
      reasons.append(TruncationReason.timeout.rawValue)
    }
    observation["truncatedReasons"] = reasons
  }

  mutating func settle(
    deadline: ContinuousClock.Instant?, waitEnd: ContinuousClock.Instant,
    now: ContinuousClock.Instant, isAnyOf: Bool
  ) -> Bool {
    let missedDeadline = deadline != nil && (now >= deadline! || timedOut)
    if missedDeadline && matched {
      matched = false
      matchedIndex = nil
      timedOut = true
      postMatch = nil
      observation.removeValue(forKey: "url")
      observation.removeValue(forKey: "urlSource")
      if isAnyOf {
        observation.removeValue(forKey: "element")
      }
      recordTimeoutTruncation()
    } else if timedOut {
      recordTimeoutTruncation()
    }
    return matched || timedOut || now >= waitEnd
  }

  mutating func attach(_ pending: PendingObservation, element: AXUIElement?, store: SnapshotStore)
    throws
  {
    let fresh = try pending.retain(in: store)
    observation.merge(fresh) { _, new in new }
    guard let element, let snapshot = pending.snapshot,
      let records = fresh["elements"] as? [Object]
    else { return }
    for record in records {
      guard let ref = record["ref"] as? String else { continue }
      let actual: AXUIElement?
      switch snapshot {
      case .window(let s): actual = s.elements[ref]?.el
      case .surface(let s): actual = s.elements[ref]?.stored.el
      }
      if let actual, CFEqual(actual, element) {
        observation["element"] = record
        return
      }
    }
  }
}

func surfaceWaitProbe(
  _ scope: SurfaceScope, target: Object, branches: [ResolvedWaitBranch],
  deadline: ContinuousClock.Instant?,
  now: () -> ContinuousClock.Instant = { ContinuousClock.now },
  scanSurface: (SurfaceScope, Object, ContinuousClock.Instant?) throws -> SurfaceObservation =
    scanSurface
) throws -> WaitProbe {
  var probe = WaitProbe(observation: ["scope": scope.rawValue])
  var scan: SurfaceObservation?
  var scanParams = target
  scanParams["compact"] = false
  scanParams.removeValue(forKey: "timeoutMs")
  let pidFilter: pid_t? = try target["pid"] == nil ? nil : target.integer("pid")

  var refWinner: (branch: ResolvedWaitBranch, match: WaitMatch)?
  var lastRefBlocking: WaitMatch?
  var treeBranches = [ResolvedWaitBranch]()
  var refOwnerPids = [pid_t]()

  for branch in branches {
    if let expected = branch.expected {
      if case .surface(_, let item) = expected {
        if !refOwnerPids.contains(item.owner.pid) { refOwnerPids.append(item.owner.pid) }
        if (scope == .extras || scope == .menus), target["app"] != nil {
          var checkParams = target
          checkParams["pid"] = item.owner.pid
          _ = try Discovery().resolveApp(checkParams)
        }
      }
      if refWinner == nil {
        let match = try expected.evaluate(branch.predicate, pidFilter: pidFilter)
        let ok = branch.predicate.kind == "element_absent" ? match.el == nil : match.el != nil
        if let deadline, now() >= deadline {
          if ok || branch.index + 1 < branches.count {
            probe.timedOut = true
            probe.recordTimeoutTruncation()
          } else if branches.count == 1 {
            probe.observation["element"] = nullable(match.fields)
          }
          return probe
        }
        if ok {
          refWinner = (branch, match)
          break
        } else {
          lastRefBlocking = match
        }
      }
    } else if refWinner == nil {
      treeBranches.append(branch)
    }
  }

  var treeResult: MultiWaitResult?
  var treeWinner: (index: Int, match: WaitMatch)?
  let activeTreeBranches = treeBranches.filter { $0.index < (refWinner?.branch.index ?? Int.max) }
  if !activeTreeBranches.isEmpty {
    do {
      let fresh = try scanSurface(scope, scanParams, deadline)
      scan = fresh
      let indexed = activeTreeBranches.map {
        IndexedWaitPredicate(index: $0.index, predicate: $0.predicate)
      }
      let multi = fresh.matchAny(
        indexed, indexCap: refWinner?.branch.index ?? Int.max, deadline: deadline, now: now)
      treeResult = multi
      if deadline != nil && multi.truncatedReasons.contains(.timeout) {
        probe.timedOut = true
      } else {
        treeWinner = multi.winner(in: indexed)
      }
    } catch let e as RPCError where e.code == .targetNotFound {
      if refWinner == nil {
        probe.watchLifecycle = true
        probe.pid = scanParams["pid"] as? pid_t
        return probe
      }
    }
  }

  let winner: (index: Int, match: WaitMatch, refOwnerPid: pid_t?)?
  if probe.timedOut {
    winner = nil
  } else if let tw = treeWinner, let rw = refWinner {
    if tw.index < rw.branch.index {
      winner = (tw.index, tw.match, nil)
    } else {
      let ownerPid: pid_t? =
        if case .surface(_, let item) = rw.branch.expected { item.owner.pid } else { nil }
      winner = (rw.branch.index, rw.match, ownerPid)
    }
  } else if let tw = treeWinner {
    winner = (tw.index, tw.match, nil)
  } else if let rw = refWinner {
    let ownerPid: pid_t? =
      if case .surface(_, let item) = rw.branch.expected { item.owner.pid } else { nil }
    winner = (rw.branch.index, rw.match, ownerPid)
  } else {
    winner = nil
  }

  if probe.timedOut || (winner != nil && deadline != nil && now() >= deadline!) {
    probe.timedOut = true
    if let treeResult {
      probe.observation["visitedCount"] = treeResult.visitedCount
      if treeResult.truncated {
        probe.observation["truncated"] = true
        if !treeResult.truncatedReasons.isEmpty {
          probe.observation["truncatedReasons"] = treeResult.truncatedReasons.map(\.rawValue)
        }
      }
    }
    probe.recordTimeoutTruncation()
    return probe
  }

  if let winner {
    probe.matched = true
    probe.matchedIndex = winner.index
    probe.observation["element"] = nullable(winner.match.fields)
    if let visitedCount = winner.match.visitedCount {
      probe.observation["visitedCount"] = visitedCount
    }
    if try scanParams.flag("includeAx", true) || scanParams.flag("screenshot") || scanParams.flag("ocr") {
      var observeParams = scanParams
      var reuseScan = scan
      if let ownerPid = winner.refOwnerPid, (scope == .extras || scope == .menus),
        observeParams["pid"] == nil
      {
        observeParams["pid"] = ownerPid
        reuseScan = nil
      }
      probe.postMatch = .surface(
        scope: scope, params: observeParams, scan: reuseScan, element: winner.match.el)
    }
    return probe
  }

  if let treeResult {
    probe.observation["visitedCount"] = treeResult.visitedCount
    if treeResult.truncated {
      probe.observation["truncated"] = true
      if !treeResult.truncatedReasons.isEmpty {
        probe.observation["truncatedReasons"] = treeResult.truncatedReasons.map(\.rawValue)
      }
    }
    if branches.count == 1 {
      probe.observation["element"] = nullable(treeResult.matches[0]?.fields)
    }
  } else if branches.count == 1 {
    probe.observation["element"] = nullable(lastRefBlocking?.fields)
  }

  var watchPids = refOwnerPids
  if !treeBranches.isEmpty || watchPids.isEmpty {
    let discovery = Discovery()
    let scanPid: pid_t?
    switch scope {
    case .dock: scanPid = try? discovery.dockApp().processIdentifier
    case .notifications: scanPid = try? discovery.notificationCenterApp().processIdentifier
    case .extras, .menus:
      if scanParams["app"] != nil || scanParams["pid"] != nil {
        scanPid = try? discovery.resolveApp(scanParams).processIdentifier
      } else {
        scanPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
      }
    }
    if let scanPid, !watchPids.contains(scanPid) {
      watchPids.append(scanPid)
    }
  }
  probe.pid = watchPids.first
  if !watchPids.isEmpty {
    for pid in watchPids {
      probe.watches += AXWatch.on(
        pid, appAX(pid), treeChanges + [kAXMenuOpenedNotification, kAXMenuClosedNotification])
    }
    for branch in branches {
      if let expected = branch.expected {
        let watchPid =
          if case .surface(_, let item) = expected { item.owner.pid } else { watchPids[0] }
        probe.watches += AXWatch.on(
          axPid(expected.element) ?? watchPid, expected.element, treeChanges)
      }
    }
    if !treeBranches.isEmpty && (scope == .extras || scope == .menus)
      && scanParams["app"] == nil && scanParams["pid"] == nil
    {
      probe.watchLifecycle = true
    }
  } else {
    probe.watchLifecycle = true
  }
  return probe
}

private func canReuseWindowScan(_ target: Object) throws -> Bool {
  guard try target.flag("includeAx", true) else { return false }
  return ["includeBrowserMetadata", "enableManualAX", "rootRef", "diffFromSnapshotId",
    "textRange", "cropRef", "cropRect", "annotate", "screenshot", "ocr", "saveImagePath"]
    .allSatisfy { target[$0] == nil || (target[$0] as? Bool) == false }
}

private struct WindowBranchWin {
  let branch: ResolvedWaitBranch
  let window: NativeWindow?
  let match: WaitMatch?
  let urlResult: BrowserURLResult?
}

@MainActor func windowWaitProbe(
  target: inout Object, branches: [ResolvedWaitBranch],
  identity: inout NativeWindow?,
  deadline: ContinuousClock.Instant?,
  lazyWebWakeUntil: inout ContinuousClock.Instant?,
  now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now },
  resolveWindow: ((Object, String?, String?) throws -> NativeWindow)? = nil,
  scanTree: (([IndexedWaitPredicate], NativeWindow, Int, ContinuousClock.Instant?) async throws -> MultiWaitResult)? = nil
) async throws -> WaitProbe {
  lazy var discovery = Discovery()
  func resolve(_ p: Object, childRole: String? = nil, title: String? = nil) throws -> NativeWindow {
    if let resolveWindow { return try resolveWindow(p, childRole, title) }
    return try discovery.resolveWindow(p, childRole: childRole, title: title)
  }
  var probe = WaitProbe(observation: ["window": NSNull()])
  var baseWindow: NativeWindow?
  lazy var baseResult: Result<NativeWindow?, Error> = Result {
    do {
      let w = try resolve(target)
      if let identity, !sameWindow(w, identity) {
        throw RPCError(.targetChanged, "Window identity changed while waiting.")
      }
      if identity == nil { lazyWebWakeUntil = nil }
      identity = w
      target["windowId"] = w.id
      target["pid"] = w.pid
      baseWindow = w
      probe.observation["window"] = nullable(w.json)
      return w
    } catch let error as RPCError where error.code == .targetNotFound {
      return nil
    }
  }

  var cheapWinner: WindowBranchWin?
  var childWindows = [Int: NativeWindow?]()
  var cachedBrowserURL: BrowserURLResult?
  var treeBranches = [ResolvedWaitBranch]()
  var lastRefBlocking: WaitMatch?

  for branch in branches {
    if let deadline, now() >= deadline {
      probe.timedOut = true
      break
    }
    let kind = branch.predicate.kind
    if let childRole = branch.childRole {
      let childWin: NativeWindow?
      do {
        childWin = try resolve(target, childRole: childRole, title: branch.predicate.title)
      } catch let error as RPCError where error.code == .targetNotFound { childWin = nil }
      childWindows[branch.index] = childWin
      let ok = kind == "window_present" ? childWin != nil : childWin == nil
      if ok {
        cheapWinner = WindowBranchWin(branch: branch, window: childWin, match: nil, urlResult: nil)
      }
    } else {
      let base = try baseResult.get()
      switch kind {
    case "window_present":
      if base != nil {
        cheapWinner = WindowBranchWin(branch: branch, window: base, match: nil, urlResult: nil)
      }
    case "window_absent":
      if base == nil {
        cheapWinner = WindowBranchWin(branch: branch, window: nil, match: nil, urlResult: nil)
      }
    case "title_contains", "document_contains":
      guard let text = branch.predicate.text else {
        throw RPCError(.invalidArgument, "Expected condition text.")
      }
      let candidate = kind == "title_contains" ? base?.title : base?.document
      if candidate?.contains(text) == true {
        cheapWinner = WindowBranchWin(branch: branch, window: base, match: nil, urlResult: nil)
      }
    case "window_title":
      if branch.predicate.matchesWindowText(base?.title) {
        cheapWinner = WindowBranchWin(branch: branch, window: base, match: nil, urlResult: nil)
      }
    case "window_url":
      if let w = base {
        let urlRes: BrowserURLResult
        if let existing = cachedBrowserURL {
          urlRes = existing
        } else {
          urlRes = try browserActiveURL(target, w, deadline: deadline, now: now)
          cachedBrowserURL = urlRes
        }
        if deadline != nil, urlRes.timedOut {
          probe.timedOut = true
        } else if branch.predicate.matchesWindowText(urlRes.url) {
          cheapWinner = WindowBranchWin(branch: branch, window: w, match: nil, urlResult: urlRes)
        }
      }
    case "element_present", "element_absent", "element_value", "element_enabled":
      if let w = base {
        if let expected = branch.expected {
          let match = try expected.evaluate(branch.predicate, window: w)
          let ok = kind == "element_absent" ? match.el == nil : match.el != nil
          if ok {
            cheapWinner = WindowBranchWin(branch: branch, window: w, match: match, urlResult: nil)
          } else {
            lastRefBlocking = match
          }
        } else {
          treeBranches.append(branch)
        }
      }
    default:
      throw RPCError(.invalidArgument, "Unknown wait condition \(kind).")
    }
    }

    if probe.timedOut || cheapWinner != nil { break }
    if let deadline, now() >= deadline {
      if branch.index + 1 < branches.count || !treeBranches.isEmpty {
        probe.timedOut = true
      }
      break
    }
  }

  var treeResult: MultiWaitResult?
  var treeWin: WindowBranchWin?
  if !probe.timedOut, let w = baseWindow {
    let activeTreeBranches = treeBranches.filter { $0.index < (cheapWinner?.branch.index ?? Int.max) }
    if !activeTreeBranches.isEmpty {
      let indexed = activeTreeBranches.map {
        IndexedWaitPredicate(index: $0.index, predicate: $0.predicate)
      }
      let cap = cheapWinner?.branch.index ?? Int.max
      let multi: MultiWaitResult
      if let scanTree {
        multi = try await scanTree(indexed, w, cap, deadline)
      } else {
        multi = try await waitMatchAny(
          indexed, in: w, indexCap: cap, deadline: deadline, now: now,
          lazyWebWakeUntil: &lazyWebWakeUntil, retainPrefix: canReuseWindowScan(target))
      }
      treeResult = multi
      if deadline != nil && multi.truncatedReasons.contains(.timeout) {
        probe.timedOut = true
      } else if let won = multi.winner(in: indexed),
        let wonBranch = activeTreeBranches.first(where: { $0.index == won.index })
      {
        treeWin = WindowBranchWin(branch: wonBranch, window: w, match: won.match, urlResult: nil)
      }
    }
  }

  let finalWin: WindowBranchWin?
  if probe.timedOut {
    finalWin = nil
  } else if let tw = treeWin, let cw = cheapWinner {
    finalWin = tw.branch.index < cw.branch.index ? tw : cw
  } else {
    finalWin = treeWin ?? cheapWinner
  }

  if finalWin != nil, let deadline, now() >= deadline {
    probe.timedOut = true
  }

  if !probe.timedOut, let win = finalWin {
    probe.matched = true
    probe.matchedIndex = win.branch.index
    probe.observation["window"] = nullable(win.window?.json)
    if let urlRes = win.urlResult {
      probe.observation["url"] = nullable(urlRes.url)
      if let source = urlRes.source {
        probe.observation["urlSource"] = source
      }
    }
    if let match = win.match {
      probe.observation["element"] = nullable(match.fields)
      if let visitedCount = match.visitedCount {
        probe.observation["visitedCount"] = visitedCount
      }
    }
    if let window = win.window,
      try target.flag("includeAx", true) || target.flag("screenshot") || target.flag("ocr")
    {
      if win.branch.childRole == nil { probe.waitPrefix = treeResult?.prefix }
      probe.postMatch = .window(
        window: window, target: target, childRole: win.branch.childRole, element: win.match?.el)
    }
    return probe
  }

  if branches.count == 1, branches[0].childRole != nil {
    let singleChild = childWindows[0] ?? nil
    probe.observation["window"] = nullable(singleChild?.json)
  }

  var truncation = TruncationTracker()
  if let treeResult {
    probe.observation["visitedCount"] = treeResult.visitedCount
    for reason in treeResult.truncatedReasons { truncation.record(reason) }
    if branches.count == 1 {
      probe.observation["element"] = nullable(treeResult.matches[0]?.fields)
    }
  } else if branches.count == 1, branches[0].predicate.isElementKind, baseWindow != nil {
    probe.observation["element"] = nullable(lastRefBlocking?.fields)
  }
  if let urlRes = cachedBrowserURL, urlRes.truncated {
    for reason in urlRes.truncatedReasons { truncation.record(reason) }
  }
  if probe.timedOut {
    truncation.record(.timeout)
  }
  if truncation.isTruncated {
    probe.observation["truncated"] = true
    if !truncation.reasons.isEmpty {
      probe.observation["truncatedReasons"] = truncation.rawValues
    }
  }
  if probe.timedOut { return probe }

  let hasChildBranch = branches.contains { $0.childRole != nil }
  let parentForChild: NativeWindow? =
    hasChildBranch ? (baseWindow ?? (try? resolve(target))) : nil
  let anyChildWindow = childWindows.values.compactMap { $0 }.first
  probe.pid =
    baseWindow?.pid
    ?? anyChildWindow?.pid
    ?? parentForChild?.pid
    ?? (try? discovery.resolveApp(target))?.processIdentifier

  if let pid = probe.pid {
    for branch in branches {
      if branch.childRole != nil {
        let childWin = childWindows[branch.index] ?? nil
        probe.watches += childWindowWatches(
          pid: pid, parent: childWin?.parentEl ?? parentForChild?.el, child: childWin?.el)
      } else {
        probe.watches += waitWatches(
          branch.predicate.kind, pid: pid, window: baseWindow, ref: branch.expected?.element)
      }
    }
  }
  probe.watchLifecycle =
    probe.pid == nil || branches.contains { $0.predicate.kind == "window_absent" }
  return probe
}

struct ResolvedWaitSnapshots {
  let scope: String?
  let pinnedSnapshot: WindowSnapshot?
  let branches: [ResolvedWaitBranch]
}

func resolveWaitSnapshots(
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
    resolvedBranches.append(ResolvedWaitBranch(parsed: branch, expected: expected))
  }
  return ResolvedWaitSnapshots(
    scope: scope, pinnedSnapshot: pinnedSnapshot, branches: resolvedBranches)
}

let axObserverFallbackPollMs = 1_000

func waitFallbackPollMs(intervalMs: Int, explicitInterval: Bool, hasAXWatches: Bool) -> Int {
  guard !explicitInterval && hasAXWatches else { return intervalMs }
  return max(intervalMs, axObserverFallbackPollMs)
}

@MainActor func waitFor(
  _ p: Object, _ store: SnapshotStore, barrier: RPCQueue.Barrier = RPCQueue.Barrier()
) async throws -> Object {
  guard let condition = p["condition"] as? Object else {
    throw RPCError(.invalidArgument, "Expected condition object.")
  }
  let parsed = try ParsedWaitCondition(condition)
  let savePath = try parsed.validateCaptureArgs(p)

  var target = p
  if savePath != nil { target["screenshot"] = true }
  let resolvedContext = try resolveWaitSnapshots(p, parsed: parsed, store: store)
  let scope = resolvedContext.scope
  let pinnedSnapshot = resolvedContext.pinnedSnapshot
  let resolvedBranches = resolvedContext.branches

  let surface = scope.flatMap(SurfaceScope.init(rawValue:))
  if let surface {
    try parsed.validateSurfaceScope(surface, target: target)
    try requireAX()
  } else if scope != nil && scope != "window" {
    throw RPCError(.invalidArgument, "Unknown wait scope.")
  }
  if let s = pinnedSnapshot, target["windowId"] == nil {
    target["windowId"] = s.windowId
    if target["pid"] == nil { target["pid"] = s.pid }
  }

  let clock = ContinuousClock()
  let start = clock.now
  let timeout = try p.int("timeoutMs", 10_000)
  let explicitInterval = p["intervalMs"] != nil
  let interval = max(50, try p.int("intervalMs", 150))
  guard timeout >= 0 else { throw RPCError(.invalidArgument, "Negative timeout.") }
  let deadline = start.advanced(by: .milliseconds(timeout))
  let scanDeadline = timeout > 0 ? deadline : nil
  let wake = AXWake()
  defer { wake.invalidate() }
  var identity: NativeWindow?
  var lazyWebWakeUntil: ContinuousClock.Instant?
  var nextEventProbe: ContinuousClock.Instant?

  while true {
    try Task.checkCancellation()
    let revision = wake.revision
    var probe: WaitProbe = try await barrier.withSharedRead {
      try Task.checkCancellation()
      if let surface {
        return try surfaceWaitProbe(
          surface, target: target, branches: resolvedBranches, deadline: scanDeadline)
      }
      return try await windowWaitProbe(
        target: &target, branches: resolvedBranches, identity: &identity,
        deadline: scanDeadline, lazyWebWakeUntil: &lazyWebWakeUntil)
    }
    let probeNow = clock.now
    if probe.settle(
      deadline: scanDeadline, waitEnd: deadline, now: probeNow, isAnyOf: parsed.isAnyOf)
    {
      if probe.matched, let postMatch = probe.postMatch {
        try await barrier.withSharedRead {
          try Task.checkCancellation()
          switch postMatch {
          case .surface(let scope, let observeParams, let scan, let element):
            do {
              let fresh = try await (scan ?? scanSurface(scope, observeParams))
                .observationWithCapture(observeParams)
              try probe.attach(fresh, element: element, store: store)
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
                  observeTarget, window, store, waitPrefix: probe.waitPrefix).withAXText()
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
      let finishedNow = clock.now
      let duration = start.duration(to: finishedNow).components
      var observation = probe.observation
      let screenshot = observation.removeValue(forKey: "screenshot")
      var result: Object = [
        "matched": probe.matched, "observation": observation,
        "elapsedMs": duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000,
      ]
      if parsed.isAnyOf {
        if probe.matched, let matchedIndex = probe.matchedIndex {
          result["matchedIndex"] = matchedIndex
          result["matchedCondition"] = resolvedBranches[matchedIndex].raw
        } else {
          result["timedOut"] = true
        }
      }
      result["screenshot"] = screenshot
      result["axText"] = observation["axText"]
      if let error = observation["error"] {
        result["isError"] = true
        result["error"] = error
      }
      return result
    }
    var added = wake.setWatches(probe.watches)
    if probe.watchLifecycle {
      if wake.watchWorkspaceLifecycle(pid: probe.pid ?? (target["pid"] as? pid_t)) { added = true }
    } else {
      wake.stopWatchingWorkspace()
    }
    if added { continue }  // Re-read state that may have changed during registration.
    let fallbackPollMs = waitFallbackPollMs(
      intervalMs: interval, explicitInterval: explicitInterval,
      hasAXWatches: wake.hasInstalledWatches)
    try await wake.wait(
      after: revision, notBefore: nextEventProbe,
      until: min(deadline, probeNow + .milliseconds(fallbackPollMs)))
    nextEventProbe = wake.revision != revision ? clock.now + .milliseconds(interval) : nil
  }
}
