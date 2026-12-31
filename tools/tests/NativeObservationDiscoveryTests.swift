import AppKit
import os

extension NativeObservationTest {
  static func checkWindowVisibility() throws {
    let pid = getpid()
    let app = NativeApp(pid: pid)
    let frame = CGRect(x: 10, y: 20, width: 300, height: 150)
    func entry(
      _ id: CGWindowID, owner: pid_t = getpid(), onScreen: Bool = false, layer: Int = 0,
      alpha: Double = 1, sharing: Int = 1, store: Int = 2, bounds: CGRect? = nil,
      name: String? = "Fixture"
    ) -> CGEntry {
      CGEntry(
        id: id, pid: owner, frame: bounds ?? frame, layer: layer, zOrder: 2, onScreen: onScreen,
        name: name, alpha: alpha, sharingState: sharing, storeType: store)
    }

    let visible = entry(1, onScreen: true)
    let cases: [(CGEntry?, String, String?, Bool, Bool)] = [
      (visible, "on_screen", nil, false, true),
      (visible, "minimized", "minimized", true, true),
      (visible, "off_display", "off_display", false, false),
      (entry(2), "off_space", "off_space", false, true),
      (entry(3, alpha: 0), "invisible", "invisible", false, true),
      (nil, "unknown", "no_cg_window", false, true),
      (entry(4, onScreen: true, sharing: 0), "on_screen", "sharing_none", false, true),
    ]
    for (cg, expected, reason, minimized, onDisplay) in cases {
      let window = makeWindow(
        pid: pid, id: cg?.id, cg: cg, title: "Fixture", frame: cg?.frame, minimized: minimized,
        isOnDisplay: onDisplay)
      let json = window.json
      try require(
        window.visibility.rawValue == expected && json["visibility"] as? String == expected
          && json["axAccessible"] as? Bool == true
          && json["isLikelyCapturable"] as? Bool == (reason == nil)
          && json["captureBlockReason"] as? String == reason)
    }
    let hidden = classifyWindowVisibility(
      minimized: false, isAppHidden: true, cg: visible, frame: frame, isOnDisplay: true)
    try require(
      hidden.rawValue == "app_hidden"
        && windowCaptureBlockReason(
          visibility: hidden, cg: visible, frame: frame, isOnDisplay: true)
          == "app_hidden"
    )

    // CG-only fallback filtering, pinned off-space lookup, and untitled visible window parity.
    let untitled = entry(12, onScreen: true, store: 0, name: nil)
    let discovery = Discovery(
      inventory: [
        visible, entry(2, name: " Fixture\n"), entry(3, alpha: 0), entry(4, layer: 1),
        entry(5, store: 0), entry(6, bounds: .zero), entry(7, owner: Int32.max), entry(8),
        entry(9, name: nil), entry(10, name: ""), entry(11, name: " \t\n"),
        untitled, entry(13, onScreen: true, layer: 1), entry(14, onScreen: true, alpha: 0),
        entry(15, onScreen: true, bounds: .zero), entry(16, owner: Int32.max, onScreen: true),
        entry(17, onScreen: true),
      ], displays: [ActiveDisplay(id: 42, bounds: frame)])
    let pin = discovery.pinnedWindow(2) { _ in nil }
    try require(pin?.id == 2 && pin?.pid == pid && pin?.zOrder == 2 && pin?.onScreen == false)
    try require(discovery.pinnedWindow(99) { _ in nil } == nil)
    let partial = discovery.cgOnlyWindows(
      apps: [app], existingWindowIds: [8, 17], includeOffSpace: false)
    try require(partial.map { $0["windowId"] as? CGWindowID } == [1, 12])
    try require(
      partial[0]["axAccessible"] as? Bool == false
        && partial[0]["visibility"] as? String == "on_screen")
    let records = discovery.cgOnlyWindows(
      apps: [app], existingWindowIds: [8], includeOffSpace: true)
    try require(records.map { $0["windowId"] as? CGWindowID } == [1, 2, 12, 17])
    let offSpace = records[1]
    try require(
      offSpace["title"] as? String == "Fixture"
        && offSpace["displayId"] as? CGDirectDisplayID == 42
        && offSpace["visibility"] as? String == "off_space"
        && offSpace["isLikelyOffSpace"] as? Bool == true
        && offSpace["axAccessible"] as? Bool == false
        && offSpace["isLikelyCapturable"] as? Bool == false
        && offSpace["captureBlockReason"] as? String == "off_space")
    let record = partial[1]
    try require(
      record["title"] is NSNull && record["axAccessible"] as? Bool == false
        && record["visibility"] as? String == "on_screen"
        && record["displayId"] as? CGDirectDisplayID == 42
        && record["isLikelyCapturable"] as? Bool == true)
    let single = untitled.windowJSON(
      app: app, birth: try? processBirthToken(pid: pid), displays: discovery.displays)
    try require(NSDictionary(dictionary: record).isEqual(to: single))
    try require(
      discovery.cgOnlyWindows(apps: [app], existingWindowIds: [], includeOffSpace: false)
        .map { $0["windowId"] as? CGWindowID } == [1, 12, 17])
  }

