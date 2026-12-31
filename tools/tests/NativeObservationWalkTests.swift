import AppKit
import os

extension NativeObservationTest {
  static func checkLiveLookupTransitions() async throws {
    let pid = getpid()
    let el = AXUIElementCreateApplication(pid)
    let window = makeWindow(
      pid: pid, birth: try processBirthToken(pid: pid), el: el, id: 7, title: "Browser",
      document: "about:blank", main: true)

    // Expired request before read_rows / select_rows dispatch fails without sending.
    var births = [pid_t: String?]()
    let table = makeStoredElement(el: el, role: kAXTableRole, hostPid: pid, remoteBirths: &births)
    for kind in ["read_rows", "select_rows"] {
      let dispatch = ActionDispatch()
      var action: Object = ["type": kind, "allowFocus": false]
      if kind == "select_rows" { action["rowRefs"] = [["text": "Staging"]] }
      do {
        _ = try await dispatchAction(
          kind, action, window, SnapshotStore(), dispatch, liveMatch: .element(table),
          requestDeadline: .now(), onElement: { _ in })
        throw TestFailure("\(kind) ignored expired request")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.axError == nil && !dispatch.sent)
      }
    }

    // Dead PID fails immediately on first attempt without timing out.
    let ref = try requireValue(LiveActionRef(["type": "press", "ref": ["text": "Reload"]]))
    let attempts = TestCounter()
    do {
      _ = try await ref.resolve(
        target: ["pid": Int32.max], pinned: nil, prior: nil, deadline: .now + .seconds(1),
        resolveWindow: { params, _ in
          attempts.increment()
          _ = try Discovery().resolveApp(params)
          throw TestFailure("Unexpected running process")
        })
      throw TestFailure("Dead PID resolved")
    } catch let error as RPCError {
      try require(
        error.code == .targetNotFound && attempts.value == 1 && !error.message.contains("Timed out")
      )
    }

    func makeNodeBatch(
      _ element: AXUIElement, role: String, title: String? = nil, children: [AXUIElement]? = nil
    ) -> AXBatch {
      var attrs = AXBatch(element, [])
      attrs.merge(
        AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
        [
          role as CFString, kCFNull, (title as CFString?) ?? kCFNull, kCFNull, kCFNull, kCFNull,
          kCFBooleanTrue, kCFNull, (children as CFArray?) ?? kCFNull,
        ])
      return attrs
    }

    var button = makeNodeBatch(el, role: kAXButtonRole, title: "Reload")
    let now = ContinuousClock.now
    var chrome = try Tree(
      projection: AXProjection([:]), focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: pid, liveRef: ref, now: { now })
    chrome.cachedPrefix[el] = button
    func lookup(
      _ wake: ContinuousClock.Instant?, refreshed: AXBatch? = nil, lazyHost: Bool = true
    ) async throws -> StoredElement? {
      var until = wake
      let scan = try await chrome.collect(
        root: el, window: window, web: false, manual: false, lazyWebWakeUntil: &until,
        isLazyHost: { _ in lazyHost },
        readEmptyWebArea: { [seed = refreshed.map(AXBatch.Seed.init)] _ in
          guard let attrs = seed?.makeBatch() else {
            fatalError("Unexpected web area read")
          }
          return attrs
        }, wakeLazyAX: { _ in wake != nil })
      try require(!scan.truncated && !scan.liveMatches.isEmpty)
      return try ref.uniqueMatch(in: scan)
    }

    // Missing or unloading AXWebArea blocks uniqueness on lazy hosts, unlike native hosts or loaded empty areas.
    let missing = try await lookup(nil)
    let expired = try await lookup(now - .seconds(1))
    try require(missing == nil && expired == nil)
    let native = try await lookup(nil, lazyHost: false)
    try require(native != nil)

