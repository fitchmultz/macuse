import AppKit
import os

private struct TableFixture {
  struct State: Sendable {
    var nodes = [AXReference: AXBatch.Seed]()
    var ranges = [Range<Int>]()
    var visits = [AXReference]()
    var exposed = [AXReference]()
    var onLastRow: (@Sendable (inout State) -> Void)?
    var scopeKey: String?
    var omittedCell: AXReference?
    var selecting = false

    mutating func set(_ ref: AXReference, _ key: String, _ value: CFTypeRef?) {
      guard var attrs = nodes[ref]?.makeBatch() else {
        fatalError("Unexpected row fixture node")
      }
      attrs.merge([key], [value ?? kCFNull])
      nodes[ref] = AXBatch.Seed(attrs)
    }
  }

  let lock = OSAllocatedUnfairLock(initialState: State())
  let header: AXUIElement
  let name: AXUIElement
  let state: AXUIElement
  let blank: AXUIElement
  let table: AXUIElement
  let long: String
  let text: AXUIElement
  let first: AXUIElement
  let button: AXUIElement
  let last: AXUIElement
  let secret: AXUIElement
  let live: AXUIElement
  let rowA: AXUIElement
  let rowB: AXUIElement
  let rowC: AXUIElement
  var reader: AXTableRows

  var ranges: [Range<Int>] { lock.withLock { $0.ranges } }
  var visits: [AXUIElement] { lock.withLock { $0.visits }.map(\.wrappedValue) }

  static func columnRange(_ index: Int, span: Int = 1) throws -> AXValue {
    var range = CFRange(location: index, length: span)
    return try requireValue(AXValueCreate(.cfRange, &range))
  }

  private static func addNode(
    to lock: OSAllocatedUnfairLock<State>, _ role: String, _ fields: Object = [:]
  ) -> AXUIElement {
    let count = lock.withLock { $0.nodes.count }
    let el = AXUIElementCreateApplication(pid_t(1000 + count))
    var attrs = AXBatch(el, [])
    attrs.merge([kAXRoleAttribute], [role as CFString])
    for (key, value) in fields { attrs.merge([key], [value as CFTypeRef]) }
    let seed = AXBatch.Seed(attrs)
    lock.withLock { $0.nodes[AXReference(wrappedValue: seed.element)] = seed }
    return el
  }

  func node(_ role: String, _ fields: Object = [:]) -> AXUIElement {
    Self.addNode(to: lock, role, fields)
  }

  func set(_ el: AXUIElement, _ key: String, _ value: Any?) {
    let ref = AXReference(wrappedValue: el)
    guard var attrs = lock.withLock({ $0.nodes[ref] })?.makeBatch() else {
      fatalError("Unexpected row fixture node")
    }
    attrs.merge([key], [value as CFTypeRef? ?? kCFNull])
    let seed = AXBatch.Seed(attrs)
    lock.withLock { $0.nodes[ref] = seed }
  }

  func clearLogs() {
    lock.withLock {
      $0.ranges.removeAll()
      $0.visits.removeAll()
    }
  }

  init() throws {
    let lock = self.lock
    header = Self.addNode(to: lock, kAXButtonRole, [kAXTitleAttribute: "Name"])
    name = Self.addNode(
      to: lock, kAXColumnRole, [kAXIndexAttribute: 0, kAXHeaderAttribute: header])
    state = Self.addNode(
      to: lock, kAXColumnRole, [kAXIndexAttribute: 2, kAXTitleAttribute: "State"])
    blank = Self.addNode(to: lock, kAXColumnRole, [kAXIndexAttribute: 1])
    table = Self.addNode(to: lock, kAXTableRole, [kAXColumnsAttribute: [state, blank, name]])
    long = "日本語 👩🏻‍💻\n" + String(repeating: "é", count: 8_000)
    text = Self.addNode(to: lock, kAXStaticTextRole, [kAXValueAttribute: long])
    first = Self.addNode(
      to: lock, kAXCellRole,
      [kAXColumnIndexRangeAttribute: try Self.columnRange(0), kAXChildrenAttribute: [text]])
    button = Self.addNode(
      to: lock, kAXButtonRole, [kAXTitleAttribute: "Pin", kAXValueAttribute: 1])
    last = Self.addNode(
      to: lock, kAXCellRole,
      [kAXColumnIndexRangeAttribute: try Self.columnRange(2), kAXChildrenAttribute: [button]])
    secret = Self.addNode(
      to: lock, kAXTextFieldRole,
      [kAXSubroleAttribute: "AXSecureTextField", kAXValueAttribute: "classified"])
    live = Self.addNode(to: lock, kAXStaticTextRole, [kAXValueAttribute: "Staging"])
    rowA = Self.addNode(
      to: lock, kAXRowRole,
      [kAXChildrenAttribute: [live, secret, button], kAXSelectedAttribute: false])
    rowB = Self.addNode(
      to: lock, kAXRowRole,
      ["AXCells": [last, first], kAXIdentifierAttribute: "row-b", kAXSelectedAttribute: true])
    rowC = Self.addNode(to: lock, kAXRowRole, [kAXTitleAttribute: "Staging UK"])
    let initialExposed = [rowA, rowB, rowC].map(AXReference.init)
    lock.withLock { $0.exposed = initialExposed }

    let tableRef = AXReference(wrappedValue: table)
    let lastRowRef = AXReference(wrappedValue: rowC)
    let secretRef = AXReference(wrappedValue: secret)
    reader = AXTableRows(
      table: table, count: { _ in 3 },
      slice: { _, range in
        let rows = lock.withLock { state in
          state.ranges.append(range)
          return state.exposed
        }
        return rowSlice(rows, range)
      },
      batch: { el, keys in
        let ref = AXReference(wrappedValue: el)
        let seed = lock.withLock { state in
          state.visits.append(ref)
          if ref == lastRowRef, let change = state.onLastRow { change(&state) }
          for key in [kAXSelectedRowsAttribute, kAXVisibleRowsAttribute] where keys.contains(key) {
            expect(ref == tableRef && state.scopeKey == key, "Unrequested row scope")
          }
          if ref == state.omittedCell {
            expect(
              Set(keys).isDisjoint(
                with: AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]))
          }
          if state.selecting {
            expect(ref != tableRef && !keys.contains(kAXColumnIndexRangeAttribute))
            expect(!keys.contains(kAXSelectedAttribute) && !keys.contains(kAXHeaderAttribute))
          }
          expect(ref != secretRef || !keys.contains(kAXValueAttribute))
          return state.nodes[ref]
        }
        guard var attrs = seed?.makeBatch() else {
          fatalError("Unexpected row read")
        }
        let all = keys + AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]
        let missing = all.filter { !attrs.didRead($0) }
        attrs.merge(missing, missing.map { _ in kCFNull })
        return attrs
      })
  }
}

