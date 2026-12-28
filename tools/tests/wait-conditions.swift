import AppKit
import os

struct TestCounter: Sendable {
  private let count = OSAllocatedUnfairLock(initialState: 0)

  var value: Int { count.withLock { $0 } }

  @discardableResult func increment() -> Int {
    count.withLock {
      $0 += 1
      return $0
    }
  }
}

struct TestFailure: Error, CustomStringConvertible {
  let description: String

  init(_ message: String = "Assertion failed", file: StaticString = #fileID, line: UInt = #line) {
    description = "\(file):\(line): \(message)"
  }

  // Nonthrowing system callbacks cannot propagate a test failure directly.
  private static let pending = OSAllocatedUnfairLock(initialState: TestFailure?.none)

  static func record(_ failure: TestFailure) {
    pending.withLock { if $0 == nil { $0 = failure } }
  }

  static func checkCallbacks() throws {
    if let failure = pending.withLock({ $0 }) { throw failure }
  }
}

func expect(
  _ condition: Bool, _ message: String = "Assertion failed",
  file: StaticString = #fileID, line: UInt = #line
) {
  if !condition { TestFailure.record(TestFailure(message, file: file, line: line)) }
}

func require(
  _ condition: Bool, _ message: String = "Assertion failed",
  file: StaticString = #fileID, line: UInt = #line
) throws {
  try TestFailure.checkCallbacks()
  guard condition else { throw TestFailure(message, file: file, line: line) }
}

func requireValue<T>(_ value: T?, file: StaticString = #fileID, line: UInt = #line) throws -> T {
  guard let value else { throw TestFailure("Expected \(T.self)", file: file, line: line) }
  return value
}

@MainActor func observe(
  _ p: Object, _ store: SnapshotStore, pinned: NativeWindow? = nil
) async throws -> PendingObservation {
  PendingObservation(fields: [:], snapshot: nil)
}

