import AppKit
import Carbon.HIToolbox

@main enum NativeObservationTest {
  static func main() throws {
    checkDisplayRects()
    checkAXLines()
    try checkElementProcessPins()
    try checkPreDispatchActValidation()
    try checkSurfaceSettleWatchArming()
    print(
      "Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs"
    )
  }

  private static func expectRPCError(
    _ expected: ErrorCode, _ label: String, _ body: () throws -> Void
  ) {
    do {
      try body()
      preconditionFailure("\(label): expected \(expected.rawValue), succeeded instead")
    } catch let error as RPCError {
      precondition(
        error.code == expected,
        "\(label): expected \(expected.rawValue), got \(error.code.rawValue) (\(error.message))")
    } catch {
      preconditionFailure("\(label): unexpected error \(error)")
    }
  }

  private static func checkPreDispatchActValidation() throws {
    let hostPid = getpid()
    let remotePid = getppid()
    let hostBirth = try processBirthToken(pid: hostPid)
    let remoteBirth = try processBirthToken(pid: remotePid)
    let axA = AXUIElementCreateApplication(hostPid)
    let axB = AXUIElementCreateApplication(remotePid)
    let subEl = AXUIElementCreateSystemWide()
    precondition(!CFEqual(axA, axB) && !CFEqual(axA, subEl) && !CFEqual(axB, subEl))

    var remoteBirths = [pid_t: String?]()
    let normalEl = StoredElement(
      el: subEl, role: kAXTextFieldRole, enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let secureEl = StoredElement(
      el: subEl, role: "AXSecureTextField", enabled: true, secure: true, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let otherEl = StoredElement(
      el: axB, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
      hostPid: remotePid, remoteBirths: &remoteBirths)
    let projection = try AXProjection([:])

    let windowA = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: nil,
      elements: ["e1": normalEl, "e2": secureEl], root: axA, projection: projection, records: [],
      truncated: false)
    let windowAMenuBar = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: subEl,
      elements: ["e1": normalEl], root: subEl, projection: projection, records: [],
      truncated: false)
    let windowASubtree = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: nil,
      elements: ["e1": normalEl], root: subEl, projection: projection, records: [],
      truncated: false)
    let windowB = WindowSnapshot(
      pid: remotePid, birthToken: remoteBirth, windowId: 202, windowDocument: nil,
      windowFrame: CGRect(x: 50, y: 50, width: 400, height: 300), windowElement: axB, menuBar: nil,
      elements: ["e1": otherEl], root: axB, projection: projection, records: [], truncated: false)

    let store = SnapshotStore()
    let snapA = store.retain(.window(windowA))
    let snapAMenuBar = store.retain(.window(windowAMenuBar))
    let snapASubtree = store.retain(.window(windowASubtree))
    let snapB = store.retain(.window(windowB))
    let targetA: Object = ["windowId": 101, "pid": hostPid]
    let targetB: Object = ["windowId": 202, "pid": remotePid]