extension NativeObservationTest {
  nonisolated static func checkTableRows() async throws {
    try checkRowScopesAndSlicing()
    try checkEmptyAndDeepCells()
    try checkRowQueriesAndGuards()
    try checkRowLayoutsAndComposites()
    try await checkRowSelectionAndErrors()
    try checkIndexedRows()
    print("Passed offline native row slices and named selection")
  }

  nonisolated private static func checkRowScopesAndSlicing() throws {
    let f = try TableFixture()
    let page = try f.reader.read(["start": 1, "count": 1])
    let rows = try requireRows(page)
    try require(
      f.ranges == [1..<2] && page["rowCount"] as? Int == 3
        && page["columns"] as? [String] == ["Name", "", "State"]
        && rows.count == 1 && rows[0]["index"] as? Int == 1
        && rows[0]["cells"] as? [String] == [f.long, "", "Pin"]
        && rows[0]["selected"] as? Bool == true)
    let empty = try f.reader.read(["start": 4])
    try require((empty["rows"] as? [Object])?.isEmpty == true && f.ranges == [1..<2])

    // Selected scope: missing attribute, empty, populated, stale AXIndex, and missing AXIndex fallback.
    let pin: Object = ["column": "State", "text": "Pin"]
    f.lock.withLock { $0.scopeKey = kAXSelectedRowsAttribute }
    try expectRPCError(.unsupportedAction, "missing AXSelectedRows") {
      _ = try f.reader.read(["rowScope": "selected"])
    }
    f.set(f.table, kAXSelectedRowsAttribute, [AXUIElement]())
    let none = try f.reader.read(["rowScope": "selected"])
    try require((none["rows"] as? [Object])?.isEmpty == true && none["rowCount"] as? Int == 3)
    f.set(f.table, kAXSelectedRowsAttribute, [f.rowB])
    f.set(f.rowB, kAXIndexAttribute, 1)
    f.clearLogs()
    let selection = try f.reader.read(["rowScope": "selected", "where": [pin], "columns": [0]])
    let selected = try requireRows(selection)
    try require(
      selection["rowCount"] as? Int == 3 && selected.count == 1
        && selected[0]["index"] as? Int == 1 && selected[0]["cells"] as? [String] == [f.long]
        && !f.visits.contains(f.live) && !f.visits.contains(f.secret))
    f.set(f.rowB, kAXIndexAttribute, 0)
    try expectRPCError(.targetChanged, "stale AXIndex must not substitute another row") {
      _ = try f.reader.read(["rowScope": "selected", "where": [pin]])
    }
    for missing: AXError in [.attributeUnsupported, .noValue, .failure] {
      f.set(f.rowB, kAXIndexAttribute, try axErrorValue(missing))
      try require(
        try requireRows(f.reader.read(["rowScope": "selected", "count": 2]))
          .map { $0["index"] as? Int } == [1])
    }

    // Visible scope: order from AXRows, detached rows fail, AXIndex errors fail.
    f.lock.withLock { $0.scopeKey = kAXVisibleRowsAttribute }
    f.set(f.table, kAXVisibleRowsAttribute, [f.rowC, f.rowA])
    f.clearLogs()
    let visible = try requireRows(f.reader.read(["rowScope": "visible"]))
    try require(visible.map { $0["index"] as? Int } == [0, 2] && !f.visits.contains(f.first))
    try require(
      (try f.reader.read(["start": 1, "count": 1, "rowScope": "visible"])["rows"] as? [Object])?
        .isEmpty == true)
    let detached = f.node(kAXRowRole, [kAXTitleAttribute: "Staging UK"])
    f.set(f.table, kAXVisibleRowsAttribute, [detached])
    try expectRPCError(.targetChanged, "detached visible row has no source index") {
      _ = try f.reader.read(["rowScope": "visible"])
    }
    for failure: AXError in [.invalidUIElement, .cannotComplete] {
      f.set(detached, kAXIndexAttribute, try axErrorValue(failure))
      try expectRPCError(.actionFailed, "failed AXIndex cannot prove partial page empty") {
        _ = try f.reader.read(["rowScope": "visible", "count": 2])
      }
    }
  }

