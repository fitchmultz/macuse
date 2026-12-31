import AppKit

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
    static func checkMultiPredicateSurfaceEvaluation() throws {
      let pid = getpid()
      let birth = try processBirthToken(pid: pid)
      let root = AXUIElementCreateApplication(pid)
      let owner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: "com.example.fixture", appName: "Fixture", root: root)
      func makeSurface(
        items: [(ref: String, role: String, title: String, value: Any?, enabled: Bool)],
        omitting: [String] = [],
        truncation: TruncationTracker = TruncationTracker()
      ) -> SurfaceObservation {
        var elements = [String: SurfaceItem]()
        var records = [Object]()
        var remoteBirths = [pid_t: String?]()
        for (index, item) in items.enumerated() {
          let el = AXUIElementCreateApplication(Int32.max - pid_t(index))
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
      let noSupplement: (AXUIElement, [String]) -> AXBatch = { el, _ in AXBatch(el, []) }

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
      let orderedRes = surface.matchAny(orderedEntries, readAttributes: noSupplement)
      let orderedWin = orderedRes.winner(in: orderedEntries)
      try require(orderedWin?.index == 0, "Expected index 0 (Save) to beat index 1 (Cancel)")
      try require(orderedWin?.match.fields?["title"] as? String == "Save")
      func makeReader(
        hit: String? = nil, failed: String? = nil
      ) -> (AXUIElement, [String]) -> AXBatch {
        { el, keys in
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
      let cleanAbsent = surface.matchAny(absentEntries, readAttributes: noSupplement)
      try require(cleanAbsent.winner(in: absentEntries)?.index == 0)

      let textAbsent = try WaitPredicate(["text": "Spinner"], kind: "element_absent")
      let valueAbsent = try WaitPredicate(["value": "Spinner"], kind: "element_absent")
      let textEntries = [IndexedWaitPredicate(index: 0, predicate: textAbsent)]
      let valueEntries = [IndexedWaitPredicate(index: 0, predicate: valueAbsent)]
      // A partial batch must not erase fields supplied by the inventory.
      for (title, value) in [("Spinner", "Other"), ("Save", "Spinner")] {
        let partial = makeSurface(
          items: [("e1", "AXButton", title, value, true)], omitting: ["identifier"])
        let result = partial.matchAny(textEntries, readAttributes: makeReader())
        try require(result.eliminated.contains(0) && !result.truncated)
      }
      let missingValue = makeSurface(items: [("e1", "AXButton", "Save", nil, true)])
      let different = missingValue.matchAny(valueEntries, readAttributes: makeReader())
      try require(different.winner(in: valueEntries)?.index == 0 && !different.truncated)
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
      let truncWithFallback = truncatedSurface.matchAny(absentEntries, readAttributes: noSupplement)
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
      let truncNoWin = truncatedSurface.matchAny(absentAndMissing, readAttributes: noSupplement)
      try require(truncNoWin.winner(in: absentAndMissing) == nil)
      try require(truncNoWin.truncated && truncNoWin.truncatedReasons == [.visitLimit])

      // When element_absent IS disproved (Spinner exists), later matching branch wins.
      let withSpinner = makeSurface(items: [
        ("e1", "AXStaticText", "Spinner", nil, true),
        ("e2", "AXButton", "Save", nil, true),
      ])
      let spinnerRes = withSpinner.matchAny(absentEntries, readAttributes: noSupplement)
      try require(spinnerRes.winner(in: absentEntries)?.index == 1)

      // indexCap stops evaluating branches >= cap (e.g., when a cheap window condition already won at index 1).
      let cappedEntries = [
        IndexedWaitPredicate(index: 0, predicate: pMissing),
        IndexedWaitPredicate(index: 1, predicate: pCancel),
      ]
      let cappedMiss = surface.matchAny(cappedEntries, indexCap: 1, readAttributes: noSupplement)
      try require(cappedMiss.winner(in: cappedEntries) == nil)

      // SurfaceObservation.matchAny deadline gating mirrors SurfaceObservation.match:
      let baseTime = ContinuousClock.now
      var timedOutTracker = TruncationTracker()
      timedOutTracker.record(.timeout)
      let timedOutSurface = makeSurface(
        items: [("e1", "AXButton", "Save", nil, true)], truncation: timedOutTracker)

      // Positive-timeout (deadline != nil) rejects matches on an already timed-out scan.
      let rejectedTimedOut = timedOutSurface.matchAny(
        orderedEntries, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime },
        readAttributes: noSupplement)
      try require(rejectedTimedOut.truncatedReasons == [.timeout])
      try require(rejectedTimedOut.winner(in: orderedEntries) == nil)

      // Zero-timeout (deadline == nil) still returns a positive match already present in retained
      // records, while preserving .timeout truncation on a miss so element_absent cannot succeed.
      let zeroTimeoutHit = timedOutSurface.matchAny(
        orderedEntries, deadline: nil, readAttributes: noSupplement)
      try require(zeroTimeoutHit.winner(in: orderedEntries)?.index == 0)
      let zeroTimeoutAbsent = timedOutSurface.matchAny(
        absentAndMissing, deadline: nil, readAttributes: noSupplement)
      try require(zeroTimeoutAbsent.truncated && zeroTimeoutAbsent.truncatedReasons == [.timeout])
      try require(zeroTimeoutAbsent.winner(in: absentAndMissing) == nil)

      // Positive-timeout rejects a match when deadline expires right before accepting it.
      var checks = 0
      let cancelEntry = [IndexedWaitPredicate(index: 0, predicate: pCancel)]
      let midMatchExpired = surface.matchAny(
        cancelEntry,
        deadline: baseTime.advanced(by: .milliseconds(10)),
        now: {
          checks += 1
          return checks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
        }, readAttributes: noSupplement)
      try require(midMatchExpired.winner(in: cancelEntry) == nil)
      try require(midMatchExpired.truncatedReasons == [.timeout])

      // Positive-timeout rejects between records when deadline expires mid-scan.
      var betweenChecks = 0
      let saveEntry = [IndexedWaitPredicate(index: 0, predicate: pSave)]
      let betweenRecordsExpired = surface.matchAny(
        saveEntry,
        deadline: baseTime.advanced(by: .milliseconds(10)),
        now: {
          betweenChecks += 1
          return betweenChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
        }, readAttributes: noSupplement)
      try require(betweenRecordsExpired.winner(in: saveEntry) == nil)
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
  }
#endif
