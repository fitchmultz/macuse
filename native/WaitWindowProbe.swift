import AppKit

private func childWindowWatches(pid: pid_t, parent: AXUIElement?, child: AXUIElement?) -> [AXWatch]
{
  let notifications =
    AXWake.windowLifecycleChanges + [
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
    let navigation =
      AXWake.webChanges + [
        kAXTitleChangedNotification, kAXValueChangedNotification, kAXLayoutChangedNotification,
      ]
    return AXWatch.on(pid, app, AXWake.focusChanges + navigation)
      + AXWatch.on(windowPid, window.el, navigation)
  default:
    // App registrations also receive notifications from descendants that don't exist yet.
    var changes = AXWake.richTreeChanges
    if kind == "ui_changed" {
      changes +=
        AXWake.windowLifecycleChanges + [
          kAXWindowMovedNotification, kAXWindowResizedNotification,
          kAXFocusedUIElementChangedNotification, kAXSelectedTextChangedNotification,
        ]
    }
    return AXWatch.on(pid, app, changes)
      + (ref.map { AXWatch.on(axPid($0) ?? pid, $0, changes) } ?? [])
  }
}

func canReuseWindowScan(_ target: Object) throws -> Bool {
  guard try target.flag("includeAx", true) else { return false }
  return [
    "includeBrowserMetadata", "enableManualAX", "rootRef", "diffFromSnapshotId",
    "textRange", "cropRef", "cropRect", "annotate", "screenshot", "ocr", "saveImagePath",
  ]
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
  scanTree: (
    ([IndexedWaitPredicate], NativeWindow, Int, ContinuousClock.Instant?) async throws ->
      MultiWaitResult
  )? = nil,
  captureChange: (
    (NativeWindow, (id: String, snapshot: WindowSnapshot)?, ContinuousClock.Instant?) async throws
      -> PendingObservation
  )? = nil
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
            params.object, includeChildren: true,
            hasParentMatcher: childRole == nil && matchingTitle != nil)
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
        let childWin =
          selectParent && baseWindow == nil
          ? nil
          : try await resolve(target, childRole: childRole, matchingTitle: childTitle)
        if let expected = state.expectedSnapshot, !state.isStep, let childWin,
          !expected.pinsChild(childWin)
        {
          throw RPCError(
            .targetChanged, "Snapshot window, document or process identity changed. Observe again.")
        }
        // An app-only wait may uniquely identify a sheet among several documents.
        // Pin its parent for the next action using the same inventory, never the sheet.
        if state.isStep, kind == "window_present", !resolvedBase, let id = childWin?.parentWindowId
        {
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
          guard
            let reading = try await readWaitOCR(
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
        } catch let error as RPCError
          where error.code == .targetNotFound || error.isTransientAXReadFailure
        {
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
                branch.predicate, window: w, deadline: deadline, now: now,
                readAttributes: readRefAttributes)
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
        probe.observation["diff"] =
          [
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
        window: window, target: target, childRole: win.branch.childRole, element: win.match?.element
      )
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
  probe.watchLifecycle =
    inventoryUnreadable || probe.pid == nil
    || branches.contains {
      ["window_present", "window_absent", "ui_changed"].contains($0.predicate.kind)
    }
  return probe
}