  nonisolated private static func checkEmptyAndDeepCells() throws {
    // Explicit empty cell matching vs missing/redacted cells.
    let f = try TableFixture()
    let unassigned = f.node(kAXTextFieldRole, [kAXValueAttribute: ""])
    let owner = f.node(
      kAXCellRole,
      [
        kAXColumnIndexRangeAttribute: try TableFixture.columnRange(1),
        kAXChildrenAttribute: [unassigned],
      ])
    let empty: Object = ["column": 1, "text": ""]
    let named: Object = ["column": "Owner", "text": "", "matchMode": "exact"]
    f.set(f.blank, kAXTitleAttribute, "Owner")
    f.set(f.rowC, "AXCells", [owner])
    let hits = try requireRows(f.reader.read(["where": [named], "columns": [1]]))
    try require(hits.map { $0["index"] as? Int } == [2] && hits[0]["cells"] as? [String] == [""])
    let guards = try f.reader.resolve([["where": [empty]], ["index": 2, "where": [named]]])
    try require(guards.map(\.el) == [f.rowC, f.rowC])
    try f.reader.recheck(guards)
    f.set(unassigned, kAXValueAttribute, nil)
    try expectRPCError(.targetChanged, "empty value disappeared before selection") {
      try f.reader.recheck(guards)
    }
    try expectRPCError(.targetNotFound, "missing value is not an explicit empty value") {
      _ = try f.reader.resolve([["where": [empty]]])
    }
    f.set(owner, kAXChildrenAttribute, [f.secret])
    f.set(owner, kAXValueAttribute, "")
    try expectRPCError(.targetNotFound, "redacted child is not an empty cell") {
      _ = try f.reader.resolve([["where": [named]]])
    }
    f.set(owner, kAXChildrenAttribute, nil)
    try require(f.reader.resolve([["where": [named]]]).map(\.el) == [f.rowC])
    let another = f.node(
      kAXCellRole,
      [kAXColumnIndexRangeAttribute: try TableFixture.columnRange(1), kAXValueAttribute: ""])
    f.set(f.rowB, "AXCells", [f.last, f.first, another])
    try expectRPCError(.ambiguousTarget, "two unassigned rows are ambiguous") {
      _ = try f.reader.resolve([["where": [empty]]])
    }

    // Deep and wide cell traversal limits.
    let d = try TableFixture()
    func nestedCell(depth: Int, text: String) throws -> AXUIElement {
      var current = d.node(kAXStaticTextRole, [kAXValueAttribute: text])
      for _ in 0..<depth { current = d.node(kAXGroupRole, [kAXChildrenAttribute: [current]]) }
      return d.node(
        kAXCellRole,
        [
          kAXColumnIndexRangeAttribute: try TableFixture.columnRange(0),
          kAXChildrenAttribute: [current],
        ])
    }
    d.set(d.rowC, "AXCells", [try nestedCell(depth: 48, text: "DeepMatch")])
    try require(
      try requireValue(requireRows(d.reader.read(["start": 2, "count": 1])).first)["cells"]
        as? [String] == ["DeepMatch", "", ""])
    try require(
      d.reader.resolve([["where": [["column": 0, "text": "DeepMatch"]]]]).map(\.el) == [d.rowC])
    d.set(d.rowB, "AXCells", [try nestedCell(depth: 48, text: "DeepMatch")])
    try expectRPCError(.ambiguousTarget, "matching 48-nested cells remain ambiguous") {
      _ = try d.reader.resolve([["where": [["column": 0, "text": "DeepMatch"]]]])
    }
    d.set(d.rowB, "AXCells", [d.last, d.first])

    d.set(d.rowC, "AXCells", [try nestedCell(depth: AXWalkDefaults.maximumDepth, text: "TooDeep")])
    try expectRPCError(.actionFailed, "depth-overflow cell read") {
      _ = try d.reader.read(["start": 2, "count": 1])
    }
    try expectRPCError(.actionFailed, "depth-overflow cell resolve") {
      _ = try d.reader.resolve([["where": [["column": 0, "text": "TooDeep"]]]])
    }
    let leaf = d.node(kAXStaticTextRole, [kAXValueAttribute: "Item"])
    d.set(
      d.rowC, "AXCells",
      [
        d.node(
          kAXCellRole,
          [
            kAXColumnIndexRangeAttribute: try TableFixture.columnRange(0),
            kAXChildrenAttribute: Array(
              repeating: leaf, count: AXWalkDefaults.filteredVisitLimit + 1),
          ])
      ])
    try expectRPCError(.actionFailed, "element-overflow cell read") {
      _ = try d.reader.read(["start": 2, "count": 1])
    }
  }

