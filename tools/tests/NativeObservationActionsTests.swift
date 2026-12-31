import AppKit
import Carbon.HIToolbox
import os

extension NativeObservationTest {
  static func checkDisplayRects() throws {
    let primaryHeight: CGFloat = 900
    let cases: [(String, CGRect, CGRect, CGRect)] = [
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
      try require(visible == expected && displayBounds.contains(visible), placement)
    }
  }

  static func checkWindowTiles() throws {
    let visible = topLeftDisplayRect(
      CGRect(x: -1280.5, y: 925.75, width: 1251.5, height: 751.5), primaryHeight: 900)
    let size = CGSize(width: 400.5, height: 250.25)
    for (position, expected): (String, CGRect) in [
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
    ] {
      try require(
        try WindowTile(["position": position]).frame(in: visible, currentSize: size) == expected,
        position)
    }

    let primary = DisplayArea(
      display: ActiveDisplay(id: 1, bounds: CGRect(x: 0, y: 0, width: 1440, height: 900)),
      visibleFrame: CGRect(x: 0, y: 24, width: 1440, height: 828), scaleFactor: 2, isMain: true)
    let secondary = DisplayArea(
      display: ActiveDisplay(id: 2, bounds: CGRect(x: -1280, y: 0, width: 1280, height: 800)),
      visibleFrame: CGRect(x: -1280, y: 25, width: 1280, height: 751), scaleFactor: 1, isMain: false
    )
    let larger = DisplayArea(
      display: ActiveDisplay(id: 3, bounds: CGRect(x: 1440, y: 0, width: 1920, height: 1200)),
      visibleFrame: CGRect(x: 1440, y: 24, width: 1920, height: 1176), scaleFactor: 1, isMain: false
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
    try require(
      current == secondary.visibleFrame && result["displayId"] as? UInt32 == 2
        && result["verified"] as? Bool == true && writes.count == 2)
    writes.removeAll()
    _ = try fill.apply(on: screens, readFrame: { current }, canSet: { _ in false }, write: write)
    try require(writes.isEmpty, "Already tiled window needs no writable attributes")

    let center = try WindowTile(["position": "center", "displayId": 1])
    _ = try center.apply(
      on: screens, readFrame: { current }, canSet: { $0 == kAXPositionAttribute }, write: write)
    try require(
      writes == [kAXPositionAttribute] && current.size == secondary.visibleFrame.size
        && current.origin == CGPoint(x: 80, y: 63))
    try require(
      center.frame(in: primary.visibleFrame, currentSize: CGSize(width: 1600, height: 600))
        == CGRect(x: 0, y: 138, width: 1440, height: 600))
    try require(
      center.frame(in: primary.visibleFrame, currentSize: CGSize(width: 900, height: 1000))
        == CGRect(x: 270, y: 24, width: 900, height: 828))
    current = CGRect(x: 1600, y: 100, width: 1600, height: 1000)
    try require(center.frame(in: visible, currentSize: current.size) == visible)
    writes.removeAll()
    let fitted = try center.apply(
      on: [primary, larger], readFrame: { current }, canSet: { _ in true }, write: write)
    try require(
      current == primary.visibleFrame && fitted["verified"] as? Bool == true
        && writes == [kAXSizeAttribute, kAXPositionAttribute])

    writes.removeAll()
    try expectRPCError(.targetNotFound, "off-display window needs explicit destination") {
      _ = try fill.apply(on: screens, readFrame: { visible }, canSet: { _ in true }, write: write)
    }
    try expectRPCError(.targetNotFound, "unavailable display must not fall back") {
      _ = try center.apply(
        on: [secondary], readFrame: { secondary.visibleFrame }, canSet: { _ in true }, write: write)
    }
    for bad: Object in [["position": "full"], ["position": "left", "displayId": 1.5]] {
      try expectInvalidArg({ _ = try WindowTile(bad) }, "invalid tile \(bad)")
    }
    let corner = try WindowTile(["position": "bottom_right"])
    try expectRPCError(.unsupportedAction, "avoid partial resize") {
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
        throw TestFailure("Expected constrained or partially applied tile")
      } catch let error as RPCError {
        let details = error.details as? Object
        try require(
          error.code == (partial ? .unknownOutcome : .verificationFailed)
            && details?["verified"] as? Bool == false && details?["displayId"] as? UInt32 == 1
            && (details?["frame"] as? Object)?["width"] as? CGFloat == 800
            && (details?["requestedFrame"] as? Object)?["width"] as? CGFloat == 720
            && writes == (partial ? [kAXSizeAttribute] : [kAXSizeAttribute, kAXPositionAttribute]))
      }
    }
    var readable: CGRect? = secondary.visibleFrame
    do {
      _ = try center.apply(
        on: screens, readFrame: { readable }, canSet: { _ in true },
        write: { _, _ in readable = nil }
      )
      throw TestFailure("Missing readback must not reuse old or requested frame")
    } catch let error as RPCError {
      let details = error.details as? Object
      try require(
        error.code == .verificationFailed && details?["verified"] as? Bool == false
          && details?["frame"] is NSNull && details?["displayId"] is NSNull)
    }
  }

