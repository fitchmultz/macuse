import AppKit
import os

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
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