  nonisolated private static func checkRowQueriesAndGuards() throws {
    let f = try TableFixture()
    let stage: Object = ["column": "Name", "text": "Stag", "matchMode": "prefix"]
    let pin: Object = ["column": "State", "text": "in", "matchMode": "contains"]
    let match: Object = ["where": [stage, pin]]
    let projected = try f.reader.read([
      "rowScope": "all", "columns": ["State", 1, "Name", 2], "where": [stage, pin],
    ])
    let hits = try requireRows(projected)
    try require(
      projected["columns"] as? [String] == ["State", "", "Name", "State"]
        && projected["rowCount"] as? Int == 3 && hits.count == 1
        && hits[0]["index"] as? Int == 0 && hits[0]["selected"] as? Bool == false
        && hits[0]["cells"] as? [String] == ["Pin", "", "Staging", "Pin"])
    // count limits the source range, not the number of hits.
    try require(
      (try f.reader.read(["start": 1, "count": 1, "where": [stage]])["rows"] as? [Object])?.isEmpty
        == true)

    // Skip unrelated values/subtrees even on unreadable omitted cells and short-circuited guards.
    let omitted = AXReference(wrappedValue: f.first)
    f.lock.withLock { $0.omittedCell = omitted }
    f.set(f.first, kAXValueAttribute, try axErrorValue(.cannotComplete))
    f.clearLogs()
    let sparsePage = try f.reader.read(["start": 1, "count": 1, "columns": [2, 1]])
    try require(
      sparsePage["columns"] as? [String] == ["State", ""]
        && requireValue(requireRows(sparsePage).first)["cells"] as? [String] == ["Pin", ""])
    let wrongCase: Object = ["column": 2, "text": "pin"]
    for predicates in [[wrongCase], [wrongCase, stage]] {
      try require(
        (try f.reader.read(["start": 1, "count": 1, "where": predicates])["rows"] as? [Object])?
          .isEmpty == true && !f.visits.contains(f.text))
    }
    try expectRPCError(.targetChanged, "failed first guard skips unreadable second cell") {
      _ = try f.reader.resolve([["index": 1, "where": [wrongCase, stage]]])
    }
    f.clearLogs()
    let repeated = try f.reader.read([
      "start": 1, "count": 1, "where": [pin, pin], "columns": [2, 2],
    ])
    try require(
      requireValue(requireRows(repeated).first)["cells"] as? [String] == ["Pin", "Pin"]
        && f.visits.filter { $0 == f.button }.count == 1)
    f.clearLogs()
    let indexed = try f.reader.resolve([["index": 1, "where": [pin]]])
    try require(
      indexed.map(\.el) == [f.rowB] && !f.visits.contains(f.text)
        && !f.ranges.isEmpty && f.ranges.allSatisfy { $0 == 1..<2 })
    f.set(f.first, kAXValueAttribute, nil)
    f.lock.withLock { $0.omittedCell = nil }

    // Unknown columns fail before fetching AXRows; duplicate/numeric headers resolve accurately.
    f.clearLogs()
    for key: Any in ["name", 3] {
      try expectRPCError(.targetNotFound, "unknown column \(key)") {
        _ = try f.reader.read(["columns": [key]])
      }
      try expectRPCError(.targetNotFound, "unknown predicate column \(key)") {
        _ = try f.reader.read(["where": [["column": key, "text": "Pin"]]])
      }
    }
    try require(f.ranges.isEmpty, "Resolve columns before fetching AXRows")
    f.set(f.blank, kAXTitleAttribute, "Name")
    try expectRPCError(.ambiguousTarget, "duplicate header") { _ = try f.reader.resolve([match]) }
    f.set(f.blank, kAXTitleAttribute, "0")
    try require(
      try requireValue(requireRows(f.reader.read(["count": 1, "columns": ["0", 0]])).first)["cells"]
        as? [String] == ["", "Staging"])
    f.set(f.blank, kAXTitleAttribute, nil)

    // Displayed-text matching, disabled ambiguity, and post-selection recheck guards.
    for (key, value) in [(1, "classified"), (0, "row-b"), (0, "Stag"), (0, "staging")] {
      try expectRPCError(.targetNotFound, "exact displayed text only: \(value)") {
        _ = try f.reader.resolve([["where": [["column": key, "text": value]]]])
      }
    }
    try expectRPCError(.targetChanged, "index guards must not drift") {
      _ = try f.reader.resolve([["index": 1, "where": [stage, pin]]])
    }
    f.set(f.rowA, kAXEnabledAttribute, false)
    try expectRPCError(.unsupportedAction, "disabled unique match") {
      _ = try f.reader.resolve([match])
    }
    try expectRPCError(.ambiguousTarget, "disabled matches count towards ambiguity") {
      _ = try f.reader.resolve([["where": [stage]]])
    }
    f.set(f.rowA, kAXEnabledAttribute, true)
    let guarded = try f.reader.resolve([["text": "row-b"], match, ["index": 0]])
    try require(guarded.map(\.el) == [f.rowB, f.rowA, f.rowA])
    f.set(f.button, kAXTitleAttribute, "Pinned")
    try expectRPCError(.targetChanged, "post-selection contains guard needs full displayed value") {
      try f.reader.recheck(guarded, verifyPosition: false)
    }
    f.set(f.button, kAXTitleAttribute, "Pin")
    f.set(f.state, kAXTitleAttribute, "Action")
    try expectRPCError(.targetChanged, "predicate header changed before write") {
      try f.reader.recheck(guarded)
    }
    f.set(f.state, kAXTitleAttribute, "State")
    f.lock.withLock { [ref = AXReference(wrappedValue: f.live)] state in
      state.onLastRow = { $0.set(ref, kAXValueAttribute, "Staging 2" as CFString) }
    }
    try expectRPCError(.targetChanged, "row recycled mid-scan still matches both predicates") {
      try f.reader.recheck(f.reader.resolve([match]))
    }
  }

