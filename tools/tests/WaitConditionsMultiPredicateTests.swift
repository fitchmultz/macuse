import AppKit
import os

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
    static func checkMultiPredicateSurfaceEvaluation() throws {
      let pid = getpid()
      let birth = try processBirthToken(pid: pid)
      let root = AXUIElementCreateApplication(pid)
      let owner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: "com.example.fixture", appName: "Fixture", root: root)
      var remoteBirths = [pid_t: String?]()
      var fixtureIndex = 0

      func makeSurface(
        items: [(ref: String, role: String, title: String, value: Any?, enabled: Bool)],
        omitting: [String] = [],
        truncation: TruncationTracker = TruncationTracker()
      ) -> SurfaceObservation {
        var elements = [String: SurfaceItem]()
        var records = [Object]()
        for item in items {
          let el = AXUIElementCreateApplication(pid &+ 1000 &+ pid_t(fixtureIndex))
          fixtureIndex += 1
          let stored = StoredElement(
            el: el, role: item.role, enabled: item.enabled, secure: false, inWebArea: false,
            hostPid: pid, remoteBirths: &remoteBirths)
          elements[item.ref] = SurfaceItem(owner: owner, stored: stored, subrole: nil)
          var rec: Object = [
            "ref": item.ref, "role": item.role, "title": item.title,
            "description": "", "identifier": item.ref, "enabled": item.enabled,
          ]
          if let v = item.value { rec["value"] = v }
          for key in omitting { rec.removeValue(forKey: key) }
          records.append(rec)
        }
        return SurfaceObservation(
          snapshot: SurfaceSnapshot(scope: .menus, elements: elements),
          records: records, text: "Menus", truncation: truncation, visitedCount: items.count)
      }
      let noReads: (AXUIElement, [String]) -> AXBatch = { el, keys in
        expect(false, "Redundant surface read: \(keys)")
        return AXBatch(el, [])
      }

      // Declaration order wins even when index 1 matches an earlier element than index 0.
      let surface = makeSurface(items: [
        ("e1", "AXButton", "Cancel", nil, true),
        ("e2", "AXButton", "Save", nil, true),
        ("e3", "AXStaticText", "Status", "Ready", true),
      ])
      let pSave = try WaitPredicate(["role": "AXButton", "title": "Save"], kind: "element_present")
      let pCancel = try WaitPredicate(
        ["role": "AXButton", "title": "Cancel"], kind: "element_present")
      let pReady = try WaitPredicate(
        ["role": "AXStaticText", "value": "Ready"], kind: "element_value")
      let orderedEntries = [
        IndexedWaitPredicate(index: 0, predicate: pSave),
        IndexedWaitPredicate(index: 1, predicate: pCancel),
        IndexedWaitPredicate(index: 2, predicate: pReady),
      ]
      let orderedRes = surface.matchAny(orderedEntries, readAttributes: noReads)
      let orderedWin = orderedRes.winner(in: orderedEntries)
      try require(orderedWin?.index == 0, "Expected index 0 (Save) to beat index 1 (Cancel)")
      try require(orderedWin?.match.fields?["title"] as? String == "Save")
      try require(
        orderedRes.matches[2] == nil, "Index 2 must not be evaluated after index 1 lowers cap")
      var reads = [[String]]()
      func makeReader(
        hit: String? = nil, failed: String? = nil
      ) -> (AXUIElement, [String]) -> AXBatch {
        { el, keys in
          reads.append(keys)
          var attrs = AXBatch(el, [])
          for key in keys {
            if key == failed {
              attrs.merge([key], nil, status: .cannotComplete)
            } else if key == hit {
              attrs.merge([key], ["Spinner" as CFString])
            } else if key == kAXRoleAttribute {
              attrs.merge([key], [kAXButtonRole as CFString])
            } else {
              attrs.merge([key], [NSNull()])
            }
          }
          return attrs
        }
      }

      // element_absent wins when non-truncated and no matching element exists.
      let pNoSpinner = try WaitPredicate(["title": "Spinner"], kind: "element_absent")
      let absentEntries = [
        IndexedWaitPredicate(index: 0, predicate: pNoSpinner),
        IndexedWaitPredicate(index: 1, predicate: pSave),
      ]
      let cleanAbsent = surface.matchAny(absentEntries, readAttributes: noReads)
      try require(cleanAbsent.winner(in: absentEntries)?.index == 0)

      let textAbsent = try WaitPredicate(["text": "Spinner"], kind: "element_absent")
      let valueAbsent = try WaitPredicate(["value": "Spinner"], kind: "element_absent")
      let textEntries = [IndexedWaitPredicate(index: 0, predicate: textAbsent)]
      let valueEntries = [IndexedWaitPredicate(index: 0, predicate: valueAbsent)]
      let recorded = makeSurface(items: [("e1", "AXButton", "Save", "Spinner", true)])
      try require(recorded.matchAny(textEntries, readAttributes: noReads).eliminated.contains(0))
      try require(recorded.matchAny(valueEntries, readAttributes: noReads).eliminated.contains(0))

      // A partial batch must not erase fields supplied by the inventory.
      for (title, value) in [("Spinner", "Other"), ("Save", "Spinner")] {
        let partial = makeSurface(
          items: [("e1", "AXButton", title, value, true)], omitting: ["identifier"])
        reads = []
        let result = partial.matchAny(textEntries, readAttributes: makeReader())
        try require(result.eliminated.contains(0) && !result.truncated)
        try require(reads == [[kAXIdentifierAttribute]])
      }
      let missingValue = makeSurface(items: [("e1", "AXButton", "Save", nil, true)])
      reads = []
      let different = missingValue.matchAny(valueEntries, readAttributes: makeReader())
      try require(different.winner(in: valueEntries)?.index == 0 && !different.truncated)
      try require(reads == [AXBatch.identity, [kAXValueAttribute]])
      for (field, key, predicate) in [
        ("title", kAXTitleAttribute, pNoSpinner),
        ("description", kAXDescriptionAttribute, textAbsent),
        ("identifier", kAXIdentifierAttribute, textAbsent),
        ("value", kAXValueAttribute, textAbsent),
        ("value", kAXValueAttribute, valueAbsent),
      ] {
        let partial = makeSurface(
          items: [("e1", "AXButton", "Save", "Other", true)], omitting: [field])
        let entries = [IndexedWaitPredicate(index: 0, predicate: predicate)]
        let hit = partial.matchAny(entries, readAttributes: makeReader(hit: key))
        try require(hit.eliminated.contains(0) && !hit.truncated, "Missed supplemental \(key)")
        let unreadable = partial.matchAny(entries, readAttributes: makeReader(failed: key))
        try require(
          unreadable.winner(in: entries) == nil && unreadable.truncatedReasons == [.axError],
          "Unreadable \(key) must not confirm surface absence")
      }

      // element_absent MUST NOT match when scan is truncated, while positive index 1 STILL wins!
      var truncatedTracker = TruncationTracker()
      truncatedTracker.record(.visitLimit)
      let truncatedSurface = makeSurface(
        items: [("e1", "AXButton", "Save", nil, true)], truncation: truncatedTracker)
      let truncWithFallback = truncatedSurface.matchAny(absentEntries, readAttributes: noReads)
      try require(truncWithFallback.truncated)
      try require(truncWithFallback.truncatedReasons == [.visitLimit])
      try require(
        truncWithFallback.winner(in: absentEntries)?.index == 1,
        "Truncated element_absent must not match; positive fallback branch must win")

      // Truncated element_absent with NO matching positive branch MUST return nil (no match).
      let pMissing = try WaitPredicate(["title": "Nonexistent"], kind: "element_present")
      let absentAndMissing = [
        IndexedWaitPredicate(index: 0, predicate: pNoSpinner),
        IndexedWaitPredicate(index: 1, predicate: pMissing),
      ]
      let truncNoWin = truncatedSurface.matchAny(absentAndMissing, readAttributes: noReads)
      try require(truncNoWin.winner(in: absentAndMissing) == nil)
      try require(truncNoWin.truncated && truncNoWin.truncatedReasons == [.visitLimit])

      // When element_absent IS disproved (Spinner exists), later matching branch wins.
      let withSpinner = makeSurface(items: [
        ("e1", "AXStaticText", "Spinner", nil, true),
        ("e2", "AXButton", "Save", nil, true),
      ])
      let spinnerRes = withSpinner.matchAny(absentEntries, readAttributes: noReads)
      try require(spinnerRes.eliminated.contains(0))
      try require(spinnerRes.winner(in: absentEntries)?.index == 1)

      // indexCap stops evaluating branches >= cap (e.g., when a cheap window condition already won at index 1).
      let capped = surface.matchAny(orderedEntries, indexCap: 1, readAttributes: noReads)
      try require(capped.winner(in: orderedEntries)?.index == 0)
      let cappedMiss = surface.matchAny(
        [
          IndexedWaitPredicate(index: 0, predicate: pMissing),
          IndexedWaitPredicate(index: 1, predicate: pCancel),
        ], indexCap: 1, readAttributes: noReads)
      try require(cappedMiss.matches[1] == nil)
      try require(
        cappedMiss.winner(in: [IndexedWaitPredicate(index: 0, predicate: pMissing)]) == nil)

      // SurfaceObservation.matchAny deadline gating mirrors SurfaceObservation.match:
      let baseTime = ContinuousClock.now
      var timedOutTracker = TruncationTracker()
      timedOutTracker.record(.timeout)
      let timedOutSurface = makeSurface(
        items: [("e1", "AXButton", "Save", nil, true)], truncation: timedOutTracker)

      // Positive-timeout (deadline != nil) rejects matches on an already timed-out scan.
      let rejectedTimedOut = timedOutSurface.matchAny(
        orderedEntries, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime },
        readAttributes: noReads)
      try require(rejectedTimedOut.matches.isEmpty && rejectedTimedOut.truncated)
      try require(rejectedTimedOut.truncatedReasons == [.timeout])
      try require(rejectedTimedOut.winner(in: orderedEntries) == nil)

      // Zero-timeout (deadline == nil) still returns a positive match already present in retained
      // records, while preserving .timeout truncation on a miss so element_absent cannot succeed.
      let zeroTimeoutHit = timedOutSurface.matchAny(
        orderedEntries, deadline: nil, readAttributes: noReads)
      try require(zeroTimeoutHit.winner(in: orderedEntries)?.index == 0)
      let zeroTimeoutAbsent = timedOutSurface.matchAny(
        absentAndMissing, deadline: nil, readAttributes: noReads)
      try require(zeroTimeoutAbsent.truncated && zeroTimeoutAbsent.truncatedReasons == [.timeout])
      try require(zeroTimeoutAbsent.winner(in: absentAndMissing) == nil)

      // Positive-timeout rejects a match when deadline expires right before accepting it.
      var checks = 0
      let midMatchExpired = surface.matchAny(
        [IndexedWaitPredicate(index: 0, predicate: pCancel)],
        deadline: baseTime.advanced(by: .milliseconds(10)),
        now: {
          checks += 1
          return checks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
        }, readAttributes: noReads)
      try require(checks == 2)
      try require(midMatchExpired.matches.isEmpty && midMatchExpired.truncated)
      try require(midMatchExpired.truncatedReasons == [.timeout])

      // Positive-timeout rejects between records when deadline expires mid-scan.
      var betweenChecks = 0
      let betweenRecordsExpired = surface.matchAny(
        [IndexedWaitPredicate(index: 0, predicate: pSave)],
        deadline: baseTime.advanced(by: .milliseconds(10)),
        now: {
          betweenChecks += 1
          return betweenChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
        }, readAttributes: noReads)
      try require(betweenRecordsExpired.matches.isEmpty && betweenRecordsExpired.truncated)
      try require(betweenRecordsExpired.truncatedReasons == [.timeout])
    }

    static func checkSurfaceMixedRefAndReflessProbe() throws {
      // Regression test for mixed ref (owned by App A) + ref-less surface anyOf:
      // The ref branch's owner PID MUST NOT leak into scanParams used by the ref-less scan.
      let pidA = getpid()
      let birthA = try processBirthToken(pid: pidA)
      let rootA = AXUIElementCreateApplication(pidA)
      let ownerA = SurfaceOwner(
        pid: pidA, birth: birthA, bundleId: "com.example.appa", appName: "App A", root: rootA)
      var remoteBirths = [pid_t: String?]()
      let storedA = StoredElement(
        el: rootA, role: kAXMenuBarItemRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pidA, remoteBirths: &remoteBirths)
      let itemA = SurfaceItem(owner: ownerA, stored: storedA, subrole: nil)
      let snapA = SurfaceSnapshot(scope: .extras, elements: ["e1": itemA])
      let refA = try WaitRef(snapshot: .surface(snapA), ref: "e1")

      let pidB: pid_t = pidA == 1 ? 2 : pidA - 1
      let rootB = AXUIElementCreateApplication(pidB)
      let ownerB = SurfaceOwner(
        pid: pidB, birth: "synthetic-b", bundleId: "com.example.appb", appName: "App B", root: rootB
      )
      let storedB = StoredElement(
        el: rootB, role: kAXMenuBarItemRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pidB, remoteBirths: &remoteBirths)
      let itemB = SurfaceItem(owner: ownerB, stored: storedB, subrole: nil)
      let appBSurface = SurfaceObservation(
        snapshot: SurfaceSnapshot(scope: .extras, elements: ["e1": itemB]),
        records: [
          [
            "ref": "e1", "role": kAXMenuBarItemRole, "title": "App B Status",
            "description": "", "identifier": "appb-status", "enabled": true,
            "pid": pidB, "appName": "App B",
          ]
        ],
        text: "Extras", truncation: TruncationTracker(), visitedCount: 1)

      // Case A: branch 0 is ref on App A (miss), branch 1 is ref-less search across ALL extras.
      let parsedA = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "ref": "e1", "snapshotId": "snap-a"],
          ["kind": "element_present", "title": "App B Status"],
        ],
      ])
      try require(parsedA.branches.count == 2)
      let branchesA = [
        ResolvedWaitBranch(parsed: parsedA.branches[0], expected: refA),
        ResolvedWaitBranch(parsed: parsedA.branches[1], expected: nil),
      ]
      var capturedParamsA: Object?
      let probeA = try surfaceWaitProbe(
        .extras, target: ["scope": "extras", "includeAx": false], branches: branchesA,
        deadline: nil,
        scanSurface: { _, scanParams, _ in
          capturedParamsA = scanParams
          try require(
            scanParams["pid"] == nil,
            "Ref branch owner PID must never narrow ref-less surface scanParams")
          return appBSurface
        })
      try require(capturedParamsA != nil, "Expected ref-less surface scan to run")
      try require(probeA.matched && probeA.matchedIndex == 1)
      try require(
        (probeA.observation["element"] as? Object)?["title"] as? String == "App B Status")

      // Case B: branch 0 is ref-less search across ALL extras, branch 1 is ref on App A (matches element_absent).
      let parsedB = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "title": "App B Status"],
          ["kind": "element_absent", "ref": "e1", "snapshotId": "snap-a"],
        ],
      ])
      try require(parsedB.branches.count == 2)
      let branchesB = [
        ResolvedWaitBranch(parsed: parsedB.branches[0], expected: nil),
        ResolvedWaitBranch(parsed: parsedB.branches[1], expected: refA),
      ]
      var capturedParamsB: Object?
      let probeB = try surfaceWaitProbe(
        .extras, target: ["scope": "extras", "includeAx": false], branches: branchesB,
        deadline: nil,
        scanSurface: { _, scanParams, _ in
          capturedParamsB = scanParams
          try require(
            scanParams["pid"] == nil,
            "Later ref branch owner PID must never narrow earlier ref-less surface scanParams")
          return appBSurface
        })
      try require(capturedParamsB != nil, "Expected earlier ref-less surface scan to run")
      try require(
        probeB.matched && probeB.matchedIndex == 0,
        "Earlier ref-less branch finding App B must beat later ref branch on App A")

      // Case C: caller's explicit pid filter IS preserved in scanParams.
      var capturedExplicitPid: pid_t?
      _ = try surfaceWaitProbe(
        .extras, target: ["scope": "extras", "pid": pidA, "includeAx": false], branches: branchesA,
        deadline: nil,
        scanSurface: { _, scanParams, _ in
          capturedExplicitPid = scanParams["pid"] as? pid_t
          return SurfaceObservation(
            snapshot: SurfaceSnapshot(scope: .extras, elements: [:]),
            records: [], text: "Extras", truncation: TruncationTracker(), visitedCount: 0)
        })
      try require(capturedExplicitPid == pidA, "Explicit caller pid filter must be preserved")

      // Case D: positive-timeout surfaceWaitProbe rejects match when deadline expires during probe.
      let baseTime = ContinuousClock.now
      let lateProbe = try surfaceWaitProbe(
        .extras, target: ["scope": "extras", "includeAx": false], branches: branchesA,
        deadline: baseTime,
        now: { baseTime.advanced(by: .milliseconds(5)) },
        scanSurface: { _, _, _ in appBSurface })
      try require(!lateProbe.matched && lateProbe.timedOut)
      try require(lateProbe.observation["truncated"] as? Bool == true)
      try require(
        (lateProbe.observation["truncatedReasons"] as? [String])?.contains("timeout") == true)

      // Case E: when an earlier ref-less branch misses and a later ref branch wins with includeAx: true
      // and no explicit owner filter, postMatch must drop the broad scan so it rescans scoped to ownerPid.
      let parsedE = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "title": "Nonexistent Extras Item"],
          ["kind": "element_absent", "ref": "e1", "snapshotId": "snap-a"],
        ],
      ])
      try require(parsedE.branches.count == 2)
      let branchesE = [
        ResolvedWaitBranch(parsed: parsedE.branches[0], expected: nil),
        ResolvedWaitBranch(parsed: parsedE.branches[1], expected: refA),
      ]
      let waiting = try surfaceWaitProbe(
        .extras, target: ["scope": "extras"], branches: [branchesE[0]], deadline: nil,
        scanSurface: { _, _, _ in appBSurface })
      try require(!waiting.matched && waiting.watchLifecycle && waiting.pid == nil)
      try require(
        waiting.watches.contains { $0.pid == pidB && $0.notification == kAXMenuOpenedNotification })
      let probeE = try surfaceWaitProbe(
        .extras, target: ["scope": "extras", "includeAx": true], branches: branchesE,
        deadline: nil,
        readRefAttributes: { el, keys in
          var attrs = AXBatch(el, [])
          attrs.merge(keys, nil, status: .invalidUIElement)
          return attrs
        },
        scanSurface: { _, _, _ in appBSurface })
      try require(probeE.matched && probeE.matchedIndex == 1)
      if case .surface(let postScope, let observeParams, let reusedScan, _) = probeE.postMatch {
        try require(postScope == .extras)
        try require(observeParams["pid"] as? pid_t == pidA)
        try require(
          reusedScan == nil,
          "Broad unfiltered surface scan must not be reused when a winning ref branch scopes observeParams to ownerPid"
        )
      } else {
        throw TestFailure("Expected .surface postMatch when includeAx is enabled")
      }

      // Single-condition wait preserves leaf snapshotId precedence over a differing top-level window snapshot,
      // while composite anyOf rejects differing window snapshots.
      let store = SnapshotStore()
      let birth = try processBirthToken(pid: getpid())
      let winElA = AXUIElementCreateApplication(getpid())
      let winElB = AXUIElementCreateApplication(getpid())
      let elB = AXUIElementCreateSystemWide()
      let emptyProj = try AXProjection(["compact": false])
      let snapIdA = store.retain(
        .window(
          WindowSnapshot(
            pid: getpid(), birthToken: birth, windowId: 101, windowDocument: nil, windowFrame: nil,
            windowElement: winElA, menuBar: nil, elements: [:], root: winElA, projection: emptyProj,
            records: [], truncated: false, truncatedReasons: [])))
      let snapIdB = store.retain(
        .window(
          WindowSnapshot(
            pid: getpid(), birthToken: birth, windowId: 202, windowDocument: nil, windowFrame: nil,
            windowElement: winElB, menuBar: nil,
            elements: [
              "e1": StoredElement(
                el: elB, role: "AXButton", enabled: true, secure: false, inWebArea: false,
                hostPid: getpid(), remoteBirths: &remoteBirths)
            ],
            root: winElB, projection: emptyProj, records: [], truncated: false, truncatedReasons: []
          )))
      let singleLeaf = try ParsedWaitCondition([
        "kind": "element_present", "ref": "e1", "snapshotId": snapIdB,
      ])
      let resolvedSingle = try resolveWaitSnapshots(
        ["snapshotId": snapIdA], parsed: singleLeaf, store: store)
      try require(resolvedSingle.scope == "window")
      try require(resolvedSingle.pinnedSnapshot?.windowId == 202)
      try require(resolvedSingle.branches.count == 1 && resolvedSingle.branches[0].expected != nil)

      // Both windows belong to the same process. A later wait on B must not fail only
      // after a live edit was already sent to A.
      func wait(_ snapshotId: String) -> (String, Object) {
        ("wait", ["condition": ["kind": "window_present", "snapshotId": snapshotId]])
      }
      let waitA = wait(snapIdA)
      let waitB = wait(snapIdB)
      let edit: (String, Object) = (
        "set_value", ["ref": ["role": "AXTextArea"], "value": "updated"]
      )
      let openB: (String, Object) = ("open_url", ["windowId": 202])
      let unpinned: (String, Object) = ("wait", ["condition": ["kind": "window_present"]])
      let sameWindow = wait(store.retain(try store.get(snapIdA)))
      for target: Object in [[:], ["pid": getpid()]] {
        for actions in [[waitA, edit, waitB], [openB, edit, waitA], [waitA, edit, openB]] {
          do {
            _ = try GlobalAction.preflightTarget(for: actions, baseTarget: target, store: store)
            throw TestFailure(
              "Preflight accepted conflicting window identities surrounding an edit")
          } catch let error as RPCError {
            try require(
              error.code == (actions.last?.0 == "open_url" ? .invalidArgument : .targetChanged))
          }
        }
        let valid = try GlobalAction.preflightTarget(
          for: [waitA, edit, unpinned, sameWindow], baseTarget: target, store: store)
        try require(
          valid.target["windowId"] as? CGWindowID == 101 && valid.target["snapshotId"] == nil)
        try require(valid.waits.count == 4 && valid.waits[1] == nil && valid.waits[2] != nil)
        _ = try GlobalAction.preflightTarget(
          for: [waitB, edit, openB], baseTarget: target, store: store)
      }
      for earlier in [edit, unpinned] {
        try expectInvalidArg(
          {
            _ = try GlobalAction.preflightTarget(
              for: [earlier, waitA], baseTarget: [:], store: store)
          }, "A later wait must not authorize an earlier step")
      }

      let compositeCrossWin = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "title": "A"],
          ["kind": "element_present", "ref": "e1", "snapshotId": snapIdB],
        ],
      ])
      do {
        _ = try resolveWaitSnapshots(
          ["snapshotId": snapIdA], parsed: compositeCrossWin, store: store)
        throw TestFailure("Composite anyOf must reject snapshots from differing windows")
      } catch let error as RPCError {
        try require(error.code == .invalidArgument)
      }

      // Simulate a capture held across an entire FIFO of unrelated observations.
      let pending = PendingObservation(
        fields: ["elements": [["ref": "e1"]]], snapshot: try store.get(snapIdB))
      let other = try store.get(snapIdA)
      for _ in 0..<64 { _ = store.retain(other) }
      try require((try? store.get(snapIdB)) == nil)
      var probe = WaitProbe(observation: [:])
      try probe.attach(pending, element: waitElement(elB, kAXButtonRole), store: store)
      try require((probe.observation["element"] as? Object)?["ref"] as? String == "e1")
      let delivered = try store.get(probe.observation.string("snapshotId")).requireWindow()
      try require(delivered.windowId == 202)
    }

    static func checkWaitProbeDeadlineSettlement() throws {
      let start = ContinuousClock.now
      let deadline = start.advanced(by: .milliseconds(100))

      // Positive-timeout wait: match finished at or after deadline is rejected as timed out.
      var lateMatch = WaitProbe(
        observation: [
          "window": ["windowId": 7],
          "url": "https://example.com/done",
          "urlSource": "AXDocument",
          "element": ["role": "AXButton"],
        ],
        matched: true, matchedIndex: 1)
      let finishedLate = lateMatch.settle(
        deadline: deadline, waitEnd: deadline,
        now: deadline.advanced(by: .milliseconds(1)), isAnyOf: true)
      try require(finishedLate)
      try require(!lateMatch.matched && lateMatch.timedOut && lateMatch.matchedIndex == nil)
      try require(lateMatch.postMatch == nil)
      try require(lateMatch.observation["url"] == nil && lateMatch.observation["urlSource"] == nil)
      try require(lateMatch.observation["element"] == nil)
      try require(lateMatch.observation["truncated"] as? Bool == true)
      try require(
        (lateMatch.observation["truncatedReasons"] as? [String]) == ["timeout"])

      // Positive-timeout wait: match finished before deadline succeeds.
      var onTimeMatch = WaitProbe(
        observation: ["window": ["windowId": 7]],
        matched: true, matchedIndex: 0)
      let finishedOnTime = onTimeMatch.settle(
        deadline: deadline, waitEnd: deadline,
        now: start.advanced(by: .milliseconds(50)), isAnyOf: true)
      try require(finishedOnTime)
      try require(onTimeMatch.matched && !onTimeMatch.timedOut && onTimeMatch.matchedIndex == 0)
      try require(onTimeMatch.observation["truncated"] == nil)

      // Zero-timeout single probe (deadline == nil): match succeeds even when now >= waitEnd.
      var zeroTimeoutMatch = WaitProbe(
        observation: ["window": ["windowId": 7]],
        matched: true, matchedIndex: 0)
      let finishedZero = zeroTimeoutMatch.settle(
        deadline: nil, waitEnd: start,
        now: start.advanced(by: .milliseconds(10)), isAnyOf: true)
      try require(finishedZero)
      try require(zeroTimeoutMatch.matched && !zeroTimeoutMatch.timedOut)
    }

    static func checkMultiPredicateTreeAndDeadlines() async throws {
      let waitProjection = try AXProjection(["compact": false], defaultFilteredDepth: true)
      let dummyEl = AXUIElementCreateApplication(0)
      let pButton = try WaitPredicate(["role": "AXButton"], kind: "element_present")
      let pLink = try WaitPredicate(["role": "AXLink"], kind: "element_present")
      let pNoText = try WaitPredicate(["role": "AXStaticText"], kind: "element_absent")
      let entries = [
        IndexedWaitPredicate(index: 0, predicate: pButton),
        IndexedWaitPredicate(index: 1, predicate: pLink),
      ]

      // Matching index 1 lowers waitIndexCap to 1, keeping walk alive only for index 0; matching index 0 stops immediately.
      var tree = Tree(
        projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
        hostPid: getpid(), waitPredicates: entries)
      try require(!tree.stopped)
      _ = tree.project(
        dummyEl, role: "AXLink", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
      try require(tree.waitMatches[1] != nil)
      try require(tree.waitIndexCap == 1)
      try require(!tree.stopped, "Must keep walking for earlier undecided index 0")
      _ = tree.project(
        dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
      try require(tree.waitMatches[0] != nil)
      try require(tree.waitIndexCap == 0)
      try require(tree.stopped, "Must stop immediately once index 0 matches")
      let treeRes = MultiWaitResult(
        matches: tree.waitMatches, eliminated: tree.waitEliminated,
        truncated: tree.truncated, truncatedReasons: tree.truncatedReasons,
        visitedCount: tree.visitedCount)
      try require(treeRes.winner(in: entries)?.index == 0)

      // Eliminating element_absent at index 0 after index 1 matched stops the walk immediately!
      let absentThenLink = [
        IndexedWaitPredicate(index: 0, predicate: pNoText),
        IndexedWaitPredicate(index: 1, predicate: pLink),
      ]
      var tree2 = Tree(
        projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
        hostPid: getpid(), waitPredicates: absentThenLink)
      _ = tree2.project(
        dummyEl, role: "AXLink", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
      try require(!tree2.stopped)
      _ = tree2.project(
        dummyEl, role: "AXStaticText", inWeb: false, childCount: 0, indent: 0, selectableRows: false
      )
      try require(tree2.waitEliminated.contains(0))
      try require(tree2.stopped, "Must stop immediately once index 0 is eliminated and index 1 won")

      // waitMatchAny respects expired deadline and reports structured timeout truncation.
      let syntheticWindow = NativeWindow(
        app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
        el: dummyEl, id: 1, cg: nil, role: kAXWindowRole, title: "Test", document: nil, frame: nil,
        minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
      let expired = try await waitMatchAny(
        absentThenLink, in: syntheticWindow, deadline: ContinuousClock.now - .milliseconds(1))
      try require(expired.truncated && expired.truncatedReasons == [.timeout])
      try require(expired.visitedCount == 0)
      try require(expired.winner(in: absentThenLink) == nil)

      // multiWaitResult rejects partial later-index match when final candidate crosses positive deadline.
      let baseTime = ContinuousClock.now
      let multiChecks = TestCounter()
      var postDeadlineMultiTree = Tree(
        projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
        hostPid: getpid(), waitPredicates: entries,
        deadline: baseTime.advanced(by: .milliseconds(10)),
        now: {
          return multiChecks.increment() <= 2 ? baseTime : baseTime.advanced(by: .milliseconds(20))
        })
      _ = postDeadlineMultiTree.project(
        dummyEl, role: "AXLink", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
      try require(postDeadlineMultiTree.waitMatches[1] != nil)
      try require(postDeadlineMultiTree.hasUndecidedWaitPredicate)
      let postDeadlineMulti = postDeadlineMultiTree.multiWaitResult()
      try require(postDeadlineMulti.matches.isEmpty && postDeadlineMulti.truncated)
      try require(postDeadlineMulti.truncatedReasons == [.timeout])
      try require(postDeadlineMulti.winner(in: entries) == nil)

      // Positive-timeout anyOf stops probing after a child-window branch expires without launching later probes,
      // while timeoutMs: 0 (deadline: nil) preserves immediate probing across all branches.
      let childParsed = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "window_present", "role": "AXSheet"],
          ["kind": "window_present", "role": "AXPopover"],
        ],
      ])
      let childBranches = childParsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      var probeTarget: Object = ["windowId": 1, "pid": getpid()]
      var probeState = WindowWaitState(identity: syntheticWindow)
      let childCalls = TestCounter()
      let simulatedNow = OSAllocatedUnfairLock(initialState: baseTime)
      let expiredChildProbe = try await windowWaitProbe(
        target: &probeTarget, branches: childBranches, state: &probeState,
        deadline: baseTime.advanced(by: .milliseconds(10)),
        now: { simulatedNow.withLock { $0 } },
        resolveWindow: { _, childRole, _ in
          guard let childRole else { return syntheticWindow }
          childCalls.increment()
          if childRole == "AXSheet" {
            simulatedNow.withLock { $0 = baseTime.advanced(by: .milliseconds(20)) }
            throw RPCError(.targetNotFound, "No sheet.")
          }
          throw RPCError(.ambiguousTarget, "Later child branch must not be probed after expiry.")
        })
      try require(
        expiredChildProbe.timedOut && !expiredChildProbe.matched && childCalls.value == 1,
        "Expired child-window branch must stop probing and mark timedOut")

      let immediateCalls = TestCounter()
      var immediateTarget: Object = ["windowId": 1, "pid": getpid()]
      var immediateState = WindowWaitState(identity: syntheticWindow)
      let immediateProbe = try await windowWaitProbe(
        target: &immediateTarget, branches: childBranches, state: &immediateState,
        deadline: nil,
        resolveWindow: { _, childRole, _ in
          guard let childRole else { return syntheticWindow }
          immediateCalls.increment()
          if childRole == "AXSheet" { throw RPCError(.targetNotFound, "No sheet.") }
          return syntheticWindow
        })
      try require(
        immediateProbe.matched && immediateProbe.matchedIndex == 1 && immediateCalls.value == 2,
        "timeoutMs: 0 (deadline: nil) must keep probing all child-window branches immediately")
      let noChild = try await windowWaitProbe(
        target: &immediateTarget, branches: childBranches, state: &immediateState, deadline: nil,
        resolveWindow: { _, childRole, _ in
          if childRole == nil { return syntheticWindow }
          throw RPCError(.targetNotFound, "No child window.")
        })
      try require(noChild.watchLifecycle && noChild.pid == getpid())
      try require(noChild.watches.contains { $0.notification == kAXApplicationShownNotification })

      // Earlier sheet branch wins without eagerly resolving an ambiguous plain window for a later branch.
      let sheetBeforeWindow = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "window_present", "role": "AXSheet"],
          ["kind": "window_title", "text": "Document"],
        ],
      ])
      let sheetWindowBranches = sheetBeforeWindow.branches.map {
        ResolvedWaitBranch(parsed: $0, expected: nil)
      }
      let syntheticSheet = NativeWindow(
        app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
        el: dummyEl, id: 2, cg: nil, role: "AXSheet", title: "Save", document: nil, frame: nil,
        minimized: false, focused: false, main: false, parentWindowId: 1, parentEl: dummyEl)
      var pidOnlyTarget: Object = ["pid": getpid()]
      var pidOnlyState = WindowWaitState()
      let plainCalls = TestCounter()
      let sheetWinsProbe = try await windowWaitProbe(
        target: &pidOnlyTarget, branches: sheetWindowBranches, state: &pidOnlyState,
        deadline: nil,
        resolveWindow: { _, childRole, _ in
          if childRole == "AXSheet" { return syntheticSheet }
          plainCalls.increment()
          throw RPCError(.ambiguousTarget, "Multiple top-level windows.")
        })
      try require(
        sheetWinsProbe.matched && sheetWinsProbe.matchedIndex == 0 && plainCalls.value == 0,
        "Earlier AXSheet branch must win without triggering plain-window ambiguity lookup")

      // Once the earlier sheet branch does not match, the later plain-window branch still throws ambiguous_target.
      var fallbackTarget: Object = ["pid": getpid()]
      var fallbackState = WindowWaitState()
      var sawAmbiguous = false
      do {
        _ = try await windowWaitProbe(
          target: &fallbackTarget, branches: sheetWindowBranches, state: &fallbackState,
          deadline: nil,
          resolveWindow: { _, childRole, _ in
            if childRole == "AXSheet" { throw RPCError(.targetNotFound, "No sheet.") }
            throw RPCError(.ambiguousTarget, "Multiple top-level windows.")
          })
      } catch let error as RPCError where error.code == .ambiguousTarget {
        sawAmbiguous = true
      }
      try require(
        sawAmbiguous,
        "Plain-window ambiguity error must still surface when a non-child branch is actually reached"
      )

      // Cold Chromium lazy-web wake: element_absent must NOT report absence before AXWebArea
      // materializes (including beyond 2.5s when delayed renderer AX publication takes longer on a
      // document-backed window), while chrome-only native windows without AXDocument or AXWebArea
      // resolve absence once AX is already warm or after the wake window expires.
      let absentSpinnerParsed = try ParsedWaitCondition([
        "kind": "element_absent", "title": "Spinner",
      ])
      let absentSpinnerBranches = absentSpinnerParsed.branches.map {
        ResolvedWaitBranch(parsed: $0, expected: nil)
      }
      let absentSpinner = [
        IndexedWaitPredicate(
          index: 0, predicate: try requireValue(absentSpinnerBranches.first).predicate)
      ]
      // Each AX worker starts a fresh walk. Seed the actual root attributes, not scan results.
      func fixtureTree(_ role: String, elapsed: Duration = .zero) -> Tree {
        var root = AXBatch(dummyEl, [])
        root.merge(
          AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
          [
            role as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, kCFBooleanTrue, kCFNull,
            [] as CFArray,
          ])
        var tree = Tree(
          projection: waitProjection, focused: nil, menu: false, renderLines: false,
          markWindow: nil,
          hostPid: getpid(), waitPredicates: absentSpinner, now: { baseTime + elapsed })
        tree.cachedPrefix[dummyEl] = root
        return tree
      }
      let emptyWebTree = fixtureTree("AXWebArea")
      for (lazyHost, manual) in [(false, false), (false, true), (true, false)] {
        var wakeUntil: ContinuousClock.Instant? = baseTime + .seconds(1)
        var emptyWebWakes = 0
        var collected = try await emptyWebTree.collect(
          root: dummyEl, window: syntheticWindow, web: false, manual: manual,
          lazyWebWakeUntil: &wakeUntil, isLazyHost: { _ in lazyHost },
          wakeLazyAX: { _ in
            emptyWebWakes += 1
            return true
          })
        try require(collected.emptyWebArea && !collected.truncated)
        let result = collected.multiWaitResult()
        try require(emptyWebWakes == (lazyHost || manual ? 1 : 0))
        try require(result.lazyWebPending == lazyHost && (wakeUntil != nil) == lazyHost)
        try require((result.winner(in: absentSpinner) == nil) == lazyHost)
      }
      let browserDocWindow = NativeWindow(
        app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
        el: dummyEl, id: 1, cg: nil, role: kAXWindowRole, title: "Dashboard",
        document: "https://example.com/dashboard", frame: nil,
        minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
      var lazyWakeState: ContinuousClock.Instant?
      let coldBaseTree = fixtureTree(kAXToolbarRole)
      var wokeCalls = 0
      var coldCollected = try await coldBaseTree.collect(
        root: dummyEl, window: browserDocWindow, web: false, manual: false,
        lazyWebWakeUntil: &lazyWakeState,
        isLazyHost: { _ in true },
        wakeLazyAX: { _ in
          wokeCalls += 1
          return true
        })
      try require(coldCollected.sawBrowserChrome && !coldCollected.truncated)
      let coldMulti = coldCollected.multiWaitResult()
      try require(wokeCalls == 1 && lazyWakeState != nil)
      try require(
        coldMulti.lazyWebPending && !coldMulti.truncated,
        "Cold lazy-web readiness must stay distinct from truncation")
      try require(
        coldMulti.winner(
          in: absentSpinner) == nil,
        "element_absent must not win while browser AXWebArea is still materializing")

      // Complete native-only window in a lazy host (no web area, no browser chrome, no document URL):
      // element_absent must succeed immediately without staying stuck on lazyWebPending, even if
      // wakeLazyAX transitions app-level AXEnhancedUserInterface on that first probe.
      var nativeDialogWakeState: ContinuousClock.Instant?
      let nativeDialogBaseTree = fixtureTree(kAXWindowRole)
      var nativeDialogCollected = try await nativeDialogBaseTree.collect(
        root: dummyEl, window: syntheticWindow, web: false, manual: false,
        lazyWebWakeUntil: &nativeDialogWakeState,
        isLazyHost: { _ in true },
        wakeLazyAX: { _ in true })
      try require(!nativeDialogCollected.truncated)
      let nativeDialogMulti = nativeDialogCollected.multiWaitResult()
      try require(
        !nativeDialogMulti.lazyWebPending && nativeDialogWakeState == nil,
        "Native-only window in a lazy host must not set lazyWebPending")
      try require(
        nativeDialogMulti.winner(
          in: absentSpinner)?.index
          == 0,
        "element_absent must match on a complete native-only window in a lazy host")

      // Native chrome-only window (has AXToolbar/tab controls, no AXDocument, no AXWebArea) in a
      // lazy host: when AX is already enabled (or after the 2.5s cold wake grace expires),
      // element_absent must succeed rather than blocking until wait timeout.
      var warmChromeWakeState: ContinuousClock.Instant?
      let warmChromeBaseTree = fixtureTree(kAXToolbarRole)
      var warmChromeCollected = try await warmChromeBaseTree.collect(
        root: dummyEl, window: syntheticWindow, web: false, manual: false,
        lazyWebWakeUntil: &warmChromeWakeState,
        isLazyHost: { _ in true },
        wakeLazyAX: { _ in false })
      try require(warmChromeCollected.sawBrowserChrome && !warmChromeCollected.truncated)
      let warmChromeMulti = warmChromeCollected.multiWaitResult()
      try require(
        !warmChromeMulti.lazyWebPending && warmChromeWakeState == nil,
        "Warm native chrome-only window without AXDocument or AXWebArea must not block absence")
      try require(
        warmChromeMulti.winner(
          in: absentSpinner)?.index
          == 0)

      var expiredChromeWakeState: ContinuousClock.Instant? = baseTime.advanced(
        by: .milliseconds(2500))
      let postGraceChromeTree = fixtureTree(kAXToolbarRole, elapsed: .milliseconds(2600))
      var postGraceChromeCollected = try await postGraceChromeTree.collect(
        root: dummyEl, window: syntheticWindow, web: false, manual: false,
        lazyWebWakeUntil: &expiredChromeWakeState,
        isLazyHost: { _ in true },
        wakeLazyAX: { _ in false })
      try require(postGraceChromeCollected.sawBrowserChrome && !postGraceChromeCollected.truncated)
      let postGraceChromeMulti = postGraceChromeCollected.multiWaitResult()
      try require(
        !postGraceChromeMulti.lazyWebPending && expiredChromeWakeState == nil,
        "Chrome-only window without AXDocument or emptyWebArea must clear lazyWebPending after wake grace"
      )
      try require(
        postGraceChromeMulti.winner(
          in: absentSpinner)?.index
          == 0)

      // Document-backed browser window whose renderer still has not exposed AXWebArea after 3.5s
      // (>2.5s wake grace): strongRendererEvidence (window.document != nil) keeps absence undecided
      // (lazyWebPending == true) until AXWebArea materializes, blocks when the still-present target
      // appears at 3.8s, and matches only after the target disappears at 4.2s.
      var expiredDocWakeState: ContinuousClock.Instant? = baseTime.advanced(by: .milliseconds(2500))
      let delayedBaseTree = fixtureTree(kAXWindowRole, elapsed: .milliseconds(3500))
      var delayedCollected = try await delayedBaseTree.collect(
        root: dummyEl, window: browserDocWindow, web: false, manual: false,
        lazyWebWakeUntil: &expiredDocWakeState,
        isLazyHost: { _ in true },
        wakeLazyAX: { _ in false })
      try require(!delayedCollected.truncated)
      let delayedMulti = delayedCollected.multiWaitResult()
      try require(
        delayedMulti.lazyWebPending && !delayedMulti.truncated && expiredDocWakeState == nil,
        "Document-backed browser window missing AXWebArea after 2.5s must keep absence undecided")
      try require(
        delayedMulti.winner(
          in: absentSpinner) == nil)

      let lazyProbeStep = TestCounter()
      let dummyRef = AXReference(wrappedValue: dummyEl)
      let coldVisitedCount = coldMulti.visitedCount
      let coldPending = coldMulti.lazyWebPending
      let delayedVisitedCount = delayedMulti.visitedCount
      let delayedPending = delayedMulti.lazyWebPending
      var lazyTarget: Object = ["windowId": 1, "pid": getpid()]
      var lazyState = WindowWaitState(identity: browserDocWindow)
      let probeTimes: [Duration] = [
        .milliseconds(0), .milliseconds(3500), .milliseconds(3800), .milliseconds(4200),
      ]
      let runLazyProbe: () async throws -> WaitProbe = {
        let step = lazyProbeStep.increment()
        let stepTime = baseTime.advanced(by: probeTimes[min(step - 1, probeTimes.count - 1)])
        return try await windowWaitProbe(
          target: &lazyTarget, branches: absentSpinnerBranches, state: &lazyState,
          deadline: baseTime.advanced(by: .seconds(10)),
          now: { stepTime },
          resolveWindow: { _, _, _ in browserDocWindow },
          scanTree: { _, _, _, _ in
            switch step {
            case 1:
              // Probe 1 (t=0ms): AX just woke, no AXWebArea yet -> lazyWebPending.
              return MultiWaitResult(
                matches: [:], eliminated: [], truncated: false, truncatedReasons: [],
                visitedCount: coldVisitedCount, lazyWebPending: coldPending)
            case 2:
              // Probe 2 (t=3500ms, past 2.5s): renderer still hasn't exposed AXWebArea -> still lazyWebPending.
              return MultiWaitResult(
                matches: [:], eliminated: [], truncated: false, truncatedReasons: [],
                visitedCount: delayedVisitedCount, lazyWebPending: delayedPending)
            case 3:
              // Probe 3 (t=3800ms): AXWebArea materialized after 2.5s and still-present Spinner appears!
              return MultiWaitResult(
                matches: [
                  0: WaitMatch(
                    fields: ["role": "AXStaticText", "title": "Spinner"],
                    element: waitElement(dummyRef.wrappedValue, kAXStaticTextRole))
                ],
                eliminated: [0], truncated: false, truncatedReasons: [], visitedCount: 12,
                lazyWebPending: false)
            default:
              // Probe 4 (t=4200ms): Spinner disappears from populated AXWebArea -> absence matches.
              return MultiWaitResult(
                matches: [:], eliminated: [], truncated: false, truncatedReasons: [],
                visitedCount: 11,
                lazyWebPending: false)
            }
          })
      }
      let probe1 = try await runLazyProbe()
      try require(
        !probe1.matched && !probe1.timedOut, "Probe 1 must re-probe while AXWebArea wakes")
      try require(probe1.watches.contains { $0.notification == "AXLiveRegionChanged" })
      try require(probe1.observation["truncated"] == nil)
      let probe2 = try await runLazyProbe()
      try require(
        !probe2.matched && !probe2.timedOut,
        "Probe 2 after 2.5s must still keep absence undecided while AXWebArea is missing")
      let probe3 = try await runLazyProbe()
      try require(
        !probe3.matched && !probe3.timedOut,
        "Probe 3 must block once delayed AXWebArea exposes the still-present Spinner")
      let probe4 = try await runLazyProbe()
      try require(
        probe4.matched && probe4.matchedIndex == 0,
        "Probe 4 must match once Spinner leaves populated AXWebArea")
    }
  }
#endif