  static func checkAXLines() throws {
    let controls =
      "\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"
    let escaped =
      #"\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"#
    let treeCases: [(String, Object, String)] = [
      (
        "AXButton", ["identifier": "save-btn", "actions": ["AXPress"], "enabled": false],
        #"  [e1] AXButton id="save-btn" (AXPress, disabled)"#
      ),
      (
        "AXButton", ["identifier": "Save", "title": "Save", "enabled": true],
        #"  [e1] AXButton "Save""#
      ),
      ("AXButton", ["identifier": "", "enabled": NSNull()], "  [e1] AXButton"),
      (
        "AXMenuItem", ["title": "Save As", "cmdChar": "S", "cmdModifiers": 1],
        #"  [e1] AXMenuItem "Save As" shortcut=⇧⌘S"#
      ),
      (
        "AXMenuItem", ["cmdChar": "S", "cmdModifiers": 7],
        "  [e1] AXMenuItem shortcut=⌃⌥⇧⌘S"
      ),
      (
        "AXMenuItem", ["cmdChar": "", "cmdGlyph": kMenuReturnGlyph, "cmdModifiers": 14],
        "  [e1] AXMenuItem shortcut=⌃⌥↩"
      ),
      ("AXMenuItem", ["cmdGlyph": kMenuLeftArrowGlyph], "  [e1] AXMenuItem shortcut=⌘←"),
      (
        "AXMenuItem", ["title": "No Shortcut", "cmdModifiers": 0],
        #"  [e1] AXMenuItem "No Shortcut""#
      ),
      (
        "AXButton", ["title": "Save\(controls)", "actions": ["AXPress\(controls)"]],
        "  [e1] AXButton \"Save\(escaped)\" (AXPress\(escaped))"
      ),
    ]
    for (role, fields, expected) in treeCases {
      let line = AXText.treeLine(
        ref: "e1", role: role, fields: fields, notificationContainer: false, frame: nil, indent: 1)
      try require(
        line == expected, "Expected \(expected.debugDescription), got \(line.debugDescription)")
    }

    for (ref, fields, expected): (String, Object, String) in [
      (
        "e1", ["title": "Example", "url": "file:///Applications/My%20App.app"],
        #"[e1] Example url="/Applications/My App.app""#
      ),
      (
        "e2", ["title": "Example", "url": "https://example.com/"],
        #"[e2] Example url="https://example.com/""#
      ),
      ("e3", ["title": "Example", "url": NSNull()], "[e3] Example"),
      ("e4", ["title": "Trash", "enabled": false], "[e4] Trash (disabled)"),
    ] {
      try require(AXText.dockLine(ref: ref, fields: fields, frame: nil) == expected)
    }

    let multilineAction = "Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null)"
    for (ref, app, pid, fields, expected): (String, String, pid_t, Object, String) in [
      (
        "e1", "Control Center", 42,
        [
          "title": "Wi-Fi", "identifier": "com.apple.wifi", "actions": ["AXPress"],
          "enabled": false,
        ],
        #"[e1] Control Center pid=42 "Wi-Fi" id="com.apple.wifi" (AXPress, disabled)"#
      ),
      (
        "e2", "Clock", 43,
        ["title": "10:00", "identifier": "10:00", "actions": [String](), "enabled": true],
        #"[e2] Clock pid=43 "10:00""#
      ),
      (
        "e3", "MenuBarAgent", 44,
        [
          "title": "Bluetooth", "identifier": "com.apple.menuextra.bluetooth",
          "actions": ["AXPress", multilineAction], "enabled": true,
        ],
        #"[e3] MenuBarAgent pid=44 "Bluetooth" id="com.apple.menuextra.bluetooth" (AXPress, Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null))"#
      ),
    ] {
      let line = AXText.extrasLine(
        ref: ref, appName: app, pid: pid, role: kAXMenuBarItemRole, fields: fields, frame: nil)
      try require(!line.contains("\n") && line == expected)
    }
  }

