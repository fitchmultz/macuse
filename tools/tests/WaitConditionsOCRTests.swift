import AppKit
import os

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
    static func checkOCRConditions() throws {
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

    static func checkOCRWindowRecheck() async throws {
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

    static func checkOCRWaits() async throws {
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

    static func checkMixedOCRWaits() async throws {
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
  }
#endif
