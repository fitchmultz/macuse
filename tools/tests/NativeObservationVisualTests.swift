import AppKit
import os

extension NativeObservationTest {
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
    try require(
      query.sameRowAs == "Staging" && query.sameColumnAs == "Queue"
        && mixed.to.selector?.within != nil && mixed.to.selector?.enabledRequired == true)
    let source = try requireValue(plan(["fromRef": "e1", "toRef": visual], prior: snapshot))
    let end = try requireValue(plan(["fromRef": ax, "toRef": "e1", "toSnapshotId": destination]))
    try require(source.from.element?.el == snapshot.elements["e1"]?.el)
    try require(
      end.to.element?.el == other.elements["e1"]?.el && end.destination.id == other.windowId)
    _ = try plan(["fromRef": ax, "toX": 1, "toY": 2])
    _ = try plan(["fromX": 1, "fromY": 2, "toRef": visual])
    try require(try plan(["fromX": 1, "fromY": 2, "toX": 3, "toY": 4], target: [:]) == nil)
    try require(try plan(["fromRef": "e1", "toRef": "e2"], prior: menu) == nil)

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
      try expectInvalidArg({ _ = try plan(invalid) }, "invalid live drag")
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

    // Live endpoints survive window moves while retained refs/coords and snapshot identity fail.
    func moved(_ prior: WindowSnapshot) -> NativeWindow {
      makeWindow(
        pid: prior.pid, birth: prior.birthToken, el: prior.windowElement, id: prior.windowId,
        document: prior.windowDocument, frame: prior.windowFrame?.offsetBy(dx: 80, dy: 40),
        main: true)
    }
    let a = moved(snapshot)
    let b = moved(other)
    try requireValue(plan(["fromRef": visual, "toRef": ax], prior: snapshot))
      .validateSnapshots(source: a, end: a)
    let liveAcross = try requireValue(
      plan(["fromRef": ax, "toRef": visual, "toSnapshotId": destination], prior: snapshot))
    try liveAcross.validateSnapshots(source: a, end: b)
    try expectRPCError(.targetChanged, "live endpoint must honor snapshot identity") {
      try liveAcross.validateSnapshots(source: a, end: a)
    }
    for fields: Object in [
      ["fromRef": "e1", "toRef": visual], ["fromX": 1, "fromY": 2, "toRef": visual],
      ["fromRef": ax, "toRef": "e1"], ["fromRef": visual, "toX": 1, "toY": 2],
      ["fromRef": ax, "toRef": "e1", "toWindowId": snapshot.windowId],
      ["fromRef": ax, "toX": 1, "toY": 2, "toWindowId": snapshot.windowId],
    ] {
      let mixed = try requireValue(plan(fields, prior: snapshot))
      try expectRPCError(.targetChanged, "retained endpoint bounds after move") {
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
      return makeWindow(
        id: id, cg: cg, role: parent == nil ? kAXWindowRole : kAXSheetRole, document: doc,
        frame: CGRect(x: x, y: 200, width: 500, height: 400), main: true,
        parentWindowId: parent?.id, parentEl: parent?.el)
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
    try require(try await attempt(source, headers + [line("Card", 100)]) == nil && frames == [7])
    let next = headers + [line("Card", 113), line("Card", 100, 150), line("Drop", 201)]
    let pair = try requireValue(await attempt(source, next))
    try require(pair.0.frame.minX == 113 && pair.1.frame.minX == 201 && frames == [7, 7])
    _ = try await attempt(other, next)
    try require(frames == [7, 7, 7, 8])
    current = window(7, width: 497)
    do {
      _ = try await attempt(other, next)
      throw TestFailure("Used a source that moved while capturing destination")
    } catch is OCRFrameChanged {}
    current = source
    let fresh = try requireValue(
      await attempt(other, headers + [line("Card", 105), line("Drop", 217)]))
    try require(
      frames.suffix(4) == [7, 8, 7, 8] && fresh.0.frame.minX == 105 && fresh.1.frame.minX == 217)
    try require(
      try await LiveDrag.visualPair(
        from: source, query: card, to: other, destination: drop, deadline: .now,
        checkPresentation: { _ in throw TestFailure("Expired capture") },
        capture: { _ in throw TestFailure("Expired lookup started capture") }) == nil)
    try await expectRPCError(.ambiguousTarget, "duplicate destination prevents drag") {
      _ = try await attempt(source, next + [line("Drop", 210)])
    }

    // Ordinary miss allows window relayout on retry, while document navigation fails targetChanged.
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
      try require(
        resolved.from.window.frame?.minX == 450 && resolved.to.window.frame?.minX == 450
          && resolved.from.visual?.match.frame.minX == 25
          && resolved.to.visual?.match.frame.minX == 25)
    }
    for changed: CGWindowID in [7, 8] {
      try await expectRPCError(.targetChanged, "retargeted different document after OCR miss") {
        _ = try await afterMiss(missing: "Drop", changedDocument: changed)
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
    try require(
      try LiveActionRef(["type": "drag", "fromRef": ocr, "toRef": ["text": "Drop"]]) == nil)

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
      makeWindow(
        pid: pid, el: sheet ? child : root, id: sheet ? 8 : 7,
        role: sheet ? kAXSheetRole : kAXWindowRole, document: doc,
        frame: CGRect(x: x, y: 200, width: 500, height: 400), main: !sheet,
        parentWindowId: sheet ? 7 : nil, parentEl: sheet ? root : nil)
    }
    let hit = OCRMatch(
      text: "Next step", confidence: 0.93, frame: CGRect(x: 12, y: 50, width: 71, height: 18))
    let parent = window(sheet: false)
    let sheet = window(sheet: true)
    let visual = VisualPointer(match: hit, parent: parent, window: sheet, childRole: ref.childRole)
    let coordinates = visual.coordinates(params)
    try require(
      try coordinates.number("x") == 47.5 && coordinates.number("y") == 59
        && coordinates["ref"] == nil && coordinates["delivery"] as? String == "background")
    try visual.validate { target, role in
      try require(target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid)
      return role == kAXSheetRole ? sheet : parent
    }
    let invalidResolvers: [(String, (Object, String?) -> NativeWindow)] = [
      ("OCR sheet moved", { _, role in role == nil ? parent : window(sheet: true, x: 305) }),
      (
        "OCR parent navigated",
        { _, role in role == nil ? window(sheet: false, doc: "new") : sheet }
      ),
      ("OCR sheet replaced", { _, _ in parent }),
    ]
    for (label, resolver) in invalidResolvers {
      try expectRPCError(.targetChanged, label) { try visual.validate(resolve: resolver) }
    }
  }

  static func checkOCRPresentationRetry() async throws {
    let pid = getpid()
    let root = AXUIElementCreateApplication(pid)
    let bounds = CGRect(x: 300, y: 200, width: 500, height: 400)
    func window(_ presentation: CGRect, ax: CGRect? = nil, doc: String = "initial") -> NativeWindow
    {
      let cg = CGEntry(
        id: 7, pid: pid, frame: presentation, layer: 0, zOrder: nil, onScreen: true, name: nil)
      return makeWindow(
        pid: pid, el: root, id: cg.id, cg: cg, title: "Board", document: doc, frame: ax ?? bounds,
        main: true)
    }
    let opening = window(bounds.insetBy(dx: 4, dy: 2))
    let stable = window(bounds)
    let moved = window(bounds, ax: bounds.offsetBy(dx: 5, dy: 0))
    let selector = try requireValue(LiveActionRef(["type": "click", "ref": ["ocr": "Card"]]))

    // Retried OCRFrameChanged shares the original deadline rather than starting a fresh budget.
    var captures = 0
    try await expectRPCError(.targetNotFound, "expired visual lookup") {
      _ = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .milliseconds(100),
        resolveWindow: { _, _ in stable },
        ocrLookup: { _, _, _ in
          captures += 1
          if captures == 1 { throw OCRFrameChanged() }
          try await Task.sleep(for: .seconds(2))
          throw TestFailure("Retried OCR capture received a fresh budget")
        })
    }
    try require(captures == 2)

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
            text: "Card", confidence: 1, frame: CGRect(x: captures * 10, y: 0, width: 5, height: 5))
          let page = OCRPage(lines: captures == 2 && afterMiss != nil ? [] : [hit])
          try await checkOCRPresentation(window, current: { _ in during.cg }) { target in
            try require(
              target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid
                && window.cg?.frame == opening.cg?.frame)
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
    try expectRPCError(.targetChanged, "presentation changed after lookup") {
      try result.validate { _, _ in opening }
    }
    let later = try await lookup(during: stable, next: stable, afterMiss: moved)
    try require(captures == 3 && later.match.frame.minX == 30 && sameOCRWindow(later.window, moved))
    for (during, next) in [(moved, stable), (stable, moved), (window(bounds, doc: "new"), stable)] {
      try await expectRPCError(.targetChanged, "retried different window, doc or AX frame") {
        _ = try await lookup(during: during, next: next)
      }
      try require(captures == 1)
    }
  }
}
