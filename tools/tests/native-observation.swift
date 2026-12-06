import AppKit
import Carbon.HIToolbox

@main enum NativeObservationTest {
  static func main() throws {
    checkDisplayRects()
    checkAXLines()
    try checkElementProcessPins()
    try checkTextMatchingAndFilters()
    try checkWaitPredicates()
    try checkWalkBudgetsAndTruncation()
    try checkTimedOutDiff()
    print(
      "Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs"
    )
  }

  private static func checkElementProcessPins() throws {
    let hostPid = getpid()
    let remotePid = getppid()
    var remoteBirths = [pid_t: String?]()
    func store(_ pid: pid_t) -> StoredElement {
      StoredElement(
        el: AXUIElementCreateApplication(pid), role: kAXApplicationRole, enabled: nil,
        secure: false, inWebArea: false, hostPid: hostPid, remoteBirths: &remoteBirths)
    }
    let host = store(hostPid)
    precondition(host.pid == hostPid && host.birthToken == nil && remoteBirths.isEmpty)
    let remote = store(remotePid)
    let birth = try processBirthToken(pid: remotePid)
    precondition(remote.pid == remotePid && remote.birthToken == birth)
    precondition(remoteBirths.keys.count == 1 && (remoteBirths[remotePid] ?? nil) == birth)
    print("Passed offline AX process pins: actual element PID and remote-only birth token")
  }

  private static func checkDisplayRects() {
    let primaryHeight: CGFloat = 900
    let cases: [(String, CGRect, CGRect, CGRect)] = [
      // AppKit visible rect, expected global visible rect, and containing display bounds.
      (
        "primary", CGRect(x: 0, y: 48, width: 1440, height: 828),
        CGRect(x: 0, y: 24, width: 1440, height: 828),
        CGRect(x: 0, y: 0, width: 1440, height: 900)
      ),
      (
        "above", CGRect(x: 120, y: 900, width: 1280, height: 776),
        CGRect(x: 120, y: -776, width: 1280, height: 776),
        CGRect(x: 120, y: -800, width: 1280, height: 800)
      ),
      (
        "below", CGRect(x: 120, y: -800, width: 1280, height: 776),
        CGRect(x: 120, y: 924, width: 1280, height: 776),
        CGRect(x: 120, y: 900, width: 1280, height: 800)
      ),
      (
        "side by side", CGRect(x: -1280, y: 50, width: 1280, height: 776),
        CGRect(x: -1280, y: 74, width: 1280, height: 776),
        CGRect(x: -1280, y: 50, width: 1280, height: 800)
      ),
    ]
    for (placement, appKitVisible, expected, displayBounds) in cases {
      let visible = topLeftDisplayRect(appKitVisible, primaryHeight: primaryHeight)
      precondition(visible == expected, "\(placement): expected \(expected), got \(visible)")
      precondition(displayBounds.contains(visible), "\(placement): visible rect is outside display")
    }
  }

