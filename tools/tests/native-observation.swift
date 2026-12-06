import AppKit
import Carbon.HIToolbox

@main enum NativeObservationTest {
  static func main() throws {
    checkDisplayRects()
    checkAXLines()
    try checkElementProcessPins()
    try checkBrowserMetadata()
    checkRemoteViewDiagnostics()
    checkCloseSheetConfirmation()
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

  private static func checkBrowserMetadata() throws {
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
}