  nonisolated private static func checkRowLayoutsAndComposites() throws {
    // Known vs unknown column count, sparse cells, merged spans, conflicts, and overflow positions.
    let f = try TableFixture()
    f.set(f.table, kAXColumnsAttribute, nil)
    f.set(f.table, kAXColumnHeaderUIElementsAttribute, [f.header])
    f.set(f.table, kAXColumnCountAttribute, 5)
    f.set(f.last, kAXColumnIndexRangeAttribute, try TableFixture.columnRange(3))
    let knownWidth = try f.reader.read(["start": 1, "count": 1])
    let dense = try requireValue(requireRows(knownWidth).first)
    try require(
      knownWidth["columns"] as? [String] == ["Name", "", "", "", ""]
        && dense["cells"] as? [String] == [f.long, "", "", "Pin", ""]
        && dense["columnIndices"] == nil)

    f.set(f.table, kAXColumnCountAttribute, nil)
    let compact = try requireValue(requireRows(f.reader.read(["start": 1, "count": 1])).first)
    try require(
      compact["cells"] as? [String] == ["Pin", f.long]
        && compact["columnIndices"] as? [Int] == [3, 0])

    f.set(f.table, kAXColumnCountAttribute, 3)
    f.set(f.last, kAXColumnIndexRangeAttribute, try TableFixture.columnRange(2))
    f.set(f.rowB, "AXCells", [f.last])
    let sparse = try f.reader.read(["start": 1, "count": 1])
    try require(
      sparse["columns"] as? [String] == ["Name", "", ""]
        && requireValue(requireRows(sparse).first)["cells"] as? [String] == ["", "", "Pin"])

    // Merged cell exposed once per spanned column.
    let merged = f.node(
      kAXCellRole,
      [
        kAXColumnIndexRangeAttribute: try TableFixture.columnRange(0, span: 2),
        kAXValueAttribute: "A",
      ])
    f.set(f.rowB, "AXCells", [merged, merged, f.button])
    f.set(f.rowC, kAXTitleAttribute, nil)
    let tail = try requireRows(f.reader.read(["start": 1]))
    try require(
      tail.count == 2 && tail[0]["cells"] as? [String] == ["A", "", "Pin"]
        && tail[1]["cells"] as? [String] == ["", "", ""])
    let afterSpan = try requireRows(
      f.reader.read(["start": 1, "columns": [1, "Name"], "where": [["column": 2, "text": "Pin"]]]))
    try require(afterSpan.count == 1 && afterSpan[0]["cells"] as? [String] == ["", "A"])
    let byName: Object = ["index": 1, "where": [["column": "Name", "text": "A"]]]
    try f.reader.recheck(f.reader.resolve([byName]))

    // Conflicting cells at same column or extra cells widening exposed table must reject.
    f.set(f.rowB, "AXCells", [f.first, merged, f.button])
    for page: Object in [["start": 1], ["start": 1, "columns": ["Name"]]] {
      try expectRPCError(.targetChanged, "distinct cells claim same column") {
        _ = try f.reader.read(page)
      }
    }
    try expectRPCError(.targetChanged, "conflicting cells cannot guard selection") {
      _ = try f.reader.resolve([byName])
    }
    f.set(f.rowB, "AXCells", [f.live, f.secret, f.button, f.text])
    try expectRPCError(.targetChanged, "extra cells must not widen exposed table") {
      _ = try f.reader.read(["start": 1, "count": 1])
    }

    // Header-only width, sparse positional recheck, and unknown-layout huge column indices.
    f.set(f.table, kAXColumnCountAttribute, nil)
    let onlyHeaders = try f.reader.read(["start": 0, "count": 1])
    try require(
      onlyHeaders["columns"] as? [String] == ["Name", "", ""]
        && requireValue(requireRows(onlyHeaders).first)["cells"] as? [String] == [
          "Staging", "", "Pin",
        ])
    f.set(f.rowB, "AXCells", [f.last])
    let sparsePin: Object = ["column": 2, "text": "Pin"]
    let byPosition = try f.reader.read([
      "start": 1, "count": 1, "columns": [2, "Name", 2], "where": [sparsePin],
    ])
    let hit = try requireRows(byPosition)
    try require(
      hit.count == 1 && hit[0]["cells"] as? [String] == ["Pin", "", "Pin"]
        && hit[0]["columnIndices"] == nil && byPosition["columns"] as? [String] == ["", "Name", ""])
    try expectRPCError(.targetNotFound, "sparse State must not masquerade as Name") {
      _ = try f.reader.resolve([["where": [["column": "Name", "text": "Pin"]]]])
    }
    let pinGuards = try f.reader.resolve([["index": 1, "where": [sparsePin]]])
    try f.reader.recheck(pinGuards)
    f.set(f.last, kAXColumnIndexRangeAttribute, try TableFixture.columnRange(0))
    try expectRPCError(.targetChanged, "same text moved to another column") {
      try f.reader.recheck(pinGuards)
    }
    f.set(f.last, kAXColumnIndexRangeAttribute, try TableFixture.columnRange(2))
    f.set(f.table, kAXColumnHeaderUIElementsAttribute, nil)
    let noWidth = try requireRows(f.reader.read(["start": 1, "where": [sparsePin]]))
    try require(
      noWidth.count == 1 && noWidth[0]["cells"] as? [String] == ["Pin"]
        && noWidth[0]["columnIndices"] as? [Int] == [2])
    let hugeCol = f.node(
      kAXCellRole,
      [
        kAXColumnIndexRangeAttribute: try TableFixture.columnRange(Int.max - 1),
        kAXValueAttribute: "B",
      ])
    f.set(f.rowB, "AXCells", [hugeCol])
    let unknown = try requireRows(f.reader.read(["start": 1]))
    try require(
      unknown.count == 2 && unknown[0]["cells"] as? [String] == ["B"]
        && unknown[0]["columnIndices"] as? [Int] == [Int.max - 1]
        && unknown[1]["cells"] as? [String] == [] && unknown[1]["columnIndices"] == nil)

    // Composite and numeric cells: rendered cell strings work verbatim as guards and detect edits.
    let c = try TableFixture()
    c.set(c.table, kAXColumnsAttribute, nil)
    let region = c.node(kAXStaticTextRole, [kAXValueAttribute: "UK"])
    let composite = c.node(kAXCellRole, [kAXChildrenAttribute: [c.live, c.secret, region]])
    let numeric = c.node(kAXCellRole, [kAXValueAttribute: 42])
    c.set(c.rowB, "AXCells", [composite, numeric])
    c.set(c.rowC, kAXTitleAttribute, nil)
    c.set(c.rowC, kAXValueAttribute, 7)
    let displayed = try requireRows(c.reader.read(["start": 1]))
    let labels = try requireValue(displayed[0]["cells"] as? [String])
    let standalone = try requireValue(displayed[1]["cells"] as? [String])
    try require(labels == ["Staging UK", "42"] && standalone == ["7"])
    let criteria: [Object] = [["column": 0, "text": labels[0]], ["column": 1, "text": labels[1]]]
    let projected = try c.reader.read(["columns": [1, Int.max, 0], "where": criteria])
    let matching = try requireRows(projected)
    try require(
      projected["columns"] == nil && matching.count == 1
        && matching[0]["cells"] as? [String] == ["42", "", "Staging UK"])
    try require(
      c.reader.resolve([["where": criteria], ["where": [["column": 0, "text": "7"]]]]).map(\.el)
        == [c.rowB, c.rowC])
    try expectRPCError(.targetNotFound, "descendant is not displayed cell value") {
      _ = try c.reader.resolve([["where": [["column": 0, "text": "UK"]]]])
    }
    let guards = try c.reader.resolve([
      ["index": 1, "text": labels[0]], ["index": 1, "text": labels[1]],
      ["index": 2, "text": standalone[0]],
    ])
    try require(guards.map(\.el) == [c.rowB, c.rowB, c.rowC])
    try c.reader.recheck(guards)
    try require(
      c.reader.resolve([["text": "UK"], ["text": labels[0]], ["text": labels[1]]]).map(\.el)
        == [c.rowB, c.rowB, c.rowB])
    for invalid in ["Staging UK 42", "Staging classified UK"] {
      try expectRPCError(.targetChanged, "do not join separate cells or expose secure values") {
        _ = try c.reader.resolve([["index": 1, "text": invalid]])
      }
    }
    c.set(region, kAXValueAttribute, "CA")
    try expectRPCError(.targetChanged, "composite label changed") { try c.reader.recheck(guards) }
    c.set(region, kAXValueAttribute, "UK")
    c.set(numeric, kAXValueAttribute, 43)
    try expectRPCError(.targetChanged, "numeric display changed") { try c.reader.recheck(guards) }
  }