  static func checkNestedSurfaces() throws {
    let nodes = (0...640).map { AXUIElementCreateApplication(pid_t(20_000 + $0)) }
    let root = nodes[0]
    let popup = nodes[639]
    let index = Dictionary(uniqueKeysWithValues: nodes.enumerated().map { ($1, $0) })
    var reads = Set<AXUIElement>()
    var found = false
    let complete = try scanNestedSurfaces(
      windows: [root], statusItems: [], unmatched: [77], deadline: nil,
      role: { $0 == root ? kAXWindowRole : $0 == popup ? kAXPopoverRole : kAXGroupRole },
      children: { node in
        try require(reads.insert(node).inserted, "Cycle or shared node revisited")
        let i = try requireValue(index[node])
        if i == 0 { return Array(nodes[1...601]) }
        if i < 601 { return [root] }
        try require(nodes.indices.contains(i + 1))
        return [root, nodes[i + 1]]
      },
      add: { node, role, owner in
        try require(node == popup && role == kAXPopoverRole && owner == root)
        found = true
        return 77
      })
    try require(complete && found && reads.count == 639, "Stop at the last unmatched window")
    let expired = try scanNestedSurfaces(
      windows: [root], statusItems: [], unmatched: [77], deadline: .now,
      role: { _ in throw TestFailure("No AX reads after the deadline") },
      children: { _ in [] }, add: { _, _, _ in nil })
    try require(!expired)
    do {
      var checks = 0
      _ = try scanNestedSurfaces(
        windows: [root], statusItems: [], unmatched: [77], deadline: nil,
        check: {
          checks += 1
          if checks == 3 { throw CancellationError() }
        },
        role: { _ in kAXWindowRole }, children: { _ in [root, root] },
        add: { _, _, _ in nil })
      throw TestFailure("Cancellation cannot mean there were no popovers")
    } catch is CancellationError {}
  }

