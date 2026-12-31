import AppKit
import os

extension NativeObservationTest {
  static func checkRowActions(snapshot: WindowSnapshot) throws {
    let table = ["role": kAXTableRole]
    let read: Object = ["type": "read_rows", "ref": table, "start": 0, "count": 1]
    let select: Object = ["type": "select_rows", "ref": table, "rowRefs": [["text": "Staging"]]]
    let reader = try requireValue(LiveActionRef(read))
    let writer = try requireValue(LiveActionRef(select))
    try require(!reader.enabledRequired && writer.enabledRequired)
    try require(isPassiveStep("read_rows") && !isPassiveStep("select_rows"))
    try require(
      ActionDispatch(following: [("read_rows", read), ("key", ["key": "return"])])
        .needsKeyboardRecipient)

    // Table scans outlive the default lookup wait while still honoring requestDeadline.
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
      try expectInvalidArg(
        {
          _ = try GlobalAction.preflightTarget(
            for: [("click", ["x": 0, "y": 0]), (kind, action)], baseTarget: [:], store: store)
        }, "\(kind) without target")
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
        { try preflight(["type": "select_rows", "rowRefs": [["index": 0, "where": bad]]]) },
        "select_rows where \(bad)")
    }
    for bad: Any in [
      "e1", [false], [""], [Object()], [["text": ""]], [["text": 1]],
      [["index": -1]], [["index": 0.5]], [["index": true]], [["index": "0"]],
      [["index": 0, "text": ""]], [["index": 0, "matchMode": "exact"]],
      [["text": "A"], ["text": "B", "matchMode": "regex"]], [["text": "A", "role": kAXRowRole]],
      [["text": "Prod", "where": criteria]], [["where": criteria, "matchMode": "contains"]],
    ] {
      var action = select
      action["rowRefs"] = bad
      try expectInvalidArg({ try preflight(action) }, "select_rows \(bad)")
    }
    try expectRPCError(.staleSnapshot, "mixed selectors need a snapshot for row refs") {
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
    let indexed = try reader.resolve(rows.indices.dropLast().map { ["index": $0] })
    try require(indexed.map(\.el) == Array(rows.dropLast()))
    fixture.withLock { $0.reads.removeAll() }
    var writes = [AXUIElement]()
    try await writeSelectedRows(
      rows, changes: rows.map { ($0, true) }, reader: reader, named: indexed
    ) { row, _, _ in writes.append(row) }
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
        try await expectRPCError(expected, "must not write expired or stale selection") {
          try await writeSelectedRows(requested, changes: changes, reader: reader, named: named) {
            row, _, _ in writes.append(row)
          }
        }
        try require(writes.isEmpty)
      }
    }
    var expired = reader
    expired.deadline = .now()
    try expectRPCError(.actionFailed, "expired clear must not skip deadline") {
      _ = try expired.resolve([])
    }
    try await expectNoWrite(.actionFailed, [], [], reader: expired)
    try await expectNoWrite(.actionFailed, [target], [], reader: expired)
    fixture.withLock { $0.slots.swapAt(0, 1) }
    try await expectNoWrite(.targetChanged, [target], [indexed[1]], reader: reader)
    fixture.withLock { $0.slots = slots }

    // Recycled handle at same index must still match its original label before and during toggles.
    let prefix: Object = ["text": "Staging", "matchMode": "prefix"]
    let cell: Object = ["where": [["column": 0, "text": "Staging", "matchMode": "prefix"]]]
    for selector in [prefix, cell] {
      fixture.withLock { $0.title = "Staging West" }
      let named = try reader.resolve([["index": 1], selector])
      fixture.withLock { $0.title = "Staging East" }
      try await expectNoWrite(.targetChanged, [target], named, reader: reader)
      fixture.withLock { $0.title = "Staging West" }
      writes.removeAll()
      try await expectRPCError(.targetChanged, "selected replacement row") {
        try await writeSelectedRows(
          [target], changes: [(old, false), (target, true)], reader: reader, named: named
        ) { row, _, _ in
          writes.append(row)
          fixture.withLock { $0.title = "Staging East" }
        }
      }
      try require(writes == [old])
    }
  }

  static func checkOuterTableLookup() throws {
    guard let read = try LiveActionRef(["type": "read_rows"]),
      let select = try LiveActionRef(["type": "select_rows", "rowRefs": []])
    else { throw TestFailure("Row actions without refs must resolve the outer table") }
    try require(try LiveActionRef(["type": "read_rows", "ref": "e1"]) == nil)
    try require(try LiveActionRef(["type": "click", "x": 1, "y": 2]) == nil)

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
        [role as CFString, kCFNull, enabled as CFBoolean, children as CFArray])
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
    try require(single.visitedCount == 2 && (try read.uniqueMatch(in: single))?.el == table)
    let explicit = try requireValue(
      LiveActionRef(["type": "read_rows", "ref": ["role": kAXTableRole]]))
    try expectRPCError(.ambiguousTarget, "explicit refs include nested tables") {
      _ = try explicit.uniqueMatch(in: scan(explicit, [table]))
    }
    let disabled = try scan(select, [outline])
    try require(
      !disabled.truncated && disabled.liveMatches.first?.el == outline
        && (try select.uniqueMatch(in: disabled)) == nil)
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
}