@MainActor enum WaitConditionsTest {
  private static func waitElement(_ el: AXUIElement, _ role: String) -> WaitElement {
    var births = [pid_t: String?]()
    return .window(StoredElement(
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
    print("Passed window_title, window_url, anyOf validation, and single-pass multi-predicate waits")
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
        explicitInterval: explicit != nil, hasAXWatches: watched, branches: enabled ? branches : normal)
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
      try expectInvalidArg({ _ = try parsed.validateCaptureArgs(["ocr": value]) }, "Invalid ocr mode")
      try expectInvalidArg({ _ = try ActObservePlan(["ocrAfter": value]) }, "Invalid ocrAfter mode")
    }
    let prefix = try ParsedWaitCondition(["kind": "ocr_absent", "text": "Ca", "matchMode": "prefix"])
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
      try expectInvalidArg({
        _ = try ParsedWaitCondition(["kind": "element_present", field: "Ready"])
      }, "AX with \(field)")
      try expectInvalidArg({
        _ = try ParsedWaitCondition(["kind": "anyOf", field: "Ready", "conditions": [present, present]])
      }, "Outer anyOf with \(field)")
    }
    try expectInvalidArg({ _ = try ParsedWaitCondition(["kind": "ocr_absent"]) }, "OCR without text")
    try expectInvalidArg({
      _ = try WaitPlan(["condition": present], store: SnapshotStore())
    }, "OCR without window target")
    for scope in [SurfaceScope.extras, .dock, .menus, .notifications] {
      let mixed: Object = ["kind": "anyOf", "conditions": [["kind": "element_present"], present]]
      try expectInvalidArg({
        _ = try WaitPlan(["condition": mixed], store: SnapshotStore(), batchTarget: ["scope": scope.rawValue])
      }, "Mixed OCR wait on \(scope)")
    }
  }

  nonisolated private static func boardWindow(
    width: CGFloat = 400, birth: String = "fixture", document: String? = nil,
    presentationWidth: CGFloat? = nil
  ) -> NativeWindow {
    let cg = presentationWidth.map {
      CGEntry(id: 7, pid: Int32.max, frame: CGRect(x: 20, y: 30, width: $0, height: 300),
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
    let parsed = try ParsedWaitCondition(["kind": "anyOf", "conditions": [
      ["kind": "ocr_absent", "text": "Saving"], ["kind": "window_absent"],
    ]])
    let branches = parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
    let missing = RPCError(.targetNotFound, "Window closed")
    let busy = RPCError(.actionFailed, "Window busy", axError: .cannotComplete)
    for (failure, duringRead, shouldRetry) in [
      (missing, false, true), (busy, false, true), (missing, true, true), (busy, true, true),
      (RPCError(.permissionDenied, "No access"), false, false),
      (RPCError(.actionFailed, "Permanent read failure"), false, false),
      (RPCError(.targetChanged, "Replaced"), false, false),
    ] {
      var target: Object = ["windowId": 7], state = WindowWaitState()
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
          }, readOCR: { _, _ in
            reads.increment()
            if duringRead { throw failure }
            return OCRPage(lines: [])
          }, pinnedWindow: { _ in nil })
      }
      do {
        let invalid = try await probe()
        try require(shouldRetry && !invalid.matched && !invalid.timedOut)
        try require(invalid.observation["ocrMatchCount"] == nil && resolutions.value == firstProbeResolutions)
        let closed = try await probe()
        try require(closed.matchedIndex == 1 && reads.value == 1 && resolutions.value == firstProbeResolutions + 1)
      } catch let error as RPCError {
        if shouldRetry { throw error }
        try require(error.code == failure.code && resolutions.value == firstProbeResolutions && reads.value == 1)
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
    let row = line("Staging", 10, 100), column = line("Ready", 200, 10)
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
      }, resolveWindow: { params, _, matches in
        if params["windowId"] == nil { try require(matches?("Board") == true) }
        else { try require(matches == nil && params["windowId"] as? CGWindowID == window.id) }
        return window
      })
    try require(captures == 1 && result["matchedIndex"] as? Int == 1)
    try require((result["matchedCondition"] as? Object)?["kind"] as? String == "ocr_present")
    try require(result["screenshot"] == nil && result["axText"] == nil && store.clear() == 0)
    func checkEvidence(_ result: Object, count: Int) throws {
      guard let evidence = result["observation"] as? Object else { throw TestFailure() }
      try require(result["matched"] as? Bool == true && evidence["ocrMatchCount"] as? Int == count)
      try require(evidence["ocr"] == nil && evidence["screenshot"] == nil && evidence["snapshotId"] == nil)
      try require(evidence["elements"] == nil && evidence["axText"] == nil && evidence["element"] == nil)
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
    let animated = boardWindow(presentationWidth: 395), stable = boardWindow(presentationWidth: 400)
    let fallback: Object = ["kind": "window_title", "text": "Board"]
    for failCapture in [true, false] {
      var reads = 0
      let resolutions = TestCounter()
      let recovered = try await waitFor(
        ["windowId": 7, "intervalMs": 50, "condition": [
          "kind": "anyOf", "conditions": [absent, present, fallback],
        ]], store, barrier: RPCQueue.Barrier(),
        readOCR: { w, _ in
          reads += 1
          if reads == 1 {
            if failCapture { throw OCRFrameChanged() }
            return OCRPage(lines: before)
          }
          try require(reads == 2 && w.cg?.frame == stable.cg?.frame)
          return OCRPage(lines: after)
        }, resolveWindow: { _, _, _ in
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
        readOCR: { _, _ in captures += 1; return OCRPage(lines: lines) },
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
        store, barrier: RPCQueue.Barrier(), readOCR: { _, options in
          let request = try CaptureRequest(options)
          try require(!request.image)
          reads += 1
          return OCRPage(lines: lines)
        }, resolveWindow: { _, _, _ in window })
      let evidence = try requireValue(text["observation"] as? Object)
      try require(reads == 1 && text["matchedIndex"] as? Int == index)
      try require(text["screenshot"] == nil && evidence["screenshot"] == nil)
      try require(evidence["ocrMatchCount"] as? Int == index)
      try require(CFEqual(requireValue(evidence["ocr"] as? [Object]) as CFArray, lines.map(\.json) as CFArray))
    }

    let bitmap = try requireValue(CGContext(
      data: nil, width: 400, height: 300, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let raster = ScreenshotRaster(
      image: try requireValue(bitmap.makeImage()), logicalRect: CGRect(origin: .zero, size: try requireValue(window.frame).size))
    let visualOrClosed: Object = [
      "pid": window.pid, "condition": ["kind": "anyOf", "conditions": [present, ["kind": "window_absent"]]],
      "ocr": true, "saveImagePath": "error.png", "showsCursor": true,
    ]
    let closed = try await waitFor(
      visualOrClosed, store, barrier: RPCQueue.Barrier(),
      readOCR: { _, _ in throw TestFailure("Cannot capture an absent window") },
      resolveWindow: { _, _, _ in throw RPCError(.targetNotFound, "Closed") })
    try require(closed["matchedIndex"] as? Int == 1 && closed["screenshot"] == nil)
    try require((closed["matchedCondition"] as? Object)?["kind"] as? String == "window_absent")
    let full = try await waitFor(
      visualOrClosed, store, barrier: RPCQueue.Barrier(), readOCR: { _, options in
        try require(options["showsCursor"] as? Bool == true && options["screenshot"] as? Bool == true)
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
    var target = selected, state = WindowWaitState()
    let unresolved = try await windowWaitProbe(
      target: &target, branches: branches, state: &state, deadline: nil,
      resolveWindow: { _, _, _ in window }, readOCR: { _, _ in OCRPage(lines: [row, card]) })
    try require(!unresolved.matched && unresolved.observation["ocrMatchCount"] == nil)
    let now = ContinuousClock.now
    let next = nextWaitPoll(
      after: now, idleSince: now - .seconds(3), deadline: now + .seconds(10),
      interval: .milliseconds(150), explicitInterval: false, hasAXWatches: true, branches: branches)
    try require(next == now + .milliseconds(150), "Silent canvas changes must not inherit AX backoff")
    let missing = try await windowWaitProbe(
      target: &target, branches: branches, state: &state, deadline: nil,
      resolveWindow: { _, _, _ in throw RPCError(.targetNotFound, "No window") },
      readOCR: { _, _ in throw TestFailure("No window to capture") })
    try require(!missing.matched, "A missing window does not establish OCR absence")
    for code in [ErrorCode.permissionDenied, .captureUnavailable, .ambiguousTarget] {
      do {
        _ = try await windowWaitProbe(
          target: &target, branches: branches, state: &state, deadline: nil,
          resolveWindow: { _, _, _ in window }, readOCR: { _, _ in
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
          readOCR: { _, _ in captured.withLock { $0 = true }; return OCRPage(lines: before) })
        throw TestFailure("Window changed while checking absence")
      } catch let error as RPCError { try require(captured.withLock { $0 } && error.code == .targetChanged) }
    }
    let snapshotId = store.retain(.window(WindowSnapshot(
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
    let start = ContinuousClock.now, deadline = start + .seconds(10)
    let now = OSAllocatedUnfairLock(initialState: start)
    func probe(_ leaves: [Object], axHit: Int?, expireAt: String? = nil) async throws -> WaitProbe {
      let parsed = try ParsedWaitCondition(["kind": "anyOf", "conditions": leaves])
      counts.withLock { $0 = (0, 0) }
      now.withLock { $0 = start }
      return try await windowWaitProbe(
        target: &target, branches: parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) },
        state: &state, deadline: deadline, now: { now.withLock { $0 } },
        resolveWindow: { _, _, _ in window }, readOCR: { _, _ in
          counts.withLock { $0.reads += 1 }
          if expireAt == "ocr" { now.withLock { $0 = deadline } }
          if expireAt == "drift" { now.withLock { $0 = deadline }; throw OCRFrameChanged() }
          return page
        }, scanTree: { entries, _, _, _ in
          counts.withLock { $0.scans += 1 }
          if expireAt == "ax" { now.withLock { $0 = deadline } }
          var hits = [Int: WaitMatch]()
          if let axHit {
            try require(entries.contains { $0.index == axHit })
            hits[axHit] = WaitMatch(
              fields: ["role": "AXButton"], element: waitElement(window.el, kAXButtonRole))
          }
          return MultiWaitResult(
            matches: hits, eliminated: [], truncated: false, truncatedReasons: [], visitedCount: 3,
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
    guard case .window = ocrAfterAX.postMatch, ocrAfterAX.matchedIndex == 1, ocrAfterAX.waitPrefix == nil else {
      throw RPCError(.actionFailed, "A visual winner must not return AX attributes from before recognition")
    }
    target["includeAx"] = false
    let interleaved = try await probe([miss, ax, visual, ax], axHit: 3)
    try require(interleaved.matchedIndex == 2 && scans == 1 && reads == 1)
    try require(interleaved.observation["element"] == nil && interleaved.observation["ocrMatch"] != nil)
    target["screenshot"] = true
    let lateAX = try await probe([ax, miss, ax, visual], axHit: 2)
    try require(lateAX.matchedIndex == 2 && scans == 1 && reads == 1)
    try require(lateAX.observation["ocrMatchCount"] == nil && lateAX.observation["element"] != nil)
    guard case .window(_, let options, _, _) = lateAX.postMatch, options["screenshot"] as? Bool == true else {
      throw RPCError(.actionFailed, "An earlier OCR miss is not screenshot evidence of a later AX hit")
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
    var pinned: NativeWindow?, details: Object = [:]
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
      CGEntry(id: 7, pid: owner, frame: bounds, layer: 0, zOrder: nil, onScreen: visible, name: nil)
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
    let axOnly = try CaptureWindow(NativeWindow(
      app: app, birth: "original", el: el, id: 7, cg: nil, role: kAXWindowRole,
      title: nil, document: nil, frame: frame, minimized: false, focused: false, main: true,
      parentWindowId: nil, parentEl: nil))
    try require(Screenshot.WindowPin(axOnly) == nil)
    try require(axOnly.matchesInventory(original.window, frame: frame))
    try require(!axOnly.matchesInventory(nil, frame: resized))
    try require(!axOnly.matchesInventory(nil, frame: nil))
    try require(Screenshot.WindowPin(original.window, displayScale: { _ in nil }) == nil)
    try require(original.window.matchesInventory(nil, frame: frame))
    try require(!original.window.matchesInventory(requireValue(pin(birth: "new")).window, frame: frame))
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
      [NativeWindow(
        app: app, birth: birth, el: ax, id: entry.id, cg: entry, role: kAXWindowRole,
        title: "AX", document: nil, frame: frame, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil, displayId: 4, isOnDisplay: true)]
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

  private static func expectInvalidArg(_ block: () throws -> Void, _ label: String) throws {
    do {
      try block()
      throw TestFailure("Expected invalid_argument for \(label)")
    } catch let error as RPCError {
      try require(
        error.code == .invalidArgument,
        "Expected invalid_argument for \(label), got \(error.code.rawValue)")
    } catch {
      throw TestFailure("Expected RPCError for \(label), got \(error)")
    }
  }

  @MainActor static func checkWaitWinnerRefs() async throws {
    let pid = Int32.max
    let window = NativeWindow(
      app: NativeApp(pid: pid), birth: "fixture", el: AXUIElementCreateApplication(pid - 1),
      id: 7, cg: nil, role: kAXWindowRole, title: nil, document: nil, frame: nil, minimized: false,
      focused: false, main: true, parentWindowId: nil, parentEl: nil)
    let store = SnapshotStore()
    let condition = try ParsedWaitCondition([
      "kind": "element_present", "role": kAXButtonRole, "title": "Run",
    ])
    let branches = condition.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
    let preview = try AXProjection([:])
    let search = try AXProjection(["compact": false], defaultFilteredDepth: true)
    func check(depth: Int, count: Int, reason: TruncationReason?, includeAx: Bool = true) async throws {
      let button = AXUIElementCreateApplication(pid)
      let nodes = (1..<count).map { AXUIElementCreateApplication(pid - pid_t($0)) } + [button]
      var attrs = [AXUIElement: AXBatch]()
      for (index, node) in nodes.enumerated() {
        let children: [AXUIElement] = index >= depth ? []
          : index == depth - 1 ? Array(nodes[depth...]) : [nodes[index + 1]]
        let role = node == button ? kAXButtonRole : (index == 1 && depth > 1 ? "AXWebArea" : kAXGroupRole)
        var batch = AXBatch(node, [])
        batch.merge(AXBatch.identity + [kAXChildrenAttribute] + AXBatch.labels
          + [kAXValueAttribute, kAXFocusedAttribute], [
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
        resolveWindow: { _, _, _ in window }, scanTree: { predicates, _, _, _ in
          var tree = Tree(projection: search, focused: nil, menu: false, renderLines: false,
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
      var tree = Tree(projection: preview, focused: nil, menu: false, renderLines: false,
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
      guard let ref = returned["ref"] as? String, let stored = snapshot.elements[ref], stored.el == button else {
        throw RPCError(.actionFailed, "Winner missing from snapshot at depth \(depth), count \(count)")
      }
      try stored.validateState(requireValue(attrs[button]), hostPid: snapshot.pid, access: .requireEnabled)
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
    let production = AXUIElementCreateApplication(1), staging = AXUIElementCreateApplication(2)
    let first = AXUIElementCreateApplication(3), second = AXUIElementCreateApplication(4)
    let cell = AXUIElementCreateApplication(5), label = AXUIElementCreateApplication(6)
    func node(
      _ el: AXUIElement, _ role: String, _ parent: AXUIElement?, _ children: [AXUIElement] = [],
      title: String = "", value: String = ""
    ) -> AXBatch {
      var attrs = AXBatch(el, [])
      attrs.merge(AXBatch.identity + [kAXChildrenAttribute, kAXParentAttribute], [
        role as CFString, NSNull(), children as CFArray, parent as CFTypeRef? ?? NSNull(),
      ])
      attrs.merge(AXBatch.labels + [kAXValueAttribute], [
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
        IndexedWaitPredicate(index: index, predicate: try WaitPredicate(
          condition, kind: condition.string("kind")))
      }
      var tree = Tree(
        projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
        hostPid: getpid(), liveRef: conditions.isEmpty ? selector : nil, waitPredicates: predicates)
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
    var present: Object = ["kind": "element_present", "role": kAXButtonRole, "text": "Res",
      "matchMode": "prefix", "within": within]
    var absent = present
    absent["kind"] = "element_absent"
    let fallback: Object = ["kind": "element_enabled", "role": kAXButtonRole]
    var ordered = try scan([absent, present, fallback])
    let result = ordered.multiWaitResult()
    try require(result.eliminated == [0] && result.matches[1]?.el == second)
    try require(result.winner(in: ordered.waitPredicates)?.index == 1)

    let owner = SurfaceOwner(pid: getpid(), birth: "fixture", bundleId: nil, appName: "Fixture", root: root)
    var elements = [String: SurfaceItem](), records = [Object](), births = [pid_t: String?]()
    for (ref, el) in [("e1", first), ("e2", second)] {
      let stored = StoredElement(
        el: el, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
        hostPid: getpid(), remoteBirths: &births)
      elements[ref] = SurfaceItem(owner: owner, stored: stored, subrole: nil)
      records.append(["ref": ref, "role": kAXButtonRole, "title": "Restart",
        "identifier": ref, "description": "", "value": ""])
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
      ["role": kAXRowRole, "text": ""], ["role": kAXRowRole, "text": "Staging", "matchMode": "regex"],
    ] {
      try expectInvalidArg({ _ = try WaitPredicate(["within": bad], kind: "element_present") }, "\(bad)")
    }
    try expectInvalidArg({ _ = try WaitPredicate(["within": within], kind: "window_present") }, "window within")
    try expectInvalidArg({
      _ = try LiveActionRef(["type": "click", "ref": ref, "x": 1, "y": 2])
    }, "coordinates and scoped ref")
    try expectInvalidArg({
      _ = try LiveActionRef(["type": "click", "ref": ["ocr": "Restart", "within": within]])
    }, "OCR and scoped ref")
    try expectInvalidArg({
      _ = try ParsedWaitCondition(["kind": "anyOf", "within": within, "conditions": [present, absent]])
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
    try require(!urlPrefix.matchesWindowText("https://other.example.com/https://docs.example.com/"))
    try require(!urlPrefix.matchesWindowText(nil))

    // Validation: missing/empty text and invalid matchMode are rejected upfront.
    for kind in ["window_title", "window_url"] {
      try expectInvalidArg({ _ = try WaitPredicate([:], kind: kind) }, "\(kind) missing text")
      try expectInvalidArg({ _ = try WaitPredicate(["text": ""], kind: kind) }, "\(kind) empty text")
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
      ("https://bücher.example/é%2F?q=%20ñ#é", "https://xn--bcher-kva.example/%C3%A9%2F?q=%20%C3%B1#%C3%A9"),
      ("file:///tmp/résumé.html", "file:///tmp/r%C3%A9sum%C3%A9.html"),
      ("custom:already%20encoded", "custom:already%20encoded"),
    ] {
      let action = try actionURL(["url": raw])
      try require(action.absoluteString == expected, "Unexpected action URL for \(raw)")
      let metadata = scan.resolveURL(document: raw)
      try require(metadata.url == expected && metadata.source == "AXDocument", "Unexpected AX URL for \(raw)")
    }
    for raw in [
      "/café", "https:///café", "https://bücher.example/a b", "https://example.org/é\u{a0}",
      "https://example.org/é\n", "https://example.org/é\u{80}", "https://example.org/é%xx",
      "https://example.org/é]", "https://example.org/bad%", "https://exa\u{200b}mple.org/",
      "https://bücher.example:bad/",
    ] {
      try expectInvalidArg({ _ = try actionURL(["url": raw]) }, "Invalid action URL \(raw.debugDescription)")
      try require(scan.resolveURL(document: raw).url == nil, "Invalid AX URL \(raw.debugDescription)")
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
    for capture: Object in [["screenshot": true], ["ocr": true], ["ocr": "text"], ["saveImagePath": "out.png"]] {
      _ = try mixed.validateCaptureArgs(capture)
      for condition in [standalone, onlyAbsent] {
        try expectInvalidArg({ _ = try condition.validateCaptureArgs(capture) }, "No branch can supply a window")
      }
    }
    _ = try onlyAbsent.validateCaptureArgs(["screenshot": false, "ocr": false])
  }

  private static func checkUIChanged() async throws {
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
      { _ = try resolveWaitSnapshots([:], parsed: byRef, store: store) }, "ref without snapshotId")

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
    try require(matchOnly.observation["snapshotId"] == nil && matchOnly.observation["diff"] == nil)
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
    let pinned = try resolveWaitSnapshots(["snapshotId": initialId], parsed: composite, store: store)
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
    try require(rec3.matched, "Role-filtered ui_changed must match new AXStaticText after clean baseline recovery")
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
    func snapshot(_ records: [ObservedElement], reasons: [TruncationReason] = []) -> WindowSnapshot {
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
    let role = try requireValue(resolveWaitSnapshots([:], parsed: filtered, store: store).branches.first)
    try require(role.baseline?.id == id)
    let ref = try requireValue(resolveWaitSnapshots(["snapshotId": id], parsed: byRef, store: store).branches.first)
    let any = try requireValue(unpinned.branches.first)
    func candidate(
      _ records: [ObservedElement], reasons: [TruncationReason] = [], from prior: WindowSnapshot? = nil
    ) -> PendingObservation {
      let current = snapshot(records, reasons: reasons)
      return PendingObservation(
        fields: ["window": before.json, "diff": current.diff(from: prior ?? baseline, id: id).data],
        snapshot: .window(current))
    }
    let unchanged = candidate([button])
    try require(!any.matchesChange(unchanged, from: baseline))
    let added = candidate([button, label])
    try require(any.matchesChange(added, from: baseline) && role.matchesChange(added, from: baseline))
    try require(!ref.matchesChange(added, from: baseline))
    let changed = candidate([item(10_001, "e3", "AXButton", "Stop")])
    try require(any.matchesChange(changed, from: baseline) && ref.matchesChange(changed, from: baseline))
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
          button, role: kAXButtonRole, inWeb: false, childCount: 0, indent: 0, selectableRows: false)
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
      let branch = try requireValue(resolveWaitSnapshots(
        ["snapshotId": focusId], parsed: condition, store: store).branches.first)
      try require(branch.matchesChange(moved, from: focused), "Missed focus change for \(buttonRef)")
      try require(!branch.matchesChange(renumbered, from: focused))
    }

    try require(ref.matchesChange(candidate([]), from: baseline))
    for reason in [TruncationReason.timeout, .axError, .webContentNotReady] {
      let partial = snapshot([button], reasons: [reason])
      let complete = candidate([button, label], from: partial)
      try require(!any.matchesChange(complete, from: partial))
      try require(ref.matchesChange(candidate([], from: partial), from: partial))
      try require(!any.matchesChange(candidate([], reasons: [reason]), from: baseline))
      try require(!any.matchesChange(candidate([button, label], reasons: [reason]), from: baseline))
      let edited = candidate([item(10_001, "e3", "AXButton", "Stop")], reasons: [reason], from: partial)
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
      try require(!any.matchesChange(candidate([button], reasons: [limit], from: limited), from: limited))
      for failure in [TruncationReason.timeout, .axError, .webContentNotReady] {
        let failed = candidate([label], reasons: [limit, failure], from: limited)
        try require(!any.matchesChange(failed, from: limited))
      }
      var stepState = WindowWaitState(isStep: true, initialSnapshot: limited)
      let probe = try await windowWaitProbe(
        target: &target, branches: unpinned.branches, state: &stepState, deadline: nil,
        resolveWindow: { _, _, _ in before }, captureChange: { _, _, _ in replacement })
      try require(probe.matched)
      try require(probe.observation["diff"] as? [String: Int] == ["added": 1, "removed": 1, "changed": 0])
    }
    let changes: Object = [
      "title": "New", "document": "file:///new", "isMinimized": true, "isOnScreen": true,
      "visibility": "on_screen", "isFullScreen": true,
      "frame": CGRect(x: 10, y: 20, width: 300, height: 200).json, "isFocused": true, "isMain": false,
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

  private static func checkWindowReadiness() async throws {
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
        }, pinnedWindow: { _ in expect(false, "Unreadable AX inventory is not absence"); return nil })
      try require(calls.value == 1 && !unreadable.matched && unreadable.matchedIndex == nil)
      try require(unreadable.settle(deadline: end, waitEnd: end, now: end, isAnyOf: true))
    }

    // A deadline reached during child discovery must not satisfy window_absent.
    let missingChild = try ParsedWaitCondition(["kind": "window_absent", "role": "AXPopover"])
    let probeTime = OSAllocatedUnfairLock(initialState: start)
    let expired = try await windowWaitProbe(
      target: &target, branches: missingChild.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) },
      state: &state, deadline: end, now: { probeTime.withLock { $0 } },
      resolveWindow: { _, _, _ in
        probeTime.withLock { $0 = end }
        _ = try Discovery(inventory: [], displays: [], deadline: start).windows(NativeApp(pid: Int32.max))
        throw TestFailure("An expired inventory must stop before any AX lookup")
      })
    try require(expired.timedOut && !expired.matched)
    try require(expired.observation["truncatedReasons"] as? [String] == ["timeout"])

    probeTime.withLock { $0 = start }
    do {
      _ = try await windowWaitProbe(
        target: &target, branches: branches, state: &state, deadline: end, now: { probeTime.withLock { $0 } },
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

  private static func checkRefAbsence() async throws {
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
    let id = store.retain(.window(WindowSnapshot(
      pid: pid, birthToken: window.birth, windowId: 7, windowDocument: nil, windowFrame: nil,
      windowElement: el, menuBar: nil, elements: ["e1": stored], root: el,
      projection: try AXProjection([:]), records: [], truncated: false, truncatedReasons: [])))
    func sample() -> AXBatch {
      var attrs = AXBatch(el, [])
      attrs.merge(AXBatch.identity, [kAXTextFieldRole as CFString, NSNull()])
      attrs.merge(AXBatch.labels, ["Name" as CFString, NSNull(), NSNull(), NSNull(), kCFBooleanTrue])
      attrs.merge([kAXValueAttribute], ["Draft" as CFString])
      return attrs
    }
    func probe(_ attrs: AXBatch, _ fields: Object = [:], ordered: Bool = false) async throws -> WaitProbe {
      let condition = fields.merging(["kind": "element_absent", "ref": "e1"]) { $1 }
      let target: Object = ["snapshotId": id, "includeAx": false]
      let plan = try WaitPlan(["condition": condition, "snapshotId": id], store: store,
        batchTarget: ordered ? target : nil)
      var params = target
      var state = WindowWaitState(expectedSnapshot: ordered ? plan.snapshots.pinnedSnapshot : nil,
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
      try require(!miss.matched && miss.observation["truncated"] as? Bool == true, "Unreadable \(key)")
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
      let outside = try await probe(sample(), [
        "within": ["role": kAXTextFieldRole, "text": "Name"],
      ], ordered: ordered)
      try require(outside.matched, "The snapshot root cannot be its own ancestor")
    }
  }

  private static func checkScopedMenuRefs() throws {
    let pid = getpid(), birth = try processBirthToken(pid: pid)
    let item = appAX(pid), menu = appAX(0), group = appAX(1), other = appAX(2)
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
    let owner = SurfaceOwner(pid: pid, birth: birth, bundleId: nil, appName: "Fixture", root: menu)
    let entry = SurfaceItem(owner: owner, stored: stored, subrole: nil)
    let extras = SurfaceSnapshot(scope: .extras, elements: ["e1": entry])
    let absent = try WaitPredicate([
      "role": kAXMenuItemRole, "within": ["role": kAXMenuRole, "text": "Staging"],
    ], kind: "element_absent")
    for ref in [WaitRef.window(snapshot, stored), .surface(extras, entry)] {
      var parent = AXBatch(group, [])
      parent.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
        kAXMenuRole as CFString, NSNull(), "Staging" as CFString, NSNull(), NSNull(), NSNull(),
        kCFBooleanTrue, NSNull(), [item] as CFArray,
      ])
      var live = AXBatch(item, [])
      live.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXParentAttribute], [
        kAXMenuItemRole as CFString, NSNull(), "Restart" as CFString, NSNull(), NSNull(), NSNull(),
        kCFBooleanTrue, NSNull(), group,
      ])
      func evaluate(
        _ predicate: WaitPredicate = absent, currentMenu: AXUIElement = menu, rootError: AXError? = nil
      ) throws -> WaitMatch {
        var parentReads = 0
        let result = try ref.evaluate(predicate, window: window, readAttributes: { el, keys in
          var attrs = AXBatch(el, [])
          if keys.contains(kAXMenuBarAttribute) || keys.contains(kAXExtrasMenuBarAttribute) {
            if let rootError { attrs.merge(keys, nil, status: rootError) }
            else { attrs.merge(keys, [currentMenu]) }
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
        try require(parentReads == expectedReads, "Check membership and scope using the same parent read")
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
        try require(!unreadable.satisfiesRef(predicate) && unreadable.truncatedReasons == [.axError])
      }
      parent.merge([kAXParentAttribute], ["not-an-element" as CFString])
      let malformed = try evaluate(plainAbsent)
      try require(
        !malformed.satisfiesRef(plainAbsent) && malformed.truncatedReasons == [.axError],
        "Malformed AXParent values must be inconclusive for retained-ref absence")

      // A retained ref can match beyond the new preview. The new ref must describe
      // the state that won, without weakening the original ref's mutation guard.
      parent.merge([kAXParentAttribute], [menu])
      live.merge([kAXEnabledAttribute, kAXValueAttribute, kAXSubroleAttribute], [
        kCFBooleanFalse, "Done" as CFString, "AXStatus" as CFString,
      ])
      let within = ["role": kAXMenuRole, "text": "Staging"]
      let changed = try evaluate(WaitPredicate(["value": "Done", "within": within], kind: "element_value"))
      try require(changed.fields?["enabled"] as? Bool == false)
      var preview = snapshot
      preview.elements = [:]
      let target: Snapshot = if case .window = ref { .window(preview) }
        else { .surface(SurfaceSnapshot(scope: .extras, elements: [:])) }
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
    for status in [AXError.noValue, .attributeUnsupported, .notImplemented, .cannotComplete, .failure] {
      busyMenu.merge(AXBatch.geometry, nil, status: status)
      let result = try menuRef.evaluate(
        plainAbsent, pidFilter: pid,
        readAttributes: { el, keys in
          expect(el == menu && keys.contains(kAXPositionAttribute), "Unexpected menu read: \(keys)")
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
              let raw: CFTypeRef? = switch key {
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

  private static func checkWindowTitleSelection() async throws {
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
    try require(match.matched && state.identity?.id == 2 && target["windowId"] as? CGWindowID == 2)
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
      _ = try await probe([other, wanted], [
        "kind": "anyOf", "conditions": [exact, ["kind": "window_present"]],
      ])
      throw TestFailure("A title branch cannot select the target of a composite wait")
    } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

    target = ["app": "Fixture"]
    let prefix = try await probe([other, wanted], [
      "kind": "window_title", "text": "Report d", "matchMode": "prefix",
    ])
    try require(prefix.matched && state.identity?.id == 1)

    // The selector identifies the initial document, not the title we're waiting for.
    let selected: Object = ["pid": pid, "windowTitle": "Report"]
    let direct = try discovery.resolveWindow(
      selected, inventory: .init(targets: [app], windows: [.success([other, wanted])], pinned: nil))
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
    try require(!absent.matched && state.identity?.id == 3, "A minimized document is still present")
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
        id: try requireValue(parent.id) + 10, cg: nil, role: kAXSheetRole, title: title, document: nil,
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
    let child = try await probe([window(1, "Report"), sibling, changed, sheet(changed, "Save As")], save)
    guard case .window(let win, let base, let role, _) = child.postMatch else {
      throw TestFailure("Missing selected sheet observation")
    }
    try require(win.id == 12 && role == kAXSheetRole && base["windowId"] as? CGWindowID == 2)
    target = selected
    state = WindowWaitState()
    let childFirst = try await probe([other, sibling, wanted], [
      "kind": "anyOf", "conditions": [save, ["kind": "window_present"]],
    ])
    try require(childFirst.matchedIndex == 1 && state.identity?.id == 2)

    let batch: Object = ["pid": pid]
    let wait = try WaitPlan(["condition": save], store: SnapshotStore(), batchTarget: batch)
    var parent: NativeWindow?
    var details: Object = [:]
    let inventory = Discovery.WindowInventory(
      targets: [app], windows: [.success([other, sibling, wanted])], pinned: nil)
    try await wait.runStep(target: batch, pinned: &parent, requestDeadline: nil, details: &details) {
      params, role, matches in
      try discovery.resolveWindow(params, childRole: role, matchingTitle: matches, inventory: inventory)
    }
    let actual = (details["observation"] as? Object)?["window"] as? Object
    try require(actual?["windowId"] as? CGWindowID == sibling.id && parent?.id == other.id)
  }

  private static func checkPredicateAndStandaloneWaitValidation() async throws {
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
            title: "Save", document: nil, frame: nil, minimized: false, focused: false, main: false,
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
      document: "https://example.com/old", frame: nil, minimized: false, focused: false, main: true,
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
    print("Passed standalone wait validation, child ownership pinning, and timed-out URL evidence")
  }

  private static func checkWaitSteps() async throws {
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
      ["condition": either, "intervalMs": 50, "timeoutMs": longMs], store: store, batchTarget: selected)
    try require(plan.timeoutMs == longMs)
    var pin: NativeWindow?
    var details: Object = [:]
    let probes = TestCounter()
    try await plan.runStep(
      target: selected, pinned: &pin, requestDeadline: requestWorkDeadline(longMs), details: &details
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
    try require(details["matched"] as? Bool == true && details["matchedIndex"] as? Int == errors.count)
    try require(details["matchedCondition"] == nil && details["elapsedMs"] is Int64)
    let observed = details["observation"] as? Object
    try require((observed?["window"] as? Object)?["title"] as? String == "Saved")
    try require(observed?["snapshotId"] == nil && observed?["axText"] == nil)

    let target: Object = ["windowId": CGWindowID(7), "pid": app.processIdentifier]
    let single = try WaitPlan(["condition": ready], store: store, batchTarget: target)
    do {
      try await single.runStep(target: target, pinned: &pin, requestDeadline: nil, details: &details) {
        _, _, _ in window("Saved", birth: "replacement")
      }
      throw TestFailure("A prior input's pin must reject reused window IDs")
    } catch let error as RPCError { try require(error.code == .targetChanged) }

    do {
      try await single.runStep(
        target: target, pinned: &pin, requestDeadline: .now() + .milliseconds(100), details: &details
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

  private static func checkClipboardWaits() async throws {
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

  private static func checkQueuedWait() async throws {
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
    do {
      defer { gate.signal() }
      for (index, cancel) in [false, true].enumerated() {
        let id = "probe-\(index)"
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, any Error>) in
          let queued = reader.enqueue(id: id, request: RPCRequest("wait")) {
            // Run after the probe suspends. The next writer captures its pending read lease.
            Task { @MainActor in
              if cancel {
                reader.cancel(id)
              } else {
                await barrier.withExclusiveWrite {
                  expect(released, "Next writer overtook the batch")
                  nextWriterRan = true
                }
              }
            }
            let args: Object = [
              "pid": Int32.max, "timeoutMs": cancel ? 10_000 : 100,
              "condition": ["kind": "anyOf", "conditions": [
                ["kind": "window_present"], ["kind": "window_absent"],
              ]],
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
    let admitted = await barrier.withSharedRead(until: .now + .seconds(2)) { nextWriterRan }
    try require(admitted == true, "A live probe must resume after both writers complete")
  }

  private static func checkWindowAbsent() async throws {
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
      resolveWindow: { [record = JSONPayload(records[0])] _, _, _ in throw RPCError(.targetNotFound, "Not exposed by AX", record.object) },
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

  private static func checkMultiPredicateSurfaceEvaluation() throws {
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
    try require(orderedRes.matches[2] == nil, "Index 2 must not be evaluated after index 1 lowers cap")
    var reads = [[String]]()
    func makeReader(
      hit: String? = nil, failed: String? = nil
    ) -> (AXUIElement, [String]) -> AXBatch {
      { el, keys in
        reads.append(keys)
        var attrs = AXBatch(el, [])
        for key in keys {
          if key == failed { attrs.merge([key], nil, status: .cannotComplete) }
          else if key == hit { attrs.merge([key], ["Spinner" as CFString]) }
          else if key == kAXRoleAttribute { attrs.merge([key], [kAXButtonRole as CFString]) }
          else { attrs.merge([key], [NSNull()]) }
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
      ("title", kAXTitleAttribute, pNoSpinner), ("description", kAXDescriptionAttribute, textAbsent),
      ("identifier", kAXIdentifierAttribute, textAbsent), ("value", kAXValueAttribute, textAbsent),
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
    try require(cappedMiss.winner(in: [IndexedWaitPredicate(index: 0, predicate: pMissing)]) == nil)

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

  private static func checkSurfaceMixedRefAndReflessProbe() throws {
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
      pid: pidB, birth: "synthetic-b", bundleId: "com.example.appb", appName: "App B", root: rootB)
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
    try require(waiting.watches.contains { $0.pid == pidB && $0.notification == kAXMenuOpenedNotification })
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
        "Broad unfiltered surface scan must not be reused when a winning ref branch scopes observeParams to ownerPid")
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
    let snapIdA = store.retain(.window(WindowSnapshot(
      pid: getpid(), birthToken: birth, windowId: 101, windowDocument: nil, windowFrame: nil,
      windowElement: winElA, menuBar: nil, elements: [:], root: winElA, projection: emptyProj,
      records: [], truncated: false, truncatedReasons: [])))
    let snapIdB = store.retain(.window(WindowSnapshot(
      pid: getpid(), birthToken: birth, windowId: 202, windowDocument: nil, windowFrame: nil,
      windowElement: winElB, menuBar: nil,
      elements: [
        "e1": StoredElement(
          el: elB, role: "AXButton", enabled: true, secure: false, inWebArea: false,
          hostPid: getpid(), remoteBirths: &remoteBirths)
      ],
      root: winElB, projection: emptyProj, records: [], truncated: false, truncatedReasons: [])))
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
    let waitA = wait(snapIdA), waitB = wait(snapIdB)
    let edit: (String, Object) = ("set_value", ["ref": ["role": "AXTextArea"], "value": "updated"])
    let openB: (String, Object) = ("open_url", ["windowId": 202])
    let unpinned: (String, Object) = ("wait", ["condition": ["kind": "window_present"]])
    let sameWindow = wait(store.retain(try store.get(snapIdA)))
    for target: Object in [[:], ["pid": getpid()]] {
      for actions in [[waitA, edit, waitB], [openB, edit, waitA], [waitA, edit, openB]] {
        do {
          _ = try GlobalAction.preflightTarget(for: actions, baseTarget: target, store: store)
          throw TestFailure("Preflight accepted conflicting window identities surrounding an edit")
        } catch let error as RPCError {
          try require(error.code == (actions.last?.0 == "open_url" ? .invalidArgument : .targetChanged))
        }
      }
      let valid = try GlobalAction.preflightTarget(
        for: [waitA, edit, unpinned, sameWindow], baseTarget: target, store: store)
      try require(valid.target["windowId"] as? CGWindowID == 101 && valid.target["snapshotId"] == nil)
      try require(valid.waits.count == 4 && valid.waits[1] == nil && valid.waits[2] != nil)
      _ = try GlobalAction.preflightTarget(for: [waitB, edit, openB], baseTarget: target, store: store)
    }
    for earlier in [edit, unpinned] {
      try expectInvalidArg({
        _ = try GlobalAction.preflightTarget(for: [earlier, waitA], baseTarget: [:], store: store)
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
      _ = try resolveWaitSnapshots(["snapshotId": snapIdA], parsed: compositeCrossWin, store: store)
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

  private static func checkWaitProbeDeadlineSettlement() throws {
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

  private static func checkMultiPredicateTreeAndDeadlines() async throws {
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
      dummyEl, role: "AXStaticText", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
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
      "Plain-window ambiguity error must still surface when a non-child branch is actually reached")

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
    let absentSpinner = [IndexedWaitPredicate(index: 0, predicate: try requireValue(absentSpinnerBranches.first).predicate)]
    // Each AX worker starts a fresh walk. Seed the actual root attributes, not scan results.
    func fixtureTree(_ role: String, elapsed: Duration = .zero) -> Tree {
      var root = AXBatch(dummyEl, [])
      root.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
        role as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, kCFBooleanTrue, kCFNull, [] as CFArray,
      ])
      var tree = Tree(
        projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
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

    var expiredChromeWakeState: ContinuousClock.Instant? = baseTime.advanced(by: .milliseconds(2500))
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
      "Chrome-only window without AXDocument or emptyWebArea must clear lazyWebPending after wake grace")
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
    let coldVisitedCount = coldMulti.visitedCount, coldPending = coldMulti.lazyWebPending
    let delayedVisitedCount = delayedMulti.visitedCount, delayedPending = delayedMulti.lazyWebPending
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
              matches: [0: WaitMatch(fields: ["role": "AXStaticText", "title": "Spinner"],
                element: waitElement(dummyRef.wrappedValue, kAXStaticTextRole))],
              eliminated: [0], truncated: false, truncatedReasons: [], visitedCount: 12,
              lazyWebPending: false)
          default:
            // Probe 4 (t=4200ms): Spinner disappears from populated AXWebArea -> absence matches.
            return MultiWaitResult(
              matches: [:], eliminated: [], truncated: false, truncatedReasons: [], visitedCount: 11,
              lazyWebPending: false)
          }
        })
    }
    let probe1 = try await runLazyProbe()
    try require(!probe1.matched && !probe1.timedOut, "Probe 1 must re-probe while AXWebArea wakes")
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
