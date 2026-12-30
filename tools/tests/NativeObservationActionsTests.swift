import AppKit
import Carbon.HIToolbox
import os

extension NativeObservationTest {
  static func checkDisplayRects() throws {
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
      try require(visible == expected, "\(placement): expected \(expected), got \(visible)")
      try require(displayBounds.contains(visible), "\(placement): visible rect is outside display")
    }
  }

  static func checkWindowTiles() throws {
    let visible = topLeftDisplayRect(
      CGRect(x: -1280.5, y: 925.75, width: 1251.5, height: 751.5), primaryHeight: 900)
    let size = CGSize(width: 400.5, height: 250.25)
    let cases: [(String, CGRect)] = [
      ("left", CGRect(x: -1280.5, y: -777.25, width: 625, height: 751.5)),
      ("right", CGRect(x: -655.5, y: -777.25, width: 626.5, height: 751.5)),
      ("top", CGRect(x: -1280.5, y: -777.25, width: 1251.5, height: 375)),
      ("bottom", CGRect(x: -1280.5, y: -402.25, width: 1251.5, height: 376.5)),
      ("top_left", CGRect(x: -1280.5, y: -777.25, width: 625, height: 375)),
      ("top_right", CGRect(x: -655.5, y: -777.25, width: 626.5, height: 375)),
      ("bottom_left", CGRect(x: -1280.5, y: -402.25, width: 625, height: 376.5)),
      ("bottom_right", CGRect(x: -655.5, y: -402.25, width: 626.5, height: 376.5)),
      ("center", CGRect(x: -855, y: -527, width: 400.5, height: 250.25)),
      ("fill", visible),
    ]
    for (position, expected) in cases {
      let tile = try WindowTile(["position": position])
      try require(tile.frame(in: visible, currentSize: size) == expected, position)
    }
    let primary = DisplayArea(
      display: ActiveDisplay(id: 1, bounds: CGRect(x: 0, y: 0, width: 1440, height: 900)),
      visibleFrame: CGRect(x: 0, y: 24, width: 1440, height: 828), scaleFactor: 2, isMain: true)
    let secondary = DisplayArea(
      display: ActiveDisplay(id: 2, bounds: CGRect(x: -1280, y: 0, width: 1280, height: 800)),
      visibleFrame: CGRect(x: -1280, y: 25, width: 1280, height: 751), scaleFactor: 1, isMain: false
    )
    let screens = [primary, secondary]
    var current = CGRect(x: -500, y: 50, width: 700, height: 500)
    var writes = [String]()
    func write(_ key: String, _ value: AXValue) throws {
      writes.append(key)
      switch key {
      case kAXPositionAttribute: try require(AXValueGetValue(value, .cgPoint, &current.origin))
      case kAXSizeAttribute: try require(AXValueGetValue(value, .cgSize, &current.size))
      default: throw TestFailure("Unexpected layout attribute \(key)")
      }
    }
    let fill = try WindowTile(["position": "fill"])
    let result = try fill.apply(
      on: screens, readFrame: { current }, canSet: { _ in true }, write: write)
    try require(current == secondary.visibleFrame && result["displayId"] as? UInt32 == 2)
    try require(result["verified"] as? Bool == true && writes.count == 2)
    writes.removeAll()
    _ = try fill.apply(on: screens, readFrame: { current }, canSet: { _ in false }, write: write)
    try require(writes.isEmpty, "An already tiled window needs no writable attributes")
    let center = try WindowTile(["position": "center", "displayId": 1])
    _ = try center.apply(
      on: screens, readFrame: { current }, canSet: { $0 == kAXPositionAttribute }, write: write)
    try require(writes == [kAXPositionAttribute] && current.size == secondary.visibleFrame.size)
    try require(current.origin == CGPoint(x: 80, y: 63))
    let wide = center.frame(in: primary.visibleFrame, currentSize: CGSize(width: 1600, height: 600))
    try require(wide == CGRect(x: 0, y: 138, width: 1440, height: 600))
    let tall = center.frame(in: primary.visibleFrame, currentSize: CGSize(width: 900, height: 1000))
    try require(tall == CGRect(x: 270, y: 24, width: 900, height: 828))
    let larger = DisplayArea(
      display: ActiveDisplay(id: 3, bounds: CGRect(x: 1440, y: 0, width: 1920, height: 1200)),
      visibleFrame: CGRect(x: 1440, y: 24, width: 1920, height: 1176), scaleFactor: 1, isMain: false
    )
    current = CGRect(x: 1600, y: 100, width: 1600, height: 1000)
    try require(center.frame(in: visible, currentSize: current.size) == visible)
    writes.removeAll()
    let fitted = try center.apply(
      on: [primary, larger], readFrame: { current }, canSet: { _ in true }, write: write)
    try require(current == primary.visibleFrame && fitted["verified"] as? Bool == true)
    try require(writes == [kAXSizeAttribute, kAXPositionAttribute])
    writes.removeAll()
    try expectRPCError(.targetNotFound, "off-display window needs an explicit destination") {
      _ = try fill.apply(
        on: screens, readFrame: { visible }, canSet: { _ in true }, write: write)
    }
    try expectRPCError(
      .targetNotFound, "an unavailable display must not fall back to the window's display"
    ) {
      _ = try center.apply(
        on: [secondary], readFrame: { secondary.visibleFrame }, canSet: { _ in true }, write: write)
    }
    try expectRPCError(.invalidArgument, "unrecognized tile") {
      _ = try WindowTile(["position": "full"])
    }
    try expectRPCError(.invalidArgument, "fractional display ID") {
      _ = try WindowTile(["position": "left", "displayId": 1.5])
    }
    let corner = try WindowTile(["position": "bottom_right"])
    try expectRPCError(.unsupportedAction, "avoid a known partial resize") {
      _ = try corner.apply(
        on: screens, readFrame: { current }, canSet: { $0 != kAXPositionAttribute }, write: write)
    }
    try require(writes.isEmpty)
    for partial in [false, true] {
      current = primary.visibleFrame
      writes.removeAll()
      do {
        _ = try corner.apply(
          on: screens, readFrame: { current }, canSet: { _ in true },
          write: { key, value in
            if partial && key == kAXPositionAttribute {
              throw RPCError(.unknownOutcome, "AXPosition timed out.")
            }
            try write(key, value)
            if key == kAXSizeAttribute { current.size.width = 800 }
          })
        throw TestFailure("Expected a constrained or partially applied tile")
      } catch let error as RPCError {
        try require(error.code == (partial ? .unknownOutcome : .verificationFailed))
        let details = error.details as? Object
        try require(details?["verified"] as? Bool == false && details?["displayId"] as? UInt32 == 1)
        try require((details?["frame"] as? Object)?["width"] as? CGFloat == 800)
        try require((details?["requestedFrame"] as? Object)?["width"] as? CGFloat == 720)
        try require(
          writes == (partial ? [kAXSizeAttribute] : [kAXSizeAttribute, kAXPositionAttribute]))
      }
    }
    var readable: CGRect? = secondary.visibleFrame
    do {
      _ = try center.apply(
        on: screens, readFrame: { readable }, canSet: { _ in true },
        write: { _, _ in
          readable = nil
        })
      throw TestFailure("A missing readback must not reuse the old or requested frame")
    } catch let error as RPCError {
      let details = error.details as? Object
      try require(error.code == .verificationFailed && details?["verified"] as? Bool == false)
      try require(details?["frame"] is NSNull && details?["displayId"] is NSNull)
    }
  }

  static func checkAXLines() throws {
    func check(_ fields: Object, role: String = "AXButton", equals expected: String) throws {
      let line = AXText.treeLine(
        ref: "e1", role: role, fields: fields, notificationContainer: false, frame: nil, indent: 1)
      try require(
        line == expected, "Expected \(expected.debugDescription), got \(line.debugDescription)")
    }
    try check(
      ["identifier": "save-btn", "actions": ["AXPress"], "enabled": false],
      equals: #"  [e1] AXButton id="save-btn" (AXPress, disabled)"#)
    try check(
      ["identifier": "Save", "title": "Save", "enabled": true], equals: #"  [e1] AXButton "Save""#)
    try check(["identifier": "", "enabled": NSNull()], equals: "  [e1] AXButton")
    try check(
      ["title": "Save As", "cmdChar": "S", "cmdModifiers": 1], role: "AXMenuItem",
      equals: #"  [e1] AXMenuItem "Save As" shortcut=⇧⌘S"#)
    try check(
      ["cmdChar": "S", "cmdModifiers": 7], role: "AXMenuItem",
      equals: "  [e1] AXMenuItem shortcut=⌃⌥⇧⌘S")
    try check(
      ["cmdChar": "", "cmdGlyph": kMenuReturnGlyph, "cmdModifiers": 14], role: "AXMenuItem",
      equals: "  [e1] AXMenuItem shortcut=⌃⌥↩")
    try check(
      ["cmdGlyph": kMenuLeftArrowGlyph], role: "AXMenuItem", equals: "  [e1] AXMenuItem shortcut=⌘←"
    )
    try check(
      ["title": "No Shortcut", "cmdModifiers": 0], role: "AXMenuItem",
      equals: #"  [e1] AXMenuItem "No Shortcut""#)
    let controls =
      "\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"
    let escaped =
      #"\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"#
    try check(
      ["title": "Save\(controls)", "actions": ["AXPress\(controls)"]],
      equals: "  [e1] AXButton \"Save\(escaped)\" (AXPress\(escaped))")
    let file = AXText.dockLine(
      ref: "e1", fields: ["title": "Example", "url": "file:///Applications/My%20App.app"],
      frame: nil)
    try require(file == #"[e1] Example url="/Applications/My App.app""#, "Dock file URL: \(file)")
    let web = AXText.dockLine(
      ref: "e2", fields: ["title": "Example", "url": "https://example.com/"], frame: nil)
    try require(web == #"[e2] Example url="https://example.com/""#, "Dock web URL: \(web)")
    let noURL = AXText.dockLine(
      ref: "e3", fields: ["title": "Example", "url": NSNull()], frame: nil)
    try require(noURL == "[e3] Example", "Unexpected Dock URL: \(noURL)")
    let disabledDock = AXText.dockLine(
      ref: "e4", fields: ["title": "Trash", "enabled": false], frame: nil)
    try require(disabledDock == "[e4] Trash (disabled)", "Disabled Dock item: \(disabledDock)")
    let extrasDisabled = AXText.extrasLine(
      ref: "e1", appName: "Control Center", pid: 42, role: kAXMenuBarItemRole,
      fields: [
        "title": "Wi-Fi", "identifier": "com.apple.wifi", "actions": ["AXPress"], "enabled": false,
      ],
      frame: nil)
    try require(
      extrasDisabled
        == #"[e1] Control Center pid=42 "Wi-Fi" id="com.apple.wifi" (AXPress, disabled)"#,
      "Extras disabled line: \(extrasDisabled)")
    let extrasEmpty = AXText.extrasLine(
      ref: "e2", appName: "Clock", pid: 43, role: kAXMenuBarItemRole,
      fields: ["title": "10:00", "identifier": "10:00", "actions": [String](), "enabled": true],
      frame: nil)
    try require(
      extrasEmpty == #"[e2] Clock pid=43 "10:00""#,
      "Extras clean line: \(extrasEmpty)")
    let multilineAction = "Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null)"
    let extrasMultiline = AXText.extrasLine(
      ref: "e3", appName: "MenuBarAgent", pid: 44, role: kAXMenuBarItemRole,
      fields: [
        "title": "Bluetooth", "identifier": "com.apple.menuextra.bluetooth",
        "actions": ["AXPress", multilineAction], "enabled": true,
      ],
      frame: nil)
    try require(
      !extrasMultiline.contains("\n"), "Extras line must stay single-line: \(extrasMultiline)")
    try require(
      extrasMultiline
        == #"[e3] MenuBarAgent pid=44 "Bluetooth" id="com.apple.menuextra.bluetooth" (AXPress, Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null))"#,
      "Extras multiline action escape: \(extrasMultiline)")
  }

  static func checkTextMatchingAndFilters() throws {
    // Empty query always fails across all modes and case settings, even against empty candidates.
    for mode in [TextMatchMode.contains, .exact, .prefix] {
      for caseSensitive in [false, true] {
        try require(
          !matchesText(["", "Save", nil], query: "", mode: mode, caseSensitive: caseSensitive),
          "Empty query must not match for \(mode) caseSensitive=\(caseSensitive)")
      }
    }

    // Candidates are tested individually, never concatenated.
    try require(
      !matchesText(["Save", "As"], query: "Save As", mode: .contains, caseSensitive: false))
    try require(!matchesText(["Save", "As"], query: "veA", mode: .contains, caseSensitive: false))

    // Case-insensitive modes (observe).
    try require(
      matchesText([nil, "Save As"], query: "ave a", mode: .contains, caseSensitive: false))
    try require(!matchesText(["Save As"], query: "save", mode: .exact, caseSensitive: false))
    try require(
      matchesText(["Save", "Save As"], query: "save", mode: .exact, caseSensitive: false))
    try require(matchesText(["Save As"], query: "save", mode: .prefix, caseSensitive: false))
    try require(!matchesText(["AutoSave"], query: "save", mode: .prefix, caseSensitive: false))

    // Case-sensitive modes (wait).
    try require(matchesText(["Save As"], query: "Save", mode: .contains, caseSensitive: true))
    try require(!matchesText(["Save As"], query: "save", mode: .contains, caseSensitive: true))
    try require(matchesText(["Save"], query: "Save", mode: .exact, caseSensitive: true))
    try require(!matchesText(["Save"], query: "save", mode: .exact, caseSensitive: true))
    try require(!matchesText(["Save As"], query: "Save", mode: .exact, caseSensitive: true))
    try require(matchesText(["Save As"], query: "Save", mode: .prefix, caseSensitive: true))
    try require(!matchesText(["Save As"], query: "save", mode: .prefix, caseSensitive: true))
    try require(!matchesText(["AutoSave"], query: "Save", mode: .prefix, caseSensitive: true))

    // AXFilter: exact role (never substring) + query + matchMode.
    let buttonOnly = try AXFilter(["role": "AXButton"])
    try require(buttonOnly.matches(role: "AXButton", candidates: ["OK"]))
    try require(!buttonOnly.matches(role: "AXRadioButton", candidates: ["OK"]))

    let exactButton = try AXFilter(["role": "AXButton", "query": "save", "matchMode": "exact"])
    try require(exactButton.matches(role: "AXButton", candidates: ["Save", nil, "AXButton"]))
    try require(!exactButton.matches(role: "AXButton", candidates: ["Save As", nil, "AXButton"]))
    try require(
      !exactButton.matches(role: "AXRadioButton", candidates: ["Save", nil, "AXRadioButton"]))

    let prefixSubrole = try AXFilter(["query": "axclose", "matchMode": "prefix"])
    try require(prefixSubrole.matches(role: "AXButton", candidates: [nil, "AXCloseButton"]))
    try require(!prefixSubrole.matches(role: "AXButton", candidates: [nil, "MyAXCloseButton"]))

    // AXProjection equality: omitted matchMode and explicit "contains" normalize identically.
    let baselineDefault = try AXProjection(["query": "Save", "role": "AXButton"])
    let baselineExplicit = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "contains",
    ])
    let differentMode = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "exact",
    ])
    let differentRole = try AXProjection(["query": "Save", "role": "AXLink"])
    try require(baselineDefault == baselineExplicit)
    try require(baselineDefault != differentMode)
    try require(baselineDefault != differentRole)

    try expectInvalidArg({ _ = try AXProjection(["role": ""]) }, "empty role")
    try expectInvalidArg({ _ = try AXProjection(["role": 42]) }, "non-string role")
    try expectInvalidArg({ _ = try AXProjection(["query": 42]) }, "non-string query")
    try expectInvalidArg({ _ = try AXProjection(["matchMode": "regex"]) }, "invalid matchMode")
    try expectInvalidArg({ _ = try AXProjection(["matchMode": true]) }, "boolean matchMode")
    print("Passed offline text matching, AXFilter, and AXProjection equality checks")
  }

  static func checkWaitPredicates() throws {
    // Omitted matchMode stays case-sensitive contains on text and exact on title.
    let omitted = try WaitPredicate(["text": "Save"], kind: "element_present")
    try require(omitted.matchMode == .contains)
    try require(omitted.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))
    try require(!omitted.matches(title: "save as", desc: nil, id: nil, value: nil, enabled: true))

    // Explicit matchMode governs text (case-sensitive) without relaxing exact title matching.
    let exactText = try WaitPredicate(
      ["text": "Save", "matchMode": "exact"], kind: "element_present")
    try require(exactText.matches(title: "Save", desc: nil, id: nil, value: nil, enabled: true))
    try require(!exactText.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))
    try require(!exactText.matches(title: "save", desc: nil, id: nil, value: nil, enabled: true))

    let prefixWithTitle = try WaitPredicate(
      ["title": "Export", "text": "doc-", "matchMode": "prefix"], kind: "element_enabled")
    try require(
      prefixWithTitle.matches(title: "Export", desc: nil, id: "doc-1", value: nil, enabled: true))
    try require(
      !prefixWithTitle.matches(
        title: "Export PDF", desc: nil, id: "doc-1", value: nil, enabled: true))
    try require(
      !prefixWithTitle.matches(
        title: "Export", desc: nil, id: "my-doc-1", value: nil, enabled: true))

    // Empty text never matches even with exact or prefix.
    for mode in ["contains", "exact", "prefix"] {
      let empty = try WaitPredicate(["text": "", "matchMode": mode], kind: "element_present")
      try require(!empty.matches(title: "", desc: "", id: "", value: "", enabled: true))
    }

    // Strict type check on text and scope/text requirements for matchMode.
    try expectInvalidArg(
      { _ = try WaitPredicate(["text": 123], kind: "element_present") }, "non-string wait text")
    try expectInvalidArg(
      { _ = try WaitPredicate(["title": "Save", "matchMode": "exact"], kind: "element_present") },
      "matchMode without text")
    try expectInvalidArg(
      { _ = try WaitPredicate(["text": "Save", "matchMode": "regex"], kind: "element_present") },
      "invalid wait matchMode")
    for nonElementKind in [
      "window_present", "window_absent", "title_contains", "document_contains",
    ] {
      try expectInvalidArg(
        { _ = try WaitPredicate(["text": "Save", "matchMode": "exact"], kind: nonElementKind) },
        "matchMode on \(nonElementKind)")
    }
    print("Passed offline WaitPredicate matchMode and strict validation checks")
  }

  static func checkLiveCrops() throws {
    let store = SnapshotStore()
    let ref: Object = [
      "role": kAXButtonRole, "text": "Show",
      "within": ["role": kAXRowRole, "text": "Berlin", "matchMode": "prefix"],
    ]
    let target: Object = ["windowId": 7]
    let p: Object = ["observeOptions": ["cropRef": ref], "observeAfter": false]
    let plan = try ActObservePlan(p)
    // A step can create the control. Only validate the selector before dispatch.
    try plan.validatePreDispatch(
      topParams: p, target: target, surface: nil, priorWindow: nil, store: store)
    try require(plan.captureAfter && !plan.referencesRetainedSnapshot)
    let obs = plan.buildObserveParams(
      topParams: ["snapshotId": "action-only"], target: target, surface: nil, priorWindow: nil)
    let prior = try windowReferenceSnapshot(obs, store, baseline: nil)
    try require(prior == nil && obs["snapshotId"] == nil && obs["includeAx"] as? Bool == false)
    guard case .live(let selector, false) = try ObserveGeometry(obs).cropRef,
      case .element(let predicate) = selector.query
    else { throw TestFailure("Expected live AX crop") }
    try require(!selector.enabledRequired && predicate.matchMode == .exact)
    try require(selector.within?.text == "Berlin" && selector.within?.matchMode == .prefix)
    var manual = obs
    manual["enableManualAX"] = true
    guard case .live(_, true) = try ObserveGeometry(manual).cropRef else {
      throw TestFailure("Crop-only observations must honor manual AX")
    }
    manual["includeAx"] = true
    guard case .live(_, false) = try ObserveGeometry(manual).cropRef else {
      throw TestFailure("The AX projection already requested manual accessibility")
    }

    // A completed miss is final, unlike an action lookup that can wait for the next AX event.
    var tree = try Tree(
      projection: AXProjection([:]), focused: nil, menu: false, renderLines: false,
      markWindow: nil, hostPid: getpid(), liveRef: selector)
    let root = AXUIElementCreateApplication(getpid())
    var attrs = AXBatch(root, [])
    attrs.merge(
      AXBatch.identity + [kAXChildrenAttribute],
      [
        kAXWindowRole as CFString, kCFNull, [] as CFArray,
      ])
    tree.cachedPrefix[root] = attrs
    tree.walk(root, depth: 0, indent: 0, web: false)
    try require(tree.visitedCount == 1 && !tree.truncated)
    try expectRPCError(.targetNotFound, "completed crop miss") {
      _ = try selector.cropMatch(in: tree)
    }
    tree.lazyWebPending = true
    try expectRPCError(.actionFailed, "unloaded web area") { _ = try selector.cropMatch(in: tree) }
    tree.lazyWebPending = false
    tree.truncation.record(.timeout)
    try expectRPCError(.actionFailed, "incomplete crop scan") {
      _ = try selector.cropMatch(in: tree)
    }
    for bad: Object in [
      [:], ["text": ""], ["role": kAXButtonRole, "matchMode": "prefix"],
      ["ocr": "Show"], ["text": "Show", "childRole": kAXSheetRole],
      ["text": "Show", "within": ["text": "Berlin"]],
    ] {
      try expectInvalidArg(
        {
          let invalid: Object = ["observeOptions": ["cropRef": bad]]
          try ActObservePlan(invalid).validatePreDispatch(
            topParams: invalid, target: target, surface: nil, priorWindow: nil, store: store)
        }, "invalid post-action crop \(bad)")
    }
    for conflict: Object in [
      ["displayId": 2], ["scope": "menubar"], ["scope": "dock"],
      ["cropRect": ["x": 0, "y": 0, "width": 10, "height": 10]],
    ] {
      try expectInvalidArg(
        { _ = try ObserveGeometry(conflict.merging(["cropRef": ref]) { _, v in v }) },
        "incompatible crop options \(conflict)")
    }
  }

  static func checkLiveActionRefs() async throws {
    func selector(_ ref: Object, kind: String = "press") throws -> LiveActionRef {
      try requireValue(LiveActionRef(["type": kind, "ref": ref]))
    }
    let retained = try LiveActionRef(["type": "press", "ref": "e1"])
    try require(retained == nil)
    try require(GlobalAction.needsWindow("key", ["ref": ["text": "Search"]], target: [:]))
    try require(!GlobalAction.needsWindow("key", ["key": "escape"], target: [:]))
    for bad: Object in [
      [:], ["childRole": "AXSheet"], ["role": ""], ["text": ""],
      ["role": "AXButton", "matchMode": "prefix"], ["text": "Save", "matchMode": "regex"],
      ["role": "AXButton", "childRole": "AXWindow"], ["text": "Save", "index": 0],
    ] {
      try expectInvalidArg({ _ = try selector(bad) }, "invalid live selector \(bad)")
    }
    let ref = try selector(["role": "AXButton", "text": "Save", "childRole": "AXSheet"])
    guard case .element(let exact) = ref.query else { throw TestFailure("Expected AX ref") }
    try require(ref.childRole == kAXSheetRole && !exact.accepts(role: "AXStaticText"))
    try require(exact.matches(title: nil, desc: nil, id: "Save", value: nil, enabled: true))
    try require(!exact.matches(title: "Save As", desc: "save", id: nil, value: nil, enabled: true))
    let prefix = try selector(["text": "Save", "matchMode": "prefix"])
    guard case .element(let startsWith) = prefix.query else { throw TestFailure("Expected AX ref") }
    try require(startsWith.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))

    let pid = getpid()
    // AppKit text areas can advertise AXDescription but report kAXErrorFailure
    // for that slot. Use the actual AX batch representation, without querying a UI.
    let textOnly = try selector(["text": "agent-rich-text"])
    func axError(_ error: AXError) throws -> AXValue {
      var code = error
      return try requireValue(AXValueCreate(.axError, &code))
    }
    func textArea(_ error: AXError, id: String, rich: String = "") throws -> Bool {
      var attrs = AXBatch(AXUIElementCreateApplication(pid), [])
      attrs.merge(
        AXBatch.identity + AXBatch.labels + [kAXValueAttribute],
        [
          kAXTextAreaRole as CFString, kCFNull, kCFNull, try axError(error),
          NSAttributedString(string: rich),
          id as CFString, kCFBooleanTrue, "Beta" as CFString,
        ])
      return try textOnly.matches(&attrs)
    }
    let identified = try textArea(.failure, id: "agent-rich-text")
    let unrelated = try textArea(.failure, id: "agent-notes")
    let duplicate = try textArea(.failure, id: "agent-notes", rich: "agent-rich-text")
    try require(identified && !unrelated && duplicate)
    try expectRPCError(.actionFailed, "unreadable label") {
      _ = try textArea(.cannotComplete, id: "agent-notes")
    }
    try expectRPCError(.permissionDenied, "inaccessible label") {
      _ = try textArea(.apiDisabled, id: "agent-notes")
    }
    var unreadable = AXBatch(AXUIElementCreateApplication(pid), [])
    unreadable.merge(
      AXBatch.identity + AXBatch.textLabels + [kAXValueAttribute],
      [
        kAXTextAreaRole as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull,
        try axError(.failure),
      ])
    try expectRPCError(.actionFailed, "unreadable value could conceal another match") {
      _ = try textOnly.matches(&unreadable)
    }

    // Calculator buttons can have no usable subrole or attributed description.
    // A failed subrole must not authorize reading or matching the value.
    let eight = try selector(["role": kAXButtonRole, "text": "8"])
    var button = AXBatch(AXUIElementCreateApplication(pid), [])
    button.merge(
      AXBatch.identity + AXBatch.labels,
      [
        kAXButtonRole as CFString, try axError(.failure), "8" as CFString, kCFNull,
        try axError(.failure), kCFNull, kCFBooleanTrue,
      ])
    let hit = try eight.matches(&button)
    try require(hit && !button.canReadValue)
    try expectRPCError(.actionFailed, "preserve raw subrole error") {
      _ = try button.checked(kAXSubroleAttribute)
    }
    button.merge(
      [kAXTitleAttribute, kAXValueAttribute, kAXEnabledAttribute],
      [
        "Other" as CFString, "8" as CFString, try axError(.cannotComplete),
      ])
    let miss = try eight.matches(&button)
    try require(!miss)
    button.merge([kAXTitleAttribute], ["8" as CFString])
    try expectRPCError(.actionFailed, "matching button readiness") {
      _ = try eight.matches(&button)
    }
    button.merge(AXBatch.textLabels, nil, status: .failure)
    try expectRPCError(.actionFailed, "whole metadata batch failed") {
      _ = try eight.matches(&button)
    }
    try button.merge(
      [kAXRoleAttribute, kAXChildrenAttribute], [axError(.failure), axError(.failure)])
    try expectRPCError(.actionFailed, "missing role") { _ = try eight.matches(&button) }
    var truncation = TruncationTracker()
    _ = button.children(truncation: &truncation)
    try require(truncation.reasons == [.axError])

    var births = [pid_t: String?]()
    func element(_ pid: pid_t, enabled: Bool) -> StoredElement {
      StoredElement(
        el: AXUIElementCreateApplication(pid), role: kAXButtonRole, enabled: enabled,
        secure: false, inWebArea: false, hostPid: getpid(), remoteBirths: &births)
    }
    var tree = try Tree(
      projection: AXProjection([:], defaultFilteredDepth: true), focused: nil, menu: false,
      renderLines: false, markWindow: nil, hostPid: pid, liveRef: ref)
    try require(tree.visitLimit == AXWalkDefaults.filteredVisitLimit)
    tree.liveMatches = [element(pid, enabled: false)]
    let disabled = try ref.uniqueMatch(in: tree)
    let hovered = try selector(["role": "AXButton"], kind: "hover").uniqueMatch(in: tree)
    try require(disabled == nil && hovered?.enabled == false)
    // The final retry may run out of budget before visiting even the root.
    var empty = tree
    empty.liveMatches = []
    var timeout = empty
    timeout.truncation.record(.timeout)
    var lookup = LiveActionRef.Lookup()
    func check(
      _ scan: Tree, _ expected: ErrorCode, parent: String? = "parent", document: String? = nil
    ) throws {
      let candidate = try lookup.candidate(
        for: ref, in: scan, parentDocument: parent, document: document)
      try require(
        candidate == nil && lookup.error.code == expected,
        "Expected \(expected), got \(lookup.error.message)")
    }
    try check(timeout, .actionFailed)
    try check(tree, .unsupportedAction)
    try check(timeout, .unsupportedAction)
    try check(empty, .targetNotFound)
    try check(timeout, .targetNotFound)
    var interrupted = tree
    interrupted.truncation.record(.timeout)
    try check(interrupted, .actionFailed)
    try check(tree, .unsupportedAction)
    try check(interrupted, .unsupportedAction)
    interrupted.liveMatches = [element(pid, enabled: true)]
    try check(interrupted, .actionFailed)
    try check(tree, .unsupportedAction)
    try check(timeout, .actionFailed, parent: "other")
    try check(tree, .unsupportedAction)
    try check(timeout, .actionFailed, document: "new")
    try check(tree, .unsupportedAction)
    lookup.error = RPCError(.targetNotFound, "Window unavailable.")
    try check(timeout, .actionFailed)
    var pending = timeout
    pending.lazyWebPending = true
    var unreadableTree = timeout
    unreadableTree.truncation.record(.axError)
    for scan in [pending, unreadableTree] {
      try check(tree, .unsupportedAction)
      try check(scan, .actionFailed)
      try check(timeout, .actionFailed)
    }
    try check(tree, .unsupportedAction)
    tree.liveMatches = [element(pid, enabled: true)]
    let enabled = try lookup.candidate(for: ref, in: tree, parentDocument: "parent", document: nil)
    try require(lookup.error.code == .targetNotFound, "Late validation must not report disabled")
    try require(enabled?.enabled == true && !tree.stopped)
    var partial = tree
    partial.truncation.record(.axError)
    let incomplete = try ref.uniqueMatch(in: partial)
    try require(incomplete == nil)
    partial.truncation.record(.maxDepth)
    try expectRPCError(.actionFailed, "cannot prove unique") {
      _ = try ref.uniqueMatch(in: partial)
    }
    tree.liveMatches.append(element(getppid(), enabled: true))
    try require(tree.stopped)
    try expectRPCError(.ambiguousTarget, "two live matches") {
      _ = try lookup.candidate(for: ref, in: tree, parentDocument: "parent", document: nil)
    }

    let dispatch = ActionDispatch()
    dispatch.liveDeadline = .now
    try expectRPCError(.targetNotFound, "expired lookup") { try dispatch.checkBeforeInput() }
    try require(!dispatch.sent)
    // A lookup deadline must not split a selection change from its text write.
    dispatch.sent = true
    try dispatch.checkBeforeInput()
    let cancelled = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      try dispatch.checkBeforeInput()
    }
    do {
      try await cancelled.value
      throw TestFailure("cancelled lookup allowed dispatch")
    } catch is CancellationError {}
  }

  static func checkDragActions(
    snapshot: WindowSnapshot, menu: WindowSnapshot, other: WindowSnapshot
  ) throws {
    let store = SnapshotStore()
    let destination = store.retain(.window(other))
    let visual = ["ocr": "Card", "sameRowAs": "Staging", "sameColumnAs": "Queue"]
    let ax: Object = [
      "role": kAXButtonRole, "text": "Drop", "within": ["role": kAXRowRole, "text": "Staging"],
      "childRole": kAXSheetRole,
    ]
    func plan(_ fields: Object, target: Object = ["windowId": 101], prior: WindowSnapshot? = nil)
      throws -> LiveDrag?
    {
      let actions: [(String, Object)] = [("click", ["x": 10, "y": 20]), ("drag", fields)]
      return try GlobalAction.preflightTarget(
        for: actions, baseTarget: target, store: store, priorWindow: prior
      ).drags[1]
    }
    let paired: Object = ["fromRef": visual, "toRef": ax, "toWindowId": 202]
    try require(GlobalAction.needsWindow("drag", paired, target: [:]))
    let mixed = try requireValue(plan(paired))
    try require(mixed.destination.id == 202 && mixed.to.selector?.childRole == kAXSheetRole)
    guard case .ocr(let query) = mixed.from.selector?.query else { throw TestFailure() }
    try require(query.sameRowAs == "Staging" && query.sameColumnAs == "Queue")
    try require(mixed.to.selector?.within != nil && mixed.to.selector?.enabledRequired == true)
    let source = try requireValue(plan(["fromRef": "e1", "toRef": visual], prior: snapshot))
    let end = try requireValue(plan(["fromRef": ax, "toRef": "e1", "toSnapshotId": destination]))
    try require(source.from.element?.el == snapshot.elements["e1"]?.el)
    try require(
      end.to.element?.el == other.elements["e1"]?.el && end.destination.id == other.windowId)
    _ = try plan(["fromRef": ax, "toX": 1, "toY": 2])
    _ = try plan(["fromX": 1, "fromY": 2, "toRef": visual])
    let global = try plan(["fromX": 1, "fromY": 2, "toX": 3, "toY": 4], target: [:])
    let explicit = try plan(["fromRef": "e1", "toRef": "e2"], prior: menu)
    try require(global == nil && explicit == nil)
    for target: Object in [[:], ["displayId": 1], ["scope": "dock", "snapshotId": "dock"]] {
      try expectInvalidArg(
        { _ = try plan(paired, target: target) }, "live endpoints outside a window")
    }
    try expectInvalidArg({ _ = try plan(paired, prior: menu) }, "live drag in a menu")
    for invalid: Object in [
      ["fromRef": ax, "fromX": 1, "toRef": visual],
      ["fromRef": ax, "toY": 2, "toRef": visual],
      ["fromRef": visual, "toRef": ["text": "Drop", "ocr": "Drop"]],
      ["fromRef": ["ocr": "Card", "sameColumnAs": ""], "toRef": ax],
      ["fromRef": visual, "toX": 1],
    ] {
      try expectInvalidArg({ _ = try plan(invalid) }, "invalid live drag after a click")
    }
    try expectRPCError(.staleSnapshot, "mixed drag needs a source snapshot") {
      _ = try plan(["fromRef": "e1", "toRef": visual])
    }
    try expectRPCError(.staleSnapshot, "unknown destination ref") {
      _ = try plan(["fromRef": ax, "toRef": "e3"], prior: snapshot)
    }
    try expectRPCError(.targetChanged, "destination snapshot belongs to another window") {
      _ = try plan(["fromRef": ax, "toRef": visual, "toSnapshotId": destination, "toWindowId": 101])
    }
    func moved(_ prior: WindowSnapshot) -> NativeWindow {
      NativeWindow(
        app: NativeApp(pid: prior.pid), birth: prior.birthToken, el: prior.windowElement,
        id: prior.windowId, cg: nil, role: kAXWindowRole, title: nil,
        document: prior.windowDocument,
        frame: prior.windowFrame?.offsetBy(dx: 80, dy: 40), minimized: false,
        focused: false, main: true, parentWindowId: nil, parentEl: nil)
    }
    let a = moved(snapshot)
    let b = moved(other)
    let live = try requireValue(plan(["fromRef": visual, "toRef": ax], prior: snapshot))
    try live.validateSnapshots(source: a, end: a)
    let liveAcross = try requireValue(
      plan(["fromRef": ax, "toRef": visual, "toSnapshotId": destination], prior: snapshot))
    try liveAcross.validateSnapshots(source: a, end: b)
    try expectRPCError(.targetChanged, "a live endpoint must still honor snapshot identity") {
      try liveAcross.validateSnapshots(source: a, end: a)
    }
    for fields: Object in [
      ["fromRef": "e1", "toRef": visual], ["fromX": 1, "fromY": 2, "toRef": visual],
      ["fromRef": ax, "toRef": "e1"], ["fromRef": visual, "toX": 1, "toY": 2],
      ["fromRef": ax, "toRef": "e1", "toWindowId": snapshot.windowId],
      ["fromRef": ax, "toX": 1, "toY": 2, "toWindowId": snapshot.windowId],
    ] {
      let mixed = try requireValue(plan(fields, prior: snapshot))
      try expectRPCError(.targetChanged, "retained endpoint bounds after a move") {
        try mixed.validateSnapshots(source: a, end: a)
      }
    }
    try expectRPCError(.targetChanged, "destination snapshot moved") {
      try end.validateSnapshots(source: a, end: b)
    }
  }

  static func checkVisualDrags() async throws {
    @Sendable func window(
      _ id: CGWindowID, width: CGFloat = 500, x: CGFloat = 300, doc: String = "board",
      parent: NativeWindow? = nil
    ) -> NativeWindow {
      let cg = CGEntry(
        id: id, pid: getpid(), frame: CGRect(x: x, y: 200, width: width, height: 400),
        layer: 0, zOrder: nil, onScreen: true, name: nil)
      return NativeWindow(
        app: NativeApp(pid: getpid()), birth: "fixture", el: AXUIElementCreateApplication(getpid()),
        id: id, cg: cg, role: parent == nil ? kAXWindowRole : kAXSheetRole, title: nil,
        document: doc,
        frame: CGRect(x: x, y: 200, width: 500, height: 400), minimized: false,
        focused: false, main: true, parentWindowId: parent?.id, parentEl: parent?.el)
    }
    func line(_ text: String, _ x: CGFloat, _ y: CGFloat = 100) -> OCRMatch {
      OCRMatch(text: text, confidence: 1, frame: CGRect(x: x, y: y, width: 40, height: 12))
    }
    let source = window(7)
    let other = window(8)
    let card = OCRQuery(text: "Card", sameRowAs: "Staging", sameColumnAs: "Queue")
    let drop = OCRQuery(text: "Drop", sameRowAs: "Staging", sameColumnAs: "Ready")
    let deadline = ContinuousClock.now + .seconds(10)
    var frames = [CGWindowID]()
    var current = source
    func attempt(_ destination: NativeWindow, _ lines: [OCRMatch]) async throws -> (
      OCRMatch, OCRMatch
    )? {
      try await LiveDrag.visualPair(
        from: source, query: card, to: destination, destination: drop, deadline: deadline,
        checkPresentation: { try validateOCRFrame(current, $0) },
        capture: { window in
          frames.append(try requireValue(window.id))
          return OCRPage(lines: lines)
        })
    }
    let headers = [line("Staging", 0), line("Queue", 100, 10), line("Ready", 200, 10)]
    let missing = try await attempt(source, headers + [line("Card", 100)])
    try require(missing == nil && frames == [7])
    let next = headers + [line("Card", 113), line("Card", 100, 150), line("Drop", 201)]
    let pair = try requireValue(await attempt(source, next))
    try require(pair.0.frame.minX == 113 && pair.1.frame.minX == 201 && frames == [7, 7])
    _ = try await attempt(other, next)
    try require(frames == [7, 7, 7, 8])
    current = window(7, width: 497)
    do {
      _ = try await attempt(other, next)
      throw TestFailure("Used a source that moved while capturing the destination")
    } catch is OCRFrameChanged {}
    current = source
    let moved = headers + [line("Card", 105), line("Drop", 217)]
    let fresh = try requireValue(await attempt(other, moved))
    try require(frames.suffix(4) == [7, 8, 7, 8])
    try require(fresh.0.frame.minX == 105 && fresh.1.frame.minX == 217)
    let late = try await LiveDrag.visualPair(
      from: source, query: card, to: other, destination: drop, deadline: .now,
      checkPresentation: { _ in throw TestFailure("Expired capture") },
      capture: { _ in throw TestFailure("Expired lookup started a capture") })
    try require(late == nil)
    do {
      _ = try await attempt(source, next + [line("Drop", 210)])
      throw TestFailure("A duplicate destination must prevent a drag")
    } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

    // The first successful read is an ordinary miss, not an interrupted
    // capture. Both windows may be laid out again before the labels appear.
    func afterMiss(missing: String, sheet: Bool = false, changedDocument: CGWindowID? = nil)
      async throws -> ResolvedDrag
    {
      var action: Object = ["fromRef": ["ocr": "Card"], "toRef": ["ocr": "Drop"]]
      if sheet {
        action["toRef"] = ["ocr": "Drop", "childRole": kAXSheetRole]
      } else {
        action["toWindowId"] = 8
      }
      let drag = try LiveDrag(action, prior: nil, store: SnapshotStore())
      let captures = TestCounter()
      return try await drag.resolve(
        target: ["windowId": 7], pinned: nil, deadline: .now + .seconds(2),
        resolveWindow: { target, role in
          let x: CGFloat = captures.value < 2 ? 300 : 450
          let parent = try window(target.integer("windowId"), x: x)
          let id: CGWindowID = role == nil ? try requireValue(parent.id) : 8
          return window(
            id, x: x, doc: captures.value >= 2 && changedDocument == id ? "replacement" : "board",
            parent: role == nil ? nil : parent)
        },
        checkPresentation: { _ in },
        capture: { w in
          let count = captures.increment()
          let label = w.id == 7 ? "Card" : "Drop"
          return OCRPage(
            lines: count <= 2 && label == missing ? [] : [line(label, count <= 2 ? 5 : 25)])
        })
    }
    for (missing, sheet) in [("Card", false), ("Drop", false), ("Drop", true)] {
      let resolved = try await afterMiss(missing: missing, sheet: sheet)
      try require(resolved.from.window.frame?.minX == 450 && resolved.to.window.frame?.minX == 450)
      try require(
        resolved.from.visual?.match.frame.minX == 25 && resolved.to.visual?.match.frame.minX == 25)
    }
    for changed: CGWindowID in [7, 8] {
      do {
        _ = try await afterMiss(missing: "Drop", changedDocument: changed)
        throw TestFailure("Retargeted a different document after an OCR miss")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
    }
  }

  static func checkRowActions(snapshot: WindowSnapshot) throws {
    let table = ["role": kAXTableRole]
    let read: Object = ["type": "read_rows", "ref": table, "start": 0, "count": 1]
    let select: Object = ["type": "select_rows", "ref": table, "rowRefs": [["text": "Staging"]]]
    let reader = try requireValue(LiveActionRef(read))
    let writer = try requireValue(LiveActionRef(select))
    try require(!reader.enabledRequired && writer.enabledRequired)
    try require(isPassiveStep("read_rows") && !isPassiveStep("select_rows"))
    let next = ActionDispatch(following: [("read_rows", read), ("key", ["key": "return"])])
    try require(next.needsKeyboardRecipient)
    // Simulate a fast table lookup followed by a scan longer than the default lookup wait.
    let started = ContinuousClock.now - .seconds(31)
    for kind in ["read_rows", "select_rows", "press"] {
      let dispatch = ActionDispatch()
      let lookup = dispatch.beginLiveLookup(kind, requestDeadline: nil, now: started)
      try require(lookup < .now)
      if kind == "press" {
        try expectRPCError(.targetNotFound, "expired control") { try dispatch.checkBeforeInput() }
      } else {
        try dispatch.checkBeforeInput()
      }
      _ = dispatch.beginLiveLookup(kind, requestDeadline: .now())
      try expectRPCError(.targetNotFound, "expired request") { try dispatch.checkBeforeInput() }
      try require(!dispatch.sent)
    }
    let store = SnapshotStore()
    func preflight(_ action: Object, prior: WindowSnapshot? = nil) throws {
      let first: (String, Object) = ("click", ["x": 0, "y": 0])
      _ = try GlobalAction.preflightTarget(
        for: [first, (action.string("type"), action)], baseTarget: ["windowId": snapshot.windowId],
        store: store, priorWindow: prior)
    }
    try preflight(read)
    try preflight(select)
    for var action in [read, select] {
      action.removeValue(forKey: "ref")
      let kind = try action.string("type")
      try require(GlobalAction.needsWindow(kind, action, target: [:]))
      try preflight(action)
      try expectRPCError(.invalidArgument, "\(kind) without a target") {
        _ = try GlobalAction.preflightTarget(
          for: [("click", ["x": 0, "y": 0]), (kind, action)], baseTarget: [:], store: store)
      }
    }
    try preflight(["type": "select_rows", "ref": table, "rowRefs": []])
    try preflight(["type": "read_rows", "ref": "e1"], prior: snapshot)
    let criteria: [Object] = [
      ["column": "Name", "text": "Prod", "matchMode": "prefix"], ["column": 1, "text": "QA"],
    ]
    try preflight([
      "type": "read_rows", "columns": [1, "Name"], "rowScope": "visible", "where": criteria,
    ])
    let mixed: [Any] = [
      "e2", ["text": "Prod", "matchMode": "prefix"], ["index": 0], ["index": 2, "text": "QA"],
      ["where": criteria], ["index": 3, "where": criteria],
    ]
    try preflight(["type": "select_rows", "rowRefs": mixed], prior: snapshot)
    for ref: Any in ["e1", table] {
      try preflight(["type": "select_rows", "ref": ref, "rowRefs": mixed], prior: snapshot)
    }
    for bad: Object in [
      ["start": -1], ["count": 0], ["start": false], ["count": 1.5], ["ref": ""],
      ["ref": 1], ["ref": NSNull()], ["rowScope": "active"], ["rowScope": false],
      ["columns": []], ["columns": "Name"], ["columns": [0, ""]], ["columns": [true]],
      ["columns": [-1]], ["columns": [0.5]],
      ["columns": [NSDecimalNumber(string: "1.000000000000000001")]],
    ] {
      try expectInvalidArg({ try preflight(read.merging(bad) { _, v in v }) }, "read_rows \(bad)")
    }
    for bad: Any in [
      [], criteria[0], [["column": "Name"]], [["text": "Prod"]], [["column": true, "text": "x"]],
      [["column": -1, "text": "x"]], [["column": "", "text": "x"]],
      [["column": 0, "text": "", "matchMode": "prefix"]],
      [["column": 1, "text": "", "matchMode": "contains"]],
      [["column": 1, "text": "x", "matchMode": "regex"]],
      [criteria[0], ["column": 0, "text": "x", "role": "AXCell"]],
    ] {
      try expectInvalidArg(
        { try preflight(["type": "read_rows", "where": bad]) }, "read_rows where \(bad)")
      try expectInvalidArg(
        {
          try preflight(["type": "select_rows", "rowRefs": [["index": 0, "where": bad]]])
        }, "select_rows where \(bad)")
    }
    for bad: Any in [
      "e1", [false], [""], [Object()], [["text": ""]], [["text": 1]],
      [["text": "A"], ["text": "B", "matchMode": "regex"]], [["text": "A", "role": kAXRowRole]],
      [["text": "Prod", "where": criteria]], [["where": criteria, "matchMode": "contains"]],
    ] {
      var action = select
      action["rowRefs"] = bad
      try expectInvalidArg({ try preflight(action) }, "select_rows \(bad)")
    }
    try expectRPCError(.staleSnapshot, "mixed selectors still need a snapshot for row refs") {
      try preflight(["type": "select_rows", "ref": table, "rowRefs": mixed])
    }
    try expectRPCError(.staleSnapshot, "unknown row avoids earlier click") {
      try preflight(["type": "select_rows", "ref": table, "rowRefs": ["e3"]], prior: snapshot)
    }
    for kind in ["read_rows", "select_rows"] {
      try expectInvalidArg(
        { _ = try LiveActionRef(["type": kind, "ref": ["ocr": "Staging"]]) }, kind)
    }
  }

  static func checkRecycledRows() async throws {
    let rows = (1001...1010).map { AXUIElementCreateApplication(pid_t($0)) }
    let old = rows[0]
    let target = rows[1]
    struct RecycledState: Sendable {
      var slots: [AXReference]
      var title = "Staging West"
      var reads = [AXReference]()
    }
    let slots = rows.map(AXReference.init)
    let fixture = OSAllocatedUnfairLock(initialState: RecycledState(slots: slots))
    var reads: [AXUIElement] { fixture.withLock { $0.reads }.map(\.wrappedValue) }
    let reader = AXTableRows(
      table: AXUIElementCreateSystemWide(), count: { [count = rows.count] _ in count },
      slice: { _, range in rowSlice(fixture.withLock { $0.slots }, range) },
      batch: { [target = AXReference(wrappedValue: target)] row, keys in
        let ref = AXReference(wrappedValue: row)
        let title = fixture.withLock {
          $0.reads.append(ref)
          return $0.title
        }
        let fields: Object = [
          kAXRoleAttribute: kAXRowRole,
          kAXTitleAttribute: row == target.wrappedValue ? title : "Other",
        ]
        var attrs = AXBatch(row, [])
        let all = keys + AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]
        attrs.merge(all, all.map { fields[$0] as CFTypeRef? ?? kCFNull })
        return attrs
      })
    // Validate all guards once before writing, then only pending guards after earlier toggles.
    // The final handle is a snapshot ref.
    let indexed = try reader.resolve(rows.indices.dropLast().map { ["index": $0] })
    try require(indexed.map(\.el) == Array(rows.dropLast()))
    try require(reads == Array(rows.dropLast()))
    fixture.withLock { $0.reads.removeAll() }
    var writes = [AXUIElement]()
    try await writeSelectedRows(
      rows, changes: rows.map { ($0, true) }, reader: reader, named: indexed
    ) {
      row, _, _ in writes.append(row)
    }
    try require(writes == rows)
    let pending = Array(rows.dropFirst().dropLast())
    try require(reads == Array(rows.dropLast()) + pending, "Row reads: \(reads.count)")

    func expectNoWrite(
      _ expected: ErrorCode, _ requested: [AXUIElement], _ named: [LiveRowMatch],
      reader: AXTableRows
    ) async throws {
      let toggles = [(old, false)] + requested.map { ($0, true) }
      for changes: [(AXUIElement, Bool)]? in [nil, toggles] {
        writes.removeAll()
        do {
          try await writeSelectedRows(requested, changes: changes, reader: reader, named: named) {
            row, _, _ in writes.append(row)
          }
          throw TestFailure("Dispatched an expired or stale row selection")
        } catch let error as RPCError {
          try require(error.code == expected && writes.isEmpty)
        }
      }
    }
    var expired = reader
    expired.deadline = .now()
    try expectRPCError(.actionFailed, "expired clear must not skip the deadline") {
      _ = try expired.resolve([])
    }
    try await expectNoWrite(.actionFailed, [], [], reader: expired)
    try await expectNoWrite(.actionFailed, [target], [], reader: expired)
    fixture.withLock { $0.slots.swapAt(0, 1) }
    try await expectNoWrite(.targetChanged, [target], [indexed[1]], reader: reader)
    fixture.withLock { $0.slots = slots }

    // The index still matches after recycling, but the label on the same handle must also match.
    let prefix: Object = ["text": "Staging", "matchMode": "prefix"]
    let cell: Object = ["where": [["column": 0, "text": "Staging", "matchMode": "prefix"]]]
    for selector in [prefix, cell] {
      fixture.withLock { $0.title = "Staging West" }
      let named = try reader.resolve([["index": 1], selector])
      // Recycled during setup, before even the first deselection.
      fixture.withLock { $0.title = "Staging East" }
      try await expectNoWrite(.targetChanged, [target], named, reader: reader)
      fixture.withLock { $0.title = "Staging West" }
      writes.removeAll()
      do {
        try await writeSelectedRows(
          [target], changes: [(old, false), (target, true)], reader: reader, named: named
        ) { row, _, _ in
          writes.append(row)
          // Deselecting recycles the same handle and slot.
          fixture.withLock { $0.title = "Staging East" }
        }
        throw TestFailure("Selected the replacement row")
      } catch let error as RPCError {
        try require(error.code == .targetChanged && writes == [old])
      }
    }
  }

  static func checkVisualPointers() throws {
    let ocr = ["ocr": "Continue"]
    for kind in ["click", "hover", "mouse_down", "mouse_up", "scroll"] {
      guard case .ocr(let query) = try LiveActionRef(["type": kind, "ref": ocr])?.query,
        query.text == "Continue", query.mode == .exact,
        query.sameRowAs == nil, query.sameColumnAs == nil
      else { throw TestFailure("Expected exact visual lookup for \(kind)") }
    }
    let params: Object = [
      "type": "click", "delivery": "background",
      "ref": [
        "ocr": "Next", "matchMode": "prefix", "childRole": "AXSheet",
        "sameRowAs": "Staging", "sameColumnAs": "Ready",
      ],
    ]
    let ref = try requireValue(LiveActionRef(params))
    guard case .ocr(let query) = ref.query, query.text == "Next", query.mode == .prefix,
      query.sameRowAs == "Staging", query.sameColumnAs == "Ready", ref.childRole == kAXSheetRole
    else { throw TestFailure("Expected scoped visual lookup in a sheet") }
    let drag = try LiveActionRef(["type": "drag", "fromRef": ocr, "toRef": ["text": "Drop"]])
    try require(drag == nil, "Drag endpoints must be resolved separately")
    for action: Object in [
      ["type": "press", "ref": ocr], ["type": "type", "ref": ocr], ["type": "drag", "ref": ocr],
      ["type": "click", "fromRef": ocr], ["type": "hover", "toRef": ocr],
      ["type": "click", "ref": ocr, "x": 0], ["type": "hover", "ref": ocr, "y": 0],
      ["type": "click", "ref": ["ocr": "Continue", "role": "AXButton"]],
      ["type": "click", "ref": ["ocr": "Continue", "text": "Continue"]],
      ["type": "click", "ref": ["ocr": "Continue", "sameRowAs": ""]],
      ["type": "click", "ref": ["ocr": "Continue", "sameColumnAs": 1]],
      ["type": "click", "ref": ["text": "Continue", "sameRowAs": "Staging"]],
      ["type": "click", "ref": ["role": "AXButton", "sameColumnAs": "Ready"]],
      ["type": "click", "ref": ["ocr": ""]], ["type": "click", "ref": ["ocr": 1]],
      ["type": "click", "ref": ["ocr": "Continue", "matchMode": "regex"]],
    ] {
      try expectInvalidArg({ _ = try LiveActionRef(action) }, "invalid visual ref: \(action)")
    }
    let pid = getpid()
    let root = AXUIElementCreateApplication(pid)
    let child = AXUIElementCreateApplication(Int32.max)
    func window(sheet: Bool, x: CGFloat = 300, doc: String = "initial") -> NativeWindow {
      NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: sheet ? child : root, id: sheet ? 8 : 7,
        cg: nil, role: sheet ? kAXSheetRole : kAXWindowRole, title: nil, document: doc,
        frame: CGRect(x: x, y: 200, width: 500, height: 400), minimized: false,
        focused: false, main: !sheet, parentWindowId: sheet ? 7 : nil, parentEl: sheet ? root : nil)
    }
    let hit = OCRMatch(
      text: "Next step", confidence: 0.93, frame: CGRect(x: 12, y: 50, width: 71, height: 18))
    let parent = window(sheet: false)
    let sheet = window(sheet: true)
    let visual = VisualPointer(match: hit, parent: parent, window: sheet, childRole: ref.childRole)
    let coordinates = visual.coordinates(params)
    let x = try coordinates.number("x")
    let y = try coordinates.number("y")
    try require(x == 47.5 && y == 59 && coordinates["ref"] == nil)
    try require(coordinates["delivery"] as? String == "background")
    try visual.validate { target, role in
      try require(target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid)
      return role == kAXSheetRole ? sheet : parent
    }
    try expectRPCError(.targetChanged, "OCR sheet moved") {
      try visual.validate { _, role in role == nil ? parent : window(sheet: true, x: 305) }
    }
    try expectRPCError(.targetChanged, "OCR parent navigated") {
      try visual.validate { _, role in role == nil ? window(sheet: false, doc: "new") : sheet }
    }
    try expectRPCError(.targetChanged, "OCR sheet replaced") {
      try visual.validate { _, _ in parent }
    }
  }

}