    let area = AXUIElementCreateApplication(Int32.max)
    let pageButton = AXUIElementCreateApplication(Int32.max - 1)
    let sibling = AXUIElementCreateApplication(Int32.max - 2)
    var web = makeNodeBatch(area, role: "AXWebArea", children: [])
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    chrome.cachedPrefix[area] = web
    let unknown = try await lookup(nil, refreshed: web)
    web.merge([kAXLoadedAttribute], [kCFBooleanFalse])
    let loading = try await lookup(now - .seconds(1), refreshed: web)
    chrome.cachedPrefix[sibling] = makeNodeBatch(sibling, role: "AXWebArea", children: [pageButton])
    chrome.cachedPrefix[pageButton] = makeNodeBatch(pageButton, role: kAXGroupRole, children: [])
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[sibling, area] as CFArray])
    let mixed = try await lookup(nil, refreshed: web)
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    try require(unknown == nil && loading == nil && mixed == nil)
    web.merge([kAXLoadedAttribute], [kCFBooleanTrue])
    try require(try await lookup(now + .seconds(1), refreshed: web) != nil)

    web.merge([kAXChildrenAttribute], [[pageButton] as CFArray])
    chrome.cachedPrefix[pageButton] = button
    try await expectRPCError(.ambiguousTarget, "newly published page duplicate") {
      _ = try await lookup(nil, refreshed: web)
    }

    // LiveActionRef.recheck detects stale, relabeled, disabled, and denied controls.
    func recheck(_ key: String, _ value: CFTypeRef) throws -> ErrorCode? {
      var attrs = button
      attrs.merge([key], [value])
      do {
        try ref.recheck(&attrs)
        return nil
      } catch let error as RPCError { return error.code }
    }
    try ref.recheck(&button)
    var hoverButton = button
    hoverButton.merge([kAXEnabledAttribute], [kCFBooleanFalse])
    try requireValue(LiveActionRef(["type": "hover", "ref": ["text": "Reload"]]))
      .recheck(&hoverButton)
    try require(
      try recheck(kAXRoleAttribute, axErrorValue(.apiDisabled)) == .permissionDenied
        && [
          try recheck(kAXRoleAttribute, axErrorValue(.invalidUIElement)),
          try recheck(kAXTitleAttribute, "Stop" as CFString),
          try recheck(kAXEnabledAttribute, kCFBooleanFalse),
        ].allSatisfy { $0 == .targetNotFound })
  }

  static func checkWalkBudgetsAndTruncation() async throws {
    // Unfiltered vs filtered maxDepth, visitLimit decoupling, and projection equality.
    let unfiltered = try AXProjection([:])
    let waitProjection = try AXProjection(["compact": false], defaultFilteredDepth: true)
    let budgetCases: [(AXProjection, Int, Int, Int)] = [
      (unfiltered, 24, 8_000, 50_000),
      (try AXProjection(["maxElements": 1000]), 24, 12_000, 50_000),
      (try AXProjection(["query": "Authorize", "maxElements": 30]), 48, 50_000, 50_000),
      (try AXProjection(["role": "AXButton", "maxElements": 10]), 48, 50_000, 50_000),
      (try AXProjection(["query": "Authorize", "maxDepth": 24]), 24, 50_000, 50_000),
      (waitProjection, 48, 8_000, 50_000),
    ]
    for (proj, depth, normalVisits, predVisits) in budgetCases {
      try require(
        proj.maxDepth == depth && proj.effectiveVisitLimit() == normalVisits
          && proj.effectiveVisitLimit(hasPredicate: true) == predVisits)
    }
    try require(
      (try AXProjection(["query": "Save"]))
        == (try AXProjection(["query": "Save", "maxDepth": 48]))
        && (try AXProjection(["query": "Save"]))
          != (try AXProjection(["query": "Save", "maxDepth": 24]))
        && (try AXProjection(["role": "AXButton"]))
          == (try AXProjection(["role": "AXButton", "maxDepth": 48]))
        && unfiltered == (try AXProjection(["maxDepth": 24]))
        && unfiltered != (try AXProjection(["maxDepth": 48])))

    // Observe scan deadline derivation, boundary monotonicity, and invalid timeouts.
    let baseTime = ContinuousClock().now
    try require(
      try observeScanDeadline([:], now: baseTime)
        == baseTime.advanced(by: .milliseconds(AXWalkDefaults.observeScanBudgetMs)))
    for (ms, expectedMs) in [(1, 1), (250, 188), (2_000, 1_500), (3_000, 2_500)] {
      try require(
        try observeScanDeadline(["timeoutMs": ms], now: baseTime)
          == baseTime.advanced(by: .milliseconds(expectedMs)))
    }
    var previousDeadline: ContinuousClock.Instant?
    for timeoutMs in [1, 100, 500, 501, 1_000, 2_000, 2_001, 5_000, 20_000] {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      try require(
        current > baseTime && current <= baseTime.advanced(by: .milliseconds(timeoutMs)))
      if let previousDeadline {
        try require(
          current > previousDeadline,
          "Expected observeScanDeadline to increase strictly at timeoutMs=\(timeoutMs)")
      }
      previousDeadline = current
    }
    for bad in [0, -5] {
      try expectInvalidArg(
        { _ = try observeScanDeadline(["timeoutMs": bad], now: baseTime) }, "timeoutMs \(bad)")
    }

    // TruncationTracker canonical ordering, deduplication, and merge.
    var tracker = TruncationTracker()
    try require(!tracker.isTruncated && tracker.rawValues.isEmpty)
    tracker.record(.maxDepth)
    tracker.record(.visitLimit)
    tracker.record(.maxDepth)
    var second = TruncationTracker()
    for reason in [TruncationReason.visitLimit, .maxElements, .timeout, .axError] {
      second.record(reason)
    }
    tracker.merge(second)
    try require(
      tracker.isTruncated
        && tracker.rawValues == ["max_depth", "visit_limit", "max_elements", "timeout", "ax_error"])

    // Predicate wait walk does not cap at 600 non-matching elements.
    let hostPid = getpid()
    func makeTree(
      projection: AXProjection = waitProjection, predicate: WaitPredicate? = nil,
      maxRecords: Int? = nil, visitLimit: Int? = nil, deadline: ContinuousClock.Instant? = nil,
      now: (@Sendable () -> ContinuousClock.Instant)? = nil
    ) -> Tree {
      if let now {
        return Tree(
          projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
          hostPid: hostPid, predicate: predicate, maxRecords: maxRecords, visitLimit: visitLimit,
          deadline: deadline, now: now)
      }
      return Tree(
        projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
        hostPid: hostPid, predicate: predicate, maxRecords: maxRecords, visitLimit: visitLimit,
        deadline: deadline)
    }

    let predicate = try WaitPredicate(
      ["role": "AXButton", "title": "Authorize"], kind: "element_present")
    let dummyEl = AXUIElementCreateApplication(0)
    var waitTree = makeTree(predicate: predicate, maxRecords: 600)
    try require(waitTree.visitLimit == 50_000)
    for i in 0..<700 {
      try require(
        !waitTree.project(
          dummyEl, role: i.isMultiple(of: 2) ? "AXStaticText" : "AXButton", inWeb: true,
          childCount: 0, indent: 0, selectableRows: false))
    }
    try require(
      waitTree.projectedCount == 0 && !waitTree.truncated && waitTree.truncatedReasons.isEmpty
        && !waitTree.checkBudget())

    // Projection-only slots stay unread on rejected filtered queries.
    let rowQuery = try AXProjection([
      "query": "AXRow", "matchMode": "exact", "includeBounds": true, "interactiveOnly": true,
    ])
    var queryTree = Tree(
      projection: rowQuery, focused: nil, menu: false, renderLines: true, markWindow: nil,
      hostPid: hostPid)
    queryTree.waitPrefix = [:]
    try require(
      !queryTree.project(
        dummyEl, role: kAXCellRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
        && queryTree.projectedCount == 0 && !queryTree.truncated)
    let rejected = try requireValue(queryTree.waitPrefix?[dummyEl])
    try require(rejected.didRead(kAXTitleAttribute))
    do {
      _ = try rejected.checked(kAXTitleAttribute)
      throw TestFailure("Query must check label before rejecting cell")
    } catch is RPCError {}
    for key in [kAXPositionAttribute, kAXFocusedAttribute, kAXIndexAttribute, kAXSelectedAttribute]
    {
      try require(!rejected.didRead(key), "Unexpected projection read: \(key)")
    }
    try require(
      queryTree.project(
        dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
        && queryTree.projectedCount == 1 && queryTree.records.first?.ref == "e1")

    // Annotation marks selectable rows even without filters or compact wrappers.
    var annotated = try Tree(
      projection: AXProjection(["compact": false]), focused: nil, menu: false, renderLines: false,
      markWindow: (AXUIElementCreateSystemWide(), .zero), hostPid: hostPid)
    var row = AXBatch(dummyEl, [])
    var point = CGPoint(x: 8, y: 12)
    var size = CGSize(width: 80, height: 22)
    try row.merge(
      AXBatch.geometry,
      [requireValue(AXValueCreate(.cgPoint, &point)), requireValue(AXValueCreate(.cgSize, &size))])
    for selectable in [false, true] {
      try require(
        annotated.project(
          dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0,
          selectableRows: selectable, base: row)
          && annotated.records.last?.fields["settable"] as? Bool == false
          && annotated.records.last?.fields["actions"] as? [String] == [])
    }
    try require(annotated.marks.map(\.ref) == ["e2"])

    // Tree.walk records max_elements, visit_limit, timeout, and ax_error accurately.
    let walkTruncationCases: [(Int?, Int?, ContinuousClock.Instant?, TruncationReason, Int)] = [
      (0, nil, nil, .maxElements, 0),
      (nil, 0, nil, .visitLimit, 0),
      (nil, nil, ContinuousClock().now - .milliseconds(1), .timeout, 0),
      (nil, nil, nil, .axError, 1),
    ]
    for (maxRecords, visitLimit, deadline, reason, expectedVisits) in walkTruncationCases {
      var tree = makeTree(
        projection: unfiltered, maxRecords: maxRecords, visitLimit: visitLimit, deadline: deadline)
      tree.walk(dummyEl, depth: 0, indent: 0, web: false)
      try require(
        tree.truncated && tree.truncatedReasons == [reason] && tree.visitedCount == expectedVisits)
    }

    // waitMatch deadline & unreadable handling.
    let syntheticWindow = makeWindow(
      birth: try processBirthToken(pid: hostPid), el: dummyEl, id: 1, title: "Test")
    let timedOut = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now - .milliseconds(1))
    try require(
      timedOut.el == nil && timedOut.truncated && timedOut.truncatedReasons == [.timeout]
        && timedOut.visitedCount == 0)
    let unreadable = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now + .seconds(5))
    try require(
      unreadable.el == nil && unreadable.truncated && unreadable.truncatedReasons == [.axError]
        && unreadable.visitedCount == 1)

    // Tree.project pre- and post-read deadline gates + lazy web AX retry suppression.
    let rolePredicate = try WaitPredicate(["role": "AXButton"], kind: "element_present")
    var expiredMatchTree = makeTree(
      predicate: rolePredicate, deadline: ContinuousClock.now - .milliseconds(1))
    try require(
      !expiredMatchTree.project(
        dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
        && expiredMatchTree.records.isEmpty && expiredMatchTree.truncated
        && expiredMatchTree.truncatedReasons == [.timeout])

    let midReadChecks = TestCounter()
    var midReadExpiredTree = makeTree(
      predicate: rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: { midReadChecks.increment() == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20)) })
    try require(
      !midReadExpiredTree.project(
        dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
        && midReadChecks.value == 2 && midReadExpiredTree.records.isEmpty
        && midReadExpiredTree.projectedCount == 0 && midReadExpiredTree.truncated
        && midReadExpiredTree.truncatedReasons == [.timeout])

    var onTimeMatchTree = makeTree(
      predicate: rolePredicate, deadline: ContinuousClock.now + .seconds(5))
    try require(
      onTimeMatchTree.project(
        dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
        && onTimeMatchTree.records.count == 1 && !onTimeMatchTree.truncated
        && onTimeMatchTree.truncatedReasons.isEmpty)

    let titlePredicate = try WaitPredicate(["title": "DefinitelyMissing"], kind: "element_absent")
    let postDeadlineChecks = TestCounter()
    var postDeadlineMissTree = makeTree(
      predicate: titlePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        postDeadlineChecks.increment() == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    postDeadlineMissTree.truncation.record(.maxDepth)
    try require(
      !postDeadlineMissTree.checkBudget()
        && !postDeadlineMissTree.project(
          dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    )
    let postDeadlineMiss = postDeadlineMissTree.waitMatchResult()
    try require(
      postDeadlineMiss.el == nil && postDeadlineMiss.truncated
        && postDeadlineMiss.truncatedReasons == [.maxDepth, .timeout])

    var nilDeadlineMissTree = makeTree(predicate: titlePredicate)
    _ = nilDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    let nilDeadlineMiss = nilDeadlineMissTree.waitMatchResult()
    try require(
      nilDeadlineMiss.el == nil && nilDeadlineMiss.truncated
        && nilDeadlineMiss.truncatedReasons == [.axError])

    let emptyWebChecks = TestCounter()
    var emptyWebMatchTree = makeTree(
      predicate: rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: { emptyWebChecks.increment() <= 2 ? baseTime : baseTime.advanced(by: .milliseconds(20)) }
    )
    emptyWebMatchTree.emptyWebArea = true
    try require(emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    try require(
      emptyWebMatchTree.project(
        dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
        && !emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let preservedMatch = emptyWebMatchTree.waitMatchResult()
    try require(
      preservedMatch.el != nil && !preservedMatch.truncated
        && preservedMatch.truncatedReasons.isEmpty)

    var coldBrowserTree = makeTree(
      deadline: baseTime.advanced(by: .milliseconds(10)), now: { baseTime })
    try require(
      !coldBrowserTree.shouldRetryLazyWebAX(lazyHost: false)
        && coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))
    coldBrowserTree.sawPopulatedWebArea = true
    try require(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))

    // Unfiltered surface failure ignore list & JSON redaction of internal axError.
    let ignoreCases: [(String?, NSApplication.ActivationPolicy, Bool, AXError?, Bool)] = [
      ("com.apple.universalcontrol", .accessory, false, .cannotComplete, true),
      ("com.apple.RemoteDesktopAgent", .accessory, false, .cannotComplete, true),
      ("com.if.Amphetamine", .accessory, false, .cannotComplete, false),
      (nil, .accessory, false, .cannotComplete, false),
      ("com.apple.universalcontrol", .regular, false, .cannotComplete, false),
      ("com.apple.universalcontrol", .accessory, true, .cannotComplete, false),
      ("com.apple.universalcontrol", .accessory, false, .failure, false),
      ("com.apple.universalcontrol", .accessory, false, nil, false),
    ]
    for (bundleId, policy, hasWindow, axError, expected) in ignoreCases {
      try require(
        shouldIgnoreUnfilteredSurfaceFailure(
          bundleIdentifier: bundleId, activationPolicy: policy, hasMeasurableCGWindow: hasWindow,
          axError: axError) == expected)
    }
    try require(
      RPCError(.actionFailed, "AX unavailable", axError: .cannotComplete).json["axError"] == nil)

    // SurfaceObservation unavailable owners and deadline/timeout matching.
    let store = SnapshotStore()
    let unavailableEntry: Object = [
      "pid": pid_t(42), "error": ["code": "action_failed", "message": "AX unreadable"],
    ]
    for scope in [SurfaceScope.extras, .menus] {
      let surfaceObs = SurfaceObservation(
        snapshot: SurfaceSnapshot(scope: scope, elements: [:]), records: [], text: scope.rawValue,
        truncation: TruncationTracker(), visitedCount: 3, unavailable: [unavailableEntry])
      let retained = try surfaceObs.observation.retain(in: store)
      try require(
        retained["truncated"] as? Bool == true
          && retained["truncatedReasons"] as? [String] == ["ax_error"]
          && (retained["unavailable"] as? [Object])?.count == 1)
      let waited = surfaceObs.match(rolePredicate)
      try require(
        waited.el == nil && waited.truncated && waited.truncatedReasons == [.axError]
          && waited.visitedCount == 3)
    }
    var timedOutTracker = TruncationTracker()
    timedOutTracker.record(.timeout)
    let partialMenus = SurfaceObservation(
      snapshot: SurfaceSnapshot(scope: .menus, elements: [:]), records: [], text: "Menus",
      truncation: timedOutTracker, visitedCount: 5, unavailable: [unavailableEntry])
    let retainedPartial = try partialMenus.observation.retain(in: store)
    let waitedPartial = partialMenus.match(rolePredicate)
    try require(
      retainedPartial["truncated"] as? Bool == true
        && retainedPartial["truncatedReasons"] as? [String] == ["timeout", "ax_error"]
        && waitedPartial.el == nil && waitedPartial.truncated
        && waitedPartial.truncatedReasons == [.timeout, .axError])

    let surfaceEl = AXUIElementCreateApplication(hostPid)
    var surfaceBirths = [pid_t: String?]()
    let surfaceOwner = SurfaceOwner(
      pid: hostPid, birth: try processBirthToken(pid: hostPid), bundleId: "com.example.test",
      appName: "Test", root: surfaceEl)
    let surfaceSnap = SurfaceSnapshot(
      scope: .menus,
      elements: [
        "e1": SurfaceItem(
          owner: surfaceOwner,
          stored: makeStoredElement(el: surfaceEl, hostPid: hostPid, remoteBirths: &surfaceBirths),
          subrole: nil)
      ])
    let surfaceRecord: Object = ["ref": "e1", "role": "AXButton", "title": "Save", "enabled": true]
    let timedOutSurface = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus", truncation: timedOutTracker,
      visitedCount: 1)
    let cleanSurface = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus",
      truncation: TruncationTracker(), visitedCount: 1)
    let missPredicate = try WaitPredicate(["role": "AXTextField"], kind: "element_present")

    let alreadyTimedOut = timedOutSurface.match(
      rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime })
    try require(
      alreadyTimedOut.el == nil && alreadyTimedOut.truncated
        && alreadyTimedOut.truncatedReasons == [.timeout])
    let nilHit = timedOutSurface.match(rolePredicate, deadline: nil)
    let nilMiss = timedOutSurface.match(missPredicate, deadline: nil)
    try require(
      nilHit.el != nil && !nilHit.truncated && nilMiss.el == nil && nilMiss.truncated
        && nilMiss.truncatedReasons == [.timeout])
    let expiredSurface = cleanSurface.match(
      rolePredicate, deadline: baseTime, now: { baseTime.advanced(by: .milliseconds(1)) })
    try require(
      expiredSurface.el == nil && expiredSurface.truncated
        && expiredSurface.truncatedReasons == [.timeout])
    var surfaceChecks = 0
    let midSurface = cleanSurface.match(
      rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        surfaceChecks += 1
        return surfaceChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    try require(
      surfaceChecks == 2 && midSurface.el == nil && midSurface.truncated
        && midSurface.truncatedReasons == [.timeout])
    for ok in [
      cleanSurface.match(rolePredicate, deadline: nil),
      cleanSurface.match(
        rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime }),
    ] {
      try require(ok.el != nil && !ok.truncated && ok.truncatedReasons.isEmpty)
    }

    print("Passed offline walk budgets, truncation reasons, and waitMatch deadline checks")
  }

  static func checkTimedOutDiff() async throws {
    let hostPid = getpid()
    let birth = try processBirthToken(pid: hostPid)
    let projection = try AXProjection([:])
    let windowEl = AXUIElementCreateApplication(hostPid)
    let elA = AXUIElementCreateApplication(10_001)
    let elB = AXUIElementCreateApplication(10_002)
    let elC = AXUIElementCreateApplication(10_003)
    let elD = AXUIElementCreateApplication(10_004)
    var remoteBirths = [pid_t: String?]()
    func observed(_ ref: String, _ el: AXUIElement, title: String) -> ObservedElement {
      let stored = makeStoredElement(el: el, hostPid: hostPid, remoteBirths: &remoteBirths)
      return ObservedElement(
        ref: ref, stored: stored, fields: ["role": "AXButton", "title": title, "enabled": true])
    }
    func makeSnapshot(
      _ records: [ObservedElement], truncated: Bool = false,
      truncatedReasons: [TruncationReason] = []
    ) -> WindowSnapshot {
      WindowSnapshot(
        pid: hostPid, birthToken: birth, windowId: 7, windowDocument: nil, windowFrame: nil,
        windowElement: windowEl, menuBar: nil,
        elements: Dictionary(uniqueKeysWithValues: records.map { ($0.ref, $0.stored) }),
        root: windowEl, projection: projection, records: records, truncated: truncated,
        truncatedReasons: truncatedReasons)
    }

    let baseline = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elB, title: "Beta"),
      observed("e3", elC, title: "Gamma"),
    ])

    // Renderer wake timeout records ax_error + timeout + web_content_not_ready and suppresses removals.
    let deadline = ContinuousClock.now
    let clockReads = TestCounter()
    let pendingTree = Tree(
      projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: hostPid, deadline: deadline,
      now: { clockReads.increment() <= 4 ? deadline - .milliseconds(1) : deadline })
    let window = makeWindow(
      pid: hostPid, birth: birth, el: windowEl, id: 7, title: "Chromium fixture",
      document: "https://example.com", main: true)
    var wakeUntil: ContinuousClock.Instant? = deadline + .seconds(1)
    let rendererTimedOut = try await pendingTree.collect(
      root: AXUIElementCreateApplication(Int32.max), window: window, web: false, manual: false,
      lazyWebWakeUntil: &wakeUntil, isLazyHost: { _ in true }, wakeLazyAX: { _ in false })
    try require(
      rendererTimedOut.truncatedReasons.contains(.axError)
        && rendererTimedOut.truncatedReasons.contains(.timeout)
        && rendererTimedOut.truncatedReasons.contains(.webContentNotReady)
        && TruncationReason.webContentNotReady.rawValue == "web_content_not_ready")
    let rendererDiff = makeSnapshot(
      rendererTimedOut.records, truncated: rendererTimedOut.truncated,
      truncatedReasons: rendererTimedOut.truncatedReasons
    ).diff(from: baseline, id: "baseline-1")
    try require(
      rendererDiff.data["removalsUnknown"] as? Bool == true
        && (rendererDiff.data["removed"] as? [Object])?.isEmpty == true)

    // Timed-out unchanged, timed-out mutated, complete removed, truncated baseline, non-timeout truncated.
    let unchangedDiff = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.timeout]
    ).diff(from: baseline, id: "baseline-1")
    try require(
      (unchangedDiff.data["added"] as? [Object])?.isEmpty == true
        && (unchangedDiff.data["removed"] as? [Object])?.isEmpty == true
        && (unchangedDiff.data["changed"] as? [Object])?.isEmpty == true
        && unchangedDiff.data["removalsUnknown"] as? Bool == true
        && unchangedDiff.text.contains("AX diff: 0 added, removals unknown (timed out), 0 changed")
        && unchangedDiff.text.contains("New AX snapshot was truncated."))

    let mutatedDiff = makeSnapshot(
      [observed("e1", elA, title: "Alpha Updated"), observed("e2", elD, title: "Delta")],
      truncated: true, truncatedReasons: [.timeout]
    ).diff(from: baseline, id: "baseline-1")
    try require(
      (mutatedDiff.data["added"] as? [Object])?.count == 1
        && (mutatedDiff.data["changed"] as? [Object])?.count == 1
        && (mutatedDiff.data["removed"] as? [Object])?.isEmpty == true
        && mutatedDiff.data["removalsUnknown"] as? Bool == true
        && mutatedDiff.text.contains("AX diff: 1 added, removals unknown (timed out), 1 changed")
        && mutatedDiff.text.contains("Changed refs: e1"))

    let normalDiff = makeSnapshot([
      observed("e1", elA, title: "Alpha"), observed("e2", elC, title: "Gamma"),
    ]).diff(from: baseline, id: "baseline-1")
    try require(
      (normalDiff.data["removed"] as? [Object])?.count == 1
        && normalDiff.data["removalsUnknown"] == nil
        && normalDiff.text.contains("AX diff: 0 added, 1 removed, 0 changed"))

    let truncatedBaseline = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.maxElements])
    let baselineUnknown = makeSnapshot([
      observed("e1", elA, title: "Alpha"), observed("e2", elB, title: "Beta"),
      observed("e3", elC, title: "Gamma"),
    ]).diff(from: truncatedBaseline, id: "baseline-1")
    try require(
      baselineUnknown.data["additionsUnknown"] as? Bool == true
        && (baselineUnknown.data["added"] as? [Object])?.count == 2
        && baselineUnknown.data["removalsUnknown"] == nil
        && baselineUnknown.text.contains(
          "AX diff: 2 newly observed (baseline truncated), 0 removed, 0 changed")
        && baselineUnknown.text.contains("Baseline AX snapshot was truncated."))

    for reason in [TruncationReason.maxElements, .axError] {
      let diff = makeSnapshot(
        [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [reason]
      ).diff(from: baseline, id: "baseline-1")
      try require(
        (diff.data["removed"] as? [Object])?.isEmpty == true
          && diff.data["removalsUnknown"] as? Bool == true
          && diff.text.contains("AX diff: 0 added, removals unknown (truncated), 0 changed"))
    }

    // Window close confirmation across AX and CG lookup combinations.
    for (axErr, cgLookup, expected): (AXError, CGWindowOwnerLookup, Bool) in [
      (.success, .unavailable, false),
      (.success, .owned(42), false),
      (.success, .owned(99), true),
      (.success, .absent, true),
      (.invalidUIElement, .unavailable, true),
    ] {
      try require(
        isWindowCloseConfirmed(axRoleError: axErr, cgLookup: cgLookup, expectedPid: 42) == expected)
    }

    print("Passed offline timed-out AX diff checks")
  }

  static func checkSurfaceFixes() throws {
    let hostPid = getpid()
    let birth = try processBirthToken(pid: hostPid)
    let app = NativeApp(pid: hostPid)
    let appEl = appAX(hostPid)
    let listA = AXUIElementCreateApplication(20_001)
    let listB = AXUIElementCreateApplication(20_002)
    let goodA = AXUIElementCreateApplication(20_003)
    let gone = AXUIElementCreateApplication(20_004)
    let busyItem = AXUIElementCreateApplication(20_005)
    let goodB = AXUIElementCreateApplication(20_006)
    let busyList = AXUIElementCreateApplication(20_007)
    let titleBusy = AXUIElementCreateApplication(20_008)

    var readBusyList = false
    let children: (AXUIElement) throws -> [AXUIElement] = { el in
      if el == appEl { return [listA, busyList, listB] }
      if el == listA { return [goodA, gone, busyItem] }
      if el == listB { return [goodB] }
      if el == busyList {
        readBusyList = true
        throw RPCError(.actionFailed, "Busy Dock list", axError: .cannotComplete)
      }
      return []
    }
    let dock = try dockSnapshot(
      [:], deadline: nil, dock: app, children: children,
      readAttributes: { el, keys in
        var attrs = AXBatch(el, [])
        if el == gone {
          attrs.merge(keys, nil, status: .invalidUIElement)
          return attrs
        }
        if el == busyItem {
          attrs.merge(keys, nil, status: .cannotComplete)
          return attrs
        }
        for key in keys {
          let raw: CFTypeRef =
            switch key {
            case kAXRoleAttribute:
              ([listA, busyList, listB].contains(el) ? kAXListRole : kAXDockItemRole) as CFString
            case kAXTitleAttribute:
              el == goodA ? ("Finder" as CFString) : (el == goodB ? ("Mail" as CFString) : NSNull())
            case kAXEnabledAttribute: kCFBooleanTrue
            case kAXIsApplicationRunningAttribute: kCFBooleanFalse
            default: NSNull()
            }
          attrs.merge([key], [raw])
        }
        return attrs
      }, readActions: { _ in [kAXPressAction] })
    try require(
      readBusyList && dock.records.count == 2
        && dock.records.allSatisfy { $0["actions"] as? [String] == [kAXPressAction] }
        && dock.records.compactMap { $0["title"] as? String } == ["Finder", "Mail"]
        && dock.truncated && dock.truncation.reasons == [.axError])

    let titleBusyDock = try dockSnapshot(
      [:], deadline: nil, dock: app,
      children: { el in el == appEl ? [listA] : [titleBusy] },
      readAttributes: { el, keys in
        var attrs = AXBatch(el, [])
        for key in keys {
          if el == titleBusy && key == kAXTitleAttribute {
            attrs.merge([key], nil, status: .cannotComplete)
          } else if key == kAXRoleAttribute {
            attrs.merge([key], [(el == titleBusy ? kAXDockItemRole : kAXListRole) as CFString])
          } else {
            attrs.merge([key], [NSNull()])
          }
        }
        return attrs
      }, readActions: { _ in [] })
    try require(
      titleBusyDock.records.count == 1 && titleBusyDock.records[0]["title"] is NSNull
        && titleBusyDock.truncated && titleBusyDock.truncation.reasons == [.axError])

    // Menu capture bounds union owner root, submenu, and menu-item frames.
    let menuRoot = AXUIElementCreateApplication(21_001)
    let subMenu = AXUIElementCreateApplication(21_002)
    let menuItem = AXUIElementCreateApplication(21_003)
    let menuOwner = SurfaceOwner(
      pid: hostPid, birth: birth, bundleId: nil, appName: "Menus", root: menuRoot)
    var menuBirths = [pid_t: String?]()
    let menuSnapshot = SurfaceSnapshot(
      scope: .menus,
      elements: [
        "e1": SurfaceItem(
          owner: menuOwner,
          stored: makeStoredElement(
            el: menuItem, role: kAXMenuItemRole, hostPid: hostPid, remoteBirths: &menuBirths),
          subrole: nil)
      ],
      owners: [menuOwner], captureElements: [AXReference(wrappedValue: subMenu)])
    let frames: [AXUIElement: CGRect] = [
      menuRoot: CGRect(x: 0, y: 0, width: 100, height: 20),
      subMenu: CGRect(x: 250, y: 0, width: 150, height: 200),
      menuItem: CGRect(x: 410, y: 0, width: 40, height: 20),
    ]
    let menuBounds = try requireValue(
      SurfaceObservation.screenFrame(menuSnapshot, readFrame: { frames[$0] }))
    try require(
      menuBounds.minX == 0 && menuBounds.maxX == 450 && menuBounds.maxY == 200
        && menuBounds.width == 450 && menuBounds.height == 200)

    print("Passed Dock/list error resilience and menu capture bounds checks")
  }
}
