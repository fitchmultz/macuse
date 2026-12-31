import AppKit
import os

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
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