  private static func checkAXLines() {
    func check(_ fields: Object, role: String = "AXButton", equals expected: String) {
      let line = AXText.treeLine(
        ref: "e1", role: role, fields: fields, notificationContainer: false, frame: nil, indent: 1)
      precondition(
        line == expected, "Expected \(expected.debugDescription), got \(line.debugDescription)")
    }
    check(
      ["identifier": "save-btn", "actions": ["AXPress"], "enabled": false],
      equals: #"  [e1] AXButton id="save-btn" (AXPress, disabled)"#)
    check(
      ["identifier": "Save", "title": "Save", "enabled": true], equals: #"  [e1] AXButton "Save""#)
    check(["identifier": "", "enabled": NSNull()], equals: "  [e1] AXButton")
    check(
      ["title": "Save As", "cmdChar": "S", "cmdModifiers": 1], role: "AXMenuItem",
      equals: #"  [e1] AXMenuItem "Save As" shortcut=⇧⌘S"#)
    check(
      ["cmdChar": "S", "cmdModifiers": 7], role: "AXMenuItem",
      equals: "  [e1] AXMenuItem shortcut=⌃⌥⇧⌘S")
    check(
      ["cmdChar": "", "cmdGlyph": kMenuReturnGlyph, "cmdModifiers": 14], role: "AXMenuItem",
      equals: "  [e1] AXMenuItem shortcut=⌃⌥↩")
    check(
      ["cmdGlyph": kMenuLeftArrowGlyph], role: "AXMenuItem", equals: "  [e1] AXMenuItem shortcut=⌘←"
    )
    check(
      ["title": "No Shortcut", "cmdModifiers": 0], role: "AXMenuItem",
      equals: #"  [e1] AXMenuItem "No Shortcut""#)
    let file = AXText.dockLine(
      ref: "e1", fields: ["title": "Example", "url": "file:///Applications/My%20App.app"],
      frame: nil)
    precondition(file == #"[e1] Example url="/Applications/My App.app""#, "Dock file URL: \(file)")
    let web = AXText.dockLine(
      ref: "e2", fields: ["title": "Example", "url": "https://example.com/"], frame: nil)
    precondition(web == #"[e2] Example url="https://example.com/""#, "Dock web URL: \(web)")
    let noURL = AXText.dockLine(
      ref: "e3", fields: ["title": "Example", "url": NSNull()], frame: nil)
    precondition(noURL == "[e3] Example", "Unexpected Dock URL: \(noURL)")
    let disabledDock = AXText.dockLine(
      ref: "e4", fields: ["title": "Trash", "enabled": false], frame: nil)
    precondition(disabledDock == "[e4] Trash (disabled)", "Disabled Dock item: \(disabledDock)")
    let extrasDisabled = AXText.extrasLine(
      ref: "e1", appName: "Control Center", pid: 42, role: kAXMenuBarItemRole,
      fields: [
        "title": "Wi-Fi", "identifier": "com.apple.wifi", "actions": ["AXPress"], "enabled": false,
      ],
      frame: nil)
    precondition(
      extrasDisabled
        == #"[e1] Control Center pid=42 "Wi-Fi" id="com.apple.wifi" (AXPress, disabled)"#,
      "Extras disabled line: \(extrasDisabled)")
    let extrasEmpty = AXText.extrasLine(
      ref: "e2", appName: "Clock", pid: 43, role: kAXMenuBarItemRole,
      fields: ["title": "10:00", "identifier": "10:00", "actions": [String](), "enabled": true],
      frame: nil)
    precondition(
      extrasEmpty == #"[e2] Clock pid=43 "10:00""#,
      "Extras clean line: \(extrasEmpty)")
  }

  private static func expectInvalidArg(_ block: () throws -> Void, _ label: String) {
    do {
      try block()
      preconditionFailure("Expected invalid_argument for \(label)")
    } catch let error as RPCError {
      precondition(
        error.code == .invalidArgument,
        "Expected invalid_argument for \(label), got \(error.code.rawValue)")
    } catch {
      preconditionFailure("Expected RPCError for \(label), got \(error)")
    }
  }

  private static func checkTextMatchingAndFilters() throws {
    // Empty query always fails across all modes and case settings, even against empty candidates.
    for mode in [TextMatchMode.contains, .exact, .prefix] {
      for caseSensitive in [false, true] {
        precondition(
          !matchesText(["", "Save", nil], query: "", mode: mode, caseSensitive: caseSensitive),
          "Empty query must not match for \(mode) caseSensitive=\(caseSensitive)")
      }
    }

    // Candidates are tested individually, never concatenated.
    precondition(!matchesText(["Save", "As"], query: "Save As", mode: .contains, caseSensitive: false))
    precondition(!matchesText(["Save", "As"], query: "veA", mode: .contains, caseSensitive: false))

    // Case-insensitive modes (observe).
    precondition(matchesText([nil, "Save As"], query: "ave a", mode: .contains, caseSensitive: false))
    precondition(!matchesText(["Save As"], query: "save", mode: .exact, caseSensitive: false))
    precondition(matchesText(["Save", "Save As"], query: "save", mode: .exact, caseSensitive: false))
    precondition(matchesText(["Save As"], query: "save", mode: .prefix, caseSensitive: false))
    precondition(!matchesText(["AutoSave"], query: "save", mode: .prefix, caseSensitive: false))

    // Case-sensitive modes (wait).
    precondition(matchesText(["Save As"], query: "Save", mode: .contains, caseSensitive: true))
    precondition(!matchesText(["Save As"], query: "save", mode: .contains, caseSensitive: true))
    precondition(matchesText(["Save"], query: "Save", mode: .exact, caseSensitive: true))
    precondition(!matchesText(["Save"], query: "save", mode: .exact, caseSensitive: true))
    precondition(!matchesText(["Save As"], query: "Save", mode: .exact, caseSensitive: true))
    precondition(matchesText(["Save As"], query: "Save", mode: .prefix, caseSensitive: true))
    precondition(!matchesText(["Save As"], query: "save", mode: .prefix, caseSensitive: true))
    precondition(!matchesText(["AutoSave"], query: "Save", mode: .prefix, caseSensitive: true))

    // AXFilter: exact role (never substring) + query + matchMode.
    let buttonOnly = try AXFilter(["role": "AXButton"])
    precondition(buttonOnly.matches(role: "AXButton", candidates: ["OK"]))
    precondition(!buttonOnly.matches(role: "AXRadioButton", candidates: ["OK"]))

    let exactButton = try AXFilter(["role": "AXButton", "query": "save", "matchMode": "exact"])
    precondition(exactButton.matches(role: "AXButton", candidates: ["Save", nil, "AXButton"]))
    precondition(!exactButton.matches(role: "AXButton", candidates: ["Save As", nil, "AXButton"]))
    precondition(!exactButton.matches(role: "AXRadioButton", candidates: ["Save", nil, "AXRadioButton"]))

    let prefixSubrole = try AXFilter(["query": "axclose", "matchMode": "prefix"])
    precondition(prefixSubrole.matches(role: "AXButton", candidates: [nil, "AXCloseButton"]))
    precondition(!prefixSubrole.matches(role: "AXButton", candidates: [nil, "MyAXCloseButton"]))

    // AXProjection equality: omitted matchMode and explicit "contains" normalize identically.
    let baselineDefault = try AXProjection(["query": "Save", "role": "AXButton"])
    let baselineExplicit = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "contains",
    ])
    let differentMode = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "exact",
    ])
    let differentRole = try AXProjection(["query": "Save", "role": "AXLink"])
    precondition(baselineDefault == baselineExplicit)
    precondition(baselineDefault != differentMode)
    precondition(baselineDefault != differentRole)

    expectInvalidArg({ _ = try AXProjection(["role": ""]) }, "empty role")
    expectInvalidArg({ _ = try AXProjection(["role": 42]) }, "non-string role")
    expectInvalidArg({ _ = try AXProjection(["query": 42]) }, "non-string query")
    expectInvalidArg({ _ = try AXProjection(["matchMode": "regex"]) }, "invalid matchMode")
    expectInvalidArg({ _ = try AXProjection(["matchMode": true]) }, "boolean matchMode")
    print("Passed offline text matching, AXFilter, and AXProjection equality checks")
  }

  private static func checkWaitPredicates() throws {
    // Omitted matchMode stays case-sensitive contains on text and exact on title.
    let omitted = try WaitPredicate(["text": "Save"], kind: "element_present")
    precondition(omitted.matchMode == .contains)
    precondition(omitted.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))
    precondition(!omitted.matches(title: "save as", desc: nil, id: nil, value: nil, enabled: true))

    // Explicit matchMode governs text (case-sensitive) without relaxing exact title matching.
    let exactText = try WaitPredicate(
      ["text": "Save", "matchMode": "exact"], kind: "element_present")
    precondition(exactText.matches(title: "Save", desc: nil, id: nil, value: nil, enabled: true))
    precondition(!exactText.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))
    precondition(!exactText.matches(title: "save", desc: nil, id: nil, value: nil, enabled: true))

    let prefixWithTitle = try WaitPredicate(
      ["title": "Export", "text": "doc-", "matchMode": "prefix"], kind: "element_enabled")
    precondition(
      prefixWithTitle.matches(title: "Export", desc: nil, id: "doc-1", value: nil, enabled: true))
    precondition(
      !prefixWithTitle.matches(title: "Export PDF", desc: nil, id: "doc-1", value: nil, enabled: true))
    precondition(
      !prefixWithTitle.matches(title: "Export", desc: nil, id: "my-doc-1", value: nil, enabled: true))

    // Empty text never matches even with exact or prefix.
    for mode in ["contains", "exact", "prefix"] {
      let empty = try WaitPredicate(["text": "", "matchMode": mode], kind: "element_present")
      precondition(!empty.matches(title: "", desc: "", id: "", value: "", enabled: true))
    }

    // Strict type check on text and scope/text requirements for matchMode.
    expectInvalidArg(
      { _ = try WaitPredicate(["text": 123], kind: "element_present") }, "non-string wait text")
    expectInvalidArg(
      { _ = try WaitPredicate(["title": "Save", "matchMode": "exact"], kind: "element_present") },
      "matchMode without text")
    expectInvalidArg(
      { _ = try WaitPredicate(["text": "Save", "matchMode": "regex"], kind: "element_present") },
      "invalid wait matchMode")
    for nonElementKind in ["window_present", "window_absent", "title_contains", "document_contains"]
    {
      expectInvalidArg(
        { _ = try WaitPredicate(["text": "Save", "matchMode": "exact"], kind: nonElementKind) },
        "matchMode on \(nonElementKind)")
    }
    print("Passed offline WaitPredicate matchMode and strict validation checks")
  }

