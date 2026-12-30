import AppKit
import os

extension NativeObservationTest {
  static func checkOCRPresentationRetry() async throws {
    let pid = getpid()
    let root = AXUIElementCreateApplication(pid)
    let bounds = CGRect(x: 300, y: 200, width: 500, height: 400)
    func window(_ presentation: CGRect, ax: CGRect? = nil, doc: String = "initial") -> NativeWindow
    {
      let cg = CGEntry(
        id: 7, pid: pid, frame: presentation, layer: 0, zOrder: nil, onScreen: true, name: nil)
      return NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: root, id: cg.id, cg: cg,
        role: kAXWindowRole, title: "Board", document: doc, frame: ax ?? bounds,
        minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    }
    let opening = window(bounds.insetBy(dx: 4, dy: 2))
    let stable = window(bounds)
    let moved = window(bounds, ax: bounds.offsetBy(dx: 5, dy: 0))
    let selector = try requireValue(LiveActionRef(["type": "click", "ref": ["ocr": "Card"]]))
    var captures = 0
    do {
      _ = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .milliseconds(100),
        resolveWindow: { _, _ in stable },
        ocrLookup: { _, _, _ in
          captures += 1
          if captures == 1 { throw OCRFrameChanged() }
          try await Task.sleep(for: .seconds(2))
          throw TestFailure("A retried OCR capture received a fresh budget")
        })
      throw TestFailure("Expired visual lookup succeeded")
    } catch let error as RPCError {
      try require(error.code == .targetNotFound && captures == 2)
    }
    func lookup(
      during: NativeWindow, next: NativeWindow, afterMiss: NativeWindow? = nil
    ) async throws -> VisualPointer {
      captures = 0
      let windows = OSAllocatedUnfairLock(
        initialState: [opening, next, afterMiss].compactMap { $0 }.makeIterator())
      let result = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .seconds(2),
        resolveWindow: { _, _ in try requireValue(windows.withLock { $0.next() }) },
        ocrLookup: { _, window, query in
          captures += 1
          let hit = OCRMatch(
            text: "Card", confidence: 1,
            frame: CGRect(x: captures * 10, y: 0, width: 5, height: 5))
          let page = OCRPage(lines: captures == 2 && afterMiss != nil ? [] : [hit])
          try await checkOCRPresentation(window, current: { _ in during.cg }) { target in
            try require(target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid)
            try require(
              window.cg?.frame == opening.cg?.frame, "Stable frames need no extra AX lookup")
            return during
          }
          return try page.uniqueMatch(query)
        })
      guard case .visual(let pointer) = result.match else {
        throw TestFailure("Missing visual match")
      }
      return pointer
    }
    let result = try await lookup(during: stable, next: stable)
    try require(
      captures == 2 && result.match.frame.minX == 20 && sameOCRWindow(result.window, stable))
    try expectRPCError(.targetChanged, "Presentation changed after lookup") {
      try result.validate { _, _ in opening }
    }
    // An ordinary miss leaves no point to protect. The next frame must use the new AX bounds.
    let later = try await lookup(during: stable, next: stable, afterMiss: moved)
    try require(captures == 3 && later.match.frame.minX == 30 && sameOCRWindow(later.window, moved))
    for (during, next) in [(moved, stable), (stable, moved), (window(bounds, doc: "new"), stable)] {
      do {
        _ = try await lookup(during: during, next: next)
        throw TestFailure("Retried a different window, document or AX frame")
      } catch let error as RPCError { try require(error.code == .targetChanged && captures == 1) }
    }
  }

  static func checkLiveLookupTransitions() async throws {
    let pid = getpid()
    let el = AXUIElementCreateApplication(pid)
    let window = NativeWindow(
      app: NativeApp(pid: pid), birth: try processBirthToken(pid: pid), el: el, id: 7, cg: nil,
      role: kAXWindowRole, title: "Browser", document: "about:blank", frame: nil,
      minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    // A batch can expire between resolving the table and starting AXRows work.
    var births = [pid_t: String?]()
    let table = StoredElement(
      el: el, role: kAXTableRole, enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &births)
    for kind in ["read_rows", "select_rows"] {
      let dispatch = ActionDispatch()
      var action: Object = ["type": kind, "allowFocus": false]
      if kind == "select_rows" { action["rowRefs"] = [["text": "Staging"]] }
      do {
        _ = try await dispatchAction(
          kind, action, window, SnapshotStore(), dispatch, liveMatch: .element(table),
          requestDeadline: .now(), onElement: { _ in })
        throw TestFailure("\(kind) ignored the expired request")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.axError == nil && !dispatch.sent)
      }
    }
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
    var button = AXBatch(el, [])
    button.merge(
      AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
      [
        kAXButtonRole as CFString, kCFNull, "Reload" as CFString, kCFNull, kCFNull,
        kCFNull, kCFBooleanTrue, kCFNull, kCFNull,
      ])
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
        readEmptyWebArea: { [seed = refreshed.map(AXBatch.Seed.init)] element in
          guard let attrs = seed?.makeBatch() else {
            TestFailure.record(TestFailure("Unexpected web area read"))
            return AXBatch(element, [])
          }
          return attrs
        }, wakeLazyAX: { _ in wake != nil })
      try require(!scan.truncated && !scan.liveMatches.isEmpty)
      return try ref.uniqueMatch(in: scan)
    }
    let missing = try await lookup(nil)
    let expired = try await lookup(now - .seconds(1))
    try require(
      missing == nil && expired == nil,
      "A missing document renderer cannot establish uniqueness, even after wake grace")
    let native = try await lookup(nil, lazyHost: false)
    try require(native != nil)

    let area = AXUIElementCreateApplication(Int32.max)
    let pageButton = AXUIElementCreateApplication(Int32.max - 1)
    var web = AXBatch(area, [])
    web.merge(
      AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
      [
        "AXWebArea" as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull,
        kCFBooleanTrue, kCFNull, [] as CFArray,
      ])
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    chrome.cachedPrefix[area] = web
    let unknown = try await lookup(nil, refreshed: web)
    web.merge([kAXLoadedAttribute], [kCFBooleanFalse])
    let loading = try await lookup(now - .seconds(1), refreshed: web)
    // A populated sibling cannot clear a pending area.
    let sibling = AXUIElementCreateApplication(Int32.max - 2)
    var populated = AXBatch(sibling, [])
    populated.merge(
      AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
      [
        "AXWebArea" as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, kCFBooleanTrue,
        kCFNull, [pageButton] as CFArray,
      ])
    var body = AXBatch(pageButton, [])
    body.merge(
      AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
      [
        kAXGroupRole as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, kCFBooleanTrue,
        kCFNull, [] as CFArray,
      ])
    chrome.cachedPrefix[sibling] = populated
    chrome.cachedPrefix[pageButton] = body
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[sibling, area] as CFArray])
    let mixed = try await lookup(nil, refreshed: web)
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    try require(unknown == nil && loading == nil && mixed == nil)
    web.merge([kAXLoadedAttribute], [kCFBooleanTrue])
    let blank = try await lookup(now + .seconds(1), refreshed: web)
    try require(blank != nil, "Loaded empty content must not delay a unique chrome control")

    // A page button appeared between reading the empty area and checking AXLoaded.
    web.merge([kAXChildrenAttribute], [[pageButton] as CFArray])
    chrome.cachedPrefix[pageButton] = button
    do {
      _ = try await lookup(nil, refreshed: web)
      throw TestFailure("A newly published duplicate must prevent dispatch")
    } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

    func recheck(_ key: String, _ value: CFTypeRef) throws -> ErrorCode? {
      var attrs = button
      attrs.merge([key], [value])
      do {
        try ref.recheck(&attrs)
        return nil
      } catch let error as RPCError { return error.code }
    }
    var invalid = AXError.invalidUIElement
    let recycled = try recheck(kAXRoleAttribute, requireValue(AXValueCreate(.axError, &invalid)))
    let relabeled = try recheck(kAXTitleAttribute, "Stop" as CFString)
    let disabled = try recheck(kAXEnabledAttribute, kCFBooleanFalse)
    var hoverButton = button
    hoverButton.merge([kAXEnabledAttribute], [kCFBooleanFalse])
    let hover = try requireValue(LiveActionRef(["type": "hover", "ref": ["text": "Reload"]]))
    try hover.recheck(&hoverButton)
    var denied = AXError.apiDisabled
    let permission = try recheck(kAXRoleAttribute, requireValue(AXValueCreate(.axError, &denied)))
    try ref.recheck(&button)
    try require(permission == .permissionDenied)
    try require(
      [recycled, relabeled, disabled].allSatisfy { $0 == .targetNotFound },
      "Expected a fresh lookup for stale, relabeled and disabled controls: \([recycled, relabeled, disabled])"
    )
  }

  static func checkOuterTableLookup() throws {
    guard let read = try LiveActionRef(["type": "read_rows"]),
      let select = try LiveActionRef(["type": "select_rows", "rowRefs": []])
    else { throw TestFailure("Row actions without refs must resolve the outer table") }
    let snapshot = try LiveActionRef(["type": "read_rows", "ref": "e1"])
    let unrelated = try LiveActionRef(["type": "click", "x": 1, "y": 2])
    try require(snapshot == nil && unrelated == nil)

    let window = AXUIElementCreateApplication(getpid())
    let table = AXUIElementCreateApplication(Int32.max)
    let nested = AXUIElementCreateApplication(Int32.max - 1)
    let outline = AXUIElementCreateApplication(Int32.max - 2)
    func node(_ el: AXUIElement, _ role: String, _ children: [AXUIElement], enabled: Bool = true)
      -> AXBatch
    {
      var attrs = AXBatch(el, [])
      attrs.merge(
        AXBatch.identity + [kAXEnabledAttribute, kAXChildrenAttribute],
        [
          role as CFString, kCFNull, enabled as CFBoolean, children as CFArray,
        ])
      return attrs
    }
    func scan(_ ref: LiveActionRef, _ children: [AXUIElement], limit: Int? = nil) throws -> Tree {
      var tree = try Tree(
        projection: AXProjection([:]), focused: nil, menu: false, renderLines: false,
        markWindow: nil, hostPid: getpid(), liveRef: ref, visitLimit: limit)
      tree.cachedPrefix = [
        window: node(window, kAXWindowRole, children),
        table: node(table, kAXTableRole, [nested]),
        nested: node(nested, kAXTableRole, []),
        outline: node(outline, kAXOutlineRole, [], enabled: false),
      ]
      tree.cachedPrefix[outline]?.merge([kAXChildrenAttribute], nil, status: .cannotComplete)
      tree.walk(window, depth: 0, indent: 0, web: false)
      return tree
    }

    let single = try scan(read, [table])
    let match = try read.uniqueMatch(in: single)
    try require(single.visitedCount == 2 && match?.el == table)
    let explicit = try requireValue(
      LiveActionRef(["type": "read_rows", "ref": ["role": kAXTableRole]]))
    try expectRPCError(.ambiguousTarget, "explicit refs include nested tables") {
      _ = try explicit.uniqueMatch(in: scan(explicit, [table]))
    }
    let disabled = try scan(select, [outline])
    let unavailable = try select.uniqueMatch(in: disabled)
    try require(
      !disabled.truncated && disabled.liveMatches.first?.el == outline && unavailable == nil)
    try expectRPCError(.ambiguousTarget, "disabled sibling outlines still count") {
      _ = try select.uniqueMatch(in: scan(select, [table, outline]))
    }
    try expectRPCError(.actionFailed, "incomplete sibling scan cannot prove uniqueness") {
      _ = try select.uniqueMatch(in: scan(select, [table, outline], limit: 2))
    }
    var recycled = node(table, kAXGroupRole, [])
    try expectRPCError(.targetNotFound, "table changed before dispatch") {
      try read.recheck(&recycled)
    }
  }

  static func checkWalkBudgetsAndTruncation() async throws {
    // Unfiltered vs filtered maxDepth and visitLimit decoupling.
    let unfiltered = try AXProjection([:])
    try require(unfiltered.maxDepth == 24)
    try require(unfiltered.effectiveVisitLimit() == 8_000)
    try require(unfiltered.effectiveVisitLimit(hasPredicate: true) == 50_000)

    let unfilteredLarge = try AXProjection(["maxElements": 1000])
    try require(unfilteredLarge.maxDepth == 24)
    try require(unfilteredLarge.effectiveVisitLimit() == 12_000)

    let filteredByQuery = try AXProjection(["query": "Authorize", "maxElements": 30])
    try require(filteredByQuery.maxDepth == 48)
    try require(filteredByQuery.effectiveVisitLimit() == 50_000)

    let filteredByRole = try AXProjection(["role": "AXButton", "maxElements": 10])
    try require(filteredByRole.maxDepth == 48)
    try require(filteredByRole.effectiveVisitLimit() == 50_000)

    let filteredExplicitDepth = try AXProjection(["query": "Authorize", "maxDepth": 24])
    try require(filteredExplicitDepth.maxDepth == 24)
    try require(filteredExplicitDepth.effectiveVisitLimit() == 50_000)

    let waitProjection = try AXProjection(["compact": false], defaultFilteredDepth: true)
    try require(waitProjection.maxDepth == 48)
    try require(waitProjection.effectiveVisitLimit(hasPredicate: true) == 50_000)

    // Deterministic AXProjection equality for diffFromSnapshotId.
    let queryDefault = try AXProjection(["query": "Save"])
    let queryDepth48 = try AXProjection(["query": "Save", "maxDepth": 48])
    let queryDepth24 = try AXProjection(["query": "Save", "maxDepth": 24])
    let roleDefault = try AXProjection(["role": "AXButton"])
    let roleDepth48 = try AXProjection(["role": "AXButton", "maxDepth": 48])
    let unfilteredDepth24 = try AXProjection(["maxDepth": 24])
    let unfilteredDepth48 = try AXProjection(["maxDepth": 48])
    try require(queryDefault == queryDepth48)
    try require(queryDefault != queryDepth24)
    try require(roleDefault == roleDepth48)
    try require(unfiltered == unfilteredDepth24)
    try require(unfiltered != unfilteredDepth48)

    // Observe scan deadline derivation and validation.
    let baseTime = ContinuousClock().now
    let defaultDeadline = try observeScanDeadline([:], now: baseTime)
    try require(
      defaultDeadline == baseTime.advanced(by: .milliseconds(AXWalkDefaults.observeScanBudgetMs)))
    let explicitDeadline = try observeScanDeadline(["timeoutMs": 3000], now: baseTime)
    try require(explicitDeadline == baseTime.advanced(by: .milliseconds(2500)))
    let shortDeadline = try observeScanDeadline(["timeoutMs": 250], now: baseTime)
    try require(shortDeadline == baseTime.advanced(by: .milliseconds(188)))
    let minDeadline = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    try require(minDeadline == baseTime.advanced(by: .milliseconds(1)))
    // Monotonicity across key adjacent inputs (no cliff at 500 -> 501 or 2000 -> 2001).
    let keyTimeouts = [100, 500, 501, 1000, 2000, 2001, 5000, 20000]
    var previousDeadline: ContinuousClock.Instant?
    for timeoutMs in keyTimeouts {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      try require(current > baseTime && current <= baseTime.advanced(by: .milliseconds(timeoutMs)))
      if let previousDeadline {
        try require(
          current > previousDeadline,
          "Expected observeScanDeadline to increase strictly at timeoutMs=\(timeoutMs)")
      }
      previousDeadline = current
    }
    var prevSweep = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    for timeoutMs in 2...2500 {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      try require(
        current >= prevSweep,
        "Expected observeScanDeadline to stay monotonic at timeoutMs=\(timeoutMs)")
      prevSweep = current
    }
    try expectInvalidArg(
      { _ = try observeScanDeadline(["timeoutMs": 0], now: baseTime) }, "zero timeoutMs")
    try expectInvalidArg(
      { _ = try observeScanDeadline(["timeoutMs": -5], now: baseTime) }, "negative timeoutMs")

    // Canonical TruncationReason raw values, ordering, deduplication, and merge.
    var tracker = TruncationTracker()
    try require(!tracker.isTruncated && tracker.rawValues.isEmpty)
    tracker.record(.maxDepth)
    tracker.record(.visitLimit)
    tracker.record(.maxDepth)
    var second = TruncationTracker()
    second.record(.visitLimit)
    second.record(.maxElements)
    second.record(.timeout)
    second.record(.axError)
    tracker.merge(second)
    try require(tracker.isTruncated)
    try require(
      tracker.rawValues == ["max_depth", "visit_limit", "max_elements", "timeout", "ax_error"],
      "Unexpected truncation reasons: \(tracker.rawValues)")

    // waitMatch / Tree with predicate must NOT cap at 600 non-matching elements.
    let predicate = try WaitPredicate(
      ["role": "AXButton", "title": "Authorize"], kind: "element_present")
    let dummyEl = AXUIElementCreateApplication(0)
    var waitTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: predicate, maxRecords: 600)
    try require(waitTree.visitLimit == 50_000)
    for i in 0..<700 {
      let role = i.isMultiple(of: 2) ? "AXStaticText" : "AXButton"
      let visible = waitTree.project(
        dummyEl, role: role, inWeb: true, childCount: 0, indent: 0, selectableRows: false)
      try require(!visible)
    }
    try require(waitTree.projectedCount == 0)
    try require(!waitTree.truncated && waitTree.truncatedReasons.isEmpty)
    try require(!waitTree.checkBudget())

    // The invalid element fails every attempted read. Projection-only slots must stay unread.
    let rowQuery = try AXProjection([
      "query": "AXRow", "matchMode": "exact", "includeBounds": true, "interactiveOnly": true,
    ])
    var queryTree = Tree(
      projection: rowQuery,
      focused: nil, menu: false, renderLines: true, markWindow: nil, hostPid: getpid())
    queryTree.waitPrefix = [:]
    let missed = queryTree.project(
      dummyEl, role: kAXCellRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
    try require(!missed && queryTree.projectedCount == 0 && !queryTree.truncated)
    let rejected = try requireValue(queryTree.waitPrefix?[dummyEl])
    try require(rejected.didRead(kAXTitleAttribute))
    do {
      _ = try rejected.checked(kAXTitleAttribute)
      throw TestFailure("The query must check the label before rejecting the cell")
    } catch is RPCError {}
    for key in [kAXPositionAttribute, kAXFocusedAttribute, kAXIndexAttribute, kAXSelectedAttribute]
    {
      try require(!rejected.didRead(key), "Unexpected projection read: \(key)")
    }
    let hit = queryTree.project(
      dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
    try require(hit && queryTree.projectedCount == 1 && queryTree.records.first?.ref == "e1")

    // Annotation alone needs interactivity, even with no filter or compact wrappers.
    var annotated = try Tree(
      projection: AXProjection(["compact": false]), focused: nil, menu: false, renderLines: false,
      markWindow: (AXUIElementCreateSystemWide(), .zero), hostPid: getpid())
    var row = AXBatch(dummyEl, [])
    var point = CGPoint(x: 8, y: 12)
    var size = CGSize(width: 80, height: 22)
    try row.merge(
      AXBatch.geometry,
      [requireValue(AXValueCreate(.cgPoint, &point)), requireValue(AXValueCreate(.cgSize, &size))])
    for selectable in [false, true] {
      let visible = annotated.project(
        dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0,
        selectableRows: selectable, base: row)
      try require(visible && annotated.records.last?.fields["settable"] as? Bool == false)
      try require(annotated.records.last?.fields["actions"] as? [String] == [])
    }
    try require(annotated.marks.map(\.ref) == ["e2"])

    // Tree.walk records max_elements, visit_limit, timeout, and ax_error accurately.
    var maxElTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), maxRecords: 0)
    maxElTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(maxElTree.truncated && maxElTree.truncatedReasons == [.maxElements])
    try require(maxElTree.visitedCount == 0)

    var visitCapTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), visitLimit: 0)
    visitCapTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(visitCapTree.truncated && visitCapTree.truncatedReasons == [.visitLimit])
    try require(visitCapTree.visitedCount == 0)

    var expiredTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: ContinuousClock().now - .milliseconds(1))
    expiredTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(expiredTree.truncated && expiredTree.truncatedReasons == [.timeout])
    try require(expiredTree.visitedCount == 0)

    var axErrTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid())
    axErrTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(axErrTree.truncated && axErrTree.truncatedReasons == [.axError])
    try require(axErrTree.visitedCount == 1)

    // waitMatch honors deadline and reports structured truncation reasons + visitedCount.
    let syntheticWindow = NativeWindow(
      app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
      el: dummyEl, id: 1, cg: nil, role: kAXWindowRole, title: "Test", document: nil, frame: nil,
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let timedOut = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now - .milliseconds(1))
    try require(timedOut.el == nil && timedOut.truncated)
    try require(timedOut.truncatedReasons == [.timeout] && timedOut.visitedCount == 0)

    let unreadable = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now + .seconds(5))
    try require(unreadable.el == nil && unreadable.truncated)
    try require(unreadable.truncatedReasons == [.axError] && unreadable.visitedCount == 1)

    // Tree.project rechecks deadline before accepting a wait match (no post-deadline match acceptance).
    let rolePredicate = try WaitPredicate(["role": "AXButton"], kind: "element_present")
    var expiredMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now - .milliseconds(1))
    let acceptedAfterDeadline = expiredMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(!acceptedAfterDeadline)
    try require(expiredMatchTree.records.isEmpty)
    try require(expiredMatchTree.truncated && expiredMatchTree.truncatedReasons == [.timeout])

    // Tree.project rechecks deadline again right before appending after trailing AX attribute reads.
    let midReadChecks = TestCounter()
    let midReadDeadline = baseTime.advanced(by: .milliseconds(10))
    var midReadExpiredTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate, deadline: midReadDeadline,
      now: {
        return midReadChecks.increment() == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    let acceptedMidReadTimeout = midReadExpiredTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(
      midReadChecks.value == 2, "Expected both pre- and post-attribute deadline checks to run")
    try require(!acceptedMidReadTimeout)
    try require(midReadExpiredTree.records.isEmpty)
    try require(midReadExpiredTree.projectedCount == 0)
    try require(midReadExpiredTree.truncated && midReadExpiredTree.truncatedReasons == [.timeout])

    var onTimeMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now + .seconds(5))
    let acceptedOnTime = onTimeMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(acceptedOnTime)
    try require(onTimeMatchTree.records.count == 1)
    try require(!onTimeMatchTree.truncated && onTimeMatchTree.truncatedReasons.isEmpty)

    // A non-matching final candidate whose AX read crosses the positive deadline must report
    // timeout truncation from waitMatchResult (never an untruncated absence), preserving earlier reasons.
    let titlePredicate = try WaitPredicate(["title": "DefinitelyMissing"], kind: "element_absent")
    let postDeadlineMissChecks = TestCounter()
    var postDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        return postDeadlineMissChecks.increment() == 1
          ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    postDeadlineMissTree.truncation.record(.maxDepth)
    try require(!postDeadlineMissTree.checkBudget())
    let missProjected = postDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(!missProjected && postDeadlineMissTree.records.isEmpty)
    let postDeadlineMiss = postDeadlineMissTree.waitMatchResult()
    try require(postDeadlineMiss.el == nil && postDeadlineMiss.truncated)
    try require(postDeadlineMiss.truncatedReasons == [.maxDepth, .timeout])

    // A zero-timeout probe still cannot confirm an unreadable title is absent.
    var nilDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate, deadline: nil)
    _ = nilDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    let nilDeadlineMiss = nilDeadlineMissTree.waitMatchResult()
    try require(nilDeadlineMiss.el == nil && nilDeadlineMiss.truncated)
    try require(nilDeadlineMiss.truncatedReasons == [.axError])

    // An empty AXWebArea followed by an on-time predicate match must not trigger the Chromium
    // AXManualAccessibility retry (which would discard the accepted match and risk timing out).
    let emptyWebMatchChecks = TestCounter()
    var emptyWebMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        return emptyWebMatchChecks.increment() <= 2
          ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    emptyWebMatchTree.emptyWebArea = true
    try require(emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let matchedAfterEmptyWeb = emptyWebMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(matchedAfterEmptyWeb && emptyWebMatchTree.records.count == 1)
    try require(!emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let preservedMatch = emptyWebMatchTree.waitMatchResult()
    try require(preservedMatch.el != nil && !preservedMatch.truncated)
    try require(preservedMatch.truncatedReasons.isEmpty)

    // Chromium hosts without any AXWebArea yet must still trigger lazy web AX wake until a
    // populated AXWebArea is observed (or a wait predicate already matched).
    var coldBrowserTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: baseTime.advanced(by: .milliseconds(10)), now: { baseTime })
    try require(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: false))
    try require(coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))
    coldBrowserTree.sawPopulatedWebArea = true
    try require(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))

    // Unfiltered surface/window scans ignore only known non-UI macOS system daemons
    // (ARDAgent, Universal Control) when windowless and returning cannotComplete; real windowless
    // menu-bar accessory apps (e.g. Amphetamine) or invalid roots remain reported in unavailable.
    try require(
      shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.RemoteDesktopAgent", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.if.Amphetamine", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: nil, activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .regular,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: true, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .failure))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: nil))
    let typedAXErr = RPCError(.actionFailed, "AX unavailable", axError: .cannotComplete)
    try require(typedAXErr.axError == .cannotComplete)
    try require(typedAXErr.json["axError"] == nil)

    // Unavailable surface owners record ax_error consistently for both observe (retain) and wait (match).
    let store = SnapshotStore()
    let unavailableEntry: Object = [
      "pid": pid_t(42),
      "error": ["code": "action_failed", "message": "AX unreadable"],
    ]
    for scope in [SurfaceScope.extras, .menus] {
      let surfaceObs = SurfaceObservation(
        snapshot: SurfaceSnapshot(scope: scope, elements: [:]),
        records: [], text: scope.rawValue, truncation: TruncationTracker(), visitedCount: 3,
        unavailable: [unavailableEntry])
      let retained = try surfaceObs.observation.retain(in: store)
      try require(retained["truncated"] as? Bool == true)
      try require(retained["truncatedReasons"] as? [String] == ["ax_error"])
      try require((retained["unavailable"] as? [Object])?.count == 1)
      let waited = surfaceObs.match(rolePredicate)
      try require(waited.el == nil && waited.truncated)
      try require(waited.truncatedReasons == [.axError] && waited.visitedCount == 3)
    }
    var timedOutTracker = TruncationTracker()
    timedOutTracker.record(.timeout)
    let partialMenus = SurfaceObservation(
      snapshot: SurfaceSnapshot(scope: .menus, elements: [:]),
      records: [], text: "Menus", truncation: timedOutTracker, visitedCount: 5,
      unavailable: [unavailableEntry])
    let retainedPartial = try partialMenus.observation.retain(in: store)
    try require(retainedPartial["truncated"] as? Bool == true)
    try require(retainedPartial["truncatedReasons"] as? [String] == ["timeout", "ax_error"])
    try require((retainedPartial["unavailable"] as? [Object])?.count == 1)
    let waitedPartial = partialMenus.match(rolePredicate)
    try require(waitedPartial.el == nil && waitedPartial.truncated)
    try require(waitedPartial.truncatedReasons == [.timeout, .axError])

    // SurfaceObservation.match rejects matches on timed-out scans or expired deadlines, while
    // preserving zero-timeout single-probe matching when deadline == nil and scan did not time out.
    let hostPid = getpid()
    let hostBirth = try processBirthToken(pid: hostPid)
    let surfaceEl = AXUIElementCreateApplication(hostPid)
    var surfaceRemoteBirths = [pid_t: String?]()
    let surfaceOwner = SurfaceOwner(
      pid: hostPid, birth: hostBirth, bundleId: "com.example.test", appName: "Test",
      root: surfaceEl)
    let surfaceStored = StoredElement(
      el: surfaceEl, role: "AXButton", enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &surfaceRemoteBirths)
    let surfaceSnap = SurfaceSnapshot(
      scope: .menus,
      elements: ["e1": SurfaceItem(owner: surfaceOwner, stored: surfaceStored, subrole: nil)])
    let surfaceRecord: Object = [
      "ref": "e1", "role": "AXButton", "title": "Save", "enabled": true,
    ]

    let timedOutSurfaceWithMatch = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus",
      truncation: timedOutTracker, visitedCount: 1)
    let rejectedAlreadyTimedOut = timedOutSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime })
    try require(rejectedAlreadyTimedOut.el == nil && rejectedAlreadyTimedOut.truncated)
    try require(rejectedAlreadyTimedOut.truncatedReasons == [.timeout])

    // Zero-timeout single probe (deadline == nil) still returns a match already present in retained records,
    // while preserving timeout truncation on a miss so element_absent cannot succeed from a partial scan.
    let acceptedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(rolePredicate, deadline: nil)
    try require(acceptedTimedOutNilDeadline.el != nil && !acceptedTimedOutNilDeadline.truncated)
    let missPredicate = try WaitPredicate(["role": "AXTextField"], kind: "element_present")
    let missedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(missPredicate, deadline: nil)
    try require(missedTimedOutNilDeadline.el == nil && missedTimedOutNilDeadline.truncated)
    try require(missedTimedOutNilDeadline.truncatedReasons == [.timeout])

    let cleanSurfaceWithMatch = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus",
      truncation: TruncationTracker(), visitedCount: 1)
    let rejectedExpiredDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime, now: { baseTime.advanced(by: .milliseconds(1)) })
    try require(rejectedExpiredDeadline.el == nil && rejectedExpiredDeadline.truncated)
    try require(rejectedExpiredDeadline.truncatedReasons == [.timeout])

    var surfaceChecks = 0
    let rejectedMidMatchDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        surfaceChecks += 1
        return surfaceChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    try require(surfaceChecks == 2)
    try require(rejectedMidMatchDeadline.el == nil && rejectedMidMatchDeadline.truncated)
    try require(rejectedMidMatchDeadline.truncatedReasons == [.timeout])

    let acceptedSingleProbe = cleanSurfaceWithMatch.match(rolePredicate, deadline: nil)
    try require(acceptedSingleProbe.el != nil && !acceptedSingleProbe.truncated)
    try require(acceptedSingleProbe.truncatedReasons.isEmpty)

    let acceptedBeforeDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime })
    try require(acceptedBeforeDeadline.el != nil && !acceptedBeforeDeadline.truncated)
    try require(acceptedBeforeDeadline.truncatedReasons.isEmpty)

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
      let stored = StoredElement(
        el: el, role: "AXButton", enabled: true, secure: false, inWebArea: false,
        hostPid: hostPid, remoteBirths: &remoteBirths)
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
        root: windowEl, projection: projection, records: records,
        truncated: truncated, truncatedReasons: truncatedReasons)
    }

    let baseline = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elB, title: "Beta"),
      observed("e3", elC, title: "Gamma"),
    ])

    // The read fails before the renderer wake wait. Reach the deadline after the wait,
    // before the next walk can record a timeout on its own.
    let deadline = ContinuousClock.now
    let clockReads = TestCounter()
    let pendingTree = Tree(
      projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: hostPid, deadline: deadline,
      now: {
        return clockReads.increment() <= 4 ? deadline - .milliseconds(1) : deadline
      })
    let window = NativeWindow(
      app: NativeApp(pid: hostPid), birth: birth, el: windowEl, id: 7, cg: nil, role: kAXWindowRole,
      title: "Chromium fixture", document: "https://example.com", frame: nil,
      minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    var wakeUntil: ContinuousClock.Instant? = deadline + .seconds(1)
    let rendererTimedOut = try await pendingTree.collect(
      root: AXUIElementCreateApplication(Int32.max), window: window, web: false, manual: false,
      lazyWebWakeUntil: &wakeUntil, isLazyHost: { _ in true }, wakeLazyAX: { _ in false })
    try require(rendererTimedOut.truncatedReasons.contains(.axError))
    try require(rendererTimedOut.truncatedReasons.contains(.timeout))
    try require(rendererTimedOut.truncatedReasons.contains(.webContentNotReady))
    try require(TruncationReason.webContentNotReady.rawValue == "web_content_not_ready")
    let rendererDiff = makeSnapshot(
      rendererTimedOut.records, truncated: rendererTimedOut.truncated,
      truncatedReasons: rendererTimedOut.truncatedReasons
    ).diff(from: baseline, id: "baseline-1")
    try require(rendererDiff.data["removalsUnknown"] as? Bool == true)
    try require((rendererDiff.data["removed"] as? [Object])?.isEmpty == true)

    // Timed-out partial scan of an unchanged tree must not claim unvisited elements were removed.
    let timedOutUnchanged = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.timeout])
    try require(timedOutUnchanged.truncatedReasons.contains(.timeout))
    let unchangedDiff = timedOutUnchanged.diff(from: baseline, id: "baseline-1")
    try require((unchangedDiff.data["added"] as? [Object])?.isEmpty == true)
    try require((unchangedDiff.data["removed"] as? [Object])?.isEmpty == true)
    try require((unchangedDiff.data["changed"] as? [Object])?.isEmpty == true)
    try require(unchangedDiff.data["removalsUnknown"] as? Bool == true)
    try require(
      unchangedDiff.text.contains("AX diff: 0 added, removals unknown (timed out), 0 changed"))
    try require(unchangedDiff.text.contains("New AX snapshot was truncated."))

    // Timed-out partial scan still reports visited added and changed elements while suppressing removals.
    let timedOutMutated = makeSnapshot(
      [
        observed("e1", elA, title: "Alpha Updated"),
        observed("e2", elD, title: "Delta"),
      ], truncated: true, truncatedReasons: [.timeout])
    let mutatedDiff = timedOutMutated.diff(from: baseline, id: "baseline-1")
    try require((mutatedDiff.data["added"] as? [Object])?.count == 1)
    try require((mutatedDiff.data["changed"] as? [Object])?.count == 1)
    try require((mutatedDiff.data["removed"] as? [Object])?.isEmpty == true)
    try require(mutatedDiff.data["removalsUnknown"] as? Bool == true)
    try require(
      mutatedDiff.text.contains("AX diff: 1 added, removals unknown (timed out), 1 changed"))
    try require(mutatedDiff.text.contains("Changed refs: e1"))

    // Non-timeout scans preserve normal removal reporting without removalsUnknown.
    let completeRemoved = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elC, title: "Gamma"),
    ])
    let normalDiff = completeRemoved.diff(from: baseline, id: "baseline-1")
    try require((normalDiff.data["removed"] as? [Object])?.count == 1)
    try require(normalDiff.data["removalsUnknown"] == nil)
    try require(normalDiff.text.contains("AX diff: 0 added, 1 removed, 0 changed"))

    let truncatedBaseline = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true,
      truncatedReasons: [.maxElements])
    let baselineUnknown = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elB, title: "Beta"),
      observed("e3", elC, title: "Gamma"),
    ]).diff(from: truncatedBaseline, id: "baseline-1")
    try require(baselineUnknown.data["additionsUnknown"] as? Bool == true)
    try require((baselineUnknown.data["added"] as? [Object])?.count == 2)
    try require(baselineUnknown.data["removalsUnknown"] == nil)
    try require(
      baselineUnknown.text.contains(
        "AX diff: 2 newly observed (baseline truncated), 0 removed, 0 changed"))
    try require(baselineUnknown.text.contains("Baseline AX snapshot was truncated."))

    for reason in [TruncationReason.maxElements, .axError] {
      let nonTimeoutTruncated = makeSnapshot(
        [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [reason])
      let nonTimeoutTruncatedDiff = nonTimeoutTruncated.diff(from: baseline, id: "baseline-1")
      try require((nonTimeoutTruncatedDiff.data["removed"] as? [Object])?.isEmpty == true)
      try require(nonTimeoutTruncatedDiff.data["removalsUnknown"] as? Bool == true)
      try require(
        nonTimeoutTruncatedDiff.text.contains(
          "AX diff: 0 added, removals unknown (truncated), 0 changed"))
    }

    // Window close confirmation must not report closed on inconclusive CG lookup while AX is valid.
    try require(
      !isWindowCloseConfirmed(axRoleError: .success, cgLookup: .unavailable, expectedPid: 42),
      "Inconclusive CG lookup must not confirm closure")
    try require(
      !isWindowCloseConfirmed(axRoleError: .success, cgLookup: .owned(42), expectedPid: 42),
      "Same-PID CG owner must not confirm closure")
    try require(
      isWindowCloseConfirmed(axRoleError: .success, cgLookup: .owned(99), expectedPid: 42),
      "Different-PID CG owner confirms closure")
    try require(
      isWindowCloseConfirmed(axRoleError: .success, cgLookup: .absent, expectedPid: 42),
      "Authoritative CG absence confirms closure")
    try require(
      isWindowCloseConfirmed(
        axRoleError: .invalidUIElement, cgLookup: .unavailable, expectedPid: 42),
      "AX invalidation confirms closure even when CG lookup is unavailable")

    print("Passed offline timed-out AX diff checks")
  }

  static func checkSurfaceFixes() throws {
    let hostPid = getpid()
    let birth = try processBirthToken(pid: hostPid)
    // Dock scans skip destroyed items and unreadable lists/items without losing readable siblings.
    let app = NativeApp(pid: hostPid)
    let appEl = appAX(hostPid)
    let listA = AXUIElementCreateApplication(20_001)
    let listB = AXUIElementCreateApplication(20_002)
    let goodA = AXUIElementCreateApplication(20_003)
    let gone = AXUIElementCreateApplication(20_004)
    let busyItem = AXUIElementCreateApplication(20_005)
    let goodB = AXUIElementCreateApplication(20_006)
    let busyList = AXUIElementCreateApplication(20_007)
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
    let readDock: (AXUIElement, [String]) -> AXBatch = { el, keys in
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
        let raw: CFTypeRef? =
          switch key {
          case kAXRoleAttribute:
            ([listA, busyList, listB].contains(el) ? kAXListRole : kAXDockItemRole) as CFString
          case kAXTitleAttribute:
            el == goodA ? ("Finder" as CFString) : (el == goodB ? ("Mail" as CFString) : nil)
          case kAXEnabledAttribute:
            kCFBooleanTrue
          case kAXIsApplicationRunningAttribute:
            kCFBooleanFalse
          default:
            nil
          }
        if let raw {
          attrs.merge([key], [raw])
        } else {
          attrs.merge([key], [NSNull()])
        }
      }
      return attrs
    }
    let dock = try dockSnapshot(
      [:], deadline: nil, dock: app, children: children, readAttributes: readDock,
      readActions: { _ in [kAXPressAction] })
    try require(readBusyList, "The busy list must fail during AXChildren, not role discovery")
    try require(dock.records.count == 2, "Dock must retain readable sibling items")
    try require(dock.records.allSatisfy { $0["actions"] as? [String] == [kAXPressAction] })
    try require(dock.records.compactMap { $0["title"] as? String } == ["Finder", "Mail"])
    try require(dock.truncated && dock.truncation.reasons == [.axError])

    let titleBusy = AXUIElementCreateApplication(20_008)
    let readTitleBusy: (AXUIElement, [String]) -> AXBatch = { el, keys in
      var attrs = AXBatch(el, [])
      for key in keys {
        if el == titleBusy && key == kAXTitleAttribute {
          attrs.merge([key], nil, status: .cannotComplete)
        } else if el == titleBusy || el == listA {
          let raw: CFTypeRef =
            key == kAXRoleAttribute
            ? ((el == listA ? kAXListRole : kAXDockItemRole) as CFString) : NSNull()
          attrs.merge([key], [raw])
        } else if key == kAXRoleAttribute {
          attrs.merge([key], [kAXListRole as CFString])
        } else {
          attrs.merge([key], [NSNull()])
        }
      }
      return attrs
    }
    let titleBusyDock = try dockSnapshot(
      [:], deadline: nil, dock: app,
      children: { el in el == appEl ? [listA] : [titleBusy] },
      readAttributes: readTitleBusy, readActions: { _ in [] })
    try require(titleBusyDock.records.count == 1)
    try require(titleBusyDock.records[0]["title"] is NSNull)
    try require(titleBusyDock.truncated && titleBusyDock.truncation.reasons == [.axError])

    // Menu capture bounds include submenu and menu-item frames beyond the owner root.
    let menuRoot = AXUIElementCreateApplication(21_001)
    let subMenu = AXUIElementCreateApplication(21_002)
    let menuItem = AXUIElementCreateApplication(21_003)
    let menuOwner = SurfaceOwner(
      pid: hostPid, birth: birth, bundleId: nil, appName: "Menus", root: menuRoot)
    var menuBirths = [pid_t: String?]()
    let menuStored = StoredElement(
      el: menuItem, role: kAXMenuItemRole, enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &menuBirths)
    let menuSnapshot = SurfaceSnapshot(
      scope: .menus,
      elements: ["e1": SurfaceItem(owner: menuOwner, stored: menuStored, subrole: nil)],
      owners: [menuOwner], captureElements: [AXReference(wrappedValue: subMenu)])
    let frames: [AXUIElement: CGRect] = [
      menuRoot: CGRect(x: 0, y: 0, width: 100, height: 20),
      subMenu: CGRect(x: 250, y: 0, width: 150, height: 200),
      menuItem: CGRect(x: 410, y: 0, width: 40, height: 20),
    ]
    let menuBounds = try requireValue(
      SurfaceObservation.screenFrame(menuSnapshot, readFrame: { frames[$0] }))
    try require(menuBounds.minX == 0 && menuBounds.maxX == 450 && menuBounds.maxY == 200)
    try require(menuBounds.width == 450 && menuBounds.height == 200)

    print("Passed Dock/list error resilience and menu capture bounds checks")
  }
}