  static func checkListQuery() throws {
    let app: Object = ["name": "Navigator", "bundleId": "com.example.Web"]
    let other: Object = ["name": "Editor", "path": "/Navigator/Editor.app"]
    let first: Object = ["index": 1, "title": "News", "url": "https://news.test", "selected": true]
    let second: Object = [
      "index": 2, "tabId": "52", "title": "Release Notes", "url": "https://docs.test",
      "selected": false,
    ]
    func browserWindow(_ tabs: [Object]) -> Object {
      [
        "windowId": 14, "appName": "Navigator", "bundleId": "com.example.Web", "title": "Home",
        "browser": [
          "source": "applescript", "tabs": tabs, "url": "https://news.test", "mode": "normal",
        ] as Object,
      ]
    }
    let web = browserWindow([first, second])
    let doc: Object = ["appName": "Editor", "title": NSNull(), "document": "file:///Plan.txt"]
    let cg: Object = ["appName": "Editor", "title": "Home Office", "axAccessible": false]
    let apps = [app, other]
    let windows = [web, doc, cg]
    let diagnostics: Object = [
      "permissions": ["accessibility": true], "unavailable": [["pid": 12]], "displays": [["id": 6]],
    ]
    let queryCases: [(Object, [Object], [Object])] = [
      ([:], apps, windows),
      (["query": "VIGat"], [app], [web]),
      (["query": "com.example.web", "matchMode": "exact"], [app], [web]),
      (["query": "HOME", "matchMode": "prefix"], [], [web, cg]),
      (["query": "home", "matchMode": "exact"], [], [web]),
      (["query": "plan.txt"], [], [doc]),
      (["query": "release", "matchMode": "prefix"], [], [browserWindow([second])]),
      (["query": "docs.test"], [], [browserWindow([second])]),
      (["query": "https://news.test", "matchMode": "exact"], [], [browserWindow([first])]),
      (["query": "notes", "matchMode": "prefix"], [], []),
      (["query": "normal"], [], []),
    ]
    for (params, expectedApps, expectedWindows) in queryCases {
      var result = diagnostics
      var expected = diagnostics
      result["apps"] = apps
      result["windows"] = windows
      expected["apps"] = expectedApps
      expected["windows"] = expectedWindows
      try ListQuery(params)?.apply(to: &result)
      try require(NSDictionary(dictionary: result).isEqual(to: expected))
    }

    // Partial AX scan keeps truncation/permission metadata without inventing URLs or indices.
    let selected: Object = ["title": "Start", "selected": true, "url": NSNull()]
    func fallback(_ tabs: [Object]) -> Object {
      [
        "windows": [
          [
            "browser": [
              "source": "ax", "automationPermission": "denied", "truncated": true,
              "url": "https://start.test", "tabs": tabs,
            ] as Object
          ] as Object
        ]
      ]
    }
    var result = fallback([selected, ["title": "Other"]])
    try ListQuery(["query": "START.test"])?.apply(to: &result)
    try require(NSDictionary(dictionary: result).isEqual(to: fallback([selected])))
    for invalid: Object in [
      ["query": ""], ["query": 1], ["matchMode": "exact"], ["query": "a", "matchMode": "regex"],
    ] {
      try expectInvalidArg({ _ = try ListQuery(invalid) }, "invalid list query")
    }
  }