  nonisolated private static func checkRowSelectionAndErrors() async throws {
    var f = try TableFixture()
    f.set(f.table, kAXColumnsAttribute, nil)
    let full = try f.reader.read([:])
    let all = try requireRows(full)
    try require(
      full["columns"] == nil && all.count == 3
        && all[0]["cells"] as? [String] == ["Staging", "", "Pin"]
        && all[1]["cells"] as? [String] == ["Pin", f.long]
        && all[1]["columnIndices"] as? [Int] == [2, 0] && all[0]["columnIndices"] == nil
        && all[0]["selected"] as? Bool == false && all[2]["selected"] == nil
        && all[2]["cells"] as? [String] == ["Staging UK"])

    // Named selection, position vs label verification, and mid-scan mutations.
    f.clearLogs()
    f.lock.withLock { $0.selecting = true }
    let found = try f.reader.resolve([
      ["text": "UK", "matchMode": "contains"], ["text": "Staging"], ["text": "row-b"],
      ["text": "日本語", "matchMode": "prefix"],
    ])
    try require(found.map(\.el) == [f.rowC, f.rowA, f.rowB, f.rowB])
    try f.reader.recheck(found)
    f.lock.withLock { $0.exposed.swapAt(0, 1) }
    try expectRPCError(.targetChanged, "prior toggle moved a pending named row") {
      try f.reader.recheck([found[1]])
    }
    try f.reader.recheck(found, verifyPosition: false)
    f.set(f.rowC, kAXTitleAttribute, "Production UK")
    try expectRPCError(.targetChanged, "post-selection verification requires original label") {
      try f.reader.recheck(found, verifyPosition: false)
    }
    f.lock.withLock { $0.exposed.swapAt(0, 1) }

    f.set(f.rowC, kAXTitleAttribute, "QA")
    let liveRef = AXReference(wrappedValue: f.live)
    let rowARef = AXReference(wrappedValue: f.rowA)
    let initialExposed = [f.rowA, f.rowB, f.rowC].map(AXReference.init)
    let midScanCases:
      [(String, [Object], @Sendable (inout TableFixture.State) -> Void, () -> Void)] =
        [
          (
            "reused row still matches prefix",
            [["text": "Stag", "matchMode": "prefix"], ["text": "row-b"]],
            { $0.set(liveRef, kAXValueAttribute, "Staging 2" as CFString) },
            { f.set(f.live, kAXValueAttribute, "Staging") }
          ),
          (
            "row disabled during scan", [["text": "Staging"]],
            { $0.set(rowARef, kAXEnabledAttribute, kCFBooleanFalse) },
            { f.set(f.rowA, kAXEnabledAttribute, true) }
          ),
          (
            "row moved during scan", [["text": "Staging"]],
            { $0.exposed.swapAt(0, 1) },
            { f.lock.withLock { $0.exposed = initialExposed } }
          ),
        ]
    for (label, query, mutate, restore) in midScanCases {
      f.lock.withLock { $0.onLastRow = mutate }
      try expectRPCError(.targetChanged, label) { try f.reader.recheck(f.reader.resolve(query)) }
      f.lock.withLock { $0.onLastRow = nil }
      restore()
    }
    f.set(f.rowC, kAXTitleAttribute, "Staging UK")

    // Exact nonsecure string matching, disabled ambiguity, and AX error fail-closed guards.
    for text in ["staging", "classified", "Staging Pin"] {
      try expectRPCError(.targetNotFound, "must match one nonsecure string: \(text)") {
        _ = try f.reader.resolve([["text": text]])
      }
    }
    try expectRPCError(.ambiguousTarget, "same button in two rows") {
      _ = try f.reader.resolve([["text": "Staging"], ["text": "Pin"]])
    }
    f.set(f.rowC, kAXEnabledAttribute, false)
    try expectRPCError(.unsupportedAction, "disabled named row") {
      _ = try f.reader.resolve([["text": "Staging UK"]])
    }
    try expectRPCError(.ambiguousTarget, "disabled duplicates still count") {
      _ = try f.reader.resolve([["text": "Staging", "matchMode": "prefix"]])
    }
    f.set(f.rowC, kAXChildrenAttribute, try axErrorValue(.cannotComplete))
    try expectRPCError(.actionFailed, "failed read could hide a duplicate") {
      _ = try f.reader.resolve([["text": "Staging"]])
    }
    f.lock.withLock { $0.selecting = false }
    f.set(f.rowC, kAXTitleAttribute, nil)
    let predicate: Object = ["column": 0, "text": "Staging"]
    try expectRPCError(.actionFailed, "inaccessible row is not a spacer") {
      _ = try f.reader.read(["start": 2])
    }
    try expectRPCError(.actionFailed, "no partial filtered page after AX failure") {
      _ = try f.reader.read(["where": [predicate], "columns": [0]])
    }
    try expectRPCError(.actionFailed, "failed predicate read cannot prove uniqueness") {
      _ = try f.reader.resolve([["where": [predicate]]])
    }

    // Short slice, expired deadline, and task cancellation.
    f.reader.slice = { [row = AXReference(wrappedValue: f.rowA)] _, _ in [row.wrappedValue] }
    try expectRPCError(.targetChanged, "short row slice") { _ = try f.reader.read([:]) }
    f.reader.deadline = .now()
    try expectRPCError(.actionFailed, "row read expired") { _ = try f.reader.read([:]) }
    try await Task {
      let cancelled = AXTableRows(
        table: f.table,
        count: { _ in
          withUnsafeCurrentTask { $0?.cancel() }
          return 3
        }, slice: { _, _ in throw TestFailure("Read AXRows after cancellation") })
      do {
        _ = try cancelled.read([:])
        throw TestFailure("Ignored row read cancellation")
      } catch is CancellationError {}
    }.value
  }