    // 1. Retained ref validation pre-dispatch: rootRef, cropRef, textRange.
    expectRPCError(.staleSnapshot, "missing rootRef") {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["rootRef": "e999"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["rootRef": "e1"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()
    expectRPCError(.staleSnapshot, "missing cropRef") {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["cropRef": "e999"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["cropRef": "e1"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()
    expectRPCError(.staleSnapshot, "missing textRange rootRef") {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e999", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    expectRPCError(.permissionDenied, "secure textRange rootRef") {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e2", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    expectRPCError(.invalidArgument, "menubar textRange snapshot") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": [
          "rootRef": "e1", "snapshotId": snapAMenuBar, "textRange": ["location": 0, "length": 5],
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e1", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()

    // 2. Cross-window diffFromSnapshotId, rootRef, cropRef, and launch_app deferral.
    expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via windowId") {
      let p: Object = ["windowId": 202, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["windowId": 202], surface: nil, priorWindow: nil, store: store)
    }
    expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via pid") {
      let p: Object = ["pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["pid": remotePid], surface: nil, priorWindow: nil, store: store)
    }
    expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via priorWindow") {
      let p: Object = ["snapshotId": snapB, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: windowB, store: store)
    }
    expectRPCError(.targetChanged, "cross-window cropRef") {
      let p: Object = [
        "windowId": 202, "observeOptions": ["cropRef": "e1", "snapshotId": snapA],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: nil, store: store)
    }
    let selfApp = NativeApp(pid: hostPid)
    let movedPin = NativeWindow(
      app: selfApp, birth: hostBirth, el: axA, id: 101, cg: nil, role: kAXWindowRole,
      title: "A", document: nil, frame: CGRect(x: 12, y: 24, width: 400, height: 300),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    expectRPCError(.targetChanged, "moved window cropRef pre-dispatch") {
      let p: Object = ["windowId": 101, "observeOptions": ["cropRef": "e1", "snapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, pinned: movedPin, store: store)
    }
    expectRPCError(.targetChanged, "cross-window rootRef") {
      let p: Object = [
        "windowId": 202, "observeOptions": ["rootRef": "e1", "snapshotId": snapA],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: nil, store: store)
    }
    expectRPCError(.invalidArgument, "diffFromSnapshotId root mismatch") {
      let p: Object = ["windowId": 101, "observeOptions": ["diffFromSnapshotId": snapASubtree]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try {
      let p: Object = [
        "windowId": 101,
        "observeOptions": [
          "diffFromSnapshotId": snapASubtree, "rootRef": "e1", "snapshotId": snapA,
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }()
    // Targetless launch_app keeps post-action target validation.
    try {
      let p: Object = ["observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: nil, priorWindow: nil, store: store)
    }()

    // 3. Conflicting top-level snapshotId vs explicit target windowId/pid.
    expectRPCError(.targetChanged, "conflicting snapshotId + windowId") {
      try windowA.validateExplicitTarget(["windowId": 202])
    }
    expectRPCError(.targetChanged, "conflicting snapshotId + pid") {
      try windowA.validateExplicitTarget(["pid": remotePid])
    }
    expectRPCError(.targetChanged, "matching windowId + conflicting pid") {
      try windowA.validateExplicitTarget(["windowId": 101, "pid": remotePid])
    }
    expectRPCError(.invalidArgument, "non-integer windowId with snapshotId") {
      try windowA.validateExplicitTarget(["windowId": "bad"])
    }
    try windowA.validateExplicitTarget(["windowId": 101, "pid": hostPid])
    try windowA.validateExplicitTarget([:])
    print("Passed pre-dispatch act validation: refs, diff baseline identity, and snapshot target")
  }

  private static func checkSurfaceSettleWatchArming() throws {
    let hostPid = getpid()
    let remotePid = getppid()
    let hostBirth = try processBirthToken(pid: hostPid)
    let remoteBirth = try processBirthToken(pid: remotePid)
    let rootA = AXUIElementCreateSystemWide()
    let rootB = AXUIElementCreateApplication(remotePid)
    let itemEl = AXUIElementCreateApplication(hostPid)
    let ownerA = SurfaceOwner(
      pid: hostPid, birth: hostBirth, bundleId: "com.example.a", appName: "AppA", root: rootA)
    let ownerB = SurfaceOwner(
      pid: remotePid, birth: remoteBirth, bundleId: "com.example.b", appName: "AppB", root: rootB)
    var remoteBirths = [pid_t: String?]()
    let storedA = StoredElement(
      el: itemEl, role: kAXDockItemRole, enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let storedB = StoredElement(
      el: rootB, role: kAXMenuBarItemRole, enabled: true, secure: false, inWebArea: false,
      hostPid: remotePid, remoteBirths: &remoteBirths)

    // Deduplicates shared owner across multiple Dock items and includes owner.root + appAX(pid).
    let dock = SurfaceSnapshot(
      scope: .dock,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
      ],
      owners: [ownerA])
    let dockTargets = try dock.settleWatchTargets(filterParams: [:])
    precondition(dockTargets.count == 1)
    precondition(dockTargets[0].pid == hostPid && dockTargets[0].elements.count == 2)
    precondition(CFEqual(dockTargets[0].elements[0], rootA))
    precondition(CFEqual(dockTargets[0].elements[1], appAX(hostPid)))

    // Matches surface-action watch arming contract.
    let actionElements = ownerA.watchElements(element: itemEl)
    precondition(actionElements.count == 3)
    precondition(CFEqual(actionElements[0], rootA))
    precondition(CFEqual(actionElements[1], itemEl))
    precondition(CFEqual(actionElements[2], appAX(hostPid)))

    // Multi-owner extras snapshot arms all owners or respects pid filter.
    let extras = SurfaceSnapshot(
      scope: .extras,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerB, stored: storedB, subrole: nil),
      ],
      owners: [ownerA, ownerB])
    let allExtras = try extras.settleWatchTargets(filterParams: [:])
    precondition(allExtras.count == 2)
    let filteredExtras = try extras.settleWatchTargets(filterParams: ["pid": hostPid])
    precondition(filteredExtras.count == 1 && filteredExtras[0].pid == hostPid)
    expectRPCError(.invalidArgument, "invalid pid filter") {
      _ = try extras.settleWatchTargets(filterParams: ["pid": "bad"])
    }
    expectRPCError(.invalidArgument, "empty app filter") {
      _ = try extras.settleWatchTargets(filterParams: ["app": ""])
    }

    // Retained owners on empty-elements surface snapshot still arm watches.
    let notifications = SurfaceSnapshot(scope: .notifications, elements: [:], owners: [ownerA])
    let ncTargets = try notifications.settleWatchTargets(filterParams: [:])
    precondition(ncTargets.count == 1 && ncTargets[0].pid == hostPid)
    let watches = ncTargets.flatMap { entry in
      entry.elements.flatMap { AXWatch.on(axPid($0) ?? entry.pid, $0, [kAXLayoutChangedNotification]) }
    }
    precondition(watches.count == 2)
    print("Passed surface sleep settle watch arming")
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
