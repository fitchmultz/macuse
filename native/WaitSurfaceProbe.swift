import AppKit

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
        if scope == .extras || scope == .menus, target["app"] != nil {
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
      if let ownerPid = winner.refOwnerPid, scope == .extras || scope == .menus,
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
    let changes =
      scope == .notifications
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