  static func checkInactiveWindowHandles() throws {
    let pid = getpid()
    let app = NativeApp(pid: pid)
    let birth = try processBirthToken(pid: pid)
    let a = AXUIElementCreateApplication(pid)
    let b = AXUIElementCreateSystemWide()
    let frame = CGRect(x: 0, y: 0, width: 300, height: 180)
    func entry(_ id: CGWindowID, owner: pid_t = getpid()) -> CGEntry {
      CGEntry(id: id, pid: owner, frame: frame, layer: 0, zOrder: nil, onScreen: id == 2, name: nil)
    }
    func window(_ el: AXUIElement, _ cg: CGEntry, _ title: String, role: String = kAXWindowRole)
      -> NativeWindow
    {
      makeWindow(
        pid: pid, birth: birth, el: el, id: cg.id, cg: cg, role: role, title: title, frame: frame,
        focused: cg.onScreen, main: cg.onScreen)
    }
    let original = window(a, entry(1), "Original")
    let visible = window(b, entry(2), "Visible")
    var handles = WindowHandles(pid: pid, birth: birth)
    try require(!handles.remember(window(a, entry(3), "Dialog", role: kAXSheetRole)))
    try require(!handles.remember(window(a, entry(3, owner: pid + 1), "Foreign")))
    try require(handles.remember(original) && !handles.remember(original))
    try require(handles.remember(visible))

    let unavailable = RPCError(.actionFailed, "Window unavailable", axError: .cannotComplete)
    let listed = try handles.missing(
      from: [], entries: [entry(1), entry(2)], birth: birth, lookup: .listing
    ) { el in
      if el == a { throw unavailable }
      return (pid, 2, kAXWindowRole)
    }
    try require(listed.count == 1 && listed[0].0 == b)
    let parentLookup = WindowHandles.Lookup.target(id: 1, hasTitle: false, includeChildren: true)
    try require(
      parentLookup == .parent(1)
        && WindowHandles.Lookup.target(id: 1, hasTitle: true, includeChildren: true) == parentLookup
        && WindowHandles.Lookup.target(id: nil, hasTitle: false, includeChildren: true) == nil)
    let parents = try handles.missing(
      from: [], entries: [entry(1), entry(2)], birth: birth, lookup: parentLookup
    ) { el in
      try require(el == a, "Sibling must not participate in pinned child inventory")
      return (pid, 1, kAXWindowRole)
    }
    try require(parents.count == 1 && parents[0].1.id == 1)
    do {
      _ = try handles.missing(from: [visible], entries: [entry(1)], birth: birth, lookup: .title) {
        _ in throw unavailable
      }
      throw TestFailure("Unreadable is neither absent nor proof of a unique match")
    } catch let error as RPCError { try require(error.isTransientAXReadFailure) }
    do {
      _ = try handles.missing(from: [visible], entries: [entry(1)], birth: birth, lookup: .listing)
      { _ in throw CancellationError() }
      throw TestFailure("Off-Space inventory swallowed cancellation")
    } catch is CancellationError {}

    func absent(_ entries: [CGEntry], process: String, current: [NativeWindow] = [visible]) throws
      -> Bool
    {
      try handles.missing(from: current, entries: entries, birth: process) { _ in
        throw TestFailure("Must not query a live, absent, or recycled window")
      }.isEmpty
    }
    try require(absent([entry(1), entry(2)], process: birth, current: [original, visible]))
    try require(absent([entry(2), entry(3)], process: birth))
    try require(absent([entry(1, owner: pid + 1)], process: birth))
    try require(absent([entry(1)], process: "new process"))
    for invalid in [
      (pid + 1, CGWindowID(1), kAXWindowRole), (pid, 3, kAXWindowRole), (pid, 1, kAXSheetRole),
    ] {
      try require(
        handles.missing(from: [visible], entries: [entry(1)], birth: birth) { _ in invalid }.isEmpty
      )
    }

    let recovered = try handles.missing(
      from: [visible], entries: [entry(1), entry(2)], birth: birth
    ) { el in
      try require(el == a)
      return (pid, 1, kAXWindowRole)
    }.map { window($0, $1, "Renamed") }
    try require(
      recovered.count == 1 && sameWindow(recovered[0], original)
        && recovered[0].visibility == .offSpace
        && recovered[0].json["axAccessible"] as? Bool == true)
    let discovery = Discovery(inventory: [], displays: [])
    func select(_ target: Object, sibling: NativeWindow) throws -> NativeWindow {
      try discovery.resolveWindow(
        target,
        inventory: .init(targets: [app], windows: [.success([sibling] + recovered)], pinned: nil))
    }
    let named: Object = ["pid": pid, "windowTitle": "Renamed"]
    try require(
      sameWindow(try select(named, sibling: visible), original)
        && sameWindow(try select(["windowId": 1], sibling: visible), original))
    try expectRPCError(.ambiguousTarget, "matching inactive tab counts toward ambiguity") {
      _ = try select(named, sibling: window(b, entry(2), "Renamed"))
    }
    handles.forget(a)
    try require(absent([entry(1), entry(2)], process: birth))
    try require(handles.elements.count == 1 && handles.elements[2] == b)
    try require(handles.remember(window(b, entry(1), "Moved")))
    handles.forget(a)  // A late close for A must not drop B at A's old ID.
    try require(handles.elements.count == 1 && handles.elements[1] == b)

    // Creation-event remember requires matching birth token and live WindowServer owner.
    handles.forget(b)
    try require(!handles.remember(a, id: 3, birth: "prior process"))
    try require(
      handles.remember(a, id: 3, birth: birth) && !handles.remember(a, id: 3, birth: birth))
    try require(absent([entry(3, owner: pid + 1)], process: birth))
    let created = handles.missing(from: [visible], entries: [entry(3)], birth: birth) { _ in
      (pid, 3, kAXWindowRole)
    }
    try require(created.count == 1 && created[0].0 == a && created[0].1.id == 3)
    handles.forget(a)
    try require(absent([entry(3)], process: birth))
  }