  private static func checkWalkBudgetsAndTruncation() throws {
    // Unfiltered vs filtered maxDepth and visitLimit decoupling.
    let unfiltered = try AXProjection([:])
    precondition(unfiltered.maxDepth == 24)
    precondition(unfiltered.effectiveVisitLimit() == 8_000)
    precondition(unfiltered.effectiveVisitLimit(hasPredicate: true) == 50_000)

    let unfilteredLarge = try AXProjection(["maxElements": 1000])
    precondition(unfilteredLarge.maxDepth == 24)
    precondition(unfilteredLarge.effectiveVisitLimit() == 12_000)

    let filteredByQuery = try AXProjection(["query": "Authorize", "maxElements": 30])
    precondition(filteredByQuery.maxDepth == 48)
    precondition(filteredByQuery.effectiveVisitLimit() == 50_000)

    let filteredByRole = try AXProjection(["role": "AXButton", "maxElements": 10])
    precondition(filteredByRole.maxDepth == 48)
    precondition(filteredByRole.effectiveVisitLimit() == 50_000)

    let filteredExplicitDepth = try AXProjection(["query": "Authorize", "maxDepth": 24])
    precondition(filteredExplicitDepth.maxDepth == 24)
    precondition(filteredExplicitDepth.effectiveVisitLimit() == 50_000)

    let waitProjection = try AXProjection(["compact": false], defaultFilteredDepth: true)
    precondition(waitProjection.maxDepth == 48)
    precondition(waitProjection.effectiveVisitLimit(hasPredicate: true) == 50_000)

    // Deterministic AXProjection equality for diffFromSnapshotId.
    let queryDefault = try AXProjection(["query": "Save"])
    let queryDepth48 = try AXProjection(["query": "Save", "maxDepth": 48])
    let queryDepth24 = try AXProjection(["query": "Save", "maxDepth": 24])
    let roleDefault = try AXProjection(["role": "AXButton"])
    let roleDepth48 = try AXProjection(["role": "AXButton", "maxDepth": 48])
    let unfilteredDepth24 = try AXProjection(["maxDepth": 24])
    let unfilteredDepth48 = try AXProjection(["maxDepth": 48])
    precondition(queryDefault == queryDepth48)
    precondition(queryDefault != queryDepth24)
    precondition(roleDefault == roleDepth48)
    precondition(unfiltered == unfilteredDepth24)
    precondition(unfiltered != unfilteredDepth48)

    // Observe scan deadline derivation and validation.
    let baseTime = ContinuousClock().now
    let defaultDeadline = try observeScanDeadline([:], now: baseTime)
    precondition(defaultDeadline == baseTime.advanced(by: .milliseconds(AXWalkDefaults.observeScanBudgetMs)))
    let explicitDeadline = try observeScanDeadline(["timeoutMs": 3000], now: baseTime)
    precondition(explicitDeadline == baseTime.advanced(by: .milliseconds(2500)))
    let shortDeadline = try observeScanDeadline(["timeoutMs": 250], now: baseTime)
    precondition(shortDeadline == baseTime.advanced(by: .milliseconds(188)))
    let minDeadline = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    precondition(minDeadline == baseTime.advanced(by: .milliseconds(1)))
    // Monotonicity across key adjacent inputs (no cliff at 500 -> 501 or 2000 -> 2001).
    let keyTimeouts = [100, 500, 501, 1000, 2000, 2001, 5000, 20000]
    var previousDeadline: ContinuousClock.Instant?
    for timeoutMs in keyTimeouts {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      precondition(current > baseTime && current <= baseTime.advanced(by: .milliseconds(timeoutMs)))
      if let previousDeadline {
        precondition(
          current > previousDeadline,
          "Expected observeScanDeadline to increase strictly at timeoutMs=\(timeoutMs)")
      }
      previousDeadline = current
    }
    var prevSweep = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    for timeoutMs in 2...2500 {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      precondition(
        current >= prevSweep,
        "Expected observeScanDeadline to stay monotonic at timeoutMs=\(timeoutMs)")
      prevSweep = current
    }
    expectInvalidArg({ _ = try observeScanDeadline(["timeoutMs": 0], now: baseTime) }, "zero timeoutMs")
    expectInvalidArg({ _ = try observeScanDeadline(["timeoutMs": -5], now: baseTime) }, "negative timeoutMs")

    // Canonical TruncationReason raw values, ordering, deduplication, and merge.
    var tracker = TruncationTracker()
    precondition(!tracker.isTruncated && tracker.rawValues.isEmpty)
    tracker.record(.maxDepth)
    tracker.record(.visitLimit)
    tracker.record(.maxDepth)
    var second = TruncationTracker()
    second.record(.visitLimit)
    second.record(.maxElements)
    second.record(.timeout)
    second.record(.axError)
    tracker.merge(second)
    precondition(tracker.isTruncated)
    precondition(
      tracker.rawValues == ["max_depth", "visit_limit", "max_elements", "timeout", "ax_error"],
      "Unexpected truncation reasons: \(tracker.rawValues)")

    // waitMatch / Tree with predicate must NOT cap at 600 non-matching elements.
    let predicate = try WaitPredicate(
      ["role": "AXButton", "title": "Authorize"], kind: "element_present")
    let dummyEl = AXUIElementCreateApplication(0)
    var waitTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: predicate, maxRecords: 600)
    precondition(waitTree.visitLimit == 50_000)
    for i in 0..<700 {
      let role = i.isMultiple(of: 2) ? "AXStaticText" : "AXButton"
      let visible = waitTree.project(
        dummyEl, role: role, inWeb: true, childCount: 0, indent: 0, selectableRows: false)
      precondition(!visible)
    }
    precondition(waitTree.projectedCount == 0)
    precondition(!waitTree.truncated && waitTree.truncatedReasons.isEmpty)
    precondition(!waitTree.checkBudget())

