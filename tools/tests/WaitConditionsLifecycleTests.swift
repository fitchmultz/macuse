import AppKit

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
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
  }
#endif