  static func checkFocusTrace() throws {
    let first = AXUIElementCreateApplication(1001)
    let second = AXUIElementCreateApplication(1002)
    let field = FocusTarget(pid: 1, app: "Editor", windowId: 7, role: kAXTextFieldRole)
    let sheet = FocusTarget(pid: 2, app: "Browser", windowId: 8, role: kAXSheetRole)
    let empty = FocusTarget()
    func focus(_ element: AXUIElement?) -> FocusState {
      FocusState(
        pid: 1, app: "Editor", window: 7, recipient: element, target: nil, targetWindow: nil)
    }
    let at = Date(timeIntervalSince1970: 1.125)
    var log = FocusLog()
    let initial = try requireValue(
      log.sample(focus(first), keyboard: field, pointer: empty, at: at))
    try require(
      initial["event"] as? String == "initial" && initial["source"] as? String == "focus"
        && initial["at"] as? String == "1970-01-01T00:00:01.125Z"
        && (initial["keyboard"] as? Object)?["recipient"] as? Int == 1
        && (initial["pointer"] as? Object)?.values.allSatisfy { $0 is NSNull } == true)
    try require(
      log.sample(focus(AXUIElementCreateApplication(1001)), keyboard: field, pointer: empty) == nil)

    // Queued activation and sheet notifications belong to their own app without extra AX queries.
    let activated = FocusNotice(activated: FocusTarget(pid: 2, app: "Browser"), at: at)
      .row { _ in
        expect(false, "Activation should not query AX")
        return empty
      }
    try require(activated["event"] as? String == "activated")
    let notice = try requireValue(FocusNotice(kAXSheetCreatedNotification, element: second, at: at))
    let changed = notice.row { el in
      expect(CFEqual(el, second))
      return sheet
    }
    for row in [activated, changed] {
      try require(
        Set(row.keys) == ["source", "at", "event", "changed"]
          && row["at"] as? String == initial["at"] as? String
          && (row["changed"] as? Object)?["pid"] as? pid_t == 2)
    }
    try require((changed["changed"] as? Object)?["role"] as? String == kAXSheetRole)
    try require(FocusNotice(kAXWindowCreatedNotification, element: second) != nil)
    try require(FocusNotice("AXCustomNotification", element: second) == nil)
    try require(FocusTarget(role: "AXCustomRole").json["role"] is NSNull)

    // Ring buffer retains newest subjects across wraps and emits one dropped summary.
    var pending = FocusNotice.Buffer()
    let capacity = FocusNotice.Buffer.capacity
    let elements = (0..<(2 * capacity + 3)).map { AXUIElementCreateApplication(pid_t(2000 + $0)) }
    for (i, element) in elements.enumerated() {
      let event =
        i.isMultiple(of: 2)
        ? kAXFocusedWindowChangedNotification : kAXFocusedUIElementChangedNotification
      pending.append(
        try requireValue(FocusNotice(event, element: element, at: at.addingTimeInterval(Double(i))))
      )
    }
    var resolved = [AXUIElement]()
    let burst = pending.drain().map { notice in
      notice.row { element in
        resolved.append(element)
        return empty
      }
    }
    try require(burst.count == capacity + 1 && resolved == Array(elements.suffix(capacity)))
    let loss = burst[0]
    try require(
      Set(loss.keys) == ["source", "event", "at", "count"]
        && loss["source"] as? String == "focus" && loss["event"] as? String == "dropped"
        && loss["count"] as? Int == elements.count - capacity
        && loss["at"] as? String == initial["at"] as? String
        && JSONSerialization.isValidJSONObject(burst) && pending.drain().isEmpty)
    pending.append(notice)
    let recovered = pending.drain().map { $0.row { _ in sheet } }
    try require(
      recovered.count == 1 && recovered[0]["event"] as? String == kAXSheetCreatedNotification)

    let hovered = try requireValue(log.sample(focus(first), keyboard: field, pointer: sheet))
    try require((hovered["keyboard"] as? Object)?["recipient"] as? Int == 1)
    let moved = try requireValue(log.sample(focus(second), keyboard: field, pointer: sheet))
    try require(
      moved["event"] as? String == "sample" && moved["changed"] == nil
        && (moved["keyboard"] as? Object)?["recipient"] as? Int == 2)
    try require(log.sample(focus(second), keyboard: field, pointer: sheet) == nil)
    let missing = try requireValue(log.sample(focus(nil), keyboard: empty, pointer: empty))
    try require(
      (missing["keyboard"] as? Object)?.values.allSatisfy { $0 is NSNull } == true
        && JSONSerialization.isValidJSONObject([
          initial, activated, changed, hovered, moved, missing,
        ]))
  }

