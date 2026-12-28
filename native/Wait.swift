import AppKit

private func hasTransientScanFailure(_ reasons: [TruncationReason]) -> Bool {
  reasons.contains(.timeout) || reasons.contains(.axError) || reasons.contains(.webContentNotReady)
}

private extension PendingObservation {
  // Observe describes the whole window conservatively. A wait compares the same
  // projection twice, so a repeatable limit still gives usable membership evidence.
  func projectedDiff(from baseline: WindowSnapshot) -> (
    added: [Object]?, removed: [Object]?, changed: [Object]
  )? {
    guard let diff = fields["diff"] as? Object, case .window(let current) = snapshot else { return nil }
    let changed = diff["changed"] as? [Object] ?? []
    if hasTransientScanFailure(current.truncatedReasons) { return (nil, nil, changed) }
    let added = hasTransientScanFailure(baseline.truncatedReasons) ? nil : diff["added"] as? [Object]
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
        accepts(element, oldRef: change["beforeRef"] as? String) { return true }
    }
    // Refs are local to a snapshot. A new element can reuse a removed element's ref.
    if diff.added?.contains(where: { accepts($0, oldRef: nil) }) == true { return true }
    return diff.removed?.contains { accepts($0, oldRef: $0["ref"] as? String) } == true
  }
}

private func childWindowWatches(pid: pid_t, parent: AXUIElement?, child: AXUIElement?) -> [AXWatch] {
  let notifications = AXWake.windowLifecycleChanges + [
    kAXCreatedNotification, kAXUIElementDestroyedNotification, kAXLayoutChangedNotification,
    kAXTitleChangedNotification,
  ]
  return AXWatch.on(pid, appAX(pid), notifications)
    + [parent, child].compactMap { $0 }.flatMap { AXWatch.on(axPid($0) ?? pid, $0, notifications) }
}

private func waitWatches(_ kind: String, pid: pid_t, window: NativeWindow?, ref: AXUIElement?)
  -> [AXWatch]
{
  let app = appAX(pid)
  guard let window else {
    return AXWatch.on(pid, app, AXWake.windowLifecycleChanges)
  }
  let windowPid = axPid(window.el) ?? pid
  switch kind {
  case "window_present", "window_absent":
    return AXWatch.on(pid, app, AXWake.windowLifecycleChanges)
      + AXWatch.on(windowPid, window.el, [kAXUIElementDestroyedNotification])
  case "title_contains", "window_title":
    return AXWatch.on(pid, app, AXWake.focusChanges + [kAXTitleChangedNotification])
      + AXWatch.on(windowPid, window.el, [kAXTitleChangedNotification])
  case "document_contains", "window_url":
    let navigation = AXWake.webChanges + [
      kAXTitleChangedNotification, kAXValueChangedNotification, kAXLayoutChangedNotification,
    ]
    return AXWatch.on(pid, app, AXWake.focusChanges + navigation)
      + AXWatch.on(windowPid, window.el, navigation)
  default:
    // App registrations also receive notifications from descendants that don't exist yet.
    var changes = AXWake.richTreeChanges
    if kind == "ui_changed" {
      changes += AXWake.windowLifecycleChanges + [
        kAXWindowMovedNotification, kAXWindowResizedNotification,
        kAXFocusedUIElementChangedNotification, kAXSelectedTextChangedNotification,
      ]
    }
    return AXWatch.on(pid, app, changes)
      + (ref.map { AXWatch.on(axPid($0) ?? pid, $0, changes) } ?? [])
  }
}

enum WaitPostMatch {
  case surface(scope: SurfaceScope, params: Object, scan: SurfaceObservation?, element: WaitElement?)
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

  @MainActor mutating func attachChange(_ pending: PendingObservation, target: Object, store: SnapshotStore)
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

  @MainActor mutating func attach(_ pending: PendingObservation, element: WaitElement?, store: SnapshotStore)
    throws
  {
    var pending = pending
    if let element, let record = pending.waitRecord(for: element, witness: observation["element"] as? Object) {
      observation["element"] = record
    }
    let fresh = try pending.retain(in: store)
    observation.merge(fresh) { _, new in new }
  }
}

