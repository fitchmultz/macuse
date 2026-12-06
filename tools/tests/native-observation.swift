import AppKit
import Carbon.HIToolbox

@main enum NativeObservationTest {
  static func main() async throws {
    checkDisplayRects()
    checkAXLines()
    try checkElementProcessPins()
    try await checkBrowserMetadata()
    checkRemoteViewDiagnostics()
    checkCloseSheetConfirmation()
    try checkTextMatchingAndFilters()
    try checkWaitPredicates()
    print(
      "Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs"
    )
  }

  private static func checkCloseSheetConfirmation() {
    let buttons = [
      CloseSheetButton(id: 1, title: "Cancel"),
      CloseSheetButton(id: 2, title: "Close All"),
    ]
    precondition(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole, buttons: buttons, complete: true, cancelId: 1) == 2)
    precondition(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole, buttons: buttons, complete: false, cancelId: 1) == nil)
    precondition(
      selectCloseSheetConfirmation(
        sheetRole: kAXPopoverRole, buttons: buttons, complete: true, cancelId: 1) == nil)
    precondition(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole,
        buttons: [CloseSheetButton(id: 1, title: "Close"), CloseSheetButton(id: 2, title: "Leave")],
        complete: true, cancelId: nil) == nil)
  }

  private static func checkBrowserMetadata() async throws {
    let tinySnapshot = try axWalkLimits(["maxDepth": 1, "maxElements": 1])
    var scan = BrowserScan(maxDepth: tinySnapshot.maxDepth)
    for pid in 1...4000 {
      precondition(scan.admit(AXUIElementCreateApplication(pid_t(pid)), depth: 24))
    }
    precondition(scan.admit(AXUIElementCreateApplication(2), depth: 24))
    precondition(!scan.truncated && scan.walked.isEmpty)
    scan.webAreaUrls = ["https://example.com/"]
    precondition(scan.result(document: nil)["urlSource"] as? String == "AXURL")
    precondition(!scan.admit(AXUIElementCreateApplication(4001), depth: 1))
    precondition(scan.truncated && scan.result(document: nil)["url"] is NSNull)
    precondition(scan.result(document: "https://example.com/")["urlSource"] as? String == "AXDocument")

    let frame = CGRect(x: -1210, y: 88, width: 1024, height: 768)
    let target = BrowserWindowSignature(index: 2, bounds: frame, url: "https://example.com/", title: "Example")
    let firstOnScreen = BrowserWindowSignature(index: 1, bounds: frame, url: target.url, title: target.title)
    let moved = BrowserWindowSignature(
      index: 2, bounds: frame.offsetBy(dx: 8, dy: 0), url: target.url, title: target.title)
    let otherTab = BrowserWindowSignature(index: 2, bounds: frame, url: "https://other.example/", title: target.title)
    let renamed = BrowserWindowSignature(index: 2, bounds: frame, url: target.url, title: "Other")
    let rounded = BrowserWindowSignature(
      index: 2, bounds: frame.offsetBy(dx: 1, dy: -1), url: target.url, title: target.title)
    let match = try correlatedBrowserWindow(target, [otherTab, rounded])
    precondition(match == 1)
    do {
      _ = try correlatedBrowserWindow(target, [firstOnScreen, moved, otherTab, renamed])
      preconditionFailure("A changed index, bounds, URL or title must refuse correlation.")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(target, [target, rounded])
      preconditionFailure("An ambiguous browser window must refuse correlation.")
    } catch let error as RPCError {
      precondition(error.code == .ambiguousTarget)
    }
    do {
      // The hidden scripting window can claim index 1 while the intended window is first only on-screen.
      _ = try correlatedBrowserWindow(firstOnScreen, [firstOnScreen, target])
      preconditionFailure("Different scripting indices cannot disambiguate otherwise identical windows across Spaces.")
    } catch let error as RPCError {
      precondition(error.code == .ambiguousTarget)
    }

    // Chromium AXTitle includes a browser/profile suffix while AppleScript pName and kCGWindowName use native NSWindow.title.
    let chromiumWithNative = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Google Chrome - Personal", nativeTitle: "Example")
    let chromiumWithoutNative = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Google Chrome - Personal", nativeTitle: nil)
    let nativeCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example")
    let axOnlyCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example - Google Chrome - Personal")
    let emptyCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "")
    let nativeMatch = try correlatedBrowserWindow(chromiumWithNative, [otherTab, nativeCandidate])
    precondition(nativeMatch == 1)
    let fallbackMatch = try correlatedBrowserWindow(chromiumWithoutNative, [otherTab, nativeCandidate])
    precondition(fallbackMatch == 1)
    // Audio-decorated NSWindow.title ("Example 🔊") with AXTitle ("Example - Audio playing - Google Chrome")
    // correlates via activeTabTitle when kCGWindowName is unavailable, and RTL/localized suffix works too.
    let chromiumAudioAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Audio playing - Google Chrome", nativeTitle: nil)
    let audioCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example \u{1F50A}", activeTabTitle: "Example")
    let audioMatch = try correlatedBrowserWindow(chromiumAudioAX, [otherTab, audioCandidate])
    precondition(audioMatch == 1)
    let chromiumRtlAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Google Chrome - Example", nativeTitle: nil)
    let rtlMatch = try correlatedBrowserWindow(chromiumRtlAX, [otherTab, nativeCandidate])
    precondition(rtlMatch == 1)
    // Browser scripting work budget caps at 4s (30s for consent prompt) and honors remaining
    // request-wide timeoutMs budget across multi-step batches.
    let t0 = DispatchTime(uptimeNanoseconds: 10_000_000_000)
    precondition(browserWorkBudgetMs(prompt: false, requestDeadline: nil, now: t0) == 4_000)
    precondition(browserWorkBudgetMs(prompt: true, requestDeadline: nil, now: t0) == 30_000)
    let d2000 = requestWorkDeadline(2_000, now: t0)
    precondition(browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0) == 1_500)
    // After 1,200 ms elapsed in an earlier step, only 300 ms remains on the request deadline.
    precondition(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_200))
        == 300)
    // Once the request deadline is reached, refuse before dispatching browser work.
    precondition(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_500))
        == nil)
    precondition(
      browserWorkBudgetMs(prompt: false, requestDeadline: requestWorkDeadline(400, now: t0), now: t0)
        == 300)
    precondition(
      browserWorkBudgetMs(
        prompt: false, requestDeadline: requestWorkDeadline(10_000, now: t0), now: t0) == 4_000)
    let (expiredResult, expiredSent) = await browserWork(
      requestDeadline: DispatchTime.now() - .milliseconds(10)
    ) { _ in
      preconditionFailure("Expired request deadline must refuse before running browser work.")
    }
    precondition(!expiredSent)
    if case .failure(let err as RPCError) = expiredResult {
      precondition(err.code == .actionFailed)
    } else {
      preconditionFailure("Expected pre-dispatch actionFailed error for expired request deadline.")
    }
    do {
      _ = try correlatedBrowserWindow(chromiumWithNative, [axOnlyCandidate])
      preconditionFailure("When kCGWindowName is present, correlation must require exact native title equality.")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [emptyCandidate, renamed])
      preconditionFailure("Empty or mismatched native titles must not match a suffixed Chromium AXTitle.")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged)
    }
    do {
      let otherSpaceNative = BrowserWindowSignature(
        index: 1, bounds: frame, url: target.url, title: "Example")
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [otherSpaceNative, nativeCandidate])
      preconditionFailure("Suffixed Chromium AXTitle correlation must still reject ambiguous windows across Spaces.")
    } catch let error as RPCError {
      precondition(error.code == .ambiguousTarget)
    }
    print("Passed offline browser scan and window correlation")
  }

  private static func checkRemoteViewDiagnostics() {
    precondition(remoteViewDescription(role: kAXWindowRole, pid: 42)
      == "Window containing a remote/out-of-process view (pid 42)")
    for role in [kAXSheetRole, kAXPopoverRole] {
      precondition(remoteViewDescription(role: role, pid: 42)
        == "Out-of-process XPC sheet (remote pid 42)")
    }
    print("Passed remote sheet and window diagnostics")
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
}