  static func checkTextMatchingAndFilters() throws {
    // Empty query always fails across all modes and case settings.
    for mode in [TextMatchMode.contains, .exact, .prefix] {
      for caseSensitive in [false, true] {
        try require(
          !matchesText(["", "Save", nil], query: "", mode: mode, caseSensitive: caseSensitive))
      }
    }
    let textCases: [([String?], String, TextMatchMode, Bool, Bool)] = [
      (["Save", "As"], "Save As", .contains, false, false),
      (["Save", "As"], "veA", .contains, false, false),
      ([nil, "Save As"], "ave a", .contains, false, true),
      (["Save As"], "save", .exact, false, false),
      (["Save", "Save As"], "save", .exact, false, true),
      (["Save As"], "save", .prefix, false, true),
      (["AutoSave"], "save", .prefix, false, false),
      (["Save As"], "Save", .contains, true, true),
      (["Save As"], "save", .contains, true, false),
      (["Save"], "Save", .exact, true, true),
      (["Save"], "save", .exact, true, false),
      (["Save As"], "Save", .exact, true, false),
      (["Save As"], "Save", .prefix, true, true),
      (["Save As"], "save", .prefix, true, false),
      (["AutoSave"], "Save", .prefix, true, false),
    ]
    for (candidates, query, mode, caseSensitive, expected) in textCases {
      try require(
        matchesText(candidates, query: query, mode: mode, caseSensitive: caseSensitive) == expected)
    }

    // AXFilter: exact role + query + matchMode.
    let buttonOnly = try AXFilter(["role": "AXButton"])
    let exactButton = try AXFilter(["role": "AXButton", "query": "save", "matchMode": "exact"])
    let prefixSubrole = try AXFilter(["query": "axclose", "matchMode": "prefix"])
    for (filter, role, candidates, expected) in [
      (buttonOnly, "AXButton", ["OK"] as [String?], true),
      (buttonOnly, "AXRadioButton", ["OK"], false),
      (exactButton, "AXButton", ["Save", nil, "AXButton"], true),
      (exactButton, "AXButton", ["Save As", nil, "AXButton"], false),
      (exactButton, "AXRadioButton", ["Save", nil, "AXRadioButton"], false),
      (prefixSubrole, "AXButton", [nil, "AXCloseButton"], true),
      (prefixSubrole, "AXButton", [nil, "MyAXCloseButton"], false),
    ] {
      try require(filter.matches(role: role, candidates: candidates) == expected)
    }

    // AXProjection equality and invalid arguments.
    let baselineDefault = try AXProjection(["query": "Save", "role": "AXButton"])
    let baselineExplicit = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "contains",
    ])
    try require(baselineDefault == baselineExplicit)
    try require(
      baselineDefault
        != (try AXProjection(["query": "Save", "role": "AXButton", "matchMode": "exact"])))
    try require(baselineDefault != (try AXProjection(["query": "Save", "role": "AXLink"])))
    for bad: Object in [
      ["role": ""], ["role": 42], ["query": 42], ["matchMode": "regex"], ["matchMode": true],
    ] {
      try expectInvalidArg({ _ = try AXProjection(bad) }, "invalid AXProjection \(bad)")
    }
    print("Passed offline text matching, AXFilter, and AXProjection equality checks")
  }

  static func checkWaitPredicates() throws {
    let omitted = try WaitPredicate(["text": "Save"], kind: "element_present")
    let exactText = try WaitPredicate(
      ["text": "Save", "matchMode": "exact"], kind: "element_present")
    let prefixWithTitle = try WaitPredicate(
      ["title": "Export", "text": "doc-", "matchMode": "prefix"], kind: "element_enabled")
    try require(omitted.matchMode == .contains)
    for (pred, title, id, expected) in [
      (omitted, "Save As", nil as String?, true),
      (omitted, "save as", nil, false),
      (exactText, "Save", nil, true),
      (exactText, "Save As", nil, false),
      (exactText, "save", nil, false),
      (prefixWithTitle, "Export", "doc-1", true),
      (prefixWithTitle, "Export PDF", "doc-1", false),
      (prefixWithTitle, "Export", "my-doc-1", false),
    ] {
      try require(
        pred.matches(title: title, desc: nil, id: id, value: nil, enabled: true) == expected)
    }
    for mode in ["contains", "exact", "prefix"] {
      let empty = try WaitPredicate(["text": "", "matchMode": mode], kind: "element_present")
      try require(!empty.matches(title: "", desc: "", id: "", value: "", enabled: true))
    }
    for (params, kind): (Object, String) in [
      (["text": 123], "element_present"),
      (["title": "Save", "matchMode": "exact"], "element_present"),
      (["text": "Save", "matchMode": "regex"], "element_present"),
      (["text": "Save", "matchMode": "exact"], "window_present"),
      (["text": "Save", "matchMode": "exact"], "window_absent"),
      (["text": "Save", "matchMode": "exact"], "title_contains"),
      (["text": "Save", "matchMode": "exact"], "document_contains"),
    ] {
      try expectInvalidArg(
        { _ = try WaitPredicate(params, kind: kind) }, "invalid WaitPredicate \(kind) \(params)")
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
    try plan.validatePreDispatch(
      topParams: p, target: target, surface: nil, priorWindow: nil, store: store)
    try require(plan.captureAfter && !plan.referencesRetainedSnapshot)
    let obs = plan.buildObserveParams(
      topParams: ["snapshotId": "action-only"], target: target, surface: nil, priorWindow: nil)
    try require(
      try windowReferenceSnapshot(obs, store, baseline: nil) == nil && obs["snapshotId"] == nil
        && obs["includeAx"] as? Bool == false)
    guard case .live(let selector, false) = try ObserveGeometry(obs).cropRef,
      case .element(let predicate) = selector.query
    else { throw TestFailure("Expected live AX crop") }
    try require(
      !selector.enabledRequired && predicate.matchMode == .exact
        && selector.within?.text == "Berlin" && selector.within?.matchMode == .prefix)
    var manual = obs
    manual["enableManualAX"] = true
    guard case .live(_, true) = try ObserveGeometry(manual).cropRef else {
      throw TestFailure("Crop-only observations must honor manual AX")
    }
    manual["includeAx"] = true
    guard case .live(_, false) = try ObserveGeometry(manual).cropRef else {
      throw TestFailure("AX projection already requested manual accessibility")
    }

    var tree = try Tree(
      projection: AXProjection([:]), focused: nil, menu: false, renderLines: false,
      markWindow: nil, hostPid: getpid(), liveRef: selector)
    let root = AXUIElementCreateApplication(getpid())
    var attrs = AXBatch(root, [])
    attrs.merge(
      AXBatch.identity + [kAXChildrenAttribute],
      [kAXWindowRole as CFString, kCFNull, [] as CFArray]
    )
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
    try require(try LiveActionRef(["type": "press", "ref": "e1"]) == nil)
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
    try require(
      ref.childRole == kAXSheetRole && !exact.accepts(role: "AXStaticText")
        && exact.matches(title: nil, desc: nil, id: "Save", value: nil, enabled: true)
        && !exact.matches(title: "Save As", desc: "save", id: nil, value: nil, enabled: true))
    let prefix = try selector(["text": "Save", "matchMode": "prefix"])
    guard case .element(let startsWith) = prefix.query else { throw TestFailure("Expected AX ref") }
    try require(startsWith.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))

    // AppKit text areas & Calculator buttons: AXBatch slot error handling and security guards.
    let pid = getpid()
    let textOnly = try selector(["text": "agent-rich-text"])
    func textArea(_ error: AXError, id: String, rich: String = "") throws -> Bool {
      var attrs = AXBatch(AXUIElementCreateApplication(pid), [])
      attrs.merge(
        AXBatch.identity + AXBatch.labels + [kAXValueAttribute],
        [
          kAXTextAreaRole as CFString, kCFNull, kCFNull, try axErrorValue(error),
          NSAttributedString(string: rich), id as CFString, kCFBooleanTrue, "Beta" as CFString,
        ])
      return try textOnly.matches(&attrs)
    }
    try require(
      try textArea(.failure, id: "agent-rich-text") && !textArea(.failure, id: "agent-notes")
        && textArea(.failure, id: "agent-notes", rich: "agent-rich-text"))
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
        try axErrorValue(.failure),
      ])
    try expectRPCError(.actionFailed, "unreadable value could conceal match") {
      _ = try textOnly.matches(&unreadable)
    }

    let eight = try selector(["role": kAXButtonRole, "text": "8"])
    var button = AXBatch(AXUIElementCreateApplication(pid), [])
    button.merge(
      AXBatch.identity + AXBatch.labels,
      [
        kAXButtonRole as CFString, try axErrorValue(.failure), "8" as CFString, kCFNull,
        try axErrorValue(.failure), kCFNull, kCFBooleanTrue,
      ])
    try require(try eight.matches(&button) && !button.canReadValue)
    try expectRPCError(.actionFailed, "preserve raw subrole error") {
      _ = try button.checked(kAXSubroleAttribute)
    }
    button.merge(
      [kAXTitleAttribute, kAXValueAttribute, kAXEnabledAttribute],
      ["Other" as CFString, "8" as CFString, try axErrorValue(.cannotComplete)])
    try require(try !eight.matches(&button))
    button.merge([kAXTitleAttribute], ["8" as CFString])
    try expectRPCError(.actionFailed, "matching button readiness") {
      _ = try eight.matches(&button)
    }
    button.merge(AXBatch.textLabels, nil, status: .failure)
    try expectRPCError(.actionFailed, "whole metadata batch failed") {
      _ = try eight.matches(&button)
    }
    button.merge(
      [kAXRoleAttribute, kAXChildrenAttribute],
      [try axErrorValue(.failure), try axErrorValue(.failure)])
    try expectRPCError(.actionFailed, "missing role") { _ = try eight.matches(&button) }
    var truncation = TruncationTracker()
    _ = button.children(truncation: &truncation)
    try require(truncation.reasons == [.axError])

    // LiveActionRef.Lookup state machine across disabled, timeout, pending web, axError, ambiguity.
    var births = [pid_t: String?]()
    func element(_ targetPid: pid_t, enabled: Bool) -> StoredElement {
      makeStoredElement(
        el: AXUIElementCreateApplication(targetPid), role: kAXButtonRole, enabled: enabled,
        hostPid: pid, remoteBirths: &births)
    }
    var tree = try Tree(
      projection: AXProjection([:], defaultFilteredDepth: true), focused: nil, menu: false,
      renderLines: false, markWindow: nil, hostPid: pid, liveRef: ref)
    try require(tree.visitLimit == AXWalkDefaults.filteredVisitLimit)
    tree.liveMatches = [element(pid, enabled: false)]
    try require(
      try ref.uniqueMatch(in: tree) == nil
        && selector(["role": "AXButton"], kind: "hover").uniqueMatch(in: tree)?.enabled == false)

    var empty = tree
    empty.liveMatches = []
    var timeout = empty
    timeout.truncation.record(.timeout)
    var interruptedDisabled = tree
    interruptedDisabled.truncation.record(.timeout)
    var interruptedEnabled = interruptedDisabled
    interruptedEnabled.liveMatches = [element(pid, enabled: true)]
    var pending = timeout
    pending.lazyWebPending = true
    var unreadableTree = timeout
    unreadableTree.truncation.record(.axError)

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
    for (scan, expected, parent, doc) in [
      (timeout, ErrorCode.actionFailed, "parent" as String?, nil as String?),
      (tree, .unsupportedAction, "parent", nil),
      (timeout, .unsupportedAction, "parent", nil),
      (empty, .targetNotFound, "parent", nil),
      (timeout, .targetNotFound, "parent", nil),
      (interruptedDisabled, .actionFailed, "parent", nil),
      (tree, .unsupportedAction, "parent", nil),
      (interruptedDisabled, .unsupportedAction, "parent", nil),
      (interruptedEnabled, .actionFailed, "parent", nil),
      (tree, .unsupportedAction, "parent", nil),
      (timeout, .actionFailed, "other", nil),
      (tree, .unsupportedAction, "parent", nil),
      (timeout, .actionFailed, "parent", "new"),
      (tree, .unsupportedAction, "parent", nil),
    ] {
      try check(scan, expected, parent: parent, document: doc)
    }
    lookup.error = RPCError(.targetNotFound, "Window unavailable.")
    try check(timeout, .actionFailed)
    for scan in [pending, unreadableTree] {
      try check(tree, .unsupportedAction)
      try check(scan, .actionFailed)
      try check(timeout, .actionFailed)
    }
    try check(tree, .unsupportedAction)

    tree.liveMatches = [element(pid, enabled: true)]
    let enabled = try lookup.candidate(for: ref, in: tree, parentDocument: "parent", document: nil)
    try require(lookup.error.code == .targetNotFound && enabled?.enabled == true && !tree.stopped)
    var partial = tree
    partial.truncation.record(.axError)
    try require(try ref.uniqueMatch(in: partial) == nil)
    partial.truncation.record(.maxDepth)
    try expectRPCError(.actionFailed, "cannot prove unique") {
      _ = try ref.uniqueMatch(in: partial)
    }
    tree.liveMatches.append(element(getppid(), enabled: true))
    try require(tree.stopped)
    try expectRPCError(.ambiguousTarget, "two live matches") {
      _ = try lookup.candidate(for: ref, in: tree, parentDocument: "parent", document: nil)
    }

    // ActionDispatch deadline & cancellation gates before input.
    let dispatch = ActionDispatch()
    dispatch.liveDeadline = .now
    try expectRPCError(.targetNotFound, "expired lookup") { try dispatch.checkBeforeInput() }
    try require(!dispatch.sent)
    dispatch.sent = true
    try dispatch.checkBeforeInput()
    let cancelled = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      try dispatch.checkBeforeInput()
    }
    do {
      try await cancelled.value
      throw TestFailure("Cancelled lookup allowed dispatch")
    } catch is CancellationError {}
  }
}