private extension PendingObservation {
  // A predicate walk can reach past the preview. Keep its actual handle and process pin
  // without expanding the projected records (which also form the baseline for later diffs).
  mutating func waitRecord(for element: WaitElement, witness: Object?) -> Object? {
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

func surfaceWaitProbe(
  _ scope: SurfaceScope, target: Object, branches: [ResolvedWaitBranch],
  deadline: ContinuousClock.Instant?,
  now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now },
  readRefAttributes: @escaping (AXUIElement, [String]) -> AXBatch = AXBatch.init,
  scanSurface: (SurfaceScope, Object, ContinuousClock.Instant?) throws -> SurfaceObservation =
    scanSurface
) throws -> WaitProbe {
  try Task.checkCancellation()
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
    try Task.checkCancellation()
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
        let match = try expected.evaluate(
          branch.predicate, pidFilter: pidFilter, deadline: deadline, now: now,
          readAttributes: readRefAttributes)
        let ok = match.satisfiesRef(branch.predicate)
        for reason in match.truncatedReasons { probe.recordTruncation(reason) }
        if let deadline, now() >= deadline {
          if ok || branch.index + 1 < branches.count {
            probe.timedOut = true
            probe.recordTruncation(.timeout)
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
      try Task.checkCancellation()
      let fresh = try scanSurface(scope, scanParams, deadline)
      try Task.checkCancellation()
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

  if probe.timedOut || (winner != nil && deadline.map { now() >= $0 } == true) {
    probe.timedOut = true
    if let treeResult {
      probe.observation["visitedCount"] = treeResult.visitedCount
      for reason in treeResult.truncatedReasons { probe.recordTruncation(reason) }
    }
    probe.recordTruncation(.timeout)
    return probe
  }

  if let winner {
    probe.matched = true
    probe.matchedIndex = winner.index
    probe.observation["element"] = nullable(winner.match.fields)
    if let visitedCount = winner.match.visitedCount {
      probe.observation["visitedCount"] = visitedCount
    }
    if try scanParams.flag("includeAx", true) || CaptureRequest(scanParams).requested {
      var observeParams = scanParams
      var reuseScan = scan
      if let ownerPid = winner.refOwnerPid, (scope == .extras || scope == .menus),
        observeParams["pid"] == nil
      {
        observeParams["pid"] = ownerPid
        reuseScan = nil
      }
      probe.postMatch = .surface(
        scope: scope, params: observeParams, scan: reuseScan, element: winner.match.element)
    }
    return probe
  }

  if let treeResult {
    probe.observation["visitedCount"] = treeResult.visitedCount
    for reason in treeResult.truncatedReasons { probe.recordTruncation(reason) }
    if branches.count == 1 {
      probe.observation["element"] = nullable(treeResult.matches[0]?.fields)
    }
  } else if branches.count == 1 {
    probe.observation["element"] = nullable(lastRefBlocking?.fields)
  }

  var watchPids = refOwnerPids
  if let scan {
    for owner in scan.snapshot.uniqueOwners where !watchPids.contains(owner.pid) {
      watchPids.append(owner.pid)
    }
  }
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
    let changes = scope == .notifications
      ? AXWake.richTreeChanges + [kAXWindowCreatedNotification] : AXWake.richTreeChanges
    for pid in watchPids {
      probe.watches += AXWatch.on(pid, appAX(pid), changes)
    }
    for branch in branches {
      if let expected = branch.expected {
        let watchPid =
          if case .surface(_, let item) = expected { item.owner.pid } else { watchPids[0] }
        probe.watches += AXWatch.on(
          axPid(expected.element) ?? watchPid, expected.element, AXWake.richTreeChanges)
      }
    }
    if (scope == .extras || scope == .menus)
      && scanParams["app"] == nil && scanParams["pid"] == nil
    {
      probe.watchLifecycle = true
      probe.pid = nil  // Activation can switch to any app, not just a current owner.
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
  var change: PendingObservation?
  var ocrMatches: [OCRMatch]?
}

typealias WaitOCRReader = @MainActor (NativeWindow, Object) async throws -> OCRPage

@MainActor private func readWaitOCR(
  _ query: OCRQuery, in window: NativeWindow, target: Object, page: OCRPage?,
  deadline: ContinuousClock.Instant?, readOCR: @escaping WaitOCRReader
) async throws -> (page: OCRPage, matches: [OCRMatch]?)? {
  try await withCaptureDeadline(deadline) {
    let current = if let page { page } else { try await readOCR(window, target) }
    return (current, try await ScreenshotRaster.process { try current.matches(query) })
  }
}

struct WindowWaitState {
  var identity: NativeWindow?
  var expectedSnapshot: WindowSnapshot?
  var isStep = false
  var lazyWebWakeUntil: ContinuousClock.Instant?
  var initialSnapshot: WindowSnapshot?
}

@MainActor func windowWaitProbe(
  target: inout Object, branches: [ResolvedWaitBranch],
  state: inout WindowWaitState,
  deadline: ContinuousClock.Instant?,
  now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now },
  resolveWindow: (@Sendable (Object, String?, WindowTitleMatch?) throws -> NativeWindow)? = nil,
  readOCR: @escaping WaitOCRReader = ocrPage,
  pinnedWindow: @escaping @Sendable (CGWindowID) -> CGEntry? = CGEntry.pinned,
  readRefAttributes: @escaping @Sendable (AXUIElement, [String]) -> AXBatch = AXBatch.init,
  scanTree: (([IndexedWaitPredicate], NativeWindow, Int, ContinuousClock.Instant?) async throws -> MultiWaitResult)? = nil,
  captureChange: ((NativeWindow, (id: String, snapshot: WindowSnapshot)?, ContinuousClock.Instant?) async throws -> PendingObservation)? = nil
) async throws -> WaitProbe {
  let discovery = Discovery(deadline: deadline)
  var visiblePinnedWindow = false
  let selectParent = target["windowTitle"] != nil || (state.isStep && target["windowId"] != nil)
  let includeChildren = (state.isStep || selectParent) && branches.contains { $0.childRole != nil }
  var inventory: Discovery.WindowInventory?
  func resolve(_ p: Object, childRole: String? = nil, matchingTitle: WindowTitleMatch? = nil)
    async throws -> NativeWindow?
  {
    do {
      // Resolve a selected parent and all its attached branches from one AX inventory per probe.
      let params = JSONPayload(p)
      if includeChildren, inventory == nil, resolveWindow == nil {
        inventory = try await AXWorker.run {
          try discovery.windowInventory(
            params.object, includeChildren: true, hasParentMatcher: childRole == nil && matchingTitle != nil)
        }
      }
      return try await AXWorker.run { [inventory] in
        if let resolveWindow { return try resolveWindow(params.object, childRole, matchingTitle) }
        return try discovery.resolveWindow(
          params.object, childRole: childRole, matchingTitle: matchingTitle, inventory: inventory)
      }
    } catch let error as RPCError where error.code == .targetNotFound {
      // An ordered-out window (onScreen == false) can keep its CGWindowID after closing,
      // but a visibly on-screen layer-zero pinned window must not falsely satisfy window_absent.
      if childRole == nil, p["windowId"] != nil,
        branches.contains(where: { $0.childRole == nil && $0.predicate.kind == "window_absent" })
      {
        let id: CGWindowID = try p.integer("windowId")
        guard
          let visible = await AXWorker.run({
            guard let entry = pinnedWindow(id) else { return false }
            return entry.layer == 0 && entry.onScreen && entry.alpha > 0
          })
        else {
          throw CancellationError()
        }
        visiblePinnedWindow = visible
      }
      return nil
    }
  }
  var probe = WaitProbe(observation: ["window": NSNull()])
  // Don't pin an unrelated document while the requested one is still opening.
  let titleMatch: WindowTitleMatch? =
    if target["windowTitle"] != nil {
      try windowTitleSelector(target)
    } else if branches.count == 1, branches[0].predicate.kind == "window_title",
      target["windowId"] == nil, state.identity == nil, target["pid"] != nil || target["app"] != nil
    {
      branches[0].predicate.matchesWindowText
    } else { nil }
  var baseWindow: NativeWindow?
  var resolvedBase = false
  let initialSnapshot = state.initialSnapshot
  var candidates = [String: PendingObservation]()

  var winner: WindowBranchWin?
  var childWindows = [Int: NativeWindow?]()
  var cachedBrowserURL: BrowserURLResult?
  var page: OCRPage?
  let hasOCR = branches.contains { $0.predicate.ocr != nil }
  var pendingTree = false
  var treeResult: MultiWaitResult?
  var treeWin: WindowBranchWin?
  var lastRefBlocking: WaitMatch?
  var truncation = TruncationTracker()
  var inventoryUnreadable = false

  func evaluateTree(in window: NativeWindow, before cap: Int) async throws {
    let indexed = branches.compactMap { branch -> IndexedWaitPredicate? in
      guard branch.index < cap, branch.predicate.isElementKind, branch.expected == nil
      else { return nil }
      return IndexedWaitPredicate(index: branch.index, predicate: branch.predicate)
    }
    guard !indexed.isEmpty else { return }
    let multi: MultiWaitResult
    if let scanTree {
      multi = try await scanTree(indexed, window, cap, deadline)
    } else {
      multi = try await waitMatchAny(
        indexed, in: window, indexCap: cap, deadline: deadline, now: now,
        lazyWebWakeUntil: &state.lazyWebWakeUntil, retainPrefix: canReuseWindowScan(target))
    }
    treeResult = multi
    if deadline != nil && multi.truncatedReasons.contains(.timeout) {
      probe.timedOut = true
    } else if let won = multi.winner(in: indexed),
      let branch = branches.first(where: { $0.index == won.index })
    {
      treeWin = WindowBranchWin(branch: branch, window: window, match: won.match, urlResult: nil)
    }
  }

  probeBranches: for branch in branches {
    if let deadline, now() >= deadline {
      probe.timedOut = true
      break
    }
    let kind = branch.predicate.kind
    do {
      if !resolvedBase, selectParent || branch.childRole == nil {
        resolvedBase = true
        if let w = try await resolve(target, matchingTitle: titleMatch) {
          if let identity = state.identity, !sameWindow(w, identity) {
            throw RPCError(.targetChanged, "Window identity changed while waiting.")
          }
          try state.expectedSnapshot?.validatePreDispatchTarget(
            target: target, priorWindow: nil, pinned: w)
          state.identity = w
          target["windowId"] = w.id
          target["pid"] = w.pid
          baseWindow = w
          probe.observation["window"] = w.json
        }
      }
      if let childRole = branch.childRole {
        let childTitle: WindowTitleMatch? = branch.predicate.title.map { title in
          { @Sendable candidate in candidate?.contains(title) == true }
        }
        let childWin = selectParent && baseWindow == nil ? nil
          : try await resolve(target, childRole: childRole, matchingTitle: childTitle)
        if let expected = state.expectedSnapshot, !state.isStep, let childWin,
          !expected.pinsChild(childWin)
        {
          throw RPCError(
            .targetChanged, "Snapshot window, document or process identity changed. Observe again.")
        }
        // An app-only wait may uniquely identify a sheet among several documents.
        // Pin its parent for the next action using the same inventory, never the sheet.
        if state.isStep, kind == "window_present", !resolvedBase, let id = childWin?.parentWindowId {
          var parent = target
          parent["windowId"] = id
          baseWindow = try await resolve(parent)
          state.identity = baseWindow
        }
        if includeChildren, let childWin, let baseWindow, !sameWindow(childWin, baseWindow),
          childWin.parentEl != baseWindow.el || childWin.birth != baseWindow.birth
        {
          throw RPCError(.targetChanged, "Parent window changed while waiting for \(childRole).")
        }
        childWindows[branch.index] = childWin
        let ok = kind == "window_present" ? childWin != nil : childWin == nil
        if ok {
          winner = WindowBranchWin(branch: branch, window: childWin, match: nil, urlResult: nil)
        }
      }
    } catch is WindowDiscoveryTimeout {
      probe.timedOut = true
      break
    } catch let error as RPCError where error.isTransientAXReadFailure {
      guard let deadline else { throw error }
      // Unreadable isn't absent. Let the normal watches and fallback poll re-probe.
      inventoryUnreadable = true
      probe.timedOut = now() >= deadline
      break
    }
    if branch.childRole == nil {
      let base = baseWindow
      switch kind {
    case "window_present":
      if base != nil {
        winner = WindowBranchWin(branch: branch, window: base, match: nil, urlResult: nil)
      }
    case "window_absent":
      if base == nil && !visiblePinnedWindow {
        winner = WindowBranchWin(branch: branch, window: nil, match: nil, urlResult: nil)
      }
    case "title_contains", "document_contains":
      guard let text = branch.predicate.text else {
        throw RPCError(.invalidArgument, "Expected condition text.")
      }
      let candidate = kind == "title_contains" ? base?.title : base?.document
      if candidate?.contains(text) == true {
        winner = WindowBranchWin(branch: branch, window: base, match: nil, urlResult: nil)
      }
    case "window_title":
      if branch.predicate.matchesWindowText(base?.title) {
        winner = WindowBranchWin(branch: branch, window: base, match: nil, urlResult: nil)
      }
    case "window_url":
      if let w = base {
        let urlRes: BrowserURLResult
        if let existing = cachedBrowserURL {
          urlRes = existing
        } else {
          urlRes = try await AXWorker.run { [params = JSONPayload(target)] in
            try browserActiveURL(params.object, w, deadline: deadline, now: now)
          }
          cachedBrowserURL = urlRes
        }
        if deadline != nil, urlRes.timedOut {
          probe.timedOut = true
        } else if branch.predicate.matchesWindowText(urlRes.url) {
          winner = WindowBranchWin(branch: branch, window: w, match: nil, urlResult: urlRes)
        }
      }
    case "ocr_present", "ocr_absent":
      guard let w = base, let query = branch.predicate.ocr else { break }
      if let deadline, now() >= deadline {
        probe.timedOut = true
        break
      }
      do {
        guard let reading = try await readWaitOCR(
          query, in: w, target: target, page: page, deadline: deadline, readOCR: readOCR)
        else {
          probe.timedOut = true
          break
        }
        page = reading.page
        // Returning the AX tree is optional. If requested, don't seed it with
        // attributes from a scan that preceded this visual read.
        treeResult?.prefix = nil
        if let deadline, now() >= deadline {
          probe.timedOut = true
          break
        }
        guard let hits = reading.matches, hits.isEmpty == (kind == "ocr_absent") else { break }
        // A prior AX inventory predates capture and recognition. Resolve the pinned
        // window afresh even for absence, which has no match frame to validate.
        let live = try await AXWorker.run { [params = JSONPayload(target)] in
          if let resolveWindow { return try resolveWindow(params.object, nil, nil) }
          return try Discovery().resolveWindow(params.object)
        }
        try validateOCRFrame(live, w)
        winner = WindowBranchWin(
          branch: branch, window: live, match: nil, urlResult: nil, ocrMatches: hits)
      } catch let error as RPCError where error.code == .targetNotFound || error.isTransientAXReadFailure {
        // Both acquisition and final validation can re-read the window. Only
        // a new inventory can establish window_absent after an interrupted read.
        if error.isTransientAXReadFailure {
          guard deadline != nil else { throw error }
          inventoryUnreadable = true
        }
        if let deadline { probe.timedOut = now() >= deadline }
        break probeBranches
      } catch is OCRFrameChanged {
        // No trustworthy result for this branch. Don't let a later anyOf leaf win
        // or recapture here: the next normal probe starts over under the same deadline.
        if let deadline { probe.timedOut = now() >= deadline }
        break probeBranches
      }
    case "ui_changed":
      guard let w = base else { break }
      guard let baseline = branch.baseline?.snapshot ?? initialSnapshot else {
        // All unpinned branches share the same first probe, even within anyOf.
        if state.initialSnapshot == nil {
          let pending =
            if let captureChange {
              try await captureChange(w, nil, deadline)
            } else {
              try await captureWindowSnapshot(
                w, projection: AXProjection([:]), deadline: deadline)
            }
          state.initialSnapshot = try pending.snapshot?.requireWindow()
        }
        break
      }
      let id = branch.baseline?.id ?? ""
      let candidate: PendingObservation
      if let existing = candidates[id] {
        candidate = existing
      } else {
        var pending =
          if let captureChange {
            try await captureChange(w, (id: id, snapshot: baseline), deadline)
          } else {
            try await captureWindowSnapshot(
              w, matching: (id: id, snapshot: baseline), deadline: deadline)
          }
        if branch.baseline == nil, var diff = pending.fields["diff"] as? Object {
          // The in-memory baseline isn't a public snapshot that a caller can reuse.
          diff.removeValue(forKey: "fromSnapshotId")
          pending.fields["diff"] = diff
        }
        candidates[id] = pending
        candidate = pending
      }
      if branch.matchesChange(candidate, from: baseline) {
        winner = WindowBranchWin(
          branch: branch, window: w, match: nil, urlResult: nil, change: candidate)
      } else if branch.baseline == nil,
        hasTransientScanFailure(baseline.truncatedReasons),
        case .window(let clean) = candidate.snapshot,
        !hasTransientScanFailure(clean.truncatedReasons)
      {
        // Promote the first clean post-recovery scan to the automatic baseline so later additions match.
        state.initialSnapshot = clean
      }
    case "element_present", "element_absent", "element_value", "element_enabled":
      if let w = base {
        if let expected = branch.expected {
          let match = try await AXWorker.run {
            try expected.evaluate(
              branch.predicate, window: w, deadline: deadline, now: now, readAttributes: readRefAttributes)
          }
          let ok = match.satisfiesRef(branch.predicate)
          for reason in match.truncatedReasons { truncation.record(reason) }
          if ok {
            winner = WindowBranchWin(branch: branch, window: w, match: match, urlResult: nil)
          } else {
            lastRefBlocking = match
          }
        } else if hasOCR {
          // A winning AX branch must suppress later capture (including permission
          // prompts), but a later AX hit must not preempt an earlier visual match.
          if treeResult == nil { try await evaluateTree(in: w, before: Int.max) }
          if treeWin?.branch.index == branch.index { winner = treeWin }
        } else {
          pendingTree = true
        }
      }
    default:
      throw RPCError(.invalidArgument, "Unknown wait condition \(kind).")
    }
    }

    if probe.timedOut || winner != nil { break }
    if let deadline, now() >= deadline {
      if branch.index + 1 < branches.count || pendingTree || hasOCR {
        probe.timedOut = true
      }
      break
    }
  }

  if pendingTree, !inventoryUnreadable, !probe.timedOut, let w = baseWindow {
    try await evaluateTree(in: w, before: winner?.branch.index ?? Int.max)
    if let treeWin { winner = treeWin }
  }

  if winner != nil, let deadline, now() >= deadline {
    probe.timedOut = true
  }

  if !probe.timedOut, let win = winner {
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
    if let hits = win.ocrMatches {
      probe.observation["ocrMatchCount"] = hits.count
      if hits.count == 1 { probe.observation["ocrMatch"] = hits[0].json }
    }
    let capture = try CaptureRequest(target).requested
    // Only a visual winner proves what was in that frame. An AX winner after
    // an OCR miss still needs its own fresh post-match observation.
    if let window = win.window, let pending = win.change {
      probe.postMatch = .change(window: window, pending: pending)
      if state.isStep, let baseline = win.branch.baseline?.snapshot ?? initialSnapshot,
        let diff = pending.projectedDiff(from: baseline)
      {
        probe.observation["diff"] = [
          "added": nullable(diff.added?.count), "removed": nullable(diff.removed?.count),
          "changed": diff.changed.count,
        ] as Object
      }
    } else if capture, win.ocrMatches != nil, let window = win.window, let page {
      probe.postMatch = .visual(window: window, page: page)
    } else if let window = win.window,
      try target.flag("includeAx", win.ocrMatches == nil) || capture
    {
      if win.branch.childRole == nil { probe.waitPrefix = treeResult?.prefix }
      probe.postMatch = .window(
        window: window, target: target, childRole: win.branch.childRole, element: win.match?.element)
    }
    return probe
  }

  if branches.count == 1, branches[0].childRole != nil {
    let singleChild = childWindows[0] ?? nil
    probe.observation["window"] = nullable(singleChild?.json)
  }

  if inventoryUnreadable { truncation.record(.axError) }
  if let treeResult {
    probe.observation["visitedCount"] = treeResult.visitedCount
    for reason in treeResult.truncatedReasons { truncation.record(reason) }
    if branches.count == 1 {
      probe.observation["element"] = nullable(treeResult.matches[0]?.fields)
    }
  } else if branches.count == 1, branches[0].predicate.isElementKind, baseWindow != nil {
    probe.observation["element"] = nullable(lastRefBlocking?.fields)
  }
  if let urlRes = cachedBrowserURL {
    if !urlRes.timedOut {
      probe.observation["url"] = nullable(urlRes.url)
      probe.observation["urlSource"] = urlRes.source
    }
    if urlRes.truncated {
      for reason in urlRes.truncatedReasons { truncation.record(reason) }
    }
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

  if !inventoryUnreadable && !resolvedBase && branches.contains(where: { $0.childRole != nil }) {
    baseWindow = try? await resolve(target)
  }
  let anyChildWindow = childWindows.values.compactMap { $0 }.first
  probe.pid = baseWindow?.pid ?? anyChildWindow?.pid
  if probe.pid == nil {
    probe.pid = try? await AXWorker.run { [params = JSONPayload(target)] in
      try discovery.resolveApp(params.object).processIdentifier
    }
  }

  if let pid = probe.pid {
    if titleMatch != nil {
      probe.watches += AXWatch.on(pid, appAX(pid), [kAXTitleChangedNotification])
    }
    for branch in branches {
      if branch.childRole != nil {
        let childWin = childWindows[branch.index] ?? nil
        probe.watches += childWindowWatches(
          pid: pid, parent: childWin?.parentEl ?? baseWindow?.el, child: childWin?.el)
      } else {
        probe.watches += waitWatches(
          branch.predicate.kind, pid: pid, window: baseWindow, ref: branch.expected?.element)
      }
    }
  }
  probe.watchLifecycle = inventoryUnreadable || probe.pid == nil || branches.contains {
    ["window_present", "window_absent", "ui_changed"].contains($0.predicate.kind)
  }
  return probe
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
  let backoff: Duration = branches.contains { $0.predicate.kind == "element_enabled" }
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
      "scope", "condition", "timeoutMs", "intervalMs", "promptOnFirstUse", "includeAx", "screenshot", "ocr",
    ]
    guard p["scope"] == nil || p["scope"] as? String == "clipboard",
      Set(p.keys).isSubset(of: allowed),
      try !p.flag("includeAx"), try !p.flag("screenshot"), try !p.flag("ocr")
    else {
      throw RPCError(
        .invalidArgument, "clipboard_changed requires clipboard scope without window or image parameters.")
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

  @MainActor init(_ p: Object, store: SnapshotStore, batchTarget: Object? = nil, priorWindow: WindowSnapshot? = nil)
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
        throw RPCError(.invalidArgument, "windowTitle cannot be combined with condition.snapshotId.")
      }
      try snapshot.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
      if let app = target["app"], priorWindow == nil {
        _ = try Discovery().resolveApp(["app": app, "pid": snapshot.pid])
      }
    } else if surface == nil && target["windowId"] == nil && target["pid"] == nil && target["app"] == nil {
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
    target: Object, pinned: inout NativeWindow?, requestDeadline: DispatchTime?, details: inout Object,
    resolveWindow: (@Sendable (Object, String?, WindowTitleMatch?) throws -> NativeWindow)? = nil
  ) async throws {
    try snapshots.pinnedSnapshot?.validatePreDispatchTarget(
      target: target, priorWindow: nil, pinned: pinned)
    var params = target.filter {
      ["app", "pid", "windowId", "windowTitle", "windowTitleMatchMode"].contains($0.key)
    }
    params["includeAx"] = false
    var state = WindowWaitState(identity: pinned, expectedSnapshot: snapshots.pinnedSnapshot, isStep: true)
    let start = ContinuousClock.now
    let probe = try await waitForMatch(
      self, target: &params, state: &state, start: start, barrier: nil,
      requestDeadline: browserScanDeadline(from: requestDeadline), pasteboard: pasteboard, readOCR: readOCR,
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

private extension WaitProbe {
  var stepObservation: Object {
    // Return the actual witness, not an unretained ref, a full AX tree or an echoed predicate.
    func preview(_ value: Any?) -> Any? {
      guard let text = value as? String else { return value }
      let clipped = truncatedUTF16(text, limit: 200)
      return clipped.truncated ? clipped.text + "…" : text
    }
    var result: Object = [:]
    for key in [
      "scope", "changeCount", "diff", "url", "urlSource", "visitedCount", "truncated", "truncatedReasons",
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
        for field in fields where !(record[field] is NSNull) { selected[field] = preview(record[field]) }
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
        try surfaceWaitProbe(surface, target: params.object, branches: resolvedBranches, deadline: deadline)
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
          if let scan { surface = scan }
          else { surface = try await scanSurfaceAsync(scope, observeParams) }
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
              observeTarget, window, waitPrefix: probe.waitPrefix).withAXText()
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