    // Tree.walk records max_elements, visit_limit, timeout, and ax_error accurately.
    var maxElTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), maxRecords: 0)
    maxElTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(maxElTree.truncated && maxElTree.truncatedReasons == [.maxElements])
    precondition(maxElTree.visitedCount == 0)

    var visitCapTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), visitLimit: 0)
    visitCapTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(visitCapTree.truncated && visitCapTree.truncatedReasons == [.visitLimit])
    precondition(visitCapTree.visitedCount == 0)

    var expiredTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: ContinuousClock().now - .milliseconds(1))
    expiredTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(expiredTree.truncated && expiredTree.truncatedReasons == [.timeout])
    precondition(expiredTree.visitedCount == 0)

    var axErrTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid())
    axErrTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(axErrTree.truncated && axErrTree.truncatedReasons == [.axError])
    precondition(axErrTree.visitedCount == 1)

    // waitMatch honors deadline and reports structured truncation reasons + visitedCount.
    let syntheticWindow = NativeWindow(
      app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
      el: dummyEl, id: 1, cg: nil, role: kAXWindowRole, title: "Test", document: nil, frame: nil,
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let timedOut = try waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now - .milliseconds(1))
    precondition(timedOut.el == nil && timedOut.truncated)
    precondition(timedOut.truncatedReasons == [.timeout] && timedOut.visitedCount == 0)

    let unreadable = try waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now + .seconds(5))
    precondition(unreadable.el == nil && unreadable.truncated)
    precondition(unreadable.truncatedReasons == [.axError] && unreadable.visitedCount == 1)

    // Tree.project rechecks deadline before accepting a wait match (no post-deadline match acceptance).
    let rolePredicate = try WaitPredicate(["role": "AXButton"], kind: "element_present")
    var expiredMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now - .milliseconds(1))
    let acceptedAfterDeadline = expiredMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(!acceptedAfterDeadline)
    precondition(expiredMatchTree.records.isEmpty)
    precondition(expiredMatchTree.truncated && expiredMatchTree.truncatedReasons == [.timeout])

    // Tree.project rechecks deadline again right before appending after trailing AX attribute reads.
    var midReadChecks = 0
    let midReadDeadline = baseTime.advanced(by: .milliseconds(10))
    var midReadExpiredTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate, deadline: midReadDeadline,
      now: {
        midReadChecks += 1
        return midReadChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    let acceptedMidReadTimeout = midReadExpiredTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(midReadChecks == 2, "Expected both pre- and post-attribute deadline checks to run")
    precondition(!acceptedMidReadTimeout)
    precondition(midReadExpiredTree.records.isEmpty)
    precondition(midReadExpiredTree.projectedCount == 0)
    precondition(midReadExpiredTree.truncated && midReadExpiredTree.truncatedReasons == [.timeout])

    var onTimeMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now + .seconds(5))
    let acceptedOnTime = onTimeMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(acceptedOnTime)
    precondition(onTimeMatchTree.records.count == 1)
    precondition(!onTimeMatchTree.truncated && onTimeMatchTree.truncatedReasons.isEmpty)

    // A non-matching final candidate whose AX read crosses the positive deadline must report
    // timeout truncation from waitMatchResult (never an untruncated absence), preserving earlier reasons.
    let titlePredicate = try WaitPredicate(["title": "DefinitelyMissing"], kind: "element_absent")
    var postDeadlineMissChecks = 0
    var postDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        postDeadlineMissChecks += 1
        return postDeadlineMissChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    postDeadlineMissTree.truncation.record(.maxDepth)
    precondition(!postDeadlineMissTree.checkBudget())
    let missProjected = postDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(!missProjected && postDeadlineMissTree.records.isEmpty)
    let postDeadlineMiss = postDeadlineMissTree.waitMatchResult()
    precondition(postDeadlineMiss.el == nil && postDeadlineMiss.truncated)
    precondition(postDeadlineMiss.truncatedReasons == [.maxDepth, .timeout])

    // Zero-timeout single probe (deadline == nil) leaves untruncated misses unchanged.
    var nilDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate, deadline: nil)
    _ = nilDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    let nilDeadlineMiss = nilDeadlineMissTree.waitMatchResult()
    precondition(nilDeadlineMiss.el == nil && !nilDeadlineMiss.truncated)
    precondition(nilDeadlineMiss.truncatedReasons.isEmpty)

    // An empty AXWebArea followed by an on-time predicate match must not trigger the Chromium
    // AXManualAccessibility retry (which would discard the accepted match and risk timing out).
    var emptyWebMatchChecks = 0
    var emptyWebMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        emptyWebMatchChecks += 1
        return emptyWebMatchChecks <= 2 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    emptyWebMatchTree.emptyWebArea = true
    precondition(emptyWebMatchTree.shouldRetryChromiumManualAX)
    let matchedAfterEmptyWeb = emptyWebMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(matchedAfterEmptyWeb && emptyWebMatchTree.records.count == 1)
    precondition(!emptyWebMatchTree.shouldRetryChromiumManualAX)
    let preservedMatch = emptyWebMatchTree.waitMatchResult()
    precondition(preservedMatch.el != nil && !preservedMatch.truncated)
    precondition(preservedMatch.truncatedReasons.isEmpty)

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
      let retained = surfaceObs.retain(in: store)
      precondition(retained["truncated"] as? Bool == true)
      precondition(retained["truncatedReasons"] as? [String] == ["ax_error"])
      precondition((retained["unavailable"] as? [Object])?.count == 1)
      let waited = surfaceObs.match(rolePredicate)
      precondition(waited.el == nil && waited.truncated)
      precondition(waited.truncatedReasons == [.axError] && waited.visitedCount == 3)
    }
    var timedOutTracker = TruncationTracker()
    timedOutTracker.record(.timeout)
    let partialMenus = SurfaceObservation(
      snapshot: SurfaceSnapshot(scope: .menus, elements: [:]),
      records: [], text: "Menus", truncation: timedOutTracker, visitedCount: 5,
      unavailable: [unavailableEntry])
    let retainedPartial = partialMenus.retain(in: store)
    precondition(retainedPartial["truncated"] as? Bool == true)
    precondition(retainedPartial["truncatedReasons"] as? [String] == ["timeout", "ax_error"])
    precondition((retainedPartial["unavailable"] as? [Object])?.count == 1)
    let waitedPartial = partialMenus.match(rolePredicate)
    precondition(waitedPartial.el == nil && waitedPartial.truncated)
    precondition(waitedPartial.truncatedReasons == [.timeout, .axError])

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
    precondition(rejectedAlreadyTimedOut.el == nil && rejectedAlreadyTimedOut.truncated)
    precondition(rejectedAlreadyTimedOut.truncatedReasons == [.timeout])

    // Zero-timeout single probe (deadline == nil) still returns a match already present in retained records,
    // while preserving timeout truncation on a miss so element_absent cannot succeed from a partial scan.
    let acceptedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(rolePredicate, deadline: nil)
    precondition(acceptedTimedOutNilDeadline.el != nil && !acceptedTimedOutNilDeadline.truncated)
    let missPredicate = try WaitPredicate(["role": "AXTextField"], kind: "element_present")
    let missedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(missPredicate, deadline: nil)
    precondition(missedTimedOutNilDeadline.el == nil && missedTimedOutNilDeadline.truncated)
    precondition(missedTimedOutNilDeadline.truncatedReasons == [.timeout])

    let cleanSurfaceWithMatch = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus",
      truncation: TruncationTracker(), visitedCount: 1)
    let rejectedExpiredDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime, now: { baseTime.advanced(by: .milliseconds(1)) })
    precondition(rejectedExpiredDeadline.el == nil && rejectedExpiredDeadline.truncated)
    precondition(rejectedExpiredDeadline.truncatedReasons == [.timeout])

    var surfaceChecks = 0
    let rejectedMidMatchDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        surfaceChecks += 1
        return surfaceChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    precondition(surfaceChecks == 2)
    precondition(rejectedMidMatchDeadline.el == nil && rejectedMidMatchDeadline.truncated)
    precondition(rejectedMidMatchDeadline.truncatedReasons == [.timeout])

    let acceptedSingleProbe = cleanSurfaceWithMatch.match(rolePredicate, deadline: nil)
    precondition(acceptedSingleProbe.el != nil && !acceptedSingleProbe.truncated)
    precondition(acceptedSingleProbe.truncatedReasons.isEmpty)

    let acceptedBeforeDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime })
    precondition(acceptedBeforeDeadline.el != nil && !acceptedBeforeDeadline.truncated)
    precondition(acceptedBeforeDeadline.truncatedReasons.isEmpty)

    print("Passed offline walk budgets, truncation reasons, and waitMatch deadline checks")
  }

  private static func checkTimedOutDiff() throws {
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

    // Timed-out partial scan of an unchanged tree must not claim unvisited elements were removed.
    let timedOutUnchanged = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.timeout])
    precondition(timedOutUnchanged.truncatedReasons.contains(.timeout))
    let unchangedDiff = timedOutUnchanged.diff(from: baseline, id: "baseline-1")
    precondition((unchangedDiff.data["added"] as? [Object])?.isEmpty == true)
    precondition((unchangedDiff.data["removed"] as? [Object])?.isEmpty == true)
    precondition((unchangedDiff.data["changed"] as? [Object])?.isEmpty == true)
    precondition(unchangedDiff.data["removalsUnknown"] as? Bool == true)
    precondition(
      unchangedDiff.text.contains("AX diff: 0 added, removals unknown (timed out), 0 changed"))
    precondition(unchangedDiff.text.contains("New AX snapshot was truncated."))

    // Timed-out partial scan still reports visited added and changed elements while suppressing removals.
    let timedOutMutated = makeSnapshot(
      [
        observed("e1", elA, title: "Alpha Updated"),
        observed("e2", elD, title: "Delta"),
      ], truncated: true, truncatedReasons: [.timeout])
    let mutatedDiff = timedOutMutated.diff(from: baseline, id: "baseline-1")
    precondition((mutatedDiff.data["added"] as? [Object])?.count == 1)
    precondition((mutatedDiff.data["changed"] as? [Object])?.count == 1)
    precondition((mutatedDiff.data["removed"] as? [Object])?.isEmpty == true)
    precondition(mutatedDiff.data["removalsUnknown"] as? Bool == true)
    precondition(
      mutatedDiff.text.contains("AX diff: 1 added, removals unknown (timed out), 1 changed"))
    precondition(mutatedDiff.text.contains("Changed refs: e1"))

    // Non-timeout scans preserve normal removal reporting without removalsUnknown.
    let completeRemoved = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elC, title: "Gamma"),
    ])
    let normalDiff = completeRemoved.diff(from: baseline, id: "baseline-1")
    precondition((normalDiff.data["removed"] as? [Object])?.count == 1)
    precondition(normalDiff.data["removalsUnknown"] == nil)
    precondition(normalDiff.text.contains("AX diff: 0 added, 1 removed, 0 changed"))

    let nonTimeoutTruncated = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.maxElements])
    let nonTimeoutTruncatedDiff = nonTimeoutTruncated.diff(from: baseline, id: "baseline-1")
    precondition((nonTimeoutTruncatedDiff.data["removed"] as? [Object])?.count == 2)
    precondition(nonTimeoutTruncatedDiff.data["removalsUnknown"] == nil)
    precondition(nonTimeoutTruncatedDiff.text.contains("AX diff: 0 added, 2 removed, 0 changed"))

    print("Passed offline timed-out AX diff checks")
  }
}