  static func checkFocusSampling() throws {
    let front = NSRunningApplication.current
    let pid = front.processIdentifier
    let field = AXUIElementCreateApplication(pid)
    let otherField = AXUIElementCreateSystemWide()
    var reads = [pid_t]()
    func sample(_ owner: pid_t, _ frontmost: Bool) -> (CGWindowID?, AXUIElement?) {
      expect(frontmost == (owner == pid))
      reads.append(owner)
      return (CGWindowID(reads.count), frontmost ? field : nil)
    }
    let same = focusState(pid, frontmost: front, lookup: sample).json
    try require(
      reads == [pid] && same["frontmostWindowId"] as? CGWindowID == 1
        && same["targetFocusedWindowId"] as? CGWindowID == 1)
    let other = focusState(pid + 1, frontmost: front, lookup: sample).json
    try require(
      reads == [pid, pid, pid + 1] && other["frontmostWindowId"] as? CGWindowID == 2
        && other["targetFocusedWindowId"] as? CGWindowID == 3
        && JSONSerialization.isValidJSONObject(other) && other.count == 4)

    func state(
      _ recipient: AXUIElement?, window: CGWindowID? = 7, background: CGWindowID? = nil
    ) -> FocusState {
      focusState(background == nil ? pid : pid + 1, frontmost: front) { _, frontmost in
        frontmost ? (window, recipient) : (background, nil)
      }
    }
    let a = state(field)
    let b = state(otherField)
    let unchanged = FocusChange()
    let user = FocusChange(any: true, user: true)
    let local = FocusChange(any: true, user: false)
    let missing = FocusChange(any: true, user: nil)
    let noWindow = state(field, window: nil)
    let noApp = focusState(nil, frontmost: nil)
    let otherApp = FocusState(
      pid: pid + 1, app: nil, window: nil, recipient: nil, target: nil, targetWindow: nil)
    let background = state(field, background: 12)

    for (from, to, expected) in [
      (a, state(AXUIElementCreateApplication(pid)), unchanged),
      (a, state(nil), FocusChange(any: false, user: nil)),
      (a, b, user),
      (a, state(field, window: 8), user),
      (noWindow, noApp, missing),
      (noWindow, state(otherField, window: nil), user),
      (noWindow, otherApp, user),
      (background, state(otherField, background: 12), user),
      (background, state(field, background: 13), local),
    ] {
      try require(from.change(to: to) == expected)
    }
    for sample in [noWindow, noApp] {
      var recovery = BatchFocus()
      try require(
        recovery.record(a, sample) == missing && recovery.record(sample, a) == missing
          && recovery.change == missing
          && sample.change(to: sample) == FocusChange(any: false, user: nil))
    }

    // Background document close stays local; missing recipient turns user unknown.
    let closed = focusState(pid + 1, frontmost: front) { _, frontmost in
      frontmost ? (7, field) : (nil, nil)
    }
    var documents = BatchFocus()
    try require(documents.record(background, closed) == local && documents.change == local)
    try require(documents.record(closed, background) == local && documents.change == local)
    try require(
      documents.record(background, state(nil, background: 13)) == missing
        && documents.change == missing)

    // Delayed activation, round-trip A->B->A, cross-step switch, gap recovery, and refused start.
    var delayed = BatchFocus()
    let immediate = delayed.record(background, background)
    let activated = FocusState(
      pid: pid + 1, app: nil, window: 12, recipient: otherField, target: pid + 1, targetWindow: 12)
    _ = delayed.record(nil, activated)
    try require(
      immediate == unchanged && delayed.change == user
        && delayed.first?.pid == pid && delayed.last?.pid == pid + 1)
    var batch = BatchFocus()
    try require(
      batch.record(a, b) == user && batch.record(b, a) == user && batch.record(a, a) == unchanged)
    _ = batch.record(nil, a)
    try require(batch.change == user && batch.first?.window == 7 && batch.last?.window == 7)
    var mixed = BatchFocus()
    try require(
      mixed.record(a, a) == unchanged && mixed.record(background, background) == unchanged
        && mixed.change == unchanged && mixed.record(b, b) == unchanged && mixed.change == user)
    var gap = BatchFocus()
    try require(
      gap.record(a, state(nil))?.user == nil && gap.record(state(nil), b)?.user == nil
        && gap.change == user)
    var refused = BatchFocus()
    try require(refused.record(nil, a) == nil && refused.change == nil)
  }

