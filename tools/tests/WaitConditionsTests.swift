import AppKit
import os

@MainActor func observe(
  _ p: Object, _ store: SnapshotStore, pinned: NativeWindow? = nil
) async throws -> PendingObservation {
  PendingObservation(fields: [:], snapshot: nil)
}

#if MACUSE_OFFLINE_TESTS
  @MainActor enum WaitConditionsTest {
    static func waitElement(_ el: AXUIElement, _ role: String) -> WaitElement {
      var births = [pid_t: String?]()
      return .window(
        StoredElement(
          el: el, role: role, enabled: true, secure: false, inWebArea: false,
          hostPid: axPid(el) ?? 0, remoteBirths: &births))
    }

    static func run() async throws {
      try checkWindowTitleAndURLPredicates()
      try checkInternationalURLs()
      try checkBrowserActiveURL()
      try checkAnyOfParsingAndValidation()
      try checkOCRConditions()
      try await checkOCRWindowRecheck()
      try await checkOCRWaits()
      try await checkMixedOCRWaits()
      try checkScopedElements()
      try await checkWaitWinnerRefs()
      try await checkUIChanged()
      try await checkWindowReadiness()
      try await checkRefAbsence()
      try checkScopedMenuRefs()
      try await checkWindowTitleSelection()
      try await checkPredicateAndStandaloneWaitValidation()
      try await checkWaitSteps()
      try await checkClipboardWaits()
      try await checkQueuedWait()
      try await checkWindowAbsent()
      try checkMultiPredicateSurfaceEvaluation()
      try checkSurfaceMixedRefAndReflessProbe()
      try checkWaitProbeDeadlineSettlement()
      try await checkCaptureCancellation()
      try checkScreenshotWindowPin()
      try checkImageOnlyWindow()
      try await checkShareableContentCancellation()
      try await checkMultiPredicateTreeAndDeadlines()
      try checkFallbackPollBackoff()
      print(
        "Passed window_title, window_url, anyOf validation, and single-pass multi-predicate waits")
    }

    private static func checkFallbackPollBackoff() throws {
      let parsed = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "role": "AXButton", "text": "Press", "matchMode": "exact"],
          ["kind": "element_enabled", "role": "AXButton"],
        ],
      ])
      let branches = parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      let normal = [try requireValue(branches.first)]
      let start = ContinuousClock.now
      let interval = Duration.milliseconds(150)
      func poll(
        idle: Duration = .seconds(1), remaining: Duration = .seconds(10),
        explicit: Duration? = nil, watched: Bool = true, enabled: Bool = false
      ) throws -> Duration {
        let now = start + idle
        let next = nextWaitPoll(
          after: now, idleSince: start, deadline: now + remaining, interval: explicit ?? interval,
          explicitInterval: explicit != nil, hasAXWatches: watched,
          branches: enabled ? branches : normal)
        try require(next > now && next <= now + remaining)
        return now.duration(to: next)
      }

      // A button can change title silently even with other observer notifications installed.
      let deadline = start + .milliseconds(700)
      let retry = try start + poll(idle: .zero, remaining: start.duration(to: deadline))
      var probe = WaitProbe(matched: retry >= start + .milliseconds(41))
      guard probe.settle(deadline: deadline, waitEnd: deadline, now: retry, isAnyOf: false),
        probe.matched
      else { throw RPCError(.actionFailed, "Missed a silent button title change before timeout") }

      try require(poll(idle: .zero) == interval)
      try require(poll(idle: interval) == interval)
      try require(poll() == .seconds(1))
      try require(poll(remaining: .seconds(1) + interval) == .seconds(1))
      try require(poll(remaining: .milliseconds(1_001)) == interval)
      try require(poll(remaining: .seconds(1)) == interval)
      try require(poll(remaining: .milliseconds(700)) == interval)
      try require(poll(remaining: .milliseconds(40)) == .milliseconds(40))
      try require(poll(watched: false) == interval)
      try require(poll(explicit: .milliseconds(2_500)) == .milliseconds(2_500))
      try require(poll(remaining: .milliseconds(700), explicit: .seconds(1)) == .milliseconds(700))
      try require(poll(explicit: interval, enabled: true) == interval)
      try require(poll(enabled: true) == .milliseconds(300))
      try require(poll(remaining: .milliseconds(300), enabled: true) == interval)
    }

    private static func checkOCRConditions() throws {
      let present: Object = [
        "kind": "ocr_present", "text": "Card", "sameRowAs": "Staging", "sameColumnAs": "Ready",
      ]
      let parsed = try ParsedWaitCondition(present)
      let query = try requireValue(parsed.branches.first).predicate.ocr
      try require(query?.text == "Card" && query?.mode == .exact)
      try require(query?.sameRowAs == "Staging" && query?.sameColumnAs == "Ready")
      for value: Any in ["true", "Text", 1] {
        try expectInvalidArg(
          { _ = try parsed.validateCaptureArgs(["ocr": value]) }, "Invalid ocr mode")
        try expectInvalidArg(
          { _ = try ActObservePlan(["ocrAfter": value]) }, "Invalid ocrAfter mode")
      }
      let prefix = try ParsedWaitCondition([
        "kind": "ocr_absent", "text": "Ca", "matchMode": "prefix",
      ])
      try require(requireValue(prefix.branches.first).predicate.ocr?.mode == .prefix)
      for field in ["snapshotId", "ref", "role", "title", "value", "within", "childRole", "ocr"] {
        var bad = present
        bad[field] = "unexpected"
        try expectInvalidArg({ _ = try ParsedWaitCondition(bad) }, "OCR with \(field)")
      }
      for field in ["text", "sameRowAs", "sameColumnAs"] {
        for value: Any in ["", 42] {
          var bad = present
          bad[field] = value
          try expectInvalidArg({ _ = try ParsedWaitCondition(bad) }, "Invalid OCR \(field)")
        }
      }
      for field in ["sameRowAs", "sameColumnAs"] {
        try expectInvalidArg(
          {
            _ = try ParsedWaitCondition(["kind": "element_present", field: "Ready"])
          }, "AX with \(field)")
        try expectInvalidArg(
          {
            _ = try ParsedWaitCondition([
              "kind": "anyOf", field: "Ready", "conditions": [present, present],
            ])
          }, "Outer anyOf with \(field)")
      }
      try expectInvalidArg(
        { _ = try ParsedWaitCondition(["kind": "ocr_absent"]) }, "OCR without text")
      try expectInvalidArg(
        {
          _ = try WaitPlan(["condition": present], store: SnapshotStore())
        }, "OCR without window target")
      for scope in [SurfaceScope.extras, .dock, .menus, .notifications] {
        let mixed: Object = [
          "kind": "anyOf", "conditions": [["kind": "element_present"], present],
        ]
        try expectInvalidArg(
          {
            _ = try WaitPlan(
              ["condition": mixed], store: SnapshotStore(), batchTarget: ["scope": scope.rawValue])
          }, "Mixed OCR wait on \(scope)")
      }
    }

    nonisolated private static func boardWindow(
      width: CGFloat = 400, birth: String = "fixture", document: String? = nil,
      presentationWidth: CGFloat? = nil
    ) -> NativeWindow {
      let cg = presentationWidth.map {
        CGEntry(
          id: 7, pid: Int32.max, frame: CGRect(x: 20, y: 30, width: $0, height: 300),
          layer: 0, zOrder: nil, onScreen: true, name: nil)
      }
      return NativeWindow(
        app: NativeApp(pid: Int32.max), birth: birth, el: AXUIElementCreateApplication(Int32.max),
        id: 7, cg: cg, role: kAXWindowRole, title: "Board", document: document,
        frame: CGRect(x: 20, y: 30, width: width, height: 300), minimized: false, focused: false,
        main: true, parentWindowId: nil, parentEl: nil)
    }

    private static func checkOCRWindowRecheck() async throws {
      let window = boardWindow()
      let parsed = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "ocr_absent", "text": "Saving"], ["kind": "window_absent"],
        ],
      ])
      let branches = parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      let missing = RPCError(.targetNotFound, "Window closed")
      let busy = RPCError(.actionFailed, "Window busy", axError: .cannotComplete)
      for (failure, duringRead, shouldRetry) in [
        (missing, false, true), (busy, false, true), (missing, true, true), (busy, true, true),
        (RPCError(.permissionDenied, "No access"), false, false),
        (RPCError(.actionFailed, "Permanent read failure"), false, false),
        (RPCError(.targetChanged, "Replaced"), false, false),
      ] {
        var target: Object = ["windowId": 7]
        var state = WindowWaitState()
        let resolutions = TestCounter()
        let reads = TestCounter()
        let firstProbeResolutions = duringRead ? 1 : 2
        let deadline = ContinuousClock.now + .seconds(2)
        func probe() async throws -> WaitProbe {
          try await windowWaitProbe(
            target: &target, branches: branches, state: &state, deadline: deadline,
            resolveWindow: { _, _, _ in
              let resolution = resolutions.increment()
              if resolution == 1 { return window }
              throw resolution == firstProbeResolutions ? failure : missing
            },
            readOCR: { _, _ in
              reads.increment()
              if duringRead { throw failure }
              return OCRPage(lines: [])
            }, pinnedWindow: { _ in nil })
        }
        do {
          let invalid = try await probe()
          try require(shouldRetry && !invalid.matched && !invalid.timedOut)
          try require(
            invalid.observation["ocrMatchCount"] == nil
              && resolutions.value == firstProbeResolutions)
          let closed = try await probe()
          try require(
            closed.matchedIndex == 1 && reads.value == 1
              && resolutions.value == firstProbeResolutions + 1)
        } catch let error as RPCError {
          if shouldRetry { throw error }
          try require(
            error.code == failure.code && resolutions.value == firstProbeResolutions
              && reads.value == 1)
        }
      }
    }

    private static func checkOCRWaits() async throws {
      let store = SnapshotStore()
      let window = boardWindow()
      let selected: Object = ["pid": window.pid, "windowTitle": "Board"]
      func line(_ text: String, _ x: CGFloat, _ y: CGFloat) -> OCRMatch {
        OCRMatch(text: text, confidence: 0.9, frame: CGRect(x: x, y: y, width: 50, height: 20))
      }
      let row = line("Staging", 10, 100)
      let column = line("Ready", 200, 10)
      let before = [row, column, line("Card", 100, 100), line("Card", 200, 200)]
      let card = line("Card", 200, 100)
      let after = before + [card]
      let present: Object = [
        "kind": "ocr_present", "text": "Card", "sameRowAs": "Staging", "sameColumnAs": "Ready",
      ]
      var absent = present
      absent["kind"] = "ocr_absent"
      let either: Object = ["kind": "anyOf", "conditions": [absent, present]]
      let args = selected.merging(["condition": either]) { _, new in new }
      for geometry: Object in [
        ["cropRect": ["x": 10, "y": 20, "width": 100, "height": 60]],
        ["cropRef": ["role": "AXButton"]], ["annotate": true],
      ] {
        do {
          _ = try await waitFor(
            args.merging(geometry) { _, new in new }, store, barrier: RPCQueue.Barrier(),
            readOCR: { _, _ in throw TestFailure("Wait captured before rejecting geometry") },
            resolveWindow: { _, _, _ in window })
          throw TestFailure("Wait accepted unsupported geometry")
        } catch let error as RPCError { try require(error.code == .invalidArgument) }
      }
      var captures = 0
      let result = try await waitFor(
        args, store, barrier: RPCQueue.Barrier(),
        readOCR: { w, _ in
          try require(sameWindow(w, window))
          captures += 1
          return OCRPage(lines: after)
        },
        resolveWindow: { params, _, matches in
          if params["windowId"] == nil {
            try require(matches?("Board") == true)
          } else {
            try require(matches == nil && params["windowId"] as? CGWindowID == window.id)
          }
          return window
        })
      try require(captures == 1 && result["matchedIndex"] as? Int == 1)
      try require((result["matchedCondition"] as? Object)?["kind"] as? String == "ocr_present")
      try require(result["screenshot"] == nil && result["axText"] == nil && store.clear() == 0)
      func checkEvidence(_ result: Object, count: Int) throws {
        guard let evidence = result["observation"] as? Object else { throw TestFailure() }
        try require(
          result["matched"] as? Bool == true && evidence["ocrMatchCount"] as? Int == count)
        try require(
          evidence["ocr"] == nil && evidence["screenshot"] == nil && evidence["snapshotId"] == nil)
        try require(
          evidence["elements"] == nil && evidence["axText"] == nil && evidence["element"] == nil)
        if count == 1 {
          guard let hit = evidence["ocrMatch"] as? Object else { throw TestFailure() }
          try require(CFEqual(hit as CFDictionary, card.json as CFDictionary))
        } else {
          try require(evidence["ocrMatch"] == nil)
        }
      }
      try checkEvidence(result, count: 1)

      // A frame invalidated during acquisition or after recognition cannot prove absence
      // or let the later title win. The next probe must resolve the window and read again.
      let animated = boardWindow(presentationWidth: 395)
      let stable = boardWindow(presentationWidth: 400)
      let fallback: Object = ["kind": "window_title", "text": "Board"]
      for failCapture in [true, false] {
        var reads = 0
        let resolutions = TestCounter()
        let recovered = try await waitFor(
          [
            "windowId": 7, "intervalMs": 50,
            "condition": [
              "kind": "anyOf", "conditions": [absent, present, fallback],
            ],
          ], store, barrier: RPCQueue.Barrier(),
          readOCR: { w, _ in
            reads += 1
            if reads == 1 {
              if failCapture { throw OCRFrameChanged() }
              return OCRPage(lines: before)
            }
            try require(reads == 2 && w.cg?.frame == stable.cg?.frame)
            return OCRPage(lines: after)
          },
          resolveWindow: { _, _, _ in
            resolutions.increment() == 1 ? animated : stable
          })
        try require(reads == 2 && recovered["matchedIndex"] as? Int == 1)
        try checkEvidence(recovered, count: 1)
      }

      let step = try WaitPlan(["condition": either], store: store, batchTarget: selected)
      var pin: NativeWindow?
      var details: Object = [:]
      for (index, lines) in [before, after].enumerated() {
        try await step.runStep(
          readOCR: { _, _ in
            captures += 1
            return OCRPage(lines: lines)
          },
          target: selected, pinned: &pin, requestDeadline: nil, details: &details,
          resolveWindow: { _, _, _ in window })
        try require(pin?.id == window.id && details["matchedIndex"] as? Int == index)
        try checkEvidence(details, count: index)
      }
      try require(captures == 3 && store.clear() == 0)

      let duplicate = try await waitFor(
        ["windowId": 7, "condition": ["kind": "ocr_present", "text": "Card"]],
        store, barrier: RPCQueue.Barrier(), readOCR: { _, _ in OCRPage(lines: after) },
        resolveWindow: { _, _, _ in window })
      try checkEvidence(duplicate, count: 3)

      // The visual winner has already released its pixels. Deliver every line
      // from that same probe, even when the matching branch established absence.
      for (index, lines) in [before, after].enumerated() {
        var reads = 0
        let text = try await waitFor(
          ["windowId": 7, "condition": either, "ocr": "text"],
          store, barrier: RPCQueue.Barrier(),
          readOCR: { _, options in
            let request = try CaptureRequest(options)
            try require(!request.image)
            reads += 1
            return OCRPage(lines: lines)
          }, resolveWindow: { _, _, _ in window })
        let evidence = try requireValue(text["observation"] as? Object)
        try require(reads == 1 && text["matchedIndex"] as? Int == index)
        try require(text["screenshot"] == nil && evidence["screenshot"] == nil)
        try require(evidence["ocrMatchCount"] as? Int == index)
        try require(
          CFEqual(
            requireValue(evidence["ocr"] as? [Object]) as CFArray, lines.map(\.json) as CFArray))
      }

      let bitmap = try requireValue(
        CGContext(
          data: nil, width: 400, height: 300, bitsPerComponent: 8, bytesPerRow: 0,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
      let raster = ScreenshotRaster(
        image: try requireValue(bitmap.makeImage()),
        logicalRect: CGRect(origin: .zero, size: try requireValue(window.frame).size))
      let visualOrClosed: Object = [
        "pid": window.pid,
        "condition": ["kind": "anyOf", "conditions": [present, ["kind": "window_absent"]]],
        "ocr": true, "saveImagePath": "error.png", "showsCursor": true,
      ]
      let closed = try await waitFor(
        visualOrClosed, store, barrier: RPCQueue.Barrier(),
        readOCR: { _, _ in throw TestFailure("Cannot capture an absent window") },
        resolveWindow: { _, _, _ in throw RPCError(.targetNotFound, "Closed") })
      try require(closed["matchedIndex"] as? Int == 1 && closed["screenshot"] == nil)
      try require((closed["matchedCondition"] as? Object)?["kind"] as? String == "window_absent")
      let full = try await waitFor(
        visualOrClosed, store, barrier: RPCQueue.Barrier(),
        readOCR: { _, options in
          try require(
            options["showsCursor"] as? Bool == true && options["screenshot"] as? Bool == true)
          return OCRPage(lines: after, raster: raster)
        },
        resolveWindow: { _, _, _ in window })
      try require(full["matchedIndex"] as? Int == 0)
      let observation = full["observation"] as? Object
      try require((full["screenshot"] as? Object)?["width"] as? Int == 400)
      try require((observation?["ocr"] as? [Object])?.count == after.count)
      try require(observation?["ocrMatch"] != nil && observation?["snapshotId"] == nil)
      try require(full["axText"] == nil && observation?["elements"] == nil && store.clear() == 0)

      let branches = step.snapshots.branches
      var target = selected
      var state = WindowWaitState()
      let unresolved = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in window }, readOCR: { _, _ in OCRPage(lines: [row, card]) })
      try require(!unresolved.matched && unresolved.observation["ocrMatchCount"] == nil)
      let now = ContinuousClock.now
      let next = nextWaitPoll(
        after: now, idleSince: now - .seconds(3), deadline: now + .seconds(10),
        interval: .milliseconds(150), explicitInterval: false, hasAXWatches: true,
        branches: branches)
      try require(
        next == now + .milliseconds(150), "Silent canvas changes must not inherit AX backoff")
      let missing = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: nil,
        resolveWindow: { _, _, _ in throw RPCError(.targetNotFound, "No window") },
        readOCR: { _, _ in throw TestFailure("No window to capture") })
      try require(!missing.matched, "A missing window does not establish OCR absence")
      for code in [ErrorCode.permissionDenied, .captureUnavailable, .ambiguousTarget] {
        do {
          _ = try await windowWaitProbe(
            target: &target, branches: branches, state: &state, deadline: nil,
            resolveWindow: { _, _, _ in window },
            readOCR: { _, _ in
              if code == .ambiguousTarget { return OCRPage(lines: before + [row]) }
              throw RPCError(code, "Cannot capture")
            })
          throw TestFailure("Failed recognition cannot prove absence")
        } catch let error as RPCError { try require(error.code == code) }
      }
      for replacement in [
        boardWindow(width: 450), boardWindow(birth: "reused"), boardWindow(document: "Other"),
      ] {
        let captured = OSAllocatedUnfairLock(initialState: false)
        do {
          _ = try await windowWaitProbe(
            target: &target, branches: branches, state: &state, deadline: nil,
            resolveWindow: { _, _, _ in captured.withLock { $0 } ? replacement : window },
            readOCR: { _, _ in
              captured.withLock { $0 = true }
              return OCRPage(lines: before)
            })
          throw TestFailure("Window changed while checking absence")
        } catch let error as RPCError {
          try require(captured.withLock { $0 } && error.code == .targetChanged)
        }
      }
      let snapshotId = store.retain(
        .window(
          WindowSnapshot(
            pid: window.pid, birthToken: window.birth, windowId: 7, windowDocument: nil,
            windowFrame: window.frame, windowElement: window.el, menuBar: nil, elements: [:],
            root: window.el, projection: try AXProjection([:]), records: [], truncated: false,
            truncatedReasons: [])))
      do {
        _ = try await waitFor(
          ["snapshotId": snapshotId, "condition": present], store, barrier: RPCQueue.Barrier(),
          readOCR: { _, _ in throw TestFailure("Cannot capture a replacement window") },
          resolveWindow: { params, _, _ in
            try require(params["windowId"] as? CGWindowID == 7)
            return boardWindow(birth: "replacement")
          })
        throw TestFailure("OCR must honor the standalone snapshot's process identity")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
    }

    private static func checkMixedOCRWaits() async throws {
      let window = boardWindow()
      let ax: Object = ["kind": "element_present", "role": "AXButton"]
      let visual: Object = ["kind": "ocr_present", "text": "Card"]
      let page = OCRPage(lines: [
        OCRMatch(text: "Card", confidence: 1, frame: CGRect(x: 0, y: 0, width: 30, height: 10))
      ])
      var target: Object = ["windowId": 7, "includeAx": false]
      var state = WindowWaitState()
      let counts = OSAllocatedUnfairLock(initialState: (reads: 0, scans: 0))
      var reads: Int { counts.withLock { $0.reads } }
      var scans: Int { counts.withLock { $0.scans } }
      let start = ContinuousClock.now
      let deadline = start + .seconds(10)
      let now = OSAllocatedUnfairLock(initialState: start)
      func probe(_ leaves: [Object], axHit: Int?, expireAt: String? = nil) async throws -> WaitProbe
      {
        let parsed = try ParsedWaitCondition(["kind": "anyOf", "conditions": leaves])
        counts.withLock { $0 = (0, 0) }
        now.withLock { $0 = start }
        return try await windowWaitProbe(
          target: &target,
          branches: parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) },
          state: &state, deadline: deadline, now: { now.withLock { $0 } },
          resolveWindow: { _, _, _ in window },
          readOCR: { _, _ in
            counts.withLock { $0.reads += 1 }
            if expireAt == "ocr" { now.withLock { $0 = deadline } }
            if expireAt == "drift" {
              now.withLock { $0 = deadline }
              throw OCRFrameChanged()
            }
            return page
          },
          scanTree: { entries, _, _, _ in
            counts.withLock { $0.scans += 1 }
            if expireAt == "ax" { now.withLock { $0 = deadline } }
            var hits = [Int: WaitMatch]()
            if let axHit {
              try require(entries.contains { $0.index == axHit })
              hits[axHit] = WaitMatch(
                fields: ["role": "AXButton"], element: waitElement(window.el, kAXButtonRole))
            }
            return MultiWaitResult(
              matches: hits, eliminated: [], truncated: false, truncatedReasons: [],
              visitedCount: 3,
              prefix: [window.el: AXBatch(window.el, [])])
          })
      }
      let axFirst = try await probe([ax, visual], axHit: 0)
      try require(axFirst.matchedIndex == 0 && scans == 1 && reads == 0)
      let visualFirst = try await probe([visual, ax], axHit: nil)
      try require(visualFirst.matchedIndex == 0 && scans == 0 && reads == 1)
      let miss: Object = ["kind": "ocr_absent", "text": "Card"]
      target["includeAx"] = true
      let axAfterOCR = try await probe([miss, ax], axHit: 1)
      try require(axAfterOCR.matchedIndex == 1 && axAfterOCR.waitPrefix?[window.el] != nil)
      let ocrAfterAX = try await probe([ax, visual], axHit: nil)
      guard case .window = ocrAfterAX.postMatch, ocrAfterAX.matchedIndex == 1,
        ocrAfterAX.waitPrefix == nil
      else {
        throw RPCError(
          .actionFailed, "A visual winner must not return AX attributes from before recognition")
      }
      target["includeAx"] = false
      let interleaved = try await probe([miss, ax, visual, ax], axHit: 3)
      try require(interleaved.matchedIndex == 2 && scans == 1 && reads == 1)
      try require(
        interleaved.observation["element"] == nil && interleaved.observation["ocrMatch"] != nil)
      target["screenshot"] = true
      let lateAX = try await probe([ax, miss, ax, visual], axHit: 2)
      try require(lateAX.matchedIndex == 2 && scans == 1 && reads == 1)
      try require(
        lateAX.observation["ocrMatchCount"] == nil && lateAX.observation["element"] != nil)
      guard case .window(_, let options, _, _) = lateAX.postMatch,
        options["screenshot"] as? Bool == true
      else {
        throw RPCError(
          .actionFailed, "An earlier OCR miss is not screenshot evidence of a later AX hit")
      }
      target.removeValue(forKey: "screenshot")
      let lateRead = try await probe([ax, visual, ax], axHit: 2, expireAt: "ocr")
      try require(lateRead.timedOut && !lateRead.matched && lateRead.matchedIndex == nil)
      let lateDrift = try await probe([miss, ax], axHit: 1, expireAt: "drift")
      try require(lateDrift.timedOut && !lateDrift.matched && reads == 1 && scans == 0)
      let lateTree = try await probe([ax, visual], axHit: nil, expireAt: "ax")
      try require(lateTree.timedOut && !lateTree.matched && reads == 0)

      // A stalled capture cannot keep an action batch waiting beyond its request budget.
      let plan = try WaitPlan(["condition": visual], store: SnapshotStore(), batchTarget: target)
      var pinned: NativeWindow?
      var details: Object = [:]
      do {
        try await plan.runStep(
          readOCR: { _, _ in
            try await Task.sleep(for: .seconds(2))
            throw TestFailure("The shorter batch deadline must cancel the read")
          }, target: target, pinned: &pinned, requestDeadline: .now() + .milliseconds(100),
          details: &details, resolveWindow: { _, _, _ in window })
        throw TestFailure("A timed-out visual wait must fail the batch")
      } catch let error as RPCError { try require(error.code == .verificationFailed) }
      try require(details["timedOut"] as? Bool == true && details["matched"] as? Bool == false)
      try require((details["observation"] as? Object)?["ocrMatchCount"] == nil)
    }

    private static func checkCaptureCancellation() async throws {
      let (started, signal) = AsyncStream<CaptureCompletion>.makeStream()
      let capture = Task {
        try await CaptureCompletion.capture { @Sendable completion in
          signal.yield(completion)
          signal.finish()
        }
      }
      defer { capture.cancel() }
      for await completion in started {
        try require(completion.pending)
        capture.cancel()
        do {
          _ = try await capture.value
          throw TestFailure("Cancelled capture returned an image")
        } catch is CancellationError {}
        try require(!completion.pending)
        completion.finish(.failure(RPCError(.captureUnavailable, "Late callback")))
      }
    }

    private static func checkScreenshotWindowPin() throws {
      let frame = CGRect(x: 20, y: 10, width: 800, height: 600)
      let resized = CGRect(x: 20, y: 10, width: 840, height: 600)
      let el = AXUIElementCreateApplication(Int32.max)
      let app = NativeApp(pid: getpid())
      func entry(_ bounds: CGRect, visible: Bool = true, owner: pid_t = getpid()) -> CGEntry {
        CGEntry(
          id: 7, pid: owner, frame: bounds, layer: 0, zOrder: nil, onScreen: visible, name: nil)
      }
      func pin(
        birth: String = "original", display: UInt32 = 1, scale: CGFloat = 2,
        bounds: CGRect? = nil, cg: CGEntry? = nil
      ) -> Screenshot.WindowPin? {
        let window = NativeWindow(
          app: app, birth: birth, el: el, id: 7, cg: cg ?? entry(frame), role: kAXWindowRole,
          title: nil, document: nil, frame: bounds ?? frame, minimized: false, focused: false,
          main: true, parentWindowId: nil, parentEl: nil, displayId: display, isOnDisplay: true)
        return try? Screenshot.WindowPin(CaptureWindow(window), displayScale: { _ in scale })
      }
      let original = try requireValue(pin())
      try require(requireValue(pin()).canReuse(original, fresh: false, inventoryFrame: frame))
      try require(!original.canReuse(nil, fresh: false, inventoryFrame: frame))
      try require(original.canReuse(nil, fresh: true, inventoryFrame: frame))
      try require(!original.canReuse(nil, fresh: true, inventoryFrame: nil))
      try require(!original.canReuse(nil, fresh: true, inventoryFrame: resized))
      for changed in [pin(birth: "new"), pin(display: 2), pin(scale: 1), pin(bounds: resized)] {
        try require(!requireValue(changed).canReuse(original, fresh: true, inventoryFrame: frame))
      }
      try require(pin(cg: entry(frame, visible: false)) == nil)
      try require(!original.window.matches(nil))
      try require(!original.window.matches(entry(frame, owner: Int32.max)))
      try require(!original.window.matches(entry(resized)))
      let axOnly = try CaptureWindow(
        NativeWindow(
          app: app, birth: "original", el: el, id: 7, cg: nil, role: kAXWindowRole,
          title: nil, document: nil, frame: frame, minimized: false, focused: false, main: true,
          parentWindowId: nil, parentEl: nil))
      try require(Screenshot.WindowPin(axOnly) == nil)
      try require(axOnly.matchesInventory(original.window, frame: frame))
      try require(!axOnly.matchesInventory(nil, frame: resized))
      try require(!axOnly.matchesInventory(nil, frame: nil))
      try require(Screenshot.WindowPin(original.window, displayScale: { _ in nil }) == nil)
      try require(original.window.matchesInventory(nil, frame: frame))
      try require(
        !original.window.matchesInventory(requireValue(pin(birth: "new")).window, frame: frame))
    }

    private static func checkImageOnlyWindow() throws {
      let frame = CGRect(x: 15, y: 30, width: 500, height: 350)
      let entry = CGEntry(
        id: 17, pid: getpid(), frame: frame, layer: 0, zOrder: nil, onScreen: true, name: "CG")
      let discovery = Discovery(displays: [ActiveDisplay(id: 4, bounds: frame)])
      let target: Object = ["pid": getpid(), "windowId": entry.id]
      for disabled in [false, true] {
        let capture = try discovery.captureWindow(target, entry: entry) { _ in
          if disabled { throw RPCError(.permissionDenied, "Unavailable", axError: .apiDisabled) }
          return []
        }
        try require(capture.window.element == nil && capture.window.matches(entry))
        try require(capture.window.frame == frame && capture.window.displayId == 4)
        try require(capture.json["axAccessible"] as? Bool == false)
        try require(capture.json["title"] as? String == "CG")
      }
      let ax = AXUIElementCreateApplication(Int32.max)
      let birth = try processBirthToken(pid: getpid())
      let accessible = try discovery.captureWindow(target, entry: entry) { app in
        [
          NativeWindow(
            app: app, birth: birth, el: ax, id: entry.id, cg: entry, role: kAXWindowRole,
            title: "AX", document: nil, frame: frame, minimized: false, focused: false, main: true,
            parentWindowId: nil, parentEl: nil, displayId: 4, isOnDisplay: true)
        ]
      }
      try require(accessible.json["title"] as? String == "AX" && accessible.window.element == ax)
      do {
        _ = try discovery.captureWindow(["pid": Int32.max], entry: entry) { _ in
          throw TestFailure("Checked AX before validating the window owner")
        }
        throw TestFailure("Captured a window belonging to another PID")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
      do {
        _ = try discovery.captureWindow(["app": "Nonexistent-Macuse-Fixture"], entry: entry) { _ in
          throw TestFailure("Checked AX before validating the app selector")
        }
        throw TestFailure("Captured a window belonging to another app")
      } catch let error as RPCError { try require(error.code == .targetNotFound) }
    }

    private static func checkShareableContentCancellation() async throws {
      let (registrations, signal) = AsyncStream<(Bool, CaptureCompletion)>.makeStream()
      var next = registrations.makeAsyncIterator()
      func subscribe() -> Task<ScreenshotRaster, Error> {
        Task {
          try await CaptureCompletion.capture { @Sendable completion in
            var started = false
            Screenshot.content(for: completion, enumerate: { _ in started = true }) { _, _, _ in
              expect(false, "Stalled enumeration unexpectedly completed")
            }
            signal.yield((started, completion))
          }
        }
      }
      // A shared read survives a single cancellation, but a stalled read with no
      // subscribers must not trap the next request.
      let first = subscribe()
      defer { first.cancel() }
      let started = await next.next()
      try require(started?.0 == true)
      let second = subscribe()
      defer { second.cancel() }
      let joined = await next.next()
      try require(joined?.0 == false)
      first.cancel()
      let third = subscribe()
      defer { third.cancel() }
      let stillJoined = await next.next()
      try require(stillJoined?.0 == false)
      second.cancel()
      third.cancel()
      let replacement = subscribe()
      defer { replacement.cancel() }
      let restarted = await next.next()
      try require(restarted?.0 == true)
      Screenshot.invalidateCache(afterAction: true)
      let newer = subscribe()
      defer { newer.cancel() }
      let detached = await next.next()
      try require(detached?.0 == true)
      restarted?.1.finish(.failure(RPCError(.captureUnavailable, "Old read failed")))
      do {
        _ = try await replacement.value
        throw TestFailure("Expected capture failure")
      } catch let error as RPCError { try require(error.code == .captureUnavailable) }
      let joinedNewer = subscribe()
      defer { joinedNewer.cancel() }
      let coalesced = await next.next()
      try require(coalesced?.0 == false)
      newer.cancel()
      joinedNewer.cancel()
      for task in [first, second, third, newer, joinedNewer] {
        do {
          _ = try await task.value
          throw TestFailure("Expected capture cancellation")
        } catch is CancellationError {}
      }
      signal.finish()
    }

    @MainActor static func checkWaitWinnerRefs() async throws {
      let pid = Int32.max
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: AXUIElementCreateApplication(pid - 1),
        id: 7, cg: nil, role: kAXWindowRole, title: nil, document: nil, frame: nil,
        minimized: false,
        focused: false, main: true, parentWindowId: nil, parentEl: nil)
      let store = SnapshotStore()
      let condition = try ParsedWaitCondition([
        "kind": "element_present", "role": kAXButtonRole, "title": "Run",
      ])
      let branches = condition.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      let preview = try AXProjection([:])
      let search = try AXProjection(["compact": false], defaultFilteredDepth: true)
      func check(depth: Int, count: Int, reason: TruncationReason?, includeAx: Bool = true)
        async throws
      {
        let button = AXUIElementCreateApplication(pid)
        let nodes = (1..<count).map { AXUIElementCreateApplication(pid - pid_t($0)) } + [button]
        var attrs = [AXUIElement: AXBatch]()
        for (index, node) in nodes.enumerated() {
          let children: [AXUIElement] =
            index >= depth
            ? []
            : index == depth - 1 ? Array(nodes[depth...]) : [nodes[index + 1]]
          let role =
            node == button ? kAXButtonRole : (index == 1 && depth > 1 ? "AXWebArea" : kAXGroupRole)
          var batch = AXBatch(node, [])
          batch.merge(
            AXBatch.identity + [kAXChildrenAttribute] + AXBatch.labels
              + [kAXValueAttribute, kAXFocusedAttribute],
            [
              role as CFString, NSNull(), children as CFArray,
              (node == button ? "Run" : "Group") as CFString, NSNull(), NSNull(), NSNull(),
              kCFBooleanTrue, NSNull(), kCFBooleanFalse,
            ])
          attrs[node] = batch
        }
        var target: Object = ["windowId": 7, "includeAx": includeAx]
        var state = WindowWaitState()
        var probe = try await windowWaitProbe(
          target: &target, branches: branches, state: &state, deadline: nil,
          resolveWindow: { _, _, _ in window },
          scanTree: { predicates, _, _, _ in
            var tree = Tree(
              projection: search, focused: nil, menu: false, renderLines: false,
              markWindow: nil, hostPid: window.pid, waitPredicates: predicates)
            tree.cachedPrefix = attrs
            tree.waitPrefix = [:]
            tree.walk(window.el, depth: 0, indent: 0, web: false)
            return tree.multiWaitResult()
          })
        try require(probe.matched)
        if !includeAx {
          try require(probe.postMatch == nil && probe.observation["snapshotId"] == nil)
          try require((probe.observation["element"] as? Object)?["ref"] == nil)
          return
        }
        guard case .window(_, _, _, let element) = probe.postMatch else {
          throw RPCError(.actionFailed, "Missing matched window")
        }
        var tree = Tree(
          projection: preview, focused: nil, menu: false, renderLines: false,
          markWindow: nil, hostPid: window.pid)
        tree.cachedPrefix = try requireValue(probe.waitPrefix)
        tree.walk(window.el, depth: 0, indent: 0, web: false)
        try require(tree.truncatedReasons == [reason].compactMap { $0 })
        let pending = windowObservation(
          window, wid: 7, tree: tree, menuRoot: nil, entry: nil, baseline: nil)
        try probe.attach(pending, element: element, store: store)
        let snapshot = try store.get(probe.observation.string("snapshotId")).requireWindow()
        let returned = try requireValue(probe.observation["element"] as? Object)
        try require(returned["title"] as? String == "Run")
        guard let ref = returned["ref"] as? String, let stored = snapshot.elements[ref],
          stored.el == button
        else {
          throw RPCError(
            .actionFailed, "Winner missing from snapshot at depth \(depth), count \(count)")
        }
        try stored.validateState(
          requireValue(attrs[button]), hostPid: snapshot.pid, access: .requireEnabled)
        try require(stored.inWebArea == (depth > 1))
        try require(snapshot.records.count == tree.records.count)
        try require(snapshot.elements.count == tree.records.count + (reason == nil ? 0 : 1))
        try require(tree.records.allSatisfy { snapshot.elements[$0.ref]?.el == $0.stored.el })
      }
      try await check(depth: preview.maxDepth, count: preview.maxDepth + 1, reason: nil)
      try await check(depth: preview.maxDepth + 1, count: preview.maxDepth + 2, reason: .maxDepth)
      try await check(depth: 1, count: preview.maxElements, reason: nil)
      try await check(depth: 1, count: preview.maxElements + 1, reason: .maxElements)
      try await check(depth: 1, count: 2, reason: nil, includeAx: false)
    }

    private static func checkScopedElements() throws {
      let root = AXUIElementCreateApplication(0)
      let production = AXUIElementCreateApplication(1)
      let staging = AXUIElementCreateApplication(2)
      let first = AXUIElementCreateApplication(3)
      let second = AXUIElementCreateApplication(4)
      let cell = AXUIElementCreateApplication(5)
      let label = AXUIElementCreateApplication(6)
      func node(
        _ el: AXUIElement, _ role: String, _ parent: AXUIElement?, _ children: [AXUIElement] = [],
        title: String = "", value: String = ""
      ) -> AXBatch {
        var attrs = AXBatch(el, [])
        attrs.merge(
          AXBatch.identity + [kAXChildrenAttribute, kAXParentAttribute],
          [
            role as CFString, NSNull(), children as CFArray, parent as CFTypeRef? ?? NSNull(),
          ])
        attrs.merge(
          AXBatch.labels + [kAXValueAttribute],
          [
            title as CFString, NSNull(), NSNull(), NSNull(), kCFBooleanTrue, value as CFString,
          ])
        return attrs
      }
      var nodes = [
        root: node(root, kAXWindowRole, nil, [production, staging]),
        production: node(production, kAXRowRole, root, [first], title: "Staging backup"),
        staging: node(staging, kAXRowRole, root, [second, cell]),
        first: node(first, kAXButtonRole, production, title: "Restart"),
        second: node(second, kAXButtonRole, staging, title: "Restart"),
        cell: node(cell, kAXCellRole, staging, [label]),
        label: node(label, kAXStaticTextRole, cell, value: "Staging"),
      ]
      let within = ["role": kAXRowRole, "text": "Staging"]
      let ref: Object = ["role": kAXButtonRole, "text": "Restart", "within": within]
      let selector = try requireValue(LiveActionRef(["type": "press", "ref": ref]))
      let projection = try AXProjection(["compact": false], defaultFilteredDepth: true)
      func scan(_ conditions: [Object] = []) throws -> Tree {
        let predicates = try conditions.enumerated().map { index, condition in
          IndexedWaitPredicate(
            index: index,
            predicate: try WaitPredicate(
              condition, kind: condition.string("kind")))
        }
        var tree = Tree(
          projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
          hostPid: getpid(), liveRef: conditions.isEmpty ? selector : nil,
          waitPredicates: predicates)
        tree.cachedPrefix = nodes
        tree.walk(root, depth: 0, indent: 0, web: false)
        return tree
      }
      let match = try selector.uniqueMatch(in: scan())
      try require(match?.el == second, "A later sibling cell identifies only its own row")
      func read(_ el: AXUIElement, _: [String]) -> AXBatch {
        guard let batch = nodes[el] else {
          TestFailure.record(TestFailure("Unexpected AX node"))
          return AXBatch(el, [])
        }
        return batch
      }
      var button = try requireValue(nodes[second])
      try selector.recheck(&button, root: root, readAttributes: read)
      nodes[label]?.merge([kAXValueAttribute], ["Production" as CFString])
      do {
        try selector.recheck(&button, root: root, readAttributes: read)
        throw TestFailure("A recycled cell with an unchanged button must not receive input")
      } catch let error as RPCError { try require(error.code == .targetNotFound) }
      nodes[label]?.merge([kAXValueAttribute], ["Staging" as CFString])
      nodes[second]?.merge([kAXParentAttribute], [production])
      let moved = try selector.uniqueMatch(in: scan())
      try require(moved == nil, "The first AXChildren path is not proof of current membership")
      nodes[second]?.merge([kAXParentAttribute], [staging])
      var present: Object = [
        "kind": "element_present", "role": kAXButtonRole, "text": "Res",
        "matchMode": "prefix", "within": within,
      ]
      var absent = present
      absent["kind"] = "element_absent"
      let fallback: Object = ["kind": "element_enabled", "role": kAXButtonRole]
      var ordered = try scan([absent, present, fallback])
      let result = ordered.multiWaitResult()
      try require(result.eliminated == [0] && result.matches[1]?.el == second)
      try require(result.winner(in: ordered.waitPredicates)?.index == 1)

      let owner = SurfaceOwner(
        pid: getpid(), birth: "fixture", bundleId: nil, appName: "Fixture", root: root)
      var elements = [String: SurfaceItem]()
      var records = [Object]()
      var births = [pid_t: String?]()
      for (ref, el) in [("e1", first), ("e2", second)] {
        let stored = StoredElement(
          el: el, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
          hostPid: getpid(), remoteBirths: &births)
        elements[ref] = SurfaceItem(owner: owner, stored: stored, subrole: nil)
        records.append([
          "ref": ref, "role": kAXButtonRole, "title": "Restart",
          "identifier": ref, "description": "", "value": "",
        ])
      }
      let surface = SurfaceObservation(
        snapshot: SurfaceSnapshot(scope: .notifications, elements: elements), records: records,
        text: "", truncation: TruncationTracker(), visitedCount: records.count)
      let scoped = surface.matchAny(ordered.waitPredicates, readAttributes: read)
      try require(scoped.eliminated == [0] && scoped.matches[1]?.el == second)

      present["within"] = ["role": kAXRowRole, "text": "Stag", "matchMode": "prefix"]
      var prefix = try scan([present])
      try require(prefix.multiWaitResult().matches[0]?.el == first)
      present["within"] = ["role": kAXRowRole, "text": "stag", "matchMode": "contains"]
      var wrongCase = try scan([present])
      try require(wrongCase.multiWaitResult().matches.isEmpty)

      nodes[label]?.merge([kAXSubroleAttribute], ["AXSecureTextField" as CFString])
      var redacted = try scan([absent])
      try require(redacted.multiWaitResult().winner(in: redacted.waitPredicates) != nil)
      nodes[label]?.merge([kAXSubroleAttribute], [NSNull()])
      nodes[label]?.merge([kAXValueAttribute], nil, status: .cannotComplete)
      var unreadable = try scan([absent])
      let incomplete = unreadable.multiWaitResult()
      try require(incomplete.truncated && incomplete.winner(in: unreadable.waitPredicates) == nil)
      nodes[label]?.merge([kAXValueAttribute], ["Staging" as CFString])
      nodes[second]?.merge([kAXTitleAttribute], nil, status: .cannotComplete)
      var busy = try scan([absent])
      try require(busy.multiWaitResult().winner(in: busy.waitPredicates) == nil)
      nodes[second]?.merge([kAXTitleAttribute], ["Restart" as CFString])
      nodes[staging]?.merge([kAXParentAttribute], nil, status: .cannotComplete)
      nodes[production]?.merge([kAXIdentifierAttribute], ["Staging" as CFString])
      let unsafe = try selector.uniqueMatch(in: scan())
      try require(unsafe == nil, "A failed scope read cannot establish uniqueness")
      nodes[staging]?.merge([kAXParentAttribute], [root])
      nodes[first]?.merge([kAXEnabledAttribute], [kCFBooleanFalse])
      do {
        _ = try selector.uniqueMatch(in: scan())
        throw TestFailure("Disabled duplicates count after scoping")
      } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

      for bad: Object in [
        ["role": kAXRowRole], ["text": "Staging"], ["role": "", "text": "Staging"],
        ["role": kAXRowRole, "text": ""],
        ["role": kAXRowRole, "text": "Staging", "matchMode": "regex"],
      ] {
        try expectInvalidArg(
          { _ = try WaitPredicate(["within": bad], kind: "element_present") }, "\(bad)")
      }
      try expectInvalidArg(
        { _ = try WaitPredicate(["within": within], kind: "window_present") }, "window within")
      try expectInvalidArg(
        {
          _ = try LiveActionRef(["type": "click", "ref": ref, "x": 1, "y": 2])
        }, "coordinates and scoped ref")
      try expectInvalidArg(
        {
          _ = try LiveActionRef(["type": "click", "ref": ["ocr": "Restart", "within": within]])
        }, "OCR and scoped ref")
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf", "within": within, "conditions": [present, absent],
          ])
        }, "within outside anyOf leaves")
    }

    private static func checkWindowTitleAndURLPredicates() throws {
      // window_title: contains (default), exact, prefix, case-sensitive, nil/empty candidate handling.
      let titleContains = try WaitPredicate(["text": "Dashboard"], kind: "window_title")
      try require(titleContains.matchMode == .contains)
      try require(titleContains.matchesWindowText("My Dashboard — App"))
      try require(!titleContains.matchesWindowText("My dashboard — App"))
      try require(!titleContains.matchesWindowText(""))
      try require(!titleContains.matchesWindowText(nil))

      let titleExact = try WaitPredicate(
        ["text": "Settings", "matchMode": "exact"], kind: "window_title")
      try require(titleExact.matchesWindowText("Settings"))
      try require(!titleExact.matchesWindowText("Settings — General"))
      try require(!titleExact.matchesWindowText("settings"))
      try require(!titleExact.matchesWindowText(nil))

      let titlePrefix = try WaitPredicate(
        ["text": "Inbox", "matchMode": "prefix"], kind: "window_title")
      try require(titlePrefix.matchesWindowText("Inbox (3)"))
      try require(!titlePrefix.matchesWindowText("My Inbox"))
      try require(!titlePrefix.matchesWindowText("inbox (3)"))
      try require(!titlePrefix.matchesWindowText(""))

      // window_url: contains (default), exact, prefix, case-sensitive, nil/empty candidate handling.
      let urlContains = try WaitPredicate(["text": "/oauth/callback"], kind: "window_url")
      try require(urlContains.matchMode == .contains)
      try require(urlContains.matchesWindowText("https://app.example.com/oauth/callback?code=1"))
      try require(!urlContains.matchesWindowText("https://app.example.com/OAUTH/callback"))
      try require(!urlContains.matchesWindowText(""))
      try require(!urlContains.matchesWindowText(nil))

      let urlExact = try WaitPredicate(
        ["text": "https://example.com/done", "matchMode": "exact"], kind: "window_url")
      try require(urlExact.matchesWindowText("https://example.com/done"))
      try require(!urlExact.matchesWindowText("https://example.com/done?next=1"))
      try require(!urlExact.matchesWindowText("HTTPS://example.com/done"))

      let urlPrefix = try WaitPredicate(
        ["text": "https://docs.example.com/", "matchMode": "prefix"], kind: "window_url")
      try require(urlPrefix.matchesWindowText("https://docs.example.com/guide"))
      try require(
        !urlPrefix.matchesWindowText("https://other.example.com/https://docs.example.com/"))
      try require(!urlPrefix.matchesWindowText(nil))

      // Validation: missing/empty text and invalid matchMode are rejected upfront.
      for kind in ["window_title", "window_url"] {
        try expectInvalidArg({ _ = try WaitPredicate([:], kind: kind) }, "\(kind) missing text")
        try expectInvalidArg(
          { _ = try WaitPredicate(["text": ""], kind: kind) }, "\(kind) empty text")
        try expectInvalidArg(
          { _ = try WaitPredicate(["text": "ok", "matchMode": "regex"], kind: kind) },
          "\(kind) invalid matchMode")
        try expectInvalidArg(
          { _ = try WaitPredicate(["matchMode": "exact"], kind: kind) },
          "\(kind) matchMode without text")
      }
      try expectInvalidArg(
        { _ = try WaitPredicate([:], kind: "title_contains") }, "title_contains missing text")
      try expectInvalidArg(
        { _ = try WaitPredicate([:], kind: "document_contains") }, "document_contains missing text")
    }

    static func checkInternationalURLs() throws {
      let scan = BrowserScan(maxDepth: 1)
      for (raw, expected) in [
        ("https://bücher.example/", "https://xn--bcher-kva.example/"),
        ("https://example.org/café?q=東京", "https://example.org/caf%C3%A9?q=%E6%9D%B1%E4%BA%AC"),
        (
          "https://bücher.example/é%2F?q=%20ñ#é",
          "https://xn--bcher-kva.example/%C3%A9%2F?q=%20%C3%B1#%C3%A9"
        ),
        ("file:///tmp/résumé.html", "file:///tmp/r%C3%A9sum%C3%A9.html"),
        ("custom:already%20encoded", "custom:already%20encoded"),
      ] {
        let action = try actionURL(["url": raw])
        try require(action.absoluteString == expected, "Unexpected action URL for \(raw)")
        let metadata = scan.resolveURL(document: raw)
        try require(
          metadata.url == expected && metadata.source == "AXDocument",
          "Unexpected AX URL for \(raw)")
      }
      for raw in [
        "/café", "https:///café", "https://bücher.example/a b", "https://example.org/é\u{a0}",
        "https://example.org/é\n", "https://example.org/é\u{80}", "https://example.org/é%xx",
        "https://example.org/é]", "https://example.org/bad%", "https://exa\u{200b}mple.org/",
        "https://bücher.example:bad/",
      ] {
        try expectInvalidArg(
          { _ = try actionURL(["url": raw]) }, "Invalid action URL \(raw.debugDescription)")
        try require(
          scan.resolveURL(document: raw).url == nil, "Invalid AX URL \(raw.debugDescription)")
      }
    }

    private static func checkBrowserActiveURL() throws {
      let dummyEl = AXUIElementCreateApplication(0)
      let birth = try processBirthToken(pid: getpid())
      func makeWindow(document: String?) -> NativeWindow {
        NativeWindow(
          app: NativeApp(pid: getpid()), birth: birth, el: dummyEl, id: 1, cg: nil,
          role: kAXWindowRole, title: "Browser", document: document, frame: nil,
          minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
      }

      // Absolute AXDocument resolves immediately without walking AX children.
      let httpsWin = makeWindow(document: "https://app.example.com/home?tab=1")
      let httpsRes = try browserActiveURL([:], httpsWin)
      try require(httpsRes.url == "https://app.example.com/home?tab=1")
      try require(httpsRes.source == "AXDocument")
      try require(!httpsRes.truncated && !httpsRes.timedOut)

      let fileWin = makeWindow(document: "file:///tmp/report.html")
      let fileRes = try browserActiveURL([:], fileWin)
      try require(fileRes.url == "file:///tmp/report.html")
      try require(fileRes.source == "AXDocument")

      // Relative / malformed AXDocument falls through to BrowserScan (which fails closed on unreadable AX).
      let relativeWin = makeWindow(document: "/local/path")
      let relativeRes = try browserActiveURL([:], relativeWin)
      try require(relativeRes.url == nil && relativeRes.source == nil && relativeRes.truncated)
      try require(relativeRes.truncatedReasons == [.axError])

      let hostlessWin = makeWindow(document: "https:///no-host")
      let hostlessRes = try browserActiveURL([:], hostlessWin)
      try require(hostlessRes.url == nil && hostlessRes.source == nil && hostlessRes.truncated)
      try require(hostlessRes.truncatedReasons == [.axError])

      // Expired deadline stops BrowserScan immediately with timedOut = true.
      let noDocWin = makeWindow(document: nil)
      let expiredRes = try browserActiveURL(
        [:], noDocWin, deadline: ContinuousClock.now - .milliseconds(1))
      try require(expiredRes.url == nil && expiredRes.truncated && expiredRes.timedOut)
      try require(expiredRes.truncatedReasons == [.timeout])

      // Depth-truncated BrowserScan reports max_depth (NOT max_elements).
      var depthScan = BrowserScan(maxDepth: 0, maxElements: 10)
      depthScan.walk(dummyEl, depth: 1)
      let depthRes = depthScan.resolveURL(document: nil)
      try require(depthRes.url == nil && depthRes.truncated && !depthRes.timedOut)
      try require(
        depthRes.truncatedReasons == [.maxDepth],
        "Expected max_depth for depth-truncated URL scan, got \(depthRes.truncatedReasons)")

      // Visit-limit-truncated BrowserScan reports visit_limit (NOT max_elements).
      var visitScan = BrowserScan(maxDepth: 5, maxElements: 1)
      try require(visitScan.admit(AXUIElementCreateApplication(10_001), depth: 0))
      try require(!visitScan.admit(AXUIElementCreateApplication(10_002), depth: 1))
      let visitRes = visitScan.resolveURL(document: nil)
      try require(visitRes.url == nil && visitRes.truncated && !visitRes.timedOut)
      try require(
        visitRes.truncatedReasons == [.visitLimit],
        "Expected visit_limit for visit-truncated URL scan, got \(visitRes.truncatedReasons)")
    }

    private static func checkAnyOfParsingAndValidation() throws {
      // Accept two or more leaves.
      let twoBranch = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "window_title", "text": "Done", "matchMode": "exact"],
          ["kind": "window_url", "text": "/complete", "matchMode": "contains"],
        ],
      ])
      try require(twoBranch.isAnyOf && twoBranch.branches.count == 2)
      try require(!twoBranch.allElementKinds)

      let leaves: [Object] = (0..<11).map { i in
        ["kind": "element_present", "role": "AXButton", "title": "Button \(i)"]
      }
      let many = try ParsedWaitCondition(["kind": "anyOf", "conditions": leaves])
      try require(many.isAnyOf && many.branches.count == leaves.count && many.allElementKinds)
      try many.validateSurfaceScope(.menus, target: ["scope": "menus", "pid": pid_t(42)])

      // Reject fewer than two conditions.
      try expectInvalidArg(
        { _ = try ParsedWaitCondition(["kind": "anyOf"]) }, "anyOf missing conditions")
      try expectInvalidArg(
        { _ = try ParsedWaitCondition(["kind": "anyOf", "conditions": [Object]()]) },
        "anyOf empty conditions")
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf",
            "conditions": [["kind": "window_present"]],
          ])
        },
        "anyOf single condition")

      // Reject nested anyOf.
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf",
            "conditions": [
              ["kind": "window_present"],
              [
                "kind": "anyOf",
                "conditions": [
                  ["kind": "element_present", "title": "A"],
                  ["kind": "element_present", "title": "B"],
                ],
              ],
            ],
          ])
        },
        "nested anyOf")

      // Reject leaf fields on outer anyOf and conditions on non-anyOf leaf.
      for field in ["text", "matchMode", "role", "title", "value", "ref", "snapshotId"] {
        try expectInvalidArg(
          {
            _ = try ParsedWaitCondition([
              "kind": "anyOf",
              field: "unexpected",
              "conditions": [
                ["kind": "window_present"],
                ["kind": "element_present", "title": "OK"],
              ],
            ])
          },
          "outer anyOf with \(field)")
      }
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "element_present",
            "conditions": [
              ["kind": "element_present", "title": "A"],
              ["kind": "element_present", "title": "B"],
            ],
          ])
        },
        "leaf condition with conditions array")

      // Reject invalid sub-conditions inside anyOf.
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf",
            "conditions": [
              ["kind": "window_present"],
              ["kind": "window_title", "text": ""],
            ],
          ])
        },
        "anyOf with empty window_title text")
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf",
            "conditions": [
              ["kind": "element_present", "title": "OK"],
              ["kind": "element_value", "title": "Status"],
            ],
          ])
        },
        "anyOf with element_value missing value")
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf",
            "conditions": [
              ["kind": "element_present", "title": "OK"],
              ["kind": "window_present", "matchMode": "exact"],
            ],
          ])
        },
        "anyOf with unsupported matchMode")

      // Reject surface scope + any window_* sub-condition.
      for windowSub in [
        ["kind": "window_present"] as Object,
        ["kind": "window_absent"] as Object,
        ["kind": "title_contains", "text": "Hi"] as Object,
        ["kind": "document_contains", "text": "file://"] as Object,
        ["kind": "window_title", "text": "Hi"] as Object,
        ["kind": "window_url", "text": "https://example.com"] as Object,
      ] {
        let mixed = try ParsedWaitCondition([
          "kind": "anyOf",
          "conditions": [
            ["kind": "element_present", "title": "Copy"],
            windowSub,
          ],
        ])
        try expectInvalidArg(
          { try mixed.validateSurfaceScope(.menus, target: ["scope": "menus"]) },
          "surface scope with \(windowSub["kind"] ?? "?") inside anyOf")
      }

      let mixed = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "title": "Error"],
          ["kind": "window_absent"],
        ],
      ])
      let absent: Object = ["kind": "window_absent"]
      let onlyAbsent = try ParsedWaitCondition([
        "kind": "anyOf", "conditions": [absent, ["kind": "window_absent", "role": "AXSheet"]],
      ])
      let standalone = try ParsedWaitCondition(absent)
      for capture: Object in [
        ["screenshot": true], ["ocr": true], ["ocr": "text"], ["saveImagePath": "out.png"],
      ] {
        _ = try mixed.validateCaptureArgs(capture)
        for condition in [standalone, onlyAbsent] {
          try expectInvalidArg(
            { _ = try condition.validateCaptureArgs(capture) }, "No branch can supply a window")
        }
      }
      _ = try onlyAbsent.validateCaptureArgs(["screenshot": false, "ocr": false])
    }

  }
#endif