  nonisolated private static func checkIndexedRows() throws {
    let first = AXUIElementCreateApplication(1101)
    let last = AXUIElementCreateApplication(1102)
    let label = AXUIElementCreateApplication(1103)
    struct IndexState: Sendable {
      let first: AXReference
      let last: AXReference
      let label: AXReference
      var ranges = [Range<Int>]()
      var lastLabel = "Staging West"
      var lastEnabled = true
      var relocated = false
    }
    let fixture = OSAllocatedUnfairLock(
      initialState: IndexState(
        first: AXReference(wrappedValue: first), last: AXReference(wrappedValue: last),
        label: AXReference(wrappedValue: label)))
    var ranges: [Range<Int>] { fixture.withLock { $0.ranges } }
    var reader = AXTableRows(
      table: AXUIElementCreateSystemWide(), count: { _ in 10_000 },
      slice: { _, range in
        guard range == 0..<1 || range == 9_999..<10_000 else {
          fatalError("Fetched unrelated AXRows")
        }
        let row = fixture.withLock { state in
          state.ranges.append(range)
          return range.lowerBound == 0 || state.relocated ? state.first : state.last
        }
        return [row.wrappedValue]
      },
      batch: { el, keys in
        let ref = AXReference(wrappedValue: el)
        let state = fixture.withLock { $0 }
        var fields: Object = [kAXRoleAttribute: kAXRowRole]
        if ref == state.first {
          expect(Set(keys) == Set(AXBatch.identity + [kAXEnabledAttribute]))
        } else if ref == state.last {
          fields[kAXEnabledAttribute] = state.lastEnabled
          fields[kAXChildrenAttribute] = [state.label.wrappedValue]
        } else {
          expect(ref == state.label)
          fields = [kAXRoleAttribute: kAXStaticTextRole, kAXValueAttribute: state.lastLabel]
        }
        var attrs = AXBatch(el, [])
        let all = keys + [kAXValueAttribute, kAXChildrenAttribute]
        attrs.merge(all, all.map { fields[$0] as CFTypeRef? ?? kCFNull })
        return attrs
      })
    let indexed = try reader.resolve([
      ["index": 9_999], ["index": 0], ["index": 9_999, "text": "Stag", "matchMode": "prefix"],
    ])
    try require(indexed.map(\.el) == [last, first, last])
    try reader.recheck(indexed)
    try require(ranges.allSatisfy { $0 == 0..<1 || $0 == 9_999..<10_000 })
    fixture.withLock { $0.lastLabel = "Staging East" }
    try expectRPCError(.targetChanged, "full label changed under same prefix at same index") {
      try reader.recheck(indexed)
    }
    fixture.withLock { $0.relocated = true }
    try expectRPCError(.targetChanged, "index-only row identity changed") {
      try reader.recheck([indexed[0]])
    }
    fixture.withLock {
      $0.relocated = false
      $0.lastEnabled = false
    }
    try expectRPCError(.unsupportedAction, "disabled positional row") {
      _ = try reader.resolve([["index": 9_999]])
    }
    fixture.withLock { $0.ranges.removeAll() }
    try expectRPCError(.targetNotFound, "position past end") {
      _ = try reader.resolve([["index": 10_000]])
    }
    try require(ranges.isEmpty)

    // Wrong slot must not drift to another matching row; mixed positional + named resolves cleanly.
    reader.count = { _ in 2 }
    reader.slice = { _, range in
      let rows = fixture.withLock { state in
        state.ranges.append(range)
        return [state.first, state.last]
      }
      return rowSlice(rows, range)
    }
    reader.batch = { [first = AXReference(wrappedValue: first)] el, keys in
      let fields: Object = [
        kAXRoleAttribute: kAXRowRole, kAXTitleAttribute: "Deploy",
        kAXIdentifierAttribute: el == first.wrappedValue ? "A" : "B",
      ]
      var attrs = AXBatch(el, [])
      let all = keys + [kAXValueAttribute]
      attrs.merge(all, all.map { fields[$0] as CFTypeRef? ?? kCFNull })
      return attrs
    }
    try expectRPCError(.targetChanged, "wrong slot must not find label elsewhere") {
      _ = try reader.resolve([["index": 0, "text": "B"]])
    }
    try require(ranges == [0..<1])
    let mixed = try reader.resolve([
      ["index": 1, "text": "Deploy"], ["text": "A"], ["index": 0], ["text": "B"],
    ])
    try require(mixed.map(\.el) == [last, first, first, last])
    try reader.recheck(mixed)
  }
}
