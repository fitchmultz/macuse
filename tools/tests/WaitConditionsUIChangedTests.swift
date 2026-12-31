import AppKit

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
    static func checkUIChanged() async throws {
      let change: Object = ["kind": "ui_changed"]
      let parsed = try ParsedWaitCondition(change)
      let composite = try ParsedWaitCondition([
        "kind": "anyOf", "conditions": [change, ["kind": "window_present"]],
      ])
      for scope in [SurfaceScope.extras, .dock, .menus, .notifications] {
        for condition in [parsed, composite] {
          try expectInvalidArg(
            { try condition.validateSurfaceScope(scope, target: [:]) }, "ui_changed on \(scope)")
        }
      }
      let store = SnapshotStore()
      let byRef = try ParsedWaitCondition(["kind": "ui_changed", "ref": "e1"])
      try expectInvalidArg(
        { _ = try resolveWaitSnapshots([:], parsed: byRef, store: store) }, "ref without snapshotId"
      )

      let pid = getpid()
      let birth = try processBirthToken(pid: pid)
      let root = AXUIElementCreateApplication(Int32.max)
      func window(_ title: String) -> NativeWindow {
        NativeWindow(
          app: NativeApp(pid: pid), birth: birth, el: root, id: 7, cg: nil, role: kAXWindowRole,
          title: title, document: nil, frame: nil, minimized: false, focused: false, main: true,
          parentWindowId: nil, parentEl: nil)
      }
      var state = WindowWaitState()
      var target: Object = ["pid": pid]
      let unpinned = try resolveWaitSnapshots(target, parsed: parsed, store: store)
      let before = window("Before")
      let after = window("After")
      let first = try await windowWaitProbe(
        target: &target, branches: unpinned.branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in
          try require(!Thread.isMainThread)
          return before
        })
      try require(!first.matched && first.watchLifecycle && first.pid == pid)
      try require(first.watches.contains { $0.notification == "AXLoadComplete" })
      guard let initial = state.initialSnapshot else { throw TestFailure("Missing baseline") }
      try require(initial.projection.compact && !initial.projection.includeBounds)
      try require(initial.projection.maxDepth == 24 && initial.projection.maxElements == 600)
      var second = try await windowWaitProbe(
        target: &target, branches: unpinned.branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in after })
      guard second.matched, case .change(_, let winner) = second.postMatch else {
        throw TestFailure("A window title change must return its captured observation")
      }
      try require((winner.fields["diff"] as? Object)?["fromSnapshotId"] == nil)
      try require(store.clear() == 0, "Intermediate probes must not consume snapshot slots")
      try second.attachChange(winner, target: target, store: store)
      let delivered = second.observation
      try require(delivered["axText"] is String && delivered["diff"] is Object)
      let retained = try store.get(delivered.string("snapshotId")).requireWindow()
      try require(retained.windowMetadata?["title"] as? String == "After")

      var matchOnlyTarget = target
      matchOnlyTarget["includeAx"] = false
      var matchOnly = try await windowWaitProbe(
        target: &matchOnlyTarget, branches: unpinned.branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in after })
      guard matchOnly.matched, case .change(_, let candidateSnapshot) = matchOnly.postMatch,
        case .window = candidateSnapshot.snapshot, candidateSnapshot.fields["diff"] is Object
      else { throw TestFailure("includeAx: false must still probe the full candidate") }
      try matchOnly.attachChange(candidateSnapshot, target: matchOnlyTarget, store: store)
      try require(
        matchOnly.observation["snapshotId"] == nil && matchOnly.observation["diff"] == nil)
      try require(matchOnly.observation["axText"] == nil)
      try require(store.clear() == 1, "Only the original AX observation should have been retained")
      matchOnlyTarget["screenshot"] = true
      var capture = try await windowWaitProbe(
        target: &matchOnlyTarget, branches: unpinned.branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in after })
      guard capture.matched, case .change(_, var imageOnly) = capture.postMatch else {
        throw TestFailure("A screenshot must still be captured when includeAx is false")
      }
      imageOnly.attachScreenshot(["width": 320])
      try capture.attachChange(imageOnly, target: matchOnlyTarget, store: store)
      let imageResult = capture.observation
      try require(imageResult["screenshot"] != nil && imageResult["snapshotId"] == nil)
      try require(imageResult["axText"] == nil && imageResult["diff"] == nil && store.clear() == 0)

      // A change that preceded the first probe beats a later, already-satisfied anyOf leaf.
      let initialId = store.retain(.window(initial))
      let pinned = try resolveWaitSnapshots(
        ["snapshotId": initialId], parsed: composite, store: store)
      var pinnedState = WindowWaitState()
      let immediate = try await windowWaitProbe(
        target: &target, branches: pinned.branches, state: &pinnedState, deadline: nil,
        resolveWindow: { _, _, _ in after })
      guard immediate.matchedIndex == 0, case .change(_, let delta) = immediate.postMatch else {
        throw TestFailure("Expected first-probe ui_changed from supplied baseline")
      }
      try require((delta.fields["diff"] as? Object)?["fromSnapshotId"] as? String == initialId)

      let fromLeaf: Object = ["kind": "ui_changed", "snapshotId": initialId]
      let step = try WaitPlan(["condition": fromLeaf], store: store, batchTarget: [:])
      var pinnedWindow: NativeWindow?
      var evidence: Object = [:]
      try await step.runStep(
        target: [:], pinned: &pinnedWindow, requestDeadline: nil, details: &evidence
      ) { params, _, _ in
        try require(params["windowId"] as? CGWindowID == before.id)
        return after
      }
      let observation = evidence["observation"] as? Object
      try require(evidence["matched"] as? Bool == true && pinnedWindow?.title == "After")
      try require(observation?["snapshotId"] == nil && observation?["axText"] == nil)
      try require((observation?["diff"] as? Object)?["added"] is NSNull)
      do {
        _ = try WaitPlan(["condition": fromLeaf], store: store, batchTarget: ["windowId": 8])
        throw TestFailure("A wait must not switch the batch's window via a leaf snapshot")
      } catch let error as RPCError { try require(error.code == .targetChanged) }

      // Automatic baseline recovery after transient .axError:
      // Probe 1: partial (.axError) -> Probe 2: clean unchanged (promotes baseline) -> Probe 3: new AXStaticText matches.
      let roleOnly = try ParsedWaitCondition(["kind": "ui_changed", "role": "AXStaticText"])
      let resolvedRoleOnly = try resolveWaitSnapshots(["pid": pid], parsed: roleOnly, store: store)
      let stableEl = AXUIElementCreateApplication(pid)
      let addedEl = AXUIElementCreateApplication(pid &+ 1)
      var remoteBirths = [pid_t: String?]()
      let stableRec = ObservedElement(
        ref: "e1",
        stored: StoredElement(
          el: stableEl, role: "AXButton", enabled: true, secure: false, inWebArea: false,
          hostPid: pid, remoteBirths: &remoteBirths),
        fields: ["role": "AXButton", "title": "OK"])
      let addedRec = ObservedElement(
        ref: "e2",
        stored: StoredElement(
          el: addedEl, role: "AXStaticText", enabled: true, secure: false, inWebArea: false,
          hostPid: pid, remoteBirths: &remoteBirths),
        fields: ["role": "AXStaticText", "title": "Loaded"])
      let defaultProj = try AXProjection([:])
      func makeSnap(_ records: [ObservedElement], reasons: [TruncationReason]) -> WindowSnapshot {
        WindowSnapshot(
          pid: pid, birthToken: birth, windowId: 7, windowDocument: nil, windowFrame: nil,
          windowElement: root, menuBar: nil,
          elements: Dictionary(uniqueKeysWithValues: records.map { ($0.ref, $0.stored) }),
          root: root, projection: defaultProj, records: records,
          truncated: !reasons.isEmpty, truncatedReasons: reasons,
          windowMetadata: before.json)
      }
      let recoverySnapshots = [
        makeSnap([stableRec], reasons: [.axError]),
        makeSnap([stableRec], reasons: []),
        makeSnap([stableRec, addedRec], reasons: []),
      ]
      var probeIdx = 0
      var recoveryState = WindowWaitState()
      var recoveryTarget: Object = ["pid": pid]
      let runRecoveryProbe: () async throws -> WaitProbe = {
        let snap = recoverySnapshots[probeIdx]
        probeIdx += 1
        return try await windowWaitProbe(
          target: &recoveryTarget, branches: resolvedRoleOnly.branches, state: &recoveryState,
          deadline: nil,
          resolveWindow: { _, _, _ in before },
          captureChange: { _, baseline, _ in
            var fields: Object = ["window": before.json]
            if let baseline {
              fields["diff"] = snap.diff(from: baseline.snapshot, id: baseline.id).data
            }
            return PendingObservation(fields: fields, snapshot: .window(snap))
          })
      }
      let rec1 = try await runRecoveryProbe()
      try require(!rec1.matched && recoveryState.initialSnapshot?.truncatedReasons == [.axError])
      let rec2 = try await runRecoveryProbe()
      try require(!rec2.matched && recoveryState.initialSnapshot?.truncatedReasons.isEmpty == true)
      let rec3 = try await runRecoveryProbe()
      try require(
        rec3.matched,
        "Role-filtered ui_changed must match new AXStaticText after clean baseline recovery")
      do {
        _ = try resolveWaitSnapshots(
          ["snapshotId": initialId, "windowId": 99], parsed: parsed, store: store)
        throw TestFailure("Mismatched explicit window must not be used for a baseline")
      } catch let error as RPCError { try require(error.code == .targetChanged) }

      var births = [pid_t: String?]()
      func item(_ id: pid_t, _ ref: String, _ role: String, _ title: String) -> ObservedElement {
        let stored = StoredElement(
          el: AXUIElementCreateApplication(id), role: role, enabled: true, secure: false,
          inWebArea: false, hostPid: pid, remoteBirths: &births)
        return ObservedElement(ref: ref, stored: stored, fields: ["role": role, "title": title])
      }
      let button = item(10_001, "e1", "AXButton", "Start")
      let label = item(10_002, "e2", "AXStaticText", "Ready")
      func snapshot(_ records: [ObservedElement], reasons: [TruncationReason] = [])
        -> WindowSnapshot
      {
        WindowSnapshot(
          pid: pid, birthToken: birth, windowId: 7, windowDocument: nil, windowFrame: nil,
          windowElement: root, menuBar: nil,
          elements: Dictionary(uniqueKeysWithValues: records.map { ($0.ref, $0.stored) }),
          root: root, projection: initial.projection, records: records, truncated: !reasons.isEmpty,
          truncatedReasons: reasons, windowMetadata: before.json)
      }
      let baseline = snapshot([button])
      let id = store.retain(.window(baseline))
      let sliceSource = try windowReferenceSnapshot(
        ["snapshotId": id, "textRange": ["location": 0, "length": 1]], store, baseline: nil)
      try require(sliceSource?.windowId == baseline.windowId)
      let filtered = try ParsedWaitCondition([
        "kind": "ui_changed", "role": "AXStaticText", "snapshotId": id,
      ])
      let role = try requireValue(
        resolveWaitSnapshots([:], parsed: filtered, store: store).branches.first)
      try require(role.baseline?.id == id)
      let ref = try requireValue(
        resolveWaitSnapshots(["snapshotId": id], parsed: byRef, store: store).branches.first)
      let any = try requireValue(unpinned.branches.first)
      func candidate(
        _ records: [ObservedElement], reasons: [TruncationReason] = [],
        from prior: WindowSnapshot? = nil
      ) -> PendingObservation {
        let current = snapshot(records, reasons: reasons)
        return PendingObservation(
          fields: [
            "window": before.json, "diff": current.diff(from: prior ?? baseline, id: id).data,
          ],
          snapshot: .window(current))
      }
      let unchanged = candidate([button])
      try require(!any.matchesChange(unchanged, from: baseline))
      let added = candidate([button, label])
      try require(
        any.matchesChange(added, from: baseline) && role.matchesChange(added, from: baseline))
      try require(!ref.matchesChange(added, from: baseline))
      let changed = candidate([item(10_001, "e3", "AXButton", "Stop")])
      try require(
        any.matchesChange(changed, from: baseline) && ref.matchesChange(changed, from: baseline))
      try require(!role.matchesChange(changed, from: baseline))

      // Project the same buttons with only keyboard focus or traversal order changed.
      let firstButton = AXUIElementCreateApplication(Int32.max)
      let secondButton = AXUIElementCreateApplication(Int32.max - 1)
      func buttons(_ order: [AXUIElement], focusIndex: Int) throws -> [ObservedElement] {
        var tree = Tree(
          projection: defaultProj, focused: order[focusIndex], menu: false, renderLines: false,
          markWindow: nil, hostPid: pid)
        for button in order {
          _ = tree.project(
            button, role: kAXButtonRole, inWeb: false, childCount: 0, indent: 0,
            selectableRows: false)
        }
        try require(tree.focusedRef == "e\(focusIndex + 1)")
        return tree.records
      }
      let order = [firstButton, secondButton]
      let focused = try snapshot(buttons(order, focusIndex: 0))
      let focusId = store.retain(.window(focused))
      let moved = try candidate(buttons(order, focusIndex: 1), from: focused)
      let renumbered = try candidate(buttons(order.reversed(), focusIndex: 1), from: focused)
      try require(any.matchesChange(moved, from: focused), "Missed keyboard focus change")
      try require(!any.matchesChange(renumbered, from: focused), "Ref churn is not a focus change")
      for buttonRef in ["e1", "e2"] {
        let condition = try ParsedWaitCondition(["kind": "ui_changed", "ref": buttonRef])
        let branch = try requireValue(
          resolveWaitSnapshots(
            ["snapshotId": focusId], parsed: condition, store: store
          ).branches.first)
        try require(
          branch.matchesChange(moved, from: focused), "Missed focus change for \(buttonRef)")
        try require(!branch.matchesChange(renumbered, from: focused))
      }

      try require(ref.matchesChange(candidate([]), from: baseline))
      for reason in [TruncationReason.timeout, .axError, .webContentNotReady] {
        let partial = snapshot([button], reasons: [reason])
        let complete = candidate([button, label], from: partial)
        try require(!any.matchesChange(complete, from: partial))
        try require(ref.matchesChange(candidate([], from: partial), from: partial))
        try require(!any.matchesChange(candidate([], reasons: [reason]), from: baseline))
        try require(
          !any.matchesChange(candidate([button, label], reasons: [reason]), from: baseline))
        let edited = candidate(
          [item(10_001, "e3", "AXButton", "Stop")], reasons: [reason], from: partial)
        try require(ref.matchesChange(edited, from: partial))
      }
      for limit in [TruncationReason.maxElements, .maxDepth, .visitLimit] {
        let limited = snapshot([button], reasons: [limit])
        let replacement = candidate([label], reasons: [limit], from: limited)
        try require(
          role.matchesChange(replacement, from: limited),
          "Missed projected addition at \(limit)")
        try require(
          ref.matchesChange(replacement, from: limited),
          "Missed projected removal at \(limit)")
        try require(
          !any.matchesChange(candidate([button], reasons: [limit], from: limited), from: limited))
        for failure in [TruncationReason.timeout, .axError, .webContentNotReady] {
          let failed = candidate([label], reasons: [limit, failure], from: limited)
          try require(!any.matchesChange(failed, from: limited))
        }
        var stepState = WindowWaitState(isStep: true, initialSnapshot: limited)
        let probe = try await windowWaitProbe(
          target: &target, branches: unpinned.branches, state: &stepState, deadline: nil,
          resolveWindow: { _, _, _ in before }, captureChange: { _, _, _ in replacement })
        try require(probe.matched)
        try require(
          probe.observation["diff"] as? [String: Int] == ["added": 1, "removed": 1, "changed": 0])
      }
      let changes: Object = [
        "title": "New", "document": "file:///new", "isMinimized": true, "isOnScreen": true,
        "visibility": "on_screen", "isFullScreen": true,
        "frame": CGRect(x: 10, y: 20, width: 300, height: 200).json, "isFocused": true,
        "isMain": false,
      ]
      for (key, value) in changes {
        var updated = unchanged
        var metadata = before.json
        metadata[key] = value
        updated.fields["window"] = metadata
        try require(any.matchesChange(updated, from: baseline), "Missed \(key) change")
        try require(!role.matchesChange(updated, from: baseline))
        try require(!ref.matchesChange(updated, from: baseline))
      }
    }
  }
#endif
