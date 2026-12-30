import AppKit
import os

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

    static func checkWindowReadiness() async throws {
      let pid = getpid()
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: try processBirthToken(pid: pid),
        el: AXUIElementCreateApplication(Int32.max), id: 7, cg: nil, role: kAXWindowRole,
        title: "Ready", document: nil, frame: nil, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil)
      let busy = RPCError(.actionFailed, "Reading AXWindows failed", axError: .cannotComplete)
      let start = ContinuousClock.now
      let end = start + .seconds(2)
      let parsed = try ParsedWaitCondition(["kind": "window_present"])
      let branches = parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      var state = WindowWaitState()
      var target: Object = ["pid": pid]
      var pending = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: end, now: { start },
        resolveWindow: { _, _, _ in throw busy })
      try require(!pending.settle(deadline: end, waitEnd: end, now: start, isAnyOf: false))
      try require(pending.pid == pid && pending.watchLifecycle)
      try require(pending.watches.contains { $0.notification == kAXWindowCreatedNotification })
      try require(pending.observation["truncatedReasons"] as? [String] == ["ax_error"])
      try require(state.identity == nil && target["windowId"] == nil)
      let ready = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: end, now: { start },
        resolveWindow: { _, _, _ in window })
      try require(ready.matched && state.identity?.id == window.id)

      // An unreadable inventory proves neither absence nor presence, even for a child window.
      for absent: Object in [
        ["kind": "window_absent"], ["kind": "window_absent", "role": "AXSheet"],
      ] {
        let either = try ParsedWaitCondition([
          "kind": "anyOf", "conditions": [absent, ["kind": "window_present"]],
        ])
        let calls = TestCounter()
        var unreadable = try await windowWaitProbe(
          target: &target,
          branches: either.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) },
          state: &state, deadline: end, now: { start },
          resolveWindow: { _, _, _ in
            if calls.increment() == 1 { throw busy }
            return window
          },
          pinnedWindow: { _ in
            expect(false, "Unreadable AX inventory is not absence")
            return nil
          })
        try require(calls.value == 1 && !unreadable.matched && unreadable.matchedIndex == nil)
        try require(unreadable.settle(deadline: end, waitEnd: end, now: end, isAnyOf: true))
      }

      // A deadline reached during child discovery must not satisfy window_absent.
      let missingChild = try ParsedWaitCondition(["kind": "window_absent", "role": "AXPopover"])
      let probeTime = OSAllocatedUnfairLock(initialState: start)
      let expired = try await windowWaitProbe(
        target: &target,
        branches: missingChild.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) },
        state: &state, deadline: end, now: { probeTime.withLock { $0 } },
        resolveWindow: { _, _, _ in
          probeTime.withLock { $0 = end }
          _ = try Discovery(inventory: [], displays: [], deadline: start).windows(
            NativeApp(pid: Int32.max))
          throw TestFailure("An expired inventory must stop before any AX lookup")
        })
      try require(expired.timedOut && !expired.matched)
      try require(expired.observation["truncatedReasons"] as? [String] == ["timeout"])

      probeTime.withLock { $0 = start }
      do {
        _ = try await windowWaitProbe(
          target: &target, branches: branches, state: &state, deadline: end,
          now: { probeTime.withLock { $0 } },
          resolveWindow: { _, _, _ in
            probeTime.withLock { $0 = end }
            throw RPCError(.actionFailed, "Malformed AX inventory", axError: .failure)
          })
        throw TestFailure("A failed AX read at the deadline must not become an ordinary timeout")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.axError == .failure)
      }

      // A zero-timeout probe has no retry budget. Other errors propagate even with time left.
      for (error, deadline): (RPCError, ContinuousClock.Instant?) in [
        (busy, nil),
        (RPCError(.permissionDenied, "AX disabled", axError: .apiDisabled), end),
        (RPCError(.actionFailed, "Other AX error", axError: .failure), end),
        (RPCError(.actionFailed, busy.message), end),
        (RPCError(.unknownOutcome, "Already dispatched", axError: .cannotComplete), end),
      ] {
        do {
          _ = try await windowWaitProbe(
            target: &target, branches: branches, state: &state, deadline: deadline, now: { start },
            resolveWindow: { _, _, _ in throw error })
          throw TestFailure("Unexpectedly retried \(error.message)")
        } catch let actual as RPCError {
          try require(actual.code == error.code && actual.axError == error.axError)
        }
      }
    }

    static func checkRefAbsence() async throws {
      let pid = getpid()
      let el = AXUIElementCreateApplication(pid)
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: el, id: 7, cg: nil, role: kAXWindowRole,
        title: nil, document: nil, frame: nil, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil)
      var births = [pid_t: String?]()
      let store = SnapshotStore()
      let stored = StoredElement(
        el: el, role: kAXTextFieldRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let id = store.retain(
        .window(
          WindowSnapshot(
            pid: pid, birthToken: window.birth, windowId: 7, windowDocument: nil, windowFrame: nil,
            windowElement: el, menuBar: nil, elements: ["e1": stored], root: el,
            projection: try AXProjection([:]), records: [], truncated: false, truncatedReasons: []))
      )
      func sample() -> AXBatch {
        var attrs = AXBatch(el, [])
        attrs.merge(AXBatch.identity, [kAXTextFieldRole as CFString, NSNull()])
        attrs.merge(
          AXBatch.labels, ["Name" as CFString, NSNull(), NSNull(), NSNull(), kCFBooleanTrue])
        attrs.merge([kAXValueAttribute], ["Draft" as CFString])
        return attrs
      }
      func probe(_ attrs: AXBatch, _ fields: Object = [:], ordered: Bool = false) async throws
        -> WaitProbe
      {
        let condition = fields.merging(["kind": "element_absent", "ref": "e1"]) { $1 }
        let target: Object = ["snapshotId": id, "includeAx": false]
        let plan = try WaitPlan(
          ["condition": condition, "snapshotId": id], store: store,
          batchTarget: ordered ? target : nil)
        var params = target
        var state = WindowWaitState(
          expectedSnapshot: ordered ? plan.snapshots.pinnedSnapshot : nil,
          isStep: ordered)
        return try await windowWaitProbe(
          target: &params, branches: plan.snapshots.branches, state: &state,
          deadline: .now + .seconds(5), resolveWindow: { _, _, _ in window },
          readRefAttributes: { [seed = AXBatch.Seed(attrs)] _, _ in seed.makeBatch() })
      }
      for ordered in [false, true] {
        var attrs = sample()
        attrs.merge(AXBatch.identity + AXBatch.labels, nil, status: .cannotComplete)
        let busy = try await probe(attrs, ordered: ordered)
        try require(!busy.matched && !busy.timedOut, "A busy element must not count as absent")
        try require(busy.observation["truncatedReasons"] as? [String] == ["ax_error"])
        attrs.merge(AXBatch.identity + AXBatch.labels, nil, status: .invalidUIElement)
        let gone = try await probe(attrs, ordered: ordered)
        try require(gone.matched && gone.observation["truncated"] == nil)
      }
      for (key, fields): (String, Object) in [
        (kAXTitleAttribute, ["title": "Name"]), (kAXSubroleAttribute, ["text": "Draft"]),
        (kAXValueAttribute, ["text": "Draft"]), (kAXIdentifierAttribute, ["text": "Saved"]),
      ] {
        var attrs = sample()
        attrs.merge([key], nil, status: .cannotComplete)
        let miss = try await probe(attrs, fields)
        try require(
          !miss.matched && miss.observation["truncated"] as? Bool == true, "Unreadable \(key)")
        let present = try await probe(attrs)
        try require(!present.matched && present.observation["truncated"] == nil)
      }
      var readable = sample()
      readable.merge([kAXEnabledAttribute], nil, status: .cannotComplete)
      let changed = try await probe(readable, ["text": "Saved"])
      try require(changed.matched && changed.observation["truncated"] == nil)
      readable.merge([kAXSubroleAttribute], ["AXSecureTextField" as CFString])
      let secure = try await probe(readable, ["text": "Draft"])
      try require(secure.matched && secure.observation["truncated"] == nil)
      for ordered in [false, true] {
        let outside = try await probe(
          sample(),
          [
            "within": ["role": kAXTextFieldRole, "text": "Name"]
          ], ordered: ordered)
        try require(outside.matched, "The snapshot root cannot be its own ancestor")
      }
    }

    static func checkScopedMenuRefs() throws {
      let pid = getpid()
      let birth = try processBirthToken(pid: pid)
      let item = appAX(pid)
      let menu = appAX(0)
      let group = appAX(1)
      let other = appAX(2)
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: birth, el: other, id: 7, cg: nil, role: kAXWindowRole,
        title: nil, document: nil, frame: nil, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil)
      var births = [pid_t: String?]()
      let stored = StoredElement(
        el: item, role: kAXMenuItemRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let snapshot = WindowSnapshot(
        pid: pid, birthToken: birth, windowId: 7, windowDocument: nil, windowFrame: nil,
        windowElement: other, menuBar: menu, elements: ["e1": stored], root: menu,
        projection: try AXProjection([:]), records: [], truncated: false, truncatedReasons: [])
      let owner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: nil, appName: "Fixture", root: menu)
      let entry = SurfaceItem(owner: owner, stored: stored, subrole: nil)
      let extras = SurfaceSnapshot(scope: .extras, elements: ["e1": entry])
      let absent = try WaitPredicate(
        [
          "role": kAXMenuItemRole, "within": ["role": kAXMenuRole, "text": "Staging"],
        ], kind: "element_absent")
      for ref in [WaitRef.window(snapshot, stored), .surface(extras, entry)] {
        var parent = AXBatch(group, [])
        parent.merge(
          AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
          [
            kAXMenuRole as CFString, NSNull(), "Staging" as CFString, NSNull(), NSNull(), NSNull(),
            kCFBooleanTrue, NSNull(), [item] as CFArray,
          ])
        var live = AXBatch(item, [])
        live.merge(
          AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXParentAttribute],
          [
            kAXMenuItemRole as CFString, NSNull(), "Restart" as CFString, NSNull(), NSNull(),
            NSNull(),
            kCFBooleanTrue, NSNull(), group,
          ])
        func evaluate(
          _ predicate: WaitPredicate = absent, currentMenu: AXUIElement = menu,
          rootError: AXError? = nil
        ) throws -> WaitMatch {
          var parentReads = 0
          let result = try ref.evaluate(
            predicate, window: window,
            readAttributes: { el, keys in
              var attrs = AXBatch(el, [])
              if keys.contains(kAXMenuBarAttribute) || keys.contains(kAXExtrasMenuBarAttribute) {
                if let rootError {
                  attrs.merge(keys, nil, status: rootError)
                } else {
                  attrs.merge(keys, [currentMenu])
                }
              } else if el == item {
                return live
              } else if el == group {
                parentReads += 1
                return parent
              } else {
                expect(el == other, "Do not climb beyond the snapshot's menu root")
                attrs.merge([kAXParentAttribute], [NSNull()])
              }
              return attrs
            })
          let expectedReads = predicate.within == nil && rootError != nil ? 0 : 1
          try require(
            parentReads == expectedReads, "Check membership and scope using the same parent read")
          return result
        }
        parent.merge([kAXParentAttribute], nil, status: .cannotComplete)
        let busy = try evaluate()
        try require(!busy.satisfiesRef(absent) && busy.truncatedReasons == [.axError])
        parent.merge([kAXParentAttribute], [menu])
        let present = try evaluate()
        try require(present.el == item && !present.satisfiesRef(absent))
        let replaced = try evaluate(currentMenu: other)
        try require(replaced.satisfiesRef(absent))
        parent.merge([kAXParentAttribute], [other])
        let moved = try evaluate()
        try require(moved.satisfiesRef(absent))
        parent.merge([kAXParentAttribute], nil, status: .invalidUIElement)
        let gone = try evaluate()
        try require(gone.satisfiesRef(absent))
        let plainAbsent = try WaitPredicate(["role": kAXMenuItemRole], kind: "element_absent")
        parent.merge([kAXParentAttribute], [menu])
        for predicate in [absent, plainAbsent] {
          for status in [AXError.noValue, .attributeUnsupported, .notImplemented] {
            let missing = try evaluate(predicate, rootError: status)
            try require(missing.satisfiesRef(predicate), "Missing menu root: \(status)")
          }
          let unreadable = try evaluate(predicate, rootError: .cannotComplete)
          try require(
            !unreadable.satisfiesRef(predicate) && unreadable.truncatedReasons == [.axError])
        }
        parent.merge([kAXParentAttribute], ["not-an-element" as CFString])
        let malformed = try evaluate(plainAbsent)
        try require(
          !malformed.satisfiesRef(plainAbsent) && malformed.truncatedReasons == [.axError],
          "Malformed AXParent values must be inconclusive for retained-ref absence")

        // A retained ref can match beyond the new preview. The new ref must describe
        // the state that won, without weakening the original ref's mutation guard.
        parent.merge([kAXParentAttribute], [menu])
        live.merge(
          [kAXEnabledAttribute, kAXValueAttribute, kAXSubroleAttribute],
          [
            kCFBooleanFalse, "Done" as CFString, "AXStatus" as CFString,
          ])
        let within = ["role": kAXMenuRole, "text": "Staging"]
        let changed = try evaluate(
          WaitPredicate(["value": "Done", "within": within], kind: "element_value"))
        try require(changed.fields?["enabled"] as? Bool == false)
        var preview = snapshot
        preview.elements = [:]
        let target: Snapshot =
          if case .window = ref { .window(preview) } else {
            .surface(SurfaceSnapshot(scope: .extras, elements: [:]))
          }
        let pending = PendingObservation(
          fields: ["elements": [Object](), "truncated": true], snapshot: target)
        var probe = WaitProbe(observation: ["element": try requireValue(changed.fields)])
        let store = SnapshotStore()
        try probe.attach(pending, element: changed.element, store: store)
        let key = try requireValue(probe.observation["element"] as? Object).string("ref")
        let fresh: StoredElement
        switch try store.get(probe.observation.string("snapshotId")) {
        case .window(let s):
          try require(s.menuBar == menu)
          fresh = try s.element(key)
        case .surface(let s):
          let updated = try requireValue(s.elements[key])
          try require(updated.owner.root == menu && updated.owner.birth == birth)
          try require(updated.subrole == "AXStatus")
          fresh = updated.stored
        }
        try fresh.validateState(live, hostPid: pid, access: .allowDisabled)
        try require(fresh.el == item && fresh.pid == stored.pid && fresh.enabled == false)
        try require(stored.enabled == true && entry.subrole == nil)

        live.merge([kAXSubroleAttribute], [kAXSecureTextFieldSubrole as CFString])
        let secure = try evaluate(WaitPredicate(["within": within], kind: "element_present"))
        try require(secure.fields?["value"] == nil)
        switch secure.element {
        case .window(let current, _): try require(current.secure)
        case .surface(let current): try require(current.stored.secure)
        case nil: throw TestFailure("Missing secure wait witness")
        }
      }

      let plainAbsent = try WaitPredicate(["role": kAXMenuItemRole], kind: "element_absent")
      let menuSurface = SurfaceSnapshot(scope: .menus, elements: ["e1": entry], owners: [owner])
      let menuRef = WaitRef.surface(menuSurface, entry)
      var busyMenu = AXBatch(menu, [])
      busyMenu.merge(AXBatch.identity, [kAXMenuRole as CFString, NSNull()])
      for status in [
        AXError.noValue, .attributeUnsupported, .notImplemented, .cannotComplete, .failure,
      ] {
        busyMenu.merge(AXBatch.geometry, nil, status: status)
        let result = try menuRef.evaluate(
          plainAbsent, pidFilter: pid,
          readAttributes: { el, keys in
            expect(
              el == menu && keys.contains(kAXPositionAttribute), "Unexpected menu read: \(keys)")
            return busyMenu
          })
        if status == .cannotComplete || status == .failure {
          try require(!result.satisfiesRef(plainAbsent) && result.truncatedReasons == [.axError])
        } else {
          try require(result.satisfiesRef(plainAbsent), "Closed menu geometry: \(status)")
        }
      }

      let dockOwner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: nil, appName: "Dock", root: menu)
      let dockStored = StoredElement(
        el: item, role: kAXDockItemRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let dockEntry = SurfaceItem(owner: dockOwner, stored: dockStored, subrole: nil)
      let dockSnapshot = SurfaceSnapshot(
        scope: .dock, elements: ["e1": dockEntry], owners: [dockOwner])
      let dockRef = WaitRef.surface(dockSnapshot, dockEntry)
      let dockAbsent = try WaitPredicate(["role": kAXDockItemRole], kind: "element_absent")
      for status in [AXError.attributeUnsupported, .noValue, .notImplemented] {
        let result = try dockRef.evaluate(
          dockAbsent, pidFilter: pid,
          readAttributes: { el, keys in
            var attrs = AXBatch(el, [])
            attrs.merge(keys, nil, status: status)
            return attrs
          })
        try require(
          !result.satisfiesRef(dockAbsent) && result.truncatedReasons == [.axError],
          "Required Dock container read \(status) must remain inconclusive")
      }
      let listedGone = try dockRef.evaluate(
        dockAbsent, pidFilter: pid,
        readAttributes: { el, keys in
          var attrs = AXBatch(el, [])
          attrs.merge(keys, nil, status: .invalidUIElement)
          return attrs
        })
      try require(listedGone.satisfiesRef(dockAbsent) && listedGone.truncatedReasons.isEmpty)

      let ncOwner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: nil, appName: "Notification Center", root: item)
      let ncStored = StoredElement(
        el: item, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let ncEntry = SurfaceItem(owner: ncOwner, stored: ncStored, subrole: nil)
      let ncSnapshot = SurfaceSnapshot(
        scope: .notifications, elements: ["e1": ncEntry], owners: [ncOwner])
      let ncRef = WaitRef.surface(ncSnapshot, ncEntry)
      let ncAbsent = try WaitPredicate(["role": kAXButtonRole], kind: "element_absent")
      func notificationProbe(
        windows: Result<[AXUIElement], RPCError>, children: Result<[AXUIElement], RPCError>
      ) throws -> WaitMatch {
        try ncRef.evaluate(
          ncAbsent, pidFilter: pid,
          readAttributes: { el, keys in
            var attrs = AXBatch(el, [])
            if keys == [kAXWindowsAttribute] {
              if case .success(let list) = windows {
                attrs.merge(keys, [list as CFArray])
              } else if case .failure(let error) = windows {
                attrs.merge(keys, nil, status: error.axError ?? .failure)
              }
            } else if keys == [kAXChildrenAttribute] {
              if case .success(let list) = children {
                attrs.merge(keys, [list as CFArray])
              } else if case .failure(let error) = children {
                attrs.merge(keys, nil, status: error.axError ?? .failure)
              }
            } else {
              for key in keys {
                let raw: CFTypeRef? =
                  switch key {
                  case kAXRoleAttribute: kAXButtonRole as CFString
                  case kAXEnabledAttribute: kCFBooleanTrue
                  default: nil
                  }
                attrs.merge([key], [raw ?? NSNull()])
              }
            }
            return attrs
          })
      }
      let busy = RPCError(.actionFailed, "Busy Notification Center", axError: .cannotComplete)
      let provedByChildren = try notificationProbe(
        windows: .failure(busy), children: .success([item]))
      try require(
        !provedByChildren.truncated && provedByChildren.el != nil,
        "Children membership must prove Notification Center membership when windows are busy")
      let provedByWindows = try notificationProbe(
        windows: .success([item]), children: .failure(busy))
      try require(
        !provedByWindows.truncated && provedByWindows.el != nil,
        "Windows membership must prove Notification Center membership when children are busy")
      let inconclusive = try notificationProbe(
        windows: .success([]), children: .failure(busy))
      try require(
        !inconclusive.satisfiesRef(ncAbsent) && inconclusive.truncatedReasons == [.axError],
        "An unproved root with a failed Notification Center source must stay inconclusive")
      let ncAbsentResult = try notificationProbe(windows: .success([]), children: .success([]))
      try require(
        ncAbsentResult.satisfiesRef(ncAbsent),
        "A readable Notification Center without the root disproves membership")
    }

    static func checkWindowTitleSelection() async throws {
      let pid = getpid()
      let app = NativeApp(pid: pid)
      let birth = try processBirthToken(pid: pid)
      let discovery = Discovery(inventory: [], displays: [])
      func window(_ id: CGWindowID, _ title: String, minimized: Bool = false) -> NativeWindow {
        NativeWindow(
          app: app, birth: birth, el: AXUIElementCreateApplication(Int32.max), id: id, cg: nil,
          role: kAXWindowRole, title: title, document: nil, frame: nil, minimized: minimized,
          focused: false, main: false, parentWindowId: nil, parentEl: nil)
      }
      let other = window(1, "Report draft")
      let wanted = window(2, "Report")
      let exact: Object = ["kind": "window_title", "text": "Report", "matchMode": "exact"]
      var target: Object = ["pid": pid]
      var state = WindowWaitState()
      func probe(_ candidates: [NativeWindow], _ condition: Object) async throws -> WaitProbe {
        let branches = try ParsedWaitCondition(condition).branches.map {
          ResolvedWaitBranch(parsed: $0, expected: nil)
        }
        return try await windowWaitProbe(
          target: &target, branches: branches, state: &state, deadline: nil,
          resolveWindow: { params, role, matches in
            try discovery.resolveWindow(
              params, childRole: role, matchingTitle: matches,
              inventory: .init(targets: [app], windows: [.success(candidates)], pinned: nil))
          })
      }

      let pending = try await probe([other], exact)
      try require(
        !pending.matched && target["windowId"] == nil && state.identity == nil,
        "Pinned the sole nonmatching document before the right one opened")
      try require(pending.watches.contains { $0.notification == kAXTitleChangedNotification })
      let match = try await probe([other, wanted], exact)
      try require(
        match.matched && state.identity?.id == 2 && target["windowId"] as? CGWindowID == 2)
      let renamed = try await probe([window(1, "Report"), window(2, "Changed")], exact)
      try require(!renamed.matched && state.identity?.id == 2)

      target = ["pid": pid, "windowId": CGWindowID(1)]
      state = WindowWaitState()
      let pinned = try await probe([other, wanted], exact)
      try require(!pinned.matched && state.identity?.id == 1)

      target = ["pid": pid]
      state = WindowWaitState()
      do {
        _ = try await probe([other, wanted, window(3, "Report")], exact)
        throw TestFailure("Duplicate titles must remain ambiguous")
      } catch let error as RPCError {
        try require(error.code == .ambiguousTarget && (error.details as? [Object])?.count == 2)
      }
      do {
        _ = try await probe(
          [other, wanted],
          [
            "kind": "anyOf", "conditions": [exact, ["kind": "window_present"]],
          ])
        throw TestFailure("A title branch cannot select the target of a composite wait")
      } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

      target = ["app": "Fixture"]
      let prefix = try await probe(
        [other, wanted],
        [
          "kind": "window_title", "text": "Report d", "matchMode": "prefix",
        ])
      try require(prefix.matched && state.identity?.id == 1)

      // The selector identifies the initial document, not the title we're waiting for.
      let selected: Object = ["pid": pid, "windowTitle": "Report"]
      let direct = try discovery.resolveWindow(
        selected,
        inventory: .init(targets: [app], windows: [.success([other, wanted])], pinned: nil))
      try require(direct.id == 2, "Direct observation and action lookup must use the same selector")
      target = selected
      state = WindowWaitState()
      let edited: Object = ["kind": "window_title", "text": "Edited"]
      let unopened = try await probe([other, window(3, "report")], edited)
      try require(!unopened.matched && state.identity == nil)
      try require(unopened.watches.contains { $0.notification == kAXTitleChangedNotification })
      let beforeEdit = try await probe([other, wanted], edited)
      try require(!beforeEdit.matched && state.identity?.id == 2)
      let afterEdit = try await probe([window(1, "Report"), window(2, "Report — Edited")], edited)
      try require(afterEdit.matched && state.identity?.id == 2)
      let disappeared = try await probe([window(1, "Report")], ["kind": "window_present"])
      try require(!disappeared.matched && state.identity?.id == 2)

      target = ["app": "Fixture", "windowTitle": "Report", "windowTitleMatchMode": "prefix"]
      state = WindowWaitState()
      do {
        _ = try await probe([other, wanted], ["kind": "window_present"])
        throw TestFailure("Ambiguous title selectors must not choose the first window")
      } catch let error as RPCError {
        try require(error.code == .ambiguousTarget && (error.details as? [Object])?.count == 2)
      }
      target = ["app": "Fixture", "windowTitle": "draft", "windowTitleMatchMode": "contains"]
      let contains = try await probe([other, wanted], ["kind": "window_present"])
      try require(contains.matched && state.identity?.id == 1)

      let minimized = window(3, "Report", minimized: true)
      target = selected
      state = WindowWaitState()
      let absent = try await probe([other, minimized], ["kind": "window_absent"])
      try require(
        !absent.matched && state.identity?.id == 3, "A minimized document is still present")
      target = selected
      state = WindowWaitState()
      do {
        _ = try await probe([wanted, minimized], ["kind": "window_present"])
        throw TestFailure("A minimized duplicate must make explicit title selection ambiguous")
      } catch let error as RPCError {
        try require(error.code == .ambiguousTarget && (error.details as? [Object])?.count == 2)
      }
      for condition: Object in [["kind": "window_present"], exact] {
        target = ["app": "Fixture"]
        state = WindowWaitState()
        let visible = try await probe([wanted, minimized], condition)
        try require(visible.matched && state.identity?.id == 2)
      }

      func sheet(_ parent: NativeWindow, _ title: String) throws -> NativeWindow {
        NativeWindow(
          app: app, birth: birth, el: AXUIElementCreateApplication(Int32.max - 1),
          id: try requireValue(parent.id) + 10, cg: nil, role: kAXSheetRole, title: title,
          document: nil,
          frame: nil, minimized: false, focused: false, main: false,
          parentWindowId: parent.id, parentEl: parent.el)
      }
      let save: Object = ["kind": "window_present", "role": "AXSheet", "title": "Save"]
      target = selected
      state = WindowWaitState()
      let sibling = try sheet(other, "Save As")
      let missingParent = try await probe([other, sibling], save)
      try require(!missingParent.matched && state.identity == nil)
      let siblingOnly = try await probe([other, sibling, wanted, sheet(wanted, "Print")], save)
      try require(!siblingOnly.matched && state.identity?.id == 2)
      let changed = window(2, "Edited")
      let child = try await probe(
        [window(1, "Report"), sibling, changed, sheet(changed, "Save As")], save)
      guard case .window(let win, let base, let role, _) = child.postMatch else {
        throw TestFailure("Missing selected sheet observation")
      }
      try require(win.id == 12 && role == kAXSheetRole && base["windowId"] as? CGWindowID == 2)
      target = selected
      state = WindowWaitState()
      let childFirst = try await probe(
        [other, sibling, wanted],
        [
          "kind": "anyOf", "conditions": [save, ["kind": "window_present"]],
        ])
      try require(childFirst.matchedIndex == 1 && state.identity?.id == 2)

      let batch: Object = ["pid": pid]
      let wait = try WaitPlan(["condition": save], store: SnapshotStore(), batchTarget: batch)
      var parent: NativeWindow?
      var details: Object = [:]
      let inventory = Discovery.WindowInventory(
        targets: [app], windows: [.success([other, sibling, wanted])], pinned: nil)
      try await wait.runStep(
        target: batch, pinned: &parent, requestDeadline: nil, details: &details
      ) {
        params, role, matches in
        try discovery.resolveWindow(
          params, childRole: role, matchingTitle: matches, inventory: inventory)
      }
      let actual = (details["observation"] as? Object)?["window"] as? Object
      try require(actual?["windowId"] as? CGWindowID == sibling.id && parent?.id == other.id)
    }

    static func checkPredicateAndStandaloneWaitValidation() async throws {
      let pid = getpid()
      let app = NativeApp(pid: pid)
      let birth = try processBirthToken(pid: pid)
      let snapEl = AXUIElementCreateApplication(pid)
      let snapshot = WindowSnapshot(
        pid: pid, birthToken: birth, windowId: 7, windowDocument: nil, windowFrame: nil,
        windowElement: snapEl, menuBar: nil, elements: [:], root: snapEl,
        projection: try AXProjection([:]), records: [], truncated: false, truncatedReasons: [])
      let store = SnapshotStore()
      let snapshotId = store.retain(.window(snapshot))
      let present: Object = ["kind": "window_present"]
      do {
        _ = try WaitPlan(
          ["condition": present, "snapshotId": snapshotId, "windowId": CGWindowID(8)], store: store)
        throw TestFailure("Standalone wait must reject a mismatched snapshot target")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
      try expectInvalidArg(
        {
          _ = try WaitPlan(
            ["condition": present, "snapshotId": snapshotId, "windowTitle": "Draft"], store: store)
        }, "Standalone windowTitle with snapshotId")
      try expectInvalidArg(
        { _ = try WaitPlan(["condition": present], store: store) }, "Standalone wait needs target")
      let standalone = try WaitPlan(["condition": present, "snapshotId": snapshotId], store: store)
      try require(standalone.snapshots.pinnedSnapshot?.windowId == 7)

      let wrongWindow = NativeWindow(
        app: app, birth: birth, el: snapEl, id: 8, cg: nil, role: kAXWindowRole, title: "Draft",
        document: nil, frame: nil, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil)
      do {
        _ = try await waitFor(
          ["condition": ["kind": "window_title", "text": "Draft"], "snapshotId": snapshotId],
          store, barrier: RPCQueue.Barrier(),
          resolveWindow: { _, _, _ in wrongWindow })
        throw TestFailure("Standalone wait must keep the pinned snapshot window identity")
      } catch let error as RPCError { try require(error.code == .targetChanged) }

      let parsedSheet = try ParsedWaitCondition([
        "kind": "window_present", "role": kAXSheetRole, "title": "Save",
      ])
      let sheetBranches = parsedSheet.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      var wrongSheetState = WindowWaitState(expectedSnapshot: snapshot)
      var sheetTarget: Object = ["windowId": CGWindowID(7), "pid": pid]
      do {
        _ = try await windowWaitProbe(
          target: &sheetTarget, branches: sheetBranches, state: &wrongSheetState, deadline: nil,
          resolveWindow: { _, role, matches in
            try require(role == kAXSheetRole)
            try require(matches?("Save") == true && matches?("Discard") == false)
            let el = AXUIElementCreateApplication(pid)
            return NativeWindow(
              app: app, birth: birth + "-reused", el: el, id: 9, cg: nil, role: kAXSheetRole,
              title: "Save", document: nil, frame: nil, minimized: false, focused: false,
              main: false,
              parentWindowId: 7, parentEl: el)
          })
        throw TestFailure("Standalone AXSheet wait must reject a reused PID and parent window ID")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
      var sheetState = WindowWaitState(expectedSnapshot: snapshot)
      var pinnedSheetTarget: Object = ["windowId": CGWindowID(7), "pid": pid]
      let pinnedSheet = try await windowWaitProbe(
        target: &pinnedSheetTarget, branches: sheetBranches, state: &sheetState, deadline: nil,
        resolveWindow: { _, role, matches in
          try require(role == kAXSheetRole && matches?("Save") == true)
          let el = AXUIElementCreateApplication(pid)
          return NativeWindow(
            app: app, birth: birth, el: el, id: 9, cg: nil, role: kAXSheetRole,
            title: "Save", document: nil, frame: nil, minimized: false, focused: false, main: false,
            parentWindowId: 7, parentEl: el)
        })
      try require(pinnedSheet.matched)

      let browserWindow = NativeWindow(
        app: app, birth: birth, el: snapEl, id: 7, cg: nil, role: kAXWindowRole, title: "Old",
        document: "https://example.com/old", frame: nil, minimized: false, focused: false,
        main: true,
        parentWindowId: nil, parentEl: nil)
      let parsedURL = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "window_url", "text": "Saved", "matchMode": "exact"],
          ["kind": "window_title", "text": "Never", "matchMode": "exact"],
        ],
      ])
      let branches = parsedURL.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      let start = ContinuousClock.now
      let end = start + .milliseconds(50)
      let calls = TestCounter()
      var target: Object = ["windowId": CGWindowID(7), "pid": pid]
      var state = WindowWaitState()
      let urlProbe = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: end,
        now: { calls.increment() <= 2 ? start : end },
        resolveWindow: { _, _, _ in browserWindow })
      try require(urlProbe.timedOut && !urlProbe.matched)
      try require(urlProbe.observation["url"] as? String == "https://example.com/old")
      try require(urlProbe.observation["urlSource"] as? String == "AXDocument")
      try require(
        (urlProbe.observation["truncatedReasons"] as? [String])?.contains("timeout") == true)
      print(
        "Passed standalone wait validation, child ownership pinning, and timed-out URL evidence")
    }

    static func checkWaitSteps() async throws {
      let store = SnapshotStore()
      let app = NativeApp(pid: Int32.max)
      let root = AXReference(wrappedValue: AXUIElementCreateApplication(app.processIdentifier))
      @Sendable func window(_ title: String, birth: String = "fixture") -> NativeWindow {
        NativeWindow(
          app: app, birth: birth, el: root.wrappedValue, id: 7, cg: nil, role: kAXWindowRole,
          title: title, document: nil, frame: nil, minimized: false, focused: false, main: true,
          parentWindowId: nil, parentEl: nil)
      }
      let selected: Object = [
        "pid": app.processIdentifier, "windowTitle": "Draft", "screenshotAfter": true,
        "saveImagePath": "/unused", "observeAfter": true,
      ]
      let ready: Object = ["kind": "window_title", "text": "Saved"]
      let errors: [Object] = (0..<10).map { ["kind": "window_title", "text": "Error \($0)"] }
      let either: Object = ["kind": "anyOf", "conditions": errors + [ready]]
      for invalid: Object in [
        ["condition": ready, "timeoutMs": 0], ["condition": ready, "intervalMs": 49],
        ["condition": ["kind": "element_value"]], ["condition": ["kind": "anyOf"]],
        ["condition": ["kind": "element_present", "ref": "e1"]],
      ] {
        try expectInvalidArg(
          { _ = try WaitPlan(invalid, store: store, batchTarget: selected) },
          "Invalid wait step must fail during preflight")
      }
      let longMs = 9_007_199_254_740_991
      let plan = try WaitPlan(
        ["condition": either, "intervalMs": 50, "timeoutMs": longMs], store: store,
        batchTarget: selected)
      try require(plan.timeoutMs == longMs)
      var pin: NativeWindow?
      var details: Object = [:]
      let probes = TestCounter()
      try await plan.runStep(
        target: selected, pinned: &pin, requestDeadline: requestWorkDeadline(longMs),
        details: &details
      ) { params, _, matches in
        try require(params["includeAx"] as? Bool == false && params["saveImagePath"] == nil)
        if probes.increment() == 1 {
          try require(matches?("Draft") == true)
          return window("Draft")
        }
        try require(matches == nil && params["windowId"] as? CGWindowID == 7)
        return window("Saved")
      }
      try require(probes.value == 2 && pin?.title == "Saved" && store.clear() == 0)
      try require(
        details["matched"] as? Bool == true && details["matchedIndex"] as? Int == errors.count)
      try require(details["matchedCondition"] == nil && details["elapsedMs"] is Int64)
      let observed = details["observation"] as? Object
      try require((observed?["window"] as? Object)?["title"] as? String == "Saved")
      try require(observed?["snapshotId"] == nil && observed?["axText"] == nil)

      let target: Object = ["windowId": CGWindowID(7), "pid": app.processIdentifier]
      let single = try WaitPlan(["condition": ready], store: store, batchTarget: target)
      do {
        try await single.runStep(
          target: target, pinned: &pin, requestDeadline: nil, details: &details
        ) {
          _, _, _ in window("Saved", birth: "replacement")
        }
        throw TestFailure("A prior input's pin must reject reused window IDs")
      } catch let error as RPCError { try require(error.code == .targetChanged) }

      do {
        try await single.runStep(
          target: target, pinned: &pin, requestDeadline: .now() + .milliseconds(100),
          details: &details
        ) { _, _, _ in window("Pending") }
        throw TestFailure("An unmet wait must stop the batch")
      } catch let error as RPCError { try require(error.code == .verificationFailed) }
      try require(details["matched"] as? Bool == false && details["timedOut"] as? Bool == true)
      try require(details["matchedIndex"] == nil && details["elapsedMs"] is Int64)
      let missed = details["observation"] as? Object
      try require((missed?["window"] as? Object)?["title"] as? String == "Pending")
      do {
        try await single.runStep(
          target: target, pinned: &pin, requestDeadline: .now(), details: &details
        ) { _, _, _ in throw TestFailure("An exhausted request must not begin another scan") }
        throw TestFailure("An exhausted wait must stop the batch")
      } catch let error as RPCError { try require(error.code == .verificationFailed) }
    }

    static func checkClipboardWaits() async throws {
      let board = NSPasteboard(name: .init("macuse-wait-\(UUID().uuidString)"))
      defer { board.releaseGlobally() }
      let store = SnapshotStore()
      let barrier = RPCQueue.Barrier()
      let next: Object = ["kind": "clipboard_changed"]
      let step: Object = ["type": "wait", "condition": next, "timeoutMs": 100]
      let preflight = try GlobalAction.preflightTarget(
        for: [("wait", step)], baseTarget: [:], store: store)
      try require(preflight.target.isEmpty && !GlobalAction.needsWindow("wait", step, target: [:]))
      let previous = board.clearContents()
      let written = try writeClipboard(["items": [["text": "not evidence"]]], to: board)
      let current = board.changeCount
      try require(current != previous && written["changeCount"] as? Int == current)
      var pinned: NativeWindow?
      var details: Object = [:]
      do {
        // A change after preflight but before the step begins is not the next change.
        try await requireValue(preflight.waits[0]).runStep(
          pasteboard: board, target: [:], pinned: &pinned, requestDeadline: nil, details: &details)
        throw TestFailure("Unchanged clipboard should stop the batch")
      } catch let error as RPCError { try require(error.code == .verificationFailed) }
      try require(details["matched"] as? Bool == false && details["timedOut"] as? Bool == true)
      try require((details["observation"] as? Object)?["changeCount"] as? Int == current)

      func checkMatch(_ result: Object, _ expected: Int) throws {
        try require(result["matched"] as? Bool == true && result["matchedIndex"] == nil)
        let observation = try requireValue(result["observation"] as? Object)
        try require(Set(observation.keys) == ["scope", "changeCount"])
        try require(observation["scope"] as? String == "clipboard")
        try require(observation["changeCount"] as? Int == expected)
      }
      let changed: Object = ["kind": "clipboard_changed", "changeCount": previous]
      let target: Object = ["app": "Fixture", "windowTitle": "Draft"]
      let wait = try WaitPlan(["condition": changed], store: store, batchTarget: target)
      try await wait.runStep(
        pasteboard: board, target: target, pinned: &pinned, requestDeadline: nil, details: &details)
      try require(pinned == nil && store.clear() == 0)
      try checkMatch(details, current)
      // A prior count can also be higher than the current one.
      let different: Object = ["kind": "clipboard_changed", "changeCount": current + 1]
      let immediate = try await waitFor(
        ["condition": different, "scope": "clipboard", "intervalMs": 5000, "timeoutMs": 500],
        store, barrier: barrier, pasteboard: board)
      try checkMatch(immediate, current)

      // A standalone wait must give another client a chance to write between probes.
      let write: @MainActor () async -> Void = {
        await barrier.withExclusiveWrite { board.clearContents() }
      }
      async let writer: Void = write()
      let result = try await waitFor(
        ["condition": next, "intervalMs": 50, "timeoutMs": 2000], store,
        barrier: barrier, pasteboard: board)
      await writer
      try require(board.changeCount != current)
      try checkMatch(result, board.changeCount)

      let unchanged: Object = ["kind": "clipboard_changed", "changeCount": board.changeCount]
      let listener = Task { @MainActor in
        _ = try await waitFor(["condition": unchanged], store, barrier: barrier, pasteboard: board)
      }
      await Task.yield()
      listener.cancel()
      do {
        try await listener.value
        throw TestFailure("Cancelled clipboard wait returned a result")
      } catch is CancellationError {}

      let present: Object = ["kind": "window_present"]
      for invalid: Object in [
        ["condition": next, "windowId": 7], ["condition": next, "scope": "window"],
        ["condition": next, "screenshot": true], ["condition": next, "includeAx": true],
        ["condition": present, "scope": "clipboard"],
        ["condition": ["kind": "anyOf", "conditions": [present, next]]],
        ["condition": ["kind": "clipboard_changed", "changeCount": true]],
        ["condition": ["kind": "clipboard_changed", "ref": "e1"]],
        ["condition": ["kind": "window_present", "changeCount": current]],
      ] {
        try expectInvalidArg({ _ = try WaitPlan(invalid, store: store) }, "Invalid clipboard wait")
      }
    }

    static func checkQueuedWait() async throws {
      let barrier = RPCQueue.Barrier()
      let writer = RPCQueue(barrier: barrier)
      let reader = RPCQueue(barrier: barrier)
      let gate = AXWake()
      defer { gate.invalidate() }
      var released = false
      var nextWriterRan = false
      try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
        let queued = writer.enqueue(id: "batch", request: RPCRequest("act", ["action": "sleep"])) {
          started.resume()
          // Keep the exclusive lease until both waits return. Bound a broken implementation.
          try? await gate.wait(after: gate.revision, until: .now + .seconds(2))
          released = true
        }
        if !queued { started.resume(throwing: TestFailure("Writer rejected the batch")) }
      }
      var nextWriterTask: Task<Void, Never>?
      do {
        defer { gate.signal() }
        for (index, cancel) in [false, true].enumerated() {
          let id = "probe-\(index)"
          try await withCheckedThrowingContinuation {
            (done: CheckedContinuation<Void, any Error>) in
            let queued = reader.enqueue(id: id, request: RPCRequest("wait")) {
              // Run after the probe suspends. The next writer captures its pending read lease.
              let task = Task { @MainActor in
                if cancel {
                  reader.cancel(id)
                } else {
                  await barrier.withExclusiveWrite {
                    expect(released, "Next writer overtook the batch")
                    nextWriterRan = true
                  }
                }
              }
              if !cancel { nextWriterTask = task }
              let args: Object = [
                "pid": Int32.max, "timeoutMs": cancel ? 10_000 : 100,
                "condition": [
                  "kind": "anyOf",
                  "conditions": [
                    ["kind": "window_present"], ["kind": "window_absent"],
                  ],
                ],
              ]
              do {
                let result = try await waitFor(args, SnapshotStore(), barrier: barrier)
                try require(!released, "A wait was stuck behind another client's batch")
                try require(!cancel && result["matched"] as? Bool == false)
                try require(result["timedOut"] as? Bool == true && result["matchedIndex"] == nil)
                try require((result["elapsedMs"] as? Int64 ?? 0) >= 100)
                let observation = result["observation"] as? Object
                try require(observation?["window"] == nil, "No window probe should have run")
                try require(observation?["truncatedReasons"] as? [String] == ["timeout"])
                done.resume()
              } catch is CancellationError where cancel && !released {
                done.resume()
              } catch {
                done.resume(throwing: error)
              }
            }
            if !queued { done.resume(throwing: TestFailure("Reader rejected \(id)")) }
          }
        }
      }
      try require(nextWriterTask != nil, "Expected queued next writer task")
      await nextWriterTask?.value
      let admitted = await barrier.withSharedRead(until: .now + .seconds(2)) { nextWriterRan }
      try require(admitted == true, "A live probe must resume after both writers complete")
    }

    static func checkWindowAbsent() async throws {
      let parsed = try ParsedWaitCondition(["kind": "window_absent"])
      let branches = try resolveWaitSnapshots([:], parsed: parsed, store: SnapshotStore()).branches
      let pid = getpid()
      let id: CGWindowID = 77
      var target: Object = ["windowId": id, "pid": pid]
      var state = WindowWaitState()
      // NSWindow.orderOut can leave a titled layer-zero CG window after AX stops exposing it.
      let frame = CGRect(x: 10, y: 20, width: 300, height: 150)
      let orderedOut = CGEntry(
        id: id, pid: pid, frame: frame, layer: 0, zOrder: nil, onScreen: false, name: "Closed",
        storeType: 2)
      let discovery = Discovery(
        inventory: [orderedOut], displays: [ActiveDisplay(id: 42, bounds: frame)])
      let records = discovery.cgOnlyWindows(
        apps: [NativeApp(pid: pid)], existingWindowIds: [], includeOffSpace: true)
      try require(records.count == 1 && records[0]["visibility"] as? String == "off_space")
      let probe = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: nil,
        resolveWindow: { [record = JSONPayload(records[0])] _, _, _ in
          throw RPCError(.targetNotFound, "Not exposed by AX", record.object)
        },
        pinnedWindow: { $0 == id ? orderedOut : nil })
      try require(probe.matched && probe.observation["window"] is NSNull)
      // Conversely, a visibly on-screen pinned window must NOT satisfy window_absent even if AX misses it.
      let stillVisible = CGEntry(
        id: id, pid: pid, frame: frame, layer: 0, zOrder: 0, onScreen: true, name: "Open",
        storeType: 2)
      let openProbe = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in throw RPCError(.targetNotFound, "Missing from AX") },
        pinnedWindow: { $0 == id ? stillVisible : nil })
      try require(!openProbe.matched)
    }

  }
#endif