  static func checkPermissionPrompts() async throws {
    let diagnostic = try PermissionRequests(["promptOnFirstUse": true], onUse: nil)
    try require(
      diagnostic.accessibility == .check && diagnostic.screenCapture == .check
        && diagnostic.automation == .check)
    let windows = try PermissionRequests([:], onUse: .firstUse)
    try require(windows.accessibility == .firstUse && windows.screenCapture == .check)
    for enabled in [false, true] {
      let params: Object = ["promptOnFirstUse": enabled]
      let expected: PermissionPrompt = enabled ? .firstUse : .check
      let prompts = try PermissionRequests(params, onUse: enabled ? .check : .firstUse)
      try require(prompts.accessibility == expected && prompts.automation == expected)
      try PermissionPrompt.$request.withValue(PermissionPrompt.override(params)) {
        try require(PermissionPrompt.onUse == expected)
      }
    }
    let suppressed = try PermissionRequests(
      ["promptAccessibility": false, "promptAutomation": false], onUse: .firstUse)
    try require(suppressed.accessibility == .check && suppressed.automation == .check)
    let explicit = try PermissionRequests(["promptScreenCapture": true], onUse: .firstUse)
    try require(
      explicit.screenCapture == .explicit && explicit.accessibility == .check
        && explicit.automation == .check)

    let bundle = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: bundle) }
    var count = 0
    func access(_ prompt: PermissionPrompt, trusted: Bool = false) -> Bool {
      prompt.accessibility(
        trusted: { trusted }, bundle: bundle,
        request: {
          count += 1
          return false
        })
    }
    try require(!access(.check) && access(.firstUse, trusted: true) && count == 0)
    try require(!access(.firstUse) && !access(.firstUse) && count == 1)
    try require(!access(.explicit) && !access(.firstUse) && count == 2)
    try require(access(.firstUse, trusted: true) && count == 2)
    try FileManager.default.removeItem(at: bundle)
    try FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: false)
    try require(!access(.firstUse) && !access(.firstUse) && count == 3)

    var screenPrompts = 0
    try require(
      !PermissionPrompt.check.screenCapture(granted: { false }) {
        screenPrompts += 1
        return false
      })
    try require(
      PermissionPrompt.firstUse.screenCapture(granted: { true }) {
        screenPrompts += 1
        return true
      })
    try require(screenPrompts == 0, "Check-only or already-granted access must not prompt")
    try require(PermissionPrompt.firstUse.screenCapture(granted: { false }) { true })

    for initial: AutomationPermission in [.granted, .denied, .unavailable, .notDetermined] {
      for interactive in [false, true] {
        let (checks, log) = AsyncStream<Bool>.makeStream()
        let answer = try await browserPermission(
          promptOnFirstUse: interactive, requestDeadline: nil
        ) { _, prompt in
          log.yield(prompt)
          return prompt ? .granted : initial
        }
        log.finish()
        var calls = [Bool]()
        for await prompt in checks { calls.append(prompt) }
        let shouldAsk = interactive && initial == .notDetermined
        try require(calls == (shouldAsk ? [false, true] : [false]))
        try require(answer == (shouldAsk ? .granted : initial))
      }
    }
    print("Passed offline first-use permission checks")
  }

  static func checkApplicationURLs() throws {
    // Equivalence classes: standard /System/Applications, CoreServices, and legacy alias.
    for (name, id) in [
      ("Calculator", "com.apple.calculator"),
      ("Archive Utility", "com.apple.archiveutility"),
      ("System Preferences", "com.apple.systempreferences"),
    ] {
      guard let expected = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else {
        throw TestFailure("Missing system application: \(id)")
      }
      try require(installedApplicationURL(name) == expected, name)
      try require(installedApplicationURL(id) == expected, id)
      try require(try applicationURL(expected.path) == expected)
      let parent = expected.deletingLastPathComponent()
      let relative = try applicationURL("./" + expected.lastPathComponent, cwd: parent.path)
      let sibling = try applicationURL("../" + expected.lastPathComponent, cwd: expected.path)
      try require(relative == expected && sibling == expected)
    }
    try require(installedApplicationURL("calculator.app") == installedApplicationURL("Calculator"))
    try require(installedApplicationURL("Calculat*r") == nil)
  }

  static func checkLaunchBundles() throws {
    let a = URL(fileURLWithPath: "/Applications/Fixture.app")
    let b = URL(fileURLWithPath: "/Other/Fixture.app")
    try require(try launchBundleURL([a, a], newInstance: true) == a)
    try expectRPCError(.ambiguousTarget, "running process is still ambiguous") {
      _ = try launchBundleURL([a, a], newInstance: false)
    }
    for choices: [URL?] in [[a, b], [a, nil], [nil, nil]] {
      try expectRPCError(.ambiguousTarget, "new instances need a unique bundle") {
        _ = try launchBundleURL(choices, newInstance: true)
      }
    }
  }

  static func checkAppFiltersAndLaunches() throws {
    let processes = [ManagedTestProcess(), ManagedTestProcess()]
    defer { for process in processes { process.terminateAndWait() } }
    for process in processes { try process.run(executablePath: "/bin/sleep", arguments: ["30"]) }
    let pids = processes.map(\.process.processIdentifier)
    let discovery = Discovery(
      inventory: [], applications: pids.map(NativeApp.init(pid:)) + [NativeApp(pid: getpid())])
    try require(try discovery.listApps(["app": "SLEEP"]).map(\.processIdentifier) == pids)
    try require(try discovery.listApps(["app": "Not Running"]).isEmpty)
    try expectRPCError(.ambiguousTarget, "single-process actions require a PID") {
      _ = try discovery.resolveApp(["app": "sleep"])
    }
    try require(
      try discovery.resolveApp(["app": "sleep", "pid": pids[1]]).processIdentifier == pids[1])

    let args = ["--title", "two words", ""]
    let config = try launchConfiguration([
      "app": "build/Test.app", "args": args, "allowFocus": false,
    ])
    try require(
      !config.activates && !config.promptsUserIfNeeded
        && !config.allowsRunningApplicationSubstitution && config.arguments == args)
    try expectInvalidArg(
      { _ = try launchConfiguration(["app": "Test", "args": "bad"]) }, "invalid launch args")

    let launches = pids.map { pid in
      BatchLaunch(
        pid: pid, selector: "./Test.app",
        result: ["app": "Test", "bundleId": "org.example.test", "bundlePath": "/tmp/Test.app"])
    }
    for selector in ["./Test.app", "test", "org.example.test", "/tmp/Test.app"] {
      var target: Object = ["app": selector, "windowTitle": "Board"]
      try BatchLaunch.bind(&target, from: launches)
      try require(target["pid"] as? pid_t == pids[1] && target["windowTitle"] as? String == "Board")
    }
    for original: Object in [
      ["app": "Test", "pid": pids[0]], ["app": "Test", "windowId": 9], ["app": "Other"], [:],
    ] {
      var target = original
      try BatchLaunch.bind(&target, from: launches)
      try require(NSDictionary(dictionary: target).isEqual(to: original))
    }
    processes[1].terminateAndWait()
    try expectRPCError(.targetChanged, "never rebind dead launch to another running copy") {
      var target: Object = ["app": "Test"]
      try BatchLaunch.bind(&target, from: launches)
    }
  }
}
