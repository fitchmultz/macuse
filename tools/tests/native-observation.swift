import AppKit
import Carbon.HIToolbox
import os

private func rowSlice(_ rows: [AXReference], _ range: Range<Int>) -> [AXUIElement] {
  guard range.lowerBound >= 0, range.upperBound <= rows.count else {
    TestFailure.record(TestFailure("Invalid slice \(range) for \(rows.count) fixture rows"))
    return []
  }
  return rows[range].map(\.wrappedValue)
}

private func requireRows(_ page: Object, file: StaticString = #fileID, line: UInt = #line) throws -> [Object] {
  try requireValue(page["rows"] as? [Object], file: file, line: line)
}

@MainActor private final class ManagedTestProcess {
  let process = Process()
  private let exited = DispatchGroup()
  private var started = false

  func run(executablePath: String, arguments: [String]) throws {
    process.executableURL = URL(fileURLWithPath: executablePath)
    process.arguments = arguments
    // Process.waitUntilExit() pumps RunLoop.current and can hang after isRunning becomes false.
    let exited = self.exited
    process.terminationHandler = { _ in exited.leave() }
    exited.enter()
    do {
      try process.run()
      started = true
    } catch {
      process.terminationHandler = nil
      exited.leave()
      throw error
    }
  }

  func terminateAndWait() {
    guard started else { return }
    started = false
    if process.isRunning {
      process.terminate()
    }
    exited.wait()
  }
}

@main @MainActor enum NativeObservationTest {
  static func main() async {
    do {
      try await run()
      try TestFailure.checkCallbacks()
    } catch {
      FileHandle.standardError.write(Data("\(error)\n".utf8))
      exit(EXIT_FAILURE)
    }
  }

  private static func run() async throws {
    try await SetValueTest.run()
    try await WaitConditionsTest.run()
    try await checkPermissionPrompts()
    try checkApplicationURLs()
    try checkAppFiltersAndLaunches()
    try checkLaunchBundles()
    try await checkInputRouting()
    try await checkBackgroundDrags()
    try await checkShortcutCancellation()
    try await checkShortcutPostExitPipeDrain()
    try checkDisplayRects()
    try checkWindowTiles()
    try checkWindowVisibility()
    try checkNestedSurfaces()
    try checkListQuery()
    try checkInactiveWindowHandles()
    try checkFocusSampling()
    try checkFocusTrace()
    try checkAXLines()
    try await checkTableRows()
    try checkElementProcessPins()
    try checkPreDispatchActValidation()
    try checkSurfaceSettleWatchArming()
    try await checkBrowserMetadata()
    try checkRemoteViewDiagnostics()
    try checkCloseSheetConfirmation()
    try checkTextMatchingAndFilters()
    try checkWaitPredicates()
    try await checkLiveActionRefs()
    try checkLiveCrops()
    try await checkRecycledRows()
    try await checkVisualDrags()
    try checkVisualPointers()
    try await checkOCRPresentationRetry()
    try await checkLiveLookupTransitions()
    try checkOuterTableLookup()
    try printObserveOptionKeys()
    try await checkWalkBudgetsAndTruncation()
    try await checkTimedOutDiff()
    try checkSurfaceFixes()
    print(
      "Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs"
    )
  }

  nonisolated private static func checkTableRows() async throws {
    // Real AX identities, with every attribute supplied offline, including failed slots.
    struct TableState: Sendable {
      var nodes = [AXReference: AXBatch.Seed]()
      var ranges = [Range<Int>]()
      var visits = [AXReference]()
      var exposed = [AXReference]()
      var onLastRow: (@Sendable (inout TableState) -> Void)?
      var scopeKey: String?
      var omittedCell: AXReference?
      var selecting = false

      mutating func set(_ ref: AXReference, _ key: String, _ value: CFTypeRef?) {
        guard var attrs = nodes[ref]?.makeBatch() else {
          TestFailure.record(TestFailure("Unexpected row fixture node"))
          return
        }
        attrs.merge([key], [value ?? kCFNull])
        nodes[ref] = AXBatch.Seed(attrs)
      }
    }
    let fixture = OSAllocatedUnfairLock(initialState: TableState())
    func node(_ role: String, _ fields: Object = [:]) -> AXUIElement {
      let count = fixture.withLock { $0.nodes.count }
      let el = AXUIElementCreateApplication(pid_t(1000 + count))
      var attrs = AXBatch(el, [])
      attrs.merge([kAXRoleAttribute], [role as CFString])
      for (key, value) in fields { attrs.merge([key], [value as CFTypeRef]) }
      let seed = AXBatch.Seed(attrs)
      fixture.withLock { $0.nodes[AXReference(wrappedValue: seed.element)] = seed }
      return el
    }
    func set(_ el: AXUIElement, _ key: String, _ value: Any?) {
      let ref = AXReference(wrappedValue: el)
      guard var attrs = fixture.withLock({ $0.nodes[ref] })?.makeBatch() else {
        TestFailure.record(TestFailure("Unexpected row fixture node"))
        return
      }
      attrs.merge([key], [value as CFTypeRef? ?? kCFNull])
      let seed = AXBatch.Seed(attrs)
      fixture.withLock { $0.nodes[ref] = seed }
    }
    func column(_ index: Int, span: Int = 1) throws -> AXValue {
      var range = CFRange(location: index, length: span)
      return try requireValue(AXValueCreate(.cfRange, &range))
    }
    let header = node(kAXButtonRole, [kAXTitleAttribute: "Name"])
    let name = node(kAXColumnRole, [kAXIndexAttribute: 0, kAXHeaderAttribute: header])
    let state = node(kAXColumnRole, [kAXIndexAttribute: 2, kAXTitleAttribute: "State"])
    let blank = node(kAXColumnRole, [kAXIndexAttribute: 1])
    let table = node(kAXTableRole, [kAXColumnsAttribute: [state, blank, name]])
    let long = "日本語 👩🏻‍💻\n" + String(repeating: "é", count: 8_000)
    let text = node(kAXStaticTextRole, [kAXValueAttribute: long])
    let first = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: try column(0), kAXChildrenAttribute: [text],
    ])
    let button = node(kAXButtonRole, [kAXTitleAttribute: "Pin", kAXValueAttribute: 1])
    let last = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: try column(2), kAXChildrenAttribute: [button],
    ])
    let secret = node(kAXTextFieldRole, [
      kAXSubroleAttribute: "AXSecureTextField", kAXValueAttribute: "classified",
    ])
    let live = node(kAXStaticTextRole, [kAXValueAttribute: "Staging"])
    let a = node(kAXRowRole, [kAXChildrenAttribute: [live, secret, button], kAXSelectedAttribute: false])
    let b = node(kAXRowRole, [
      "AXCells": [last, first], kAXIdentifierAttribute: "row-b", kAXSelectedAttribute: true,
    ])
    let c = node(kAXRowRole, [kAXTitleAttribute: "Staging UK"])
    let exposed = [a, b, c].map(AXReference.init)
    fixture.withLock { $0.exposed = exposed }
    var ranges: [Range<Int>] { fixture.withLock { $0.ranges } }
    var visits: [AXUIElement] { fixture.withLock { $0.visits }.map(\.wrappedValue) }
    var reader = AXTableRows(table: table, count: { _ in 3 }, slice: { _, range in
      let rows = fixture.withLock { state in
        state.ranges.append(range)
        return state.exposed
      }
      return rowSlice(rows, range)
    }, batch: { [table = AXReference(wrappedValue: table), lastRow = AXReference(wrappedValue: c),
      secret = AXReference(wrappedValue: secret)] el, keys in
      let ref = AXReference(wrappedValue: el)
      let seed = fixture.withLock { state in
        state.visits.append(ref)
        if ref == lastRow, let change = state.onLastRow { change(&state) }
        for key in [kAXSelectedRowsAttribute, kAXVisibleRowsAttribute] where keys.contains(key) {
          expect(ref == table && state.scopeKey == key, "Unrequested row scope")
        }
        if ref == state.omittedCell {
          expect(Set(keys).isDisjoint(with: AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]))
        }
        if state.selecting {
          expect(ref != table && !keys.contains(kAXColumnIndexRangeAttribute))
          expect(!keys.contains(kAXSelectedAttribute) && !keys.contains(kAXHeaderAttribute))
        }
        expect(ref != secret || !keys.contains(kAXValueAttribute))
        return state.nodes[ref]
      }
      guard var attrs = seed?.makeBatch() else {
        TestFailure.record(TestFailure("Unexpected row read"))
        return AXBatch(el, [])
      }
      // Supply deferred slots offline too; inspect the actual request above.
      let all = keys + AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]
      let missing = all.filter { !attrs.didRead($0) }
      attrs.merge(missing, missing.map { _ in kCFNull })
      return attrs
    })
    let page = try reader.read(["start": 1, "count": 1])
    let rows = try requireRows(page)
    try require(ranges == [1..<2] && page["rowCount"] as? Int == 3)
    try require(page["columns"] as? [String] == ["Name", "", "State"])
    try require(rows.count == 1 && rows[0]["index"] as? Int == 1)
    try require(rows[0]["cells"] as? [String] == [long, "", "Pin"])
    try require(rows[0]["selected"] as? Bool == true)
    let empty = try reader.read(["start": 4])
    try require((empty["rows"] as? [Object])?.isEmpty == true && ranges == [1..<2])

    func checkScopes() throws {
      let pin: Object = ["column": "State", "text": "Pin"]
      fixture.withLock { $0.scopeKey = kAXSelectedRowsAttribute }
      try expectRPCError(.unsupportedAction, "missing AXSelectedRows is not an empty selection") {
        _ = try reader.read(["rowScope": "selected"])
      }
      set(table, kAXSelectedRowsAttribute, [AXUIElement]())
      let none = try reader.read(["rowScope": "selected"])
      try require((none["rows"] as? [Object])?.isEmpty == true && none["rowCount"] as? Int == 3)
      set(table, kAXSelectedRowsAttribute, [b])
      set(b, kAXIndexAttribute, 1)
      fixture.withLock { $0.visits.removeAll() }
      let selection = try reader.read(["rowScope": "selected", "where": [pin], "columns": [0]])
      let selected = try requireRows(selection)
      try require(selection["rowCount"] as? Int == 3 && selected.count == 1)
      try require(selected[0]["index"] as? Int == 1 && selected[0]["cells"] as? [String] == [long])
      try require(!visits.contains(live) && !visits.contains(secret))
      set(b, kAXIndexAttribute, 0)
      try expectRPCError(.targetChanged, "stale AXIndex must not substitute another row with Pin") {
        _ = try reader.read(["rowScope": "selected", "where": [pin]])
      }
      for var missing in [AXError.attributeUnsupported, .noValue, .failure] {
        set(b, kAXIndexAttribute, AXValueCreate(.axError, &missing))
        let fallback = try reader.read(["rowScope": "selected", "count": 2])
        try require(requireRows(fallback).map { $0["index"] as? Int } == [1])
      }
      set(b, kAXIndexAttribute, nil)

      // With no AXIndex, use AXRows identity and order, not the order of AXVisibleRows.
      fixture.withLock { $0.scopeKey = kAXVisibleRowsAttribute }
      set(table, kAXVisibleRowsAttribute, [c, a])
      fixture.withLock { $0.visits.removeAll() }
      let visible = try requireRows(reader.read(["rowScope": "visible"]))
      try require(visible.map { $0["index"] as? Int } == [0, 2] && !visits.contains(first))
      let filtered = try reader.read(["start": 1, "count": 1, "rowScope": "visible"])
      try require((filtered["rows"] as? [Object])?.isEmpty == true)
      let detached = node(kAXRowRole, [kAXTitleAttribute: "Staging UK"])
      set(table, kAXVisibleRowsAttribute, [detached])
      try expectRPCError(.targetChanged, "a detached visible row has no source index") {
        _ = try reader.read(["rowScope": "visible"])
      }
      for var failure in [AXError.invalidUIElement, .cannotComplete] {
        set(detached, kAXIndexAttribute, AXValueCreate(.axError, &failure))
        try expectRPCError(.actionFailed, "a failed AXIndex read cannot prove a partial page empty") {
          _ = try reader.read(["rowScope": "visible", "count": 2])
        }
      }
      fixture.withLock { $0.scopeKey = nil }
    }
    try checkScopes()

    func checkEmptyCells() throws {
      let unassigned = node(kAXTextFieldRole, [kAXValueAttribute: ""])
      let owner = node(kAXCellRole, [
        kAXColumnIndexRangeAttribute: try column(1), kAXChildrenAttribute: [unassigned],
      ])
      let empty: Object = ["column": 1, "text": ""]
      let named: Object = ["column": "Owner", "text": "", "matchMode": "exact"]
      set(blank, kAXTitleAttribute, "Owner")
      set(c, "AXCells", [owner])
      defer {
        set(blank, kAXTitleAttribute, nil)
        set(c, "AXCells", nil)
      }
      // A has a secure value and B has no such cell. Both render as "", but only C is empty.
      let page = try reader.read(["where": [named], "columns": [1]])
      let hits = try requireRows(page)
      try require(hits.map { $0["index"] as? Int } == [2] && hits[0]["cells"] as? [String] == [""])
      let guards = try reader.resolve([["where": [empty]], ["index": 2, "where": [named]]])
      try require(guards.map(\.el) == [c, c])
      try reader.recheck(guards)
      set(unassigned, kAXValueAttribute, nil)
      try expectRPCError(.targetChanged, "an empty value disappeared before selection") {
        try reader.recheck(guards)
      }
      try expectRPCError(.targetNotFound, "no value or labels is not an explicit empty value") {
        _ = try reader.resolve([["where": [empty]]])
      }
      set(owner, kAXChildrenAttribute, [secret])
      set(owner, kAXValueAttribute, "")
      try expectRPCError(.targetNotFound, "a redacted child is not an empty cell") {
        _ = try reader.resolve([["where": [named]]])
      }
      set(owner, kAXChildrenAttribute, nil)
      let direct = try reader.resolve([["where": [named]]])
      try require(direct.map(\.el) == [c])
      let another = node(kAXCellRole, [
        kAXColumnIndexRangeAttribute: try column(1), kAXValueAttribute: "",
      ])
      set(b, "AXCells", [last, first, another])
      try expectRPCError(.ambiguousTarget, "two unassigned rows need an index or another predicate") {
        _ = try reader.resolve([["where": [empty]]])
      }
      set(b, "AXCells", [last, first])
    }
    try checkEmptyCells()

    func checkDeepCells() throws {
      func nestedCell(depth: Int, text: String) throws -> AXUIElement {
        var current = node(kAXStaticTextRole, [kAXValueAttribute: text])
        for _ in 0..<depth {
          current = node(kAXGroupRole, [kAXChildrenAttribute: [current]])
        }
        return node(kAXCellRole, [
          kAXColumnIndexRangeAttribute: try column(0), kAXChildrenAttribute: [current],
        ])
      }
      defer {
        set(b, "AXCells", [last, first])
        set(c, "AXCells", nil)
      }
      let deepMatch = try nestedCell(depth: 48, text: "DeepMatch")
      set(c, "AXCells", [deepMatch])
      let deepPage = try reader.read(["start": 2, "count": 1])
      try require(requireValue(requireRows(deepPage).first)["cells"] as? [String] == ["DeepMatch", "", ""])
      let deepHit = try reader.resolve([["where": [["column": 0, "text": "DeepMatch"]]]])
      try require(deepHit.map(\.el) == [c])
      let duplicateDeep = try nestedCell(depth: 48, text: "DeepMatch")
      set(b, "AXCells", [duplicateDeep])
      try expectRPCError(.ambiguousTarget, "matching 48-nested cells must remain ambiguous") {
        _ = try reader.resolve([["where": [["column": 0, "text": "DeepMatch"]]]])
      }
      set(b, "AXCells", [last, first])

      let limitMessage = "Cell text traversal exceeded its safe accessibility limit."
      let tooDeep = try nestedCell(depth: AXWalkDefaults.maximumDepth, text: "TooDeep")
      set(c, "AXCells", [tooDeep])
      do {
        _ = try reader.read(["start": 2, "count": 1])
        throw TestFailure("Expected depth-overflow cell read to throw")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.message == limitMessage)
      }
      do {
        _ = try reader.resolve([["where": [["column": 0, "text": "TooDeep"]]]])
        throw TestFailure("Expected depth-overflow cell resolve to throw")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.message == limitMessage)
      }

      let leaf = node(kAXStaticTextRole, [kAXValueAttribute: "Item"])
      let manyChildren = Array(repeating: leaf, count: AXWalkDefaults.filteredVisitLimit + 1)
      let tooWide = node(kAXCellRole, [
        kAXColumnIndexRangeAttribute: try column(0), kAXChildrenAttribute: manyChildren,
      ])
      set(c, "AXCells", [tooWide])
      do {
        _ = try reader.read(["start": 2, "count": 1])
        throw TestFailure("Expected element-overflow cell read to throw")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.message == limitMessage)
      }
    }
    try checkDeepCells()

    func checkQueries() throws {
      let stage: Object = ["column": "Name", "text": "Stag", "matchMode": "prefix"]
      let pin: Object = ["column": "State", "text": "in", "matchMode": "contains"]
      let match: Object = ["where": [stage, pin]]
      let projected = try reader.read([
        "rowScope": "all", "columns": ["State", 1, "Name", 2], "where": [stage, pin],
      ])
      let hits = try requireRows(projected)
      try require(projected["columns"] as? [String] == ["State", "", "Name", "State"])
      try require(projected["rowCount"] as? Int == 3 && hits.count == 1)
      try require(hits[0]["index"] as? Int == 0 && hits[0]["selected"] as? Bool == false)
      try require(hits[0]["cells"] as? [String] == ["Pin", "", "Staging", "Pin"])
      // Row 0 and row 2 match, but count limits the source range, not the number of hits.
      let middle = try reader.read(["start": 1, "count": 1, "where": [stage]])
      try require((middle["rows"] as? [Object])?.isEmpty == true)

      // Inspect positions, but skip unrelated values and subtrees even on rejected rows.
      let omitted = AXReference(wrappedValue: first)
      fixture.withLock { $0.omittedCell = omitted }
      var failure = AXError.cannotComplete
      set(first, kAXValueAttribute, AXValueCreate(.axError, &failure))
      fixture.withLock { $0.visits.removeAll() }
      let sparsePage = try reader.read(["start": 1, "count": 1, "columns": [2, 1]])
      try require(sparsePage["columns"] as? [String] == ["State", ""])
      try require(requireValue(requireRows(sparsePage).first)["cells"] as? [String] == ["Pin", ""])
      let wrongCase: Object = ["column": 2, "text": "pin"]
      let rejected = try reader.read(["start": 1, "count": 1, "where": [wrongCase]])
      try require((rejected["rows"] as? [Object])?.isEmpty == true && !visits.contains(text))
      let shortCircuit = try reader.read(["start": 1, "count": 1, "where": [wrongCase, stage]])
      try require((shortCircuit["rows"] as? [Object])?.isEmpty == true && !visits.contains(text))
      try expectRPCError(.targetChanged, "a failed first guard skips the unreadable second cell") {
        _ = try reader.resolve([["index": 1, "where": [wrongCase, stage]]])
      }
      fixture.withLock { $0.visits.removeAll() }
      let repeated = try reader.read(["start": 1, "count": 1, "where": [pin, pin], "columns": [2, 2]])
      try require(requireValue(requireRows(repeated).first)["cells"] as? [String] == ["Pin", "Pin"])
      try require(visits.filter { $0 == button }.count == 1, "A guard and projection share one cell read")
      fixture.withLock { $0.ranges.removeAll() }
      let indexed = try reader.resolve([["index": 1, "where": [pin]]])
      try require(indexed.map(\.el) == [b] && !visits.contains(text))
      try require(!ranges.isEmpty && ranges.allSatisfy { $0 == 1..<2 })
      set(first, kAXValueAttribute, nil)
      fixture.withLock { $0.omittedCell = nil }

      fixture.withLock { $0.ranges.removeAll() }
      for key: Any in ["name", 3] {
        try expectRPCError(.targetNotFound, "unknown column \(key)") {
          _ = try reader.read(["columns": [key]])
        }
        try expectRPCError(.targetNotFound, "unknown predicate column \(key)") {
          _ = try reader.read(["where": [["column": key, "text": "Pin"]]])
        }
      }
      try require(ranges.isEmpty, "Resolve columns before fetching AXRows")
      set(blank, kAXTitleAttribute, "Name")
      try expectRPCError(.ambiguousTarget, "duplicate header") { _ = try reader.resolve([match]) }
      set(blank, kAXTitleAttribute, "0")
      let numericHeader = try reader.read(["count": 1, "columns": ["0", 0]])
      try require(requireValue(requireRows(numericHeader).first)["cells"] as? [String] == ["", "Staging"])
      set(blank, kAXTitleAttribute, nil)

      for (key, value) in [(1, "classified"), (0, "row-b"), (0, "Stag"), (0, "staging")] {
        try expectRPCError(.targetNotFound, "exact displayed text only: \(value)") {
          _ = try reader.resolve([["where": [["column": key, "text": value]]]])
        }
      }
      try expectRPCError(.targetChanged, "index guards must not drift to a different matching row") {
        _ = try reader.resolve([["index": 1, "where": [stage, pin]]])
      }
      set(a, kAXEnabledAttribute, false)
      try expectRPCError(.unsupportedAction, "disabled unique match") { _ = try reader.resolve([match]) }
      try expectRPCError(.ambiguousTarget, "disabled matches count towards ambiguity") {
        _ = try reader.resolve([["where": [stage]]])
      }
      set(a, kAXEnabledAttribute, true)
      let guarded = try reader.resolve([["text": "row-b"], match, ["index": 0]])
      try require(guarded.map(\.el) == [b, a, a])
      set(button, kAXTitleAttribute, "Pinned")
      try expectRPCError(.targetChanged, "post-selection contains guard needs the full displayed value") {
        try reader.recheck(guarded, verifyPosition: false)
      }
      set(button, kAXTitleAttribute, "Pin")
      set(state, kAXTitleAttribute, "Action")
      try expectRPCError(.targetChanged, "predicate header changed before write") {
        try reader.recheck(guarded)
      }
      set(state, kAXTitleAttribute, "State")
      fixture.withLock { [ref = AXReference(wrappedValue: live)] state in
        state.onLastRow = { $0.set(ref, kAXValueAttribute, "Staging 2" as CFString) }
      }
      try expectRPCError(.targetChanged, "row recycled mid-scan still matches both predicates") {
        try reader.recheck(reader.resolve([match]))
      }
      fixture.withLock { $0.onLastRow = nil }
      set(live, kAXValueAttribute, "Staging")
    }
    try checkQueries()

    set(table, kAXColumnsAttribute, nil)
    set(table, kAXColumnHeaderUIElementsAttribute, [header])
    set(table, kAXColumnCountAttribute, 5)
    set(last, kAXColumnIndexRangeAttribute, try column(3))
    let knownWidth = try reader.read(["start": 1, "count": 1])
    let dense = try requireValue(requireRows(knownWidth).first)
    try require(knownWidth["columns"] as? [String] == ["Name", "", "", "", ""])
    try require(dense["cells"] as? [String] == [long, "", "", "Pin", ""] && dense["columnIndices"] == nil)
    set(table, kAXColumnCountAttribute, nil)
    let unknownWidth = try reader.read(["start": 1, "count": 1])
    let compact = try requireValue(requireRows(unknownWidth).first)
    try require(compact["cells"] as? [String] == ["Pin", long] && compact["columnIndices"] as? [Int] == [3, 0])
    set(table, kAXColumnCountAttribute, 3)
    set(last, kAXColumnIndexRangeAttribute, try column(2))
    set(b, "AXCells", [last])
    let sparse = try reader.read(["start": 1, "count": 1])
    let sparseRow = try requireValue(requireRows(sparse).first)
    try require(sparse["columns"] as? [String] == ["Name", "", ""])
    try require(sparseRow["cells"] as? [String] == ["", "", "Pin"])
    let merged = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: try column(0, span: 2), kAXValueAttribute: "A",
    ])
    // A merged cell can be exposed once per column it spans.
    set(b, "AXCells", [merged, merged, button])
    set(c, kAXTitleAttribute, nil)
    let withSpacer = try reader.read(["start": 1])
    let tail = try requireRows(withSpacer)
    try require(tail.count == 2)
    try require(tail[0]["cells"] as? [String] == ["A", "", "Pin"])
    try require(tail[1]["cells"] as? [String] == ["", "", ""])
    let spanning = try reader.read([
      "start": 1, "columns": [1, "Name"], "where": [["column": 2, "text": "Pin"]],
    ])
    let afterSpan = try requireRows(spanning)
    try require(afterSpan.count == 1 && afterSpan[0]["index"] as? Int == 1)
    try require(afterSpan[0]["cells"] as? [String] == ["", "A"])
    let byName: Object = ["index": 1, "where": [["column": "Name", "text": "A"]]]
    try reader.recheck(reader.resolve([byName]))
    set(b, "AXCells", [first, merged, button])
    for page: Object in [["start": 1], ["start": 1, "columns": ["Name"]]] {
      try expectRPCError(.targetChanged, "distinct cells claim the same column") { _ = try reader.read(page) }
    }
    try expectRPCError(.targetChanged, "conflicting cells cannot guard selection") {
      _ = try reader.resolve([byName])
    }
    set(b, "AXCells", [live, secret, button, text])
    try expectRPCError(.targetChanged, "extra cells must not silently widen an exposed table") {
      _ = try reader.read(["start": 1, "count": 1])
    }
    set(table, kAXColumnCountAttribute, nil)
    let onlyHeaders = try reader.read(["start": 0, "count": 1])
    try require(onlyHeaders["columns"] as? [String] == ["Name", "", ""])
    try require(requireValue(requireRows(onlyHeaders).first)["cells"] as? [String] == ["Staging", "", "Pin"])
    set(b, "AXCells", [last])
    let sparsePin: Object = ["column": 2, "text": "Pin"]
    let byPosition = try reader.read([
      "start": 1, "count": 1, "columns": [2, "Name", 2], "where": [sparsePin],
    ])
    let hit = try requireRows(byPosition)
    try require(hit.count == 1 && hit[0]["cells"] as? [String] == ["Pin", "", "Pin"])
    try require(hit[0]["columnIndices"] == nil && byPosition["columns"] as? [String] == ["", "Name", ""])
    try expectRPCError(.targetNotFound, "sparse State must not masquerade as Name") {
      _ = try reader.resolve([["where": [["column": "Name", "text": "Pin"]]]])
    }
    let pinGuards = try reader.resolve([["index": 1, "where": [sparsePin]]])
    try reader.recheck(pinGuards)
    set(last, kAXColumnIndexRangeAttribute, try column(0))
    try expectRPCError(.targetChanged, "same text moved to another column") {
      try reader.recheck(pinGuards)
    }
    set(last, kAXColumnIndexRangeAttribute, try column(2))
    set(table, kAXColumnHeaderUIElementsAttribute, nil)
    let noWidth = try requireRows(reader.read(["start": 1, "where": [sparsePin]]))
    try require(noWidth.count == 1 && noWidth[0]["cells"] as? [String] == ["Pin"])
    try require(noWidth[0]["columnIndices"] as? [Int] == [2])
    let invalidPosition = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: try column(Int.max - 1), kAXValueAttribute: "B",
    ])
    set(b, "AXCells", [invalidPosition])
    let noLayout = try reader.read(["start": 1])
    let unknown = try requireRows(noLayout)
    try require(unknown.count == 2)
    try require(unknown[0]["cells"] as? [String] == ["B"])
    try require(unknown[0]["columnIndices"] as? [Int] == [Int.max - 1])
    try require(unknown[1]["cells"] as? [String] == [] && unknown[1]["columnIndices"] == nil)
    // A page's cell strings should be usable verbatim as guards, even when
    // their presentation is composed from more than one AX value.
    let region = node(kAXStaticTextRole, [kAXValueAttribute: "UK"])
    let composite = node(kAXCellRole, [kAXChildrenAttribute: [live, secret, region]])
    let numeric = node(kAXCellRole, [kAXValueAttribute: 42])
    set(b, "AXCells", [composite, numeric])
    set(c, kAXValueAttribute, 7)
    let displayed = try requireRows(reader.read(["start": 1]))
    try require(displayed.count == 2)
    let labels = try requireValue(displayed[0]["cells"] as? [String])
    let standalone = try requireValue(displayed[1]["cells"] as? [String])
    try require(labels == ["Staging UK", "42"] && standalone == ["7"])
    let criteria: [Object] = [["column": 0, "text": labels[0]], ["column": 1, "text": labels[1]]]
    let projected = try reader.read(["columns": [1, Int.max, 0], "where": criteria])
    let matching = try requireRows(projected)
    try require(projected["columns"] == nil && matching.count == 1)
    try require(matching[0]["cells"] as? [String] == ["42", "", "Staging UK"])
    let byCell = try reader.resolve([["where": criteria], ["where": [["column": 0, "text": "7"]]]])
    try require(byCell.map(\.el) == [b, c])
    try expectRPCError(.targetNotFound, "individual descendants are not displayed cell values") {
      _ = try reader.resolve([["where": [["column": 0, "text": "UK"]]]])
    }
    fixture.withLock { $0.visits.removeAll() }
    let guards = try reader.resolve([
      ["index": 1, "text": labels[0]], ["index": 1, "text": labels[1]],
      ["index": 2, "text": standalone[0]],
    ])
    let pass = [b, composite, live, secret, region, numeric, c]
    try require(guards.map(\.el) == [b, b, c] && visits == pass)
    try reader.recheck(guards)
    try require(visits == pass + pass)
    let individual = try reader.resolve([["text": "UK"], ["text": labels[0]], ["text": labels[1]]])
    try require(individual.map(\.el) == [b, b, b])
    for invalid in ["Staging UK 42", "Staging classified UK"] {
      try expectRPCError(.targetChanged, "do not join separate cells or expose secure values") {
        _ = try reader.resolve([["index": 1, "text": invalid]])
      }
    }
    set(region, kAXValueAttribute, "CA")
    try expectRPCError(.targetChanged, "composite label changed before write") {
      try reader.recheck(guards)
    }
    set(region, kAXValueAttribute, "UK")
    set(numeric, kAXValueAttribute, 43)
    try expectRPCError(.targetChanged, "numeric display changed before write") {
      try reader.recheck(guards)
    }
    set(c, kAXValueAttribute, nil)
    set(b, "AXCells", [last, first])
    set(c, kAXTitleAttribute, "Staging UK")
    let full = try reader.read([:])
    let all = try requireRows(full)
    try require(full["columns"] == nil && all.count == 3)
    try require(all[0]["cells"] as? [String] == ["Staging", "", "Pin"])
    try require(all[1]["cells"] as? [String] == ["Pin", long])
    try require(all[1]["columnIndices"] as? [Int] == [2, 0] && all[0]["columnIndices"] == nil)
    try require(all[0]["selected"] as? Bool == false && all[2]["selected"] == nil)
    try require(all[2]["cells"] as? [String] == ["Staging UK"])
    fixture.withLock { $0.ranges.removeAll() }
    fixture.withLock { $0.selecting = true }
    let found = try reader.resolve([
      ["text": "UK", "matchMode": "contains"], ["text": "Staging"], ["text": "row-b"],
      ["text": "日本語", "matchMode": "prefix"],
    ])
    try require(found.map(\.el) == [c, a, b, b])
    try reader.recheck(found)
    try require(ranges == [0..<3, 2..<3, 0..<1, 1..<2])
    fixture.withLock { $0.exposed.swapAt(0, 1) }
    try expectRPCError(.targetChanged, "prior toggle moved a pending named row") {
      try reader.recheck([found[1]])
    }
    try reader.recheck(found, verifyPosition: false)
    set(c, kAXTitleAttribute, "Production UK")
    try expectRPCError(.targetChanged, "post-selection verification still requires the original label") {
      try reader.recheck(found, verifyPosition: false)
    }
    fixture.withLock { $0.exposed.swapAt(0, 1) }
    // The table may sort or reuse the same AX element while we scan later rows.
    set(c, kAXTitleAttribute, "QA")
    fixture.withLock { [ref = AXReference(wrappedValue: live)] state in
      state.onLastRow = { $0.set(ref, kAXValueAttribute, "Staging 2" as CFString) }
    }
    try expectRPCError(.targetChanged, "reused row still matches prefix") {
      let matches = try reader.resolve([["text": "Stag", "matchMode": "prefix"], ["text": "row-b"]])
      try reader.recheck(matches)
    }
    set(live, kAXValueAttribute, "Staging")
    fixture.withLock { [ref = AXReference(wrappedValue: a)] state in
      state.onLastRow = { $0.set(ref, kAXEnabledAttribute, kCFBooleanFalse) }
    }
    try expectRPCError(.targetChanged, "row disabled during scan") {
      try reader.recheck(reader.resolve([["text": "Staging"]]))
    }
    set(a, kAXEnabledAttribute, true)
    fixture.withLock { $0.onLastRow = { $0.exposed.swapAt(0, 1) } }
    try expectRPCError(.targetChanged, "row moved during scan") {
      try reader.recheck(reader.resolve([["text": "Staging"]]))
    }
    fixture.withLock { $0.exposed = exposed }
    fixture.withLock { $0.onLastRow = nil }
    set(c, kAXTitleAttribute, "Staging UK")
    for text in ["staging", "classified", "Staging Pin"] {
      try expectRPCError(.targetNotFound, "must match one nonsecure string: \(text)") {
        _ = try reader.resolve([["text": text]])
      }
    }
    try expectRPCError(.ambiguousTarget, "same button in two rows") {
      _ = try reader.resolve([["text": "Staging"], ["text": "Pin"]])
    }
    set(c, kAXEnabledAttribute, false)
    try expectRPCError(.unsupportedAction, "disabled named row") {
      _ = try reader.resolve([["text": "Staging UK"]])
    }
    try expectRPCError(.ambiguousTarget, "disabled duplicates still count") {
      _ = try reader.resolve([["text": "Staging", "matchMode": "prefix"]])
    }
    var failed = AXError.cannotComplete
    set(c, kAXChildrenAttribute, AXValueCreate(.axError, &failed))
    try expectRPCError(.actionFailed, "failed read could hide a duplicate") {
      _ = try reader.resolve([["text": "Staging"]])
    }
    fixture.withLock { $0.selecting = false }
    set(c, kAXTitleAttribute, nil)
    try expectRPCError(.actionFailed, "an inaccessible row is not a spacer") {
      _ = try reader.read(["start": 2])
    }
    let predicate: Object = ["column": 0, "text": "Staging"]
    try expectRPCError(.actionFailed, "do not return a partial filtered page after a later AX failure") {
      _ = try reader.read(["where": [predicate], "columns": [0]])
    }
    try expectRPCError(.actionFailed, "a failed predicate read cannot prove uniqueness") {
      _ = try reader.resolve([["where": [predicate]]])
    }
    for invalid: Object in [["start": -1], ["count": 0], ["count": 1.5], ["start": true]] {
      try expectInvalidArg({ _ = try reader.read(invalid) }, "invalid row slice")
    }
    for invalid: Object in [[:], ["text": ""], ["text": "x", "role": "AXButton"]] {
      try expectInvalidArg({ _ = try reader.resolve([invalid]) }, "invalid named row")
    }
    reader.slice = { [row = AXReference(wrappedValue: a)] _, _ in [row.wrappedValue] }
    try expectRPCError(.targetChanged, "short row slice") { _ = try reader.read([:]) }
    reader.deadline = .now()
    try expectRPCError(.actionFailed, "row read expired") { _ = try reader.read([:]) }
    try await Task {
      let cancelled = AXTableRows(table: table, count: { _ in
        withUnsafeCurrentTask { $0?.cancel() }
        return 3
      }, slice: { _, _ in throw TestFailure("Read AXRows after cancellation") })
      do {
        _ = try cancelled.read([:])
        throw TestFailure("Ignored row read cancellation")
      } catch is CancellationError {}
    }.value
    try checkIndexedRows()
    print("Passed offline native row slices and named selection")
  }

  nonisolated private static func checkIndexedRows() throws {
    let first = AXUIElementCreateApplication(1101)
    let last = AXUIElementCreateApplication(1102)
    let label = AXUIElementCreateApplication(1103)
    struct IndexState: Sendable {
      let first, last, label: AXReference
      var ranges = [Range<Int>]()
      var visited = [AXReference]()
      var lastLabel = "Staging West"
      var lastEnabled = true
      var relocated = false
    }
    let fixture = OSAllocatedUnfairLock(initialState: IndexState(
      first: AXReference(wrappedValue: first), last: AXReference(wrappedValue: last),
      label: AXReference(wrappedValue: label)))
    var ranges: [Range<Int>] { fixture.withLock { $0.ranges } }
    var reader = AXTableRows(
      table: AXUIElementCreateSystemWide(), count: { _ in 10_000 },
      slice: { _, range in
        guard range == 0..<1 || range == 9_999..<10_000 else {
          TestFailure.record(TestFailure("Fetched unrelated AXRows"))
          return []
        }
        let row = fixture.withLock { state in
          state.ranges.append(range)
          return range.lowerBound == 0 || state.relocated ? state.first : state.last
        }
        return [row.wrappedValue]
      }, batch: { el, keys in
        let ref = AXReference(wrappedValue: el)
        let state = fixture.withLock {
          $0.visited.append(ref)
          return $0
        }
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
    try require(ranges.count == 4 && ranges.filter { $0.lowerBound == 0 }.count == 2)
    let visited = fixture.withLock { $0.visited }.map(\.wrappedValue)
    try require(visited.count == 6 && visited.filter { $0 == label }.count == 2)
    fixture.withLock { $0.lastLabel = "Staging East" }
    try expectRPCError(.targetChanged, "full label changed under same prefix at same index") {
      try reader.recheck(indexed)
    }
    fixture.withLock { $0.relocated = true }
    try expectRPCError(.targetChanged, "index-only row identity changed") {
      try reader.recheck([indexed[0]])
    }
    fixture.withLock { $0.relocated = false }
    fixture.withLock { $0.lastEnabled = false }
    try expectRPCError(.unsupportedAction, "disabled positional row") {
      _ = try reader.resolve([["index": 9_999]])
    }
    fixture.withLock { $0.ranges.removeAll() }
    try expectRPCError(.targetNotFound, "position past end") {
      _ = try reader.resolve([["index": 10_000]])
    }
    try require(ranges.isEmpty)
    for bad: Object in [
      ["index": -1], ["index": 0.5], ["index": true], ["index": "0"],
      ["index": 0, "text": ""], ["index": 0, "matchMode": "exact"],
    ] {
      try expectInvalidArg({ _ = try reader.resolve([bad]) }, "invalid positional selector")
    }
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
    try expectRPCError(.targetChanged, "wrong slot must not find the label elsewhere") {
      _ = try reader.resolve([["index": 0, "text": "B"]])
    }
    try require(ranges == [0..<1])
    fixture.withLock { $0.ranges.removeAll() }
    let mixed = try reader.resolve([
      ["index": 1, "text": "Deploy"], ["text": "A"], ["index": 0], ["text": "B"],
    ])
    try require(mixed.map(\.el) == [last, first, first, last])
    try reader.recheck(mixed)
    try require(ranges == [0..<2, 1..<2, 0..<1])
  }

  private static func checkWindowVisibility() throws {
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
    func check(
      _ cg: CGEntry?, _ expected: String, reason: String?, minimized: Bool = false,
      onDisplay: Bool = true
    ) throws {
      let window = NativeWindow(
        app: app, birth: "fixture", el: AXUIElementCreateApplication(pid), id: cg?.id, cg: cg,
        role: kAXWindowRole, title: "Fixture", document: nil, frame: cg?.frame,
        minimized: minimized, focused: false, main: false, parentWindowId: nil, parentEl: nil,
        isOnDisplay: onDisplay)
      try require(window.visibility.rawValue == expected)
      let json = window.json
      try require(json["visibility"] as? String == expected)
      try require(json["axAccessible"] as? Bool == true)
      try require(json["isLikelyCapturable"] as? Bool == (reason == nil))
      try require(json["captureBlockReason"] as? String == reason)
    }
    let visible = entry(1, onScreen: true)
    try check(visible, "on_screen", reason: nil)
    try check(visible, "minimized", reason: "minimized", minimized: true)
    try check(visible, "off_display", reason: "off_display", onDisplay: false)
    try check(entry(2), "off_space", reason: "off_space")
    try check(entry(3, alpha: 0), "invisible", reason: "invisible")
    try check(nil, "unknown", reason: "no_cg_window")
    try check(entry(4, onScreen: true, sharing: 0), "on_screen", reason: "sharing_none")
    let hidden = classifyWindowVisibility(
      minimized: false, isAppHidden: true, cg: visible, frame: frame, isOnDisplay: true)
    try require(hidden.rawValue == "app_hidden")
    try require(
      windowCaptureBlockReason(visibility: hidden, cg: visible, frame: frame, isOnDisplay: true)
        == "app_hidden")

    // An AX inventory may be incomplete without throwing an error.
    let untitled = entry(12, onScreen: true, store: 0, name: nil)
    let discovery = Discovery(
      inventory: [
        visible, entry(2, name: " Fixture\n"), entry(3, alpha: 0), entry(4, layer: 1), entry(5, store: 0),
        entry(6, bounds: .zero), entry(7, owner: Int32.max), entry(8),
        entry(9, name: nil), entry(10, name: ""), entry(11, name: " \t\n"),
        untitled, entry(13, onScreen: true, layer: 1), entry(14, onScreen: true, alpha: 0),
        entry(15, onScreen: true, bounds: .zero), entry(16, owner: Int32.max, onScreen: true),
        entry(17, onScreen: true),
      ], displays: [ActiveDisplay(id: 42, bounds: frame)])
    // A single-window miss must retain the matching off-screen entry, not just its owner.
    let pin = discovery.pinnedWindow(2) { _ in nil }
    try require(pin?.id == 2 && pin?.pid == pid && pin?.zOrder == 2 && pin?.onScreen == false)
    try require(discovery.pinnedWindow(99) { _ in nil } == nil)
    let partial = discovery.cgOnlyWindows(
      apps: [app], existingWindowIds: [8, 17], includeOffSpace: false)
    try require(partial.map { $0["windowId"] as? CGWindowID } == [1, 12])
    try require(partial[0]["axAccessible"] as? Bool == false)
    try require(partial[0]["visibility"] as? String == "on_screen")
    let records = discovery.cgOnlyWindows(
      apps: [app], existingWindowIds: [8], includeOffSpace: true)
    try require(records.map { $0["windowId"] as? CGWindowID } == [1, 2, 12, 17])
    let offSpace = records[1]
    try require(offSpace["title"] as? String == "Fixture")
    try require(offSpace["displayId"] as? CGDirectDisplayID == 42)
    try require(offSpace["visibility"] as? String == "off_space")
    try require(offSpace["isLikelyOffSpace"] as? Bool == true)
    try require(offSpace["axAccessible"] as? Bool == false)
    try require(offSpace["isLikelyCapturable"] as? Bool == false)
    try require(offSpace["captureBlockReason"] as? String == "off_space")

    // WindowServer can omit the title of a visible window.
    let record = partial[1]
    try require(record["title"] is NSNull && record["axAccessible"] as? Bool == false)
    try require(record["visibility"] as? String == "on_screen")
    try require(record["displayId"] as? CGDirectDisplayID == 42)
    try require(record["isLikelyCapturable"] as? Bool == true)
    let single = untitled.windowJSON(
      app: app, birth: try? processBirthToken(pid: pid), displays: discovery.displays)
    try require(NSDictionary(dictionary: record).isEqual(to: single))
    let empty = discovery.cgOnlyWindows(apps: [app], existingWindowIds: [], includeOffSpace: false)
    try require(empty.map { $0["windowId"] as? CGWindowID } == [1, 12, 17])
  }

  private static func checkNestedSurfaces() throws {
    let nodes = (0...640).map { AXUIElementCreateApplication(pid_t(20_000 + $0)) }
    let root = nodes[0], popup = nodes[639]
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

  private static func checkListQuery() throws {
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
    let apps = [app, other], windows = [web, doc, cg]
    let diagnostics: Object = [
      "permissions": ["accessibility": true], "unavailable": [["pid": 12]], "displays": [["id": 6]],
    ]
    func check(_ params: Object, _ expectedApps: [Object], _ expectedWindows: [Object]) throws {
      var result = diagnostics, expected = diagnostics
      result["apps"] = apps
      result["windows"] = windows
      expected["apps"] = expectedApps
      expected["windows"] = expectedWindows
      try ListQuery(params)?.apply(to: &result)
      try require(NSDictionary(dictionary: result).isEqual(to: expected))
    }
    try check([:], apps, windows)
    try check(["query": "VIGat"], [app], [web])
    try check(["query": "com.example.web", "matchMode": "exact"], [app], [web])
    try check(["query": "HOME", "matchMode": "prefix"], [], [web, cg])
    try check(["query": "home", "matchMode": "exact"], [], [web])
    try check(["query": "plan.txt"], [], [doc])
    try check(["query": "release", "matchMode": "prefix"], [], [browserWindow([second])])
    try check(["query": "docs.test"], [], [browserWindow([second])])
    try check(["query": "https://news.test", "matchMode": "exact"], [], [browserWindow([first])])
    try check(["query": "notes", "matchMode": "prefix"], [], [])
    try check(["query": "normal"], [], [])

    // A partial AX scan may lack tab URLs and indices. Don't invent either or claim completeness.
    let selected: Object = ["title": "Start", "selected": true, "url": NSNull()]
    func fallback(_ tabs: [Object]) -> Object {
      ["windows": [["browser": [
        "source": "ax", "automationPermission": "denied", "truncated": true,
        "url": "https://start.test", "tabs": tabs,
      ] as Object] as Object]]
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

  private static func checkInactiveWindowHandles() throws {
    let pid = getpid(), app = NativeApp(pid: pid)
    let birth = try processBirthToken(pid: pid)
    let a = AXUIElementCreateApplication(pid), b = AXUIElementCreateSystemWide()
    let frame = CGRect(x: 0, y: 0, width: 300, height: 180)
    func entry(_ id: CGWindowID, owner: pid_t = getpid()) -> CGEntry {
      CGEntry(id: id, pid: owner, frame: frame, layer: 0, zOrder: nil, onScreen: id == 2, name: nil)
    }
    func window(_ el: AXUIElement, _ cg: CGEntry, _ title: String, role: String = kAXWindowRole)
      -> NativeWindow
    {
      NativeWindow(
        app: app, birth: birth, el: el, id: cg.id, cg: cg, role: role, title: title, document: nil,
        frame: frame, minimized: false, focused: cg.onScreen, main: cg.onScreen,
        parentWindowId: nil, parentEl: nil, isOnDisplay: true)
    }
    let original = window(a, entry(1), "Original"), visible = window(b, entry(2), "Visible")
    var handles = WindowHandles(pid: pid, birth: birth)
    try require(!handles.remember(window(a, entry(3), "Dialog", role: kAXSheetRole)))
    try require(!handles.remember(window(a, entry(3, owner: pid + 1), "Foreign")))
    try require(handles.remember(original) && !handles.remember(original))
    try require(handles.remember(visible))
    let unavailable = RPCError(.actionFailed, "Window unavailable", axError: .cannotComplete)
    let listed = try handles.missing(from: [], entries: [entry(1), entry(2)], birth: birth, lookup: .listing) { el in
      if el == a { throw unavailable }
      return (pid, 2, kAXWindowRole)
    }
    try require(listed.count == 1 && listed[0].0 == b)
    let parentLookup = WindowHandles.Lookup.target(id: 1, hasTitle: false, includeChildren: true)
    try require(parentLookup == .parent(1))
    try require(WindowHandles.Lookup.target(id: 1, hasTitle: true, includeChildren: true) == parentLookup)
    try require(WindowHandles.Lookup.target(id: nil, hasTitle: false, includeChildren: true) == nil)
    let parents = try handles.missing(from: [], entries: [entry(1), entry(2)], birth: birth, lookup: parentLookup) { el in
      try require(el == a, "A sibling must not participate in a pinned child inventory")
      return (pid, 1, kAXWindowRole)
    }
    try require(parents.count == 1 && parents[0].1.id == 1)
    do {
      _ = try handles.missing(from: [visible], entries: [entry(1)], birth: birth, lookup: .title) { _ in
        throw unavailable
      }
      throw TestFailure("Unreadable is neither absent nor proof of a unique match")
    } catch let error as RPCError { try require(error.isTransientAXReadFailure) }
    do {
      _ = try handles.missing(from: [visible], entries: [entry(1)], birth: birth, lookup: .listing) { _ in
        throw CancellationError()
      }
      throw TestFailure("Off-Space inventory swallowed cancellation")
    } catch is CancellationError {}
    func absent(_ entries: [CGEntry], process: String, current: [NativeWindow] = [visible]) throws -> Bool {
      let missing = try handles.missing(from: current, entries: entries, birth: process) { _ in
        let failure = TestFailure("Must not query a live, absent, or recycled window")
        TestFailure.record(failure)
        throw failure
      }
      try TestFailure.checkCallbacks()
      return missing.isEmpty
    }
    try require(absent([entry(1), entry(2)], process: birth, current: [original, visible]))
    try require(absent([entry(2), entry(3)], process: birth))
    try require(absent([entry(1, owner: pid + 1)], process: birth))
    try require(absent([entry(1)], process: "new process"))
    for invalid in [(pid + 1, CGWindowID(1), kAXWindowRole), (pid, 3, kAXWindowRole), (pid, 1, kAXSheetRole)] {
      try require(handles.missing(from: [visible], entries: [entry(1)], birth: birth) { _ in invalid }.isEmpty)
    }

    let recovered = try handles.missing(from: [visible], entries: [entry(1), entry(2)], birth: birth) { el in
      try require(el == a)
      return (pid, 1, kAXWindowRole)
    }.map { window($0, $1, "Renamed") }
    try require(recovered.count == 1 && sameWindow(recovered[0], original))
    try require(recovered[0].visibility == .offSpace && recovered[0].json["axAccessible"] as? Bool == true)
    let discovery = Discovery(inventory: [], displays: [])
    func select(_ target: Object, sibling: NativeWindow) throws -> NativeWindow {
      try discovery.resolveWindow(target, inventory: .init(
        targets: [app], windows: [.success([sibling] + recovered)], pinned: nil))
    }
    let named: Object = ["pid": pid, "windowTitle": "Renamed"]
    let byTitle = try select(named, sibling: visible)
    let byID = try select(["windowId": 1], sibling: visible)
    try require(sameWindow(byTitle, original) && sameWindow(byID, original))
    do {
      _ = try select(named, sibling: window(b, entry(2), "Renamed"))
      throw TestFailure("A matching inactive tab must count toward ambiguity")
    } catch let error as RPCError { try require(error.code == .ambiguousTarget) }
    handles.forget(a)
    try require(absent([entry(1), entry(2)], process: birth))
    try require(handles.elements.count == 1 && handles.elements[2] == b)
    try require(handles.remember(window(b, entry(1), "Moved")))
    handles.forget(a)  // A late close for A must not drop B at A's old ID.
    try require(handles.elements.count == 1 && handles.elements[1] == b)

    // A creation event can be the only opportunity to see a window before the
    // next tab opens. It still needs a live WindowServer owner on lookup.
    handles.forget(b)
    try require(!handles.remember(a, id: 3, birth: "prior process"))
    try require(handles.remember(a, id: 3, birth: birth))
    try require(!handles.remember(a, id: 3, birth: birth))
    try require(absent([entry(3, owner: pid + 1)], process: birth))
    let created = handles.missing(from: [visible], entries: [entry(3)], birth: birth) { _ in
      (pid, 3, kAXWindowRole)
    }
    try require(created.count == 1 && created[0].0 == a && created[0].1.id == 3)
    handles.forget(a)
    try require(absent([entry(3)], process: birth))
  }

  private static func checkFocusTrace() throws {
    let first = AXUIElementCreateApplication(1001), second = AXUIElementCreateApplication(1002)
    let field = FocusTarget(pid: 1, app: "Editor", windowId: 7, role: kAXTextFieldRole)
    let sheet = FocusTarget(pid: 2, app: "Browser", windowId: 8, role: kAXSheetRole)
    let empty = FocusTarget()
    func focus(_ element: AXUIElement?) -> FocusState {
      FocusState(pid: 1, app: "Editor", window: 7, recipient: element, target: nil, targetWindow: nil)
    }
    let at = Date(timeIntervalSince1970: 1.125)
    var log = FocusLog()
    let initial = try requireValue(log.sample(focus(first), keyboard: field, pointer: empty, at: at))
    try require(initial["event"] as? String == "initial" && initial["source"] as? String == "focus")
    try require(initial["at"] as? String == "1970-01-01T00:00:01.125Z")
    try require((initial["keyboard"] as? Object)?["recipient"] as? Int == 1)
    try require((initial["pointer"] as? Object)?.values.allSatisfy { $0 is NSNull } == true)
    try require(log.sample(focus(AXUIElementCreateApplication(1001)), keyboard: field, pointer: empty) == nil)

    // A queued activation and sheet can belong to another app than the later sample.
    let activated = FocusNotice(activated: FocusTarget(pid: 2, app: "Browser"), at: at)
      .row { _ in expect(false, "Activation should not query AX"); return empty }
    try require(activated["event"] as? String == "activated")
    let notice = try requireValue(FocusNotice(kAXSheetCreatedNotification, element: second, at: at))
    let changed = notice.row { el in
      expect(CFEqual(el, second))
      return sheet
    }
    for row in [activated, changed] {
      try require(Set(row.keys) == ["source", "at", "event", "changed"])
      try require(row["at"] as? String == initial["at"] as? String)
      try require((row["changed"] as? Object)?["pid"] as? pid_t == 2)
    }
    try require((changed["changed"] as? Object)?["role"] as? String == kAXSheetRole)
    try require(FocusNotice(kAXWindowCreatedNotification, element: second) != nil)
    try require(FocusNotice("AXCustomNotification", element: second) == nil)
    try require(FocusTarget(role: "AXCustomRole").json["role"] is NSNull)

    // A stalled reader must retain only the newest subjects, even across multiple wraps.
    var pending = FocusNotice.Buffer()
    let capacity = FocusNotice.Buffer.capacity
    let elements = (0..<(2 * capacity + 3)).map { AXUIElementCreateApplication(pid_t(2000 + $0)) }
    for (i, element) in elements.enumerated() {
      let event = i.isMultiple(of: 2)
        ? kAXFocusedWindowChangedNotification : kAXFocusedUIElementChangedNotification
      pending.append(try requireValue(FocusNotice(event, element: element, at: at.addingTimeInterval(Double(i)))))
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
    try require(Set(loss.keys) == ["source", "event", "at", "count"])
    try require(loss["source"] as? String == "focus" && loss["event"] as? String == "dropped")
    try require(loss["count"] as? Int == elements.count - capacity)
    try require(loss["at"] as? String == initial["at"] as? String)
    try require(JSONSerialization.isValidJSONObject(burst) && pending.drain().isEmpty)
    pending.append(notice)
    let recovered = pending.drain().map { $0.row { _ in sheet } }
    try require(recovered.count == 1 && recovered[0]["event"] as? String == kAXSheetCreatedNotification)

    let hovered = try requireValue(log.sample(focus(first), keyboard: field, pointer: sheet))
    try require((hovered["keyboard"] as? Object)?["recipient"] as? Int == 1)
    let moved = try requireValue(log.sample(focus(second), keyboard: field, pointer: sheet))
    try require(moved["event"] as? String == "sample" && moved["changed"] == nil)
    try require((moved["keyboard"] as? Object)?["recipient"] as? Int == 2)
    try require(log.sample(focus(second), keyboard: field, pointer: sheet) == nil)
    let missing = try requireValue(log.sample(focus(nil), keyboard: empty, pointer: empty))
    try require((missing["keyboard"] as? Object)?.values.allSatisfy { $0 is NSNull } == true)
    try require(JSONSerialization.isValidJSONObject([initial, activated, changed, hovered, moved, missing]))
  }

  private static func checkFocusSampling() throws {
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
    try require(reads == [pid])
    try require(same["frontmostWindowId"] as? CGWindowID == 1)
    try require(same["targetFocusedWindowId"] as? CGWindowID == 1)
    let other = focusState(pid + 1, frontmost: front, lookup: sample).json
    try require(reads == [pid, pid, pid + 1])
    try require(other["frontmostWindowId"] as? CGWindowID == 2)
    try require(other["targetFocusedWindowId"] as? CGWindowID == 3)
    try require(JSONSerialization.isValidJSONObject(other) && other.count == 4)

    func state(
      _ recipient: AXUIElement?, window: CGWindowID? = 7, background: CGWindowID? = nil
    ) -> FocusState {
      focusState(background == nil ? pid : pid + 1, frontmost: front) { _, frontmost in
        frontmost ? (window, recipient) : (background, nil)
      }
    }
    let a = state(field), b = state(otherField)
    let unchanged = FocusChange(), user = FocusChange(any: true, user: true)
    let local = FocusChange(any: true, user: false)
    try require(a.change(to: state(AXUIElementCreateApplication(pid))) == unchanged)
    try require(a.change(to: state(nil)) == FocusChange(any: false, user: nil))
    try require(a.change(to: b) == user)
    try require(a.change(to: state(field, window: 8)) == user)
    let noWindow = state(field, window: nil)
    let noApp = focusState(nil, frontmost: nil)
    let missing = FocusChange(any: true, user: nil)
    for sample in [noWindow, noApp] {
      var recovery = BatchFocus()
      try require(recovery.record(a, sample) == missing)
      try require(recovery.record(sample, a) == missing && recovery.change == missing)
      try require(sample.change(to: sample) == FocusChange(any: false, user: nil))
    }
    try require(noWindow.change(to: noApp) == missing)
    try require(noWindow.change(to: state(otherField, window: nil)) == user)
    let otherApp = FocusState(
      pid: pid + 1, app: nil, window: nil, recipient: nil, target: nil, targetWindow: nil)
    try require(noWindow.change(to: otherApp) == user)
    let background = state(field, background: 12)
    try require(background.change(to: state(otherField, background: 12)) == user)
    try require(background.change(to: state(field, background: 13)) == local)
    // A background document closes; the frontmost app keeps the same keyboard recipient.
    let closed = focusState(pid + 1, frontmost: front) { _, frontmost in
      frontmost ? (7, field) : (nil, nil)
    }
    var documents = BatchFocus()
    try require(documents.record(background, closed) == local && documents.change == local)
    try require(documents.record(closed, background) == local && documents.change == local)
    let incomplete = state(nil, background: 13)
    try require(documents.record(background, incomplete) == FocusChange(any: true, user: nil))
    try require(documents.change == FocusChange(any: true, user: nil))
    // Activation can arrive after the last step, during settling or observation.
    var delayed = BatchFocus()
    let immediate = delayed.record(background, background)
    let activated = FocusState(
      pid: pid + 1, app: nil, window: 12, recipient: otherField, target: pid + 1, targetWindow: 12)
    _ = delayed.record(nil, activated)
    try require(immediate == unchanged && delayed.change == user)
    try require(delayed.first?.pid == pid && delayed.last?.pid == pid + 1)
    var batch = BatchFocus()
    try require(batch.record(a, b) == user)
    try require(batch.record(b, a) == user)
    try require(batch.record(a, a) == unchanged)
    _ = batch.record(nil, a)
    try require(batch.change == user && batch.first?.window == 7 && batch.last?.window == 7)
    var mixed = BatchFocus()
    try require(mixed.record(a, a) == unchanged)
    try require(mixed.record(background, background) == unchanged && mixed.change == unchanged)
    try require(mixed.record(b, b) == unchanged && mixed.change == user)
    var gap = BatchFocus()
    try require(gap.record(a, state(nil))?.user == nil)
    try require(gap.record(state(nil), b)?.user == nil && gap.change == user)
    var refused = BatchFocus()
    try require(refused.record(nil, a) == nil && refused.change == nil)
  }

  private static func checkPermissionPrompts() async throws {
    let diagnostic = try PermissionRequests(["promptOnFirstUse": true], onUse: nil)
    try require(diagnostic.accessibility == .check && diagnostic.screenCapture == .check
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
    try require(explicit.screenCapture == .explicit && explicit.accessibility == .check
      && explicit.automation == .check)
    let bundle = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: bundle) }
    var count = 0
    func access(_ prompt: PermissionPrompt, trusted: Bool = false) -> Bool {
      prompt.accessibility(trusted: { trusted }, bundle: bundle) {
        count += 1
        return false  // AX prompts asynchronously; approval must be checked again.
      }
    }
    try require(!access(.check) && access(.firstUse, trusted: true) && count == 0)
    try require(!access(.firstUse) && !access(.firstUse) && count == 1)
    try require(!access(.explicit) && !access(.firstUse) && count == 2)
    try require(access(.firstUse, trusted: true) && count == 2)
    try FileManager.default.removeItem(at: bundle)
    try FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: false)
    try require(!access(.firstUse) && !access(.firstUse) && count == 3)
    var screenPrompts = 0
    try require(!PermissionPrompt.check.screenCapture(granted: { false }) { screenPrompts += 1; return false })
    try require(PermissionPrompt.firstUse.screenCapture(granted: { true }) { screenPrompts += 1; return true })
    try require(screenPrompts == 0, "Check-only or already-granted access must not prompt")
    try require(PermissionPrompt.firstUse.screenCapture(granted: { false }) { true })

    for initial: AutomationPermission in [.granted, .denied, .unavailable, .notDetermined] {
      for interactive in [false, true] {
        let (checks, log) = AsyncStream<Bool>.makeStream()
        let answer = try await browserPermission(promptOnFirstUse: interactive, requestDeadline: nil) {
          _, prompt in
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

  private static func checkApplicationURLs() throws {
    // Exercise the fallback directly, even when one of these apps is already running.
    for (name, id) in [
      ("Calculator", "com.apple.calculator"), ("Archive Utility", "com.apple.archiveutility"),
      ("System Preferences", "com.apple.systempreferences"), ("Siri", "com.apple.Siri"),
    ] {
      guard let expected = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else {
        throw TestFailure("Missing system application: \(id)")
      }
      try require(installedApplicationURL(name) == expected, name)
      try require(installedApplicationURL(id) == expected, id)
      let path = try applicationURL(expected.path)
      try require(path == expected)
      let parent = expected.deletingLastPathComponent()
      let relative = try applicationURL("./" + expected.lastPathComponent, cwd: parent.path)
      let sibling = try applicationURL("../" + expected.lastPathComponent, cwd: expected.path)
      try require(relative == expected && sibling == expected)
    }
    try require(installedApplicationURL("calculator.app") == installedApplicationURL("Calculator"))
    try require(installedApplicationURL("Calculat*r") == nil)
  }

  private static func checkLaunchBundles() throws {
    let a = URL(fileURLWithPath: "/Applications/Fixture.app")
    let b = URL(fileURLWithPath: "/Other/Fixture.app")
    let selected = try launchBundleURL([a, a], newInstance: true)
    try require(selected == a)
    try expectRPCError(.ambiguousTarget, "A running process is still ambiguous") {
      _ = try launchBundleURL([a, a], newInstance: false)
    }
    for choices: [URL?] in [[a, b], [a, nil], [nil, nil]] {
      try expectRPCError(.ambiguousTarget, "New instances still need a unique application bundle") {
        _ = try launchBundleURL(choices, newInstance: true)
      }
    }
  }

  private static func checkAppFiltersAndLaunches() throws {
    // Two disposable command-line processes provide a real shared name and distinct birth tokens.
    let processes = [ManagedTestProcess(), ManagedTestProcess()]
    defer {
      for process in processes {
        process.terminateAndWait()
      }
    }
    for process in processes {
      try process.run(executablePath: "/bin/sleep", arguments: ["30"])
    }
    let pids = processes.map(\.process.processIdentifier)
    let discovery = Discovery(inventory: [], applications: pids.map(NativeApp.init(pid:)) + [NativeApp(pid: getpid())])
    let listed = try discovery.listApps(["app": "SLEEP"])
    try require(listed.map(\.processIdentifier) == pids)
    let none = try discovery.listApps(["app": "Not Running"])
    try require(none.isEmpty)
    try expectRPCError(.ambiguousTarget, "Single-process actions still require a PID") {
      _ = try discovery.resolveApp(["app": "sleep"])
    }
    let pinned = try discovery.resolveApp(["app": "sleep", "pid": pids[1]])
    try require(pinned.processIdentifier == pids[1])

    let args = ["--title", "two words", ""]
    let config = try launchConfiguration(["app": "build/Test.app", "args": args, "allowFocus": false])
    try require(!config.activates && !config.promptsUserIfNeeded && !config.allowsRunningApplicationSubstitution)
    try require(config.arguments == args)
    try expectInvalidArg({ _ = try launchConfiguration(["app": "Test", "args": "bad"]) }, "Invalid launch args")
    let launches = pids.map { pid in
      BatchLaunch(pid: pid, selector: "./Test.app", result: [
        "app": "Test", "bundleId": "org.example.test", "bundlePath": "/tmp/Test.app",
      ])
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
    try expectRPCError(.targetChanged, "Never rebind a dead launch to another running copy") {
      var target: Object = ["app": "Test"]
      try BatchLaunch.bind(&target, from: launches)
    }
  }

  private static func checkBackgroundDrags() async throws {
    let source = NativeWindow(
      app: NativeApp(pid: getppid()), birth: try processBirthToken(pid: getppid()),
      el: AXUIElementCreateApplication(getppid()),
      id: 7, cg: nil, role: kAXWindowRole, title: nil, document: nil,
      frame: CGRect(x: 300, y: 500, width: 100, height: 200),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let params: Object = [
      "fromX": 20, "fromY": 30, "toX": 220, "toY": -10,
      "allowFocus": false, "durationMs": 0, "steps": 2,
    ]
    for delivery in [nil, "background"] {
      var action = params
      action["delivery"] = delivery
      let dispatch = ActionDispatch()
      var points = [CGPoint]()
      let result = try await pointer(
        "drag", action, dispatch, dragHit: { _ in expect(false, "A tear-off has no pinned destination"); return nil },
        window: source, fromRef: nil, toRef: nil,
        post: { event, pid in
          expect(pid == source.pid && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
          points.append(event.location)
        })
      try require(dispatch.sent && result["delivery"] as? String == "background")
      try require(result["verified"] as? Bool == false)
      try require(points == [
        CGPoint(x: 320, y: 530), CGPoint(x: 420, y: 510),
        CGPoint(x: 520, y: 490), CGPoint(x: 520, y: 490),
      ])
    }

    let frame = CGRect(x: 410, y: 500, width: 300, height: 200)
    let receiver = CGEntry(id: 8, pid: getpid(), frame: frame, layer: 0, zOrder: nil, onScreen: true, name: nil)
    let birth = try processBirthToken(pid: receiver.pid)
    func receivingWindow(_ entry: CGEntry, birthToken: String) -> NativeWindow {
      NativeWindow(
        app: NativeApp(pid: entry.pid), birth: birthToken,
        el: AXUIElementCreateApplication(entry.pid), id: entry.id, cg: entry,
        role: kAXWindowRole, title: nil, document: nil, frame: entry.frame,
        minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    }
    let destination = receivingWindow(receiver, birthToken: birth)
    var drop = params
    drop["toX"] = 210
    drop["toY"] = 10
    let end = CGPoint(x: 620, y: 510)
    let overlay = CGEntry(
      id: 15, pid: Int32.max, frame: CGRect(x: 0, y: 0, width: 1920, height: 1080),
      layer: 23, zOrder: 0, onScreen: true, name: nil)
    let windows = [overlay, receiver]
    try require(sessionPointVisible(end, in: destination, windows: windows, hitWindow: { _ in receiver }))
    try require(!sessionPointVisible(end, in: destination, windows: windows, hitWindow: { _ in overlay }))
    try require(sessionPointVisible(end, in: destination, windows: [receiver], hitWindow: { _ in nil }))
    var births = [pid_t: String?]()
    func ref(_ window: NativeWindow) -> StoredElement {
      StoredElement(el: window.el, role: kAXApplicationRole, enabled: true, secure: false,
        inWebArea: false, hostPid: window.pid, remoteBirths: &births)
    }
    let fromRef = ref(source), toRef = ref(destination)
    try require(fromRef.pid == source.pid && toRef.pid == destination.pid && fromRef.pid != toRef.pid)
    for delivery in [nil, "background"] {
      drop["delivery"] = delivery
      var events = [CGEvent]()
      let result = try await pointer(
        "drag", drop, ActionDispatch(), dragHit: { point in point == end ? receiver : nil },
        window: source, fromRef: nil, toRef: nil, toWindow: destination,
        post: { event, pid in
          expect(pid == source.pid)
          expect(event.getIntegerValueField(.eventTargetUnixProcessID) == Int64(source.pid))
          expect(event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
          events.append(event)
        })
      try require(result["delivery"] as? String == "background" && result["verified"] as? Bool == false)
      try require(events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp])
      try require(events.map(\.location) == [CGPoint(x: 320, y: 530), CGPoint(x: 470, y: 520), end, end])

      // Each AX ref belongs to its own host, not a remote view embedded in the other app.
      var refs: Object = ["allowFocus": false, "steps": 2, "durationMs": 0]
      refs["delivery"] = delivery
      events.removeAll()
      let byRef = try await pointer(
        "drag", refs, ActionDispatch(), dragHit: { point in point == end ? receiver : nil },
        window: source, fromRef: fromRef, toRef: toRef, toWindow: destination,
        frameOf: { el in
          el == source.el ? CGRect(x: 310, y: 520, width: 20, height: 20)
            : CGRect(x: 610, y: 500, width: 20, height: 20)
        },
        post: { event, pid in
          expect(pid == source.pid)
          events.append(event)
        })
      try require(byRef["delivery"] as? String == "background")
      try require(events.map(\.location) == [CGPoint(x: 320, y: 530), CGPoint(x: 470, y: 520), end, end])
    }

    // Cancel over another window, both with a pinned drop and with an unclaimed tear-off.
    for target in [destination, nil] {
      try await Task {
        var action = target == nil ? params : drop
        if target == nil { action["durationMs"] = 10 }
        let dispatch = ActionDispatch()
        let events = OSAllocatedUnfairLock(initialState: [(type: CGEventType, location: CGPoint)]())
        do {
          _ = try await pointer(
            "drag", action, dispatch, dragHit: { _ in receiver },
            window: source, fromRef: nil, toRef: nil, toWindow: target,
            post: { event, pid in
              expect(pid == source.pid && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
              let type = event.type
              let location = event.location
              events.withLock { $0.append((type, location)) }
              if type == .leftMouseDragged { withUnsafeCurrentTask { $0?.cancel() } }
            })
          throw TestFailure("Drag ignored cancellation")
        } catch is CancellationError {}
        let recorded = events.withLock { $0 }
        try require(dispatch.sent && recorded.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
        try require(frame.contains(recorded[1].location))
        try require(recorded[2].location == CGPoint(x: 320, y: 530), "Cancelled drag released outside the source")
      }.value
    }

    // The first motion crosses into the destination, which can move before the final motion.
    let moved = CGEntry(id: 8, pid: getpid(), frame: frame.offsetBy(dx: 10, dy: 0),
      layer: 0, zOrder: nil, onScreen: true, name: nil)
    let covered = CGEntry(id: 9, pid: getpid(), frame: frame, layer: 0, zOrder: nil, onScreen: true, name: nil)
    enum Obstruction: CaseIterable { case before, strict, noFocus, moved, replaced, movedOnRaise, during }
    for obstruction in Obstruction.allCases {
      var action = drop
      action["allowFocus"] = obstruction != .noFocus
      action["delivery"] = obstruction == .strict ? "background" : "auto"
      var hit = obstruction == .during ? receiver : covered
      var raises = 0
      var events = [CGEvent]()
      let dispatch = ActionDispatch()
      do {
        let result = try await pointer(
          "drag", action, dispatch, dragHit: { _ in hit },
          window: source, fromRef: nil, toRef: nil, toWindow: destination,
          resolveDrop: { pid, id in
            try require(pid == receiver.pid && id == receiver.id)
            if obstruction == .moved || (obstruction == .movedOnRaise && raises > 0) {
              return receivingWindow(moved, birthToken: birth)
            }
            if obstruction == .replaced { return receivingWindow(receiver, birthToken: "replacement") }
            return destination
          },
          raiseWindow: { window, dispatch in
            try require(sameWindow(window, destination) && !dispatch.sent)
            raises += 1
            dispatch.sent = true
            hit = receiver
          },
          post: { event, pid in
            expect(pid == source.pid)
            events.append(event)
            if obstruction == .during && event.type == .leftMouseDragged { hit = covered }
          })
        try require(obstruction == .before && raises == 1 && result["delivery"] as? String == "background")
        try require(events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp])
        try require(events.last?.location == end)
      } catch let error as RPCError {
        try require(obstruction != .before && error.code == .targetChanged)
        try require(raises == (obstruction == .movedOnRaise ? 1 : 0))
        if obstruction == .movedOnRaise {
          try require(dispatch.sent && events.isEmpty)
        } else if obstruction == .during {
          try require(dispatch.sent && events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
          try require(events.last?.location == CGPoint(x: 320, y: 530))
        } else {
          try require(!dispatch.sent && events.isEmpty)
        }
      }
    }
    for initial in [covered, receiver] {
      var hit = initial
      let dispatch = ActionDispatch()
      var events = [CGEvent]()
      do {
        _ = try await pointer(
          "drag", drop, dispatch, dragHit: { _ in hit },
          window: source, fromRef: nil, toRef: nil, toWindow: destination,
          post: { event, pid in
            expect(pid == source.pid)
            events.append(event)
            if event.type == .leftMouseDragged { hit = moved }
          })
        throw TestFailure("Dropped onto an obscured or moved destination")
      } catch let error as RPCError {
        try require(error.code == .targetChanged)
      }
      if initial.id == covered.id {
        try require(!dispatch.sent && events.isEmpty)
      } else {
        try require(dispatch.sent && events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
        try require(events.last?.location == CGPoint(x: 320, y: 530))
      }
    }
    for window in [source, nil] {
      var action = params
      if window != nil { action["delivery"] = "session" }
      let dispatch = ActionDispatch()
      do {
        _ = try await pointer(
          "drag", action, dispatch, window: window, fromRef: nil, toRef: nil,
          post: { _, _ in expect(false, "Session drag posted without allowFocus") })
        throw TestFailure("Session drag accepted without allowFocus")
      } catch let error as RPCError {
        try require(error.code == .focusRequired && !dispatch.sent)
      }
    }
  }

  private static func checkKeyboardChords() async throws {
    typealias Expected = (CGEventType, Int64, UInt64)
    func check(_ events: [CGEvent], _ expected: [Expected]) throws {
      try require(events.count == expected.count)
      for (event, (type, code, flags)) in zip(events, expected) {
        try require(event.type == type && event.getIntegerValueField(.keyboardEventKeycode) == code)
        try require(event.flags.rawValue == flags, "Key \(code): \(event.flags.rawValue) != \(flags)")
      }
    }
    let plain = try keyboardChord(keyCode: 0, flags: [])
    // .privateState requests a new ID; Quartz assigns a concrete ID on creation.
    let state = try requireValue(plain.source).sourceStateID
    try require(state != .combinedSessionState && state != .hidSystemState)
    try require((plain.press + plain.release).allSatisfy { CGEventSource(event: $0)?.sourceStateID == state })
    try check(plain.press, [(.keyDown, 0, 0)])
    try check(plain.release, [(.keyUp, 0, 0)])
    let controlShift: [Expected] = [(.flagsChanged, 59, 0x40001), (.flagsChanged, 56, 0x60003)]
    let unwind: [Expected] = [(.flagsChanged, 56, 0x40001), (.flagsChanged, 59, 0)]
    let chord = try keyboardChord(keyCode: 17, flags: [.control, .shift])
    let presses = controlShift + [(.keyDown, 17, 0x60003)]
    let releases: [Expected] = [(.keyUp, 17, 0x60003)] + unwind
    try check(chord.press, presses)
    try check(chord.release, releases)
    for code: CGKeyCode in [9, 13] {  // Paste and close.
      let command = try keyboardChord(keyCode: code, flags: .command)
      try check(command.press, [(.flagsChanged, 55, 0x100008), (.keyDown, Int64(code), 0x100008)])
      try check(command.release, [(.keyUp, Int64(code), 0x100008), (.flagsChanged, 55, 0)])
    }
    for (code, flag, mask): (CGKeyCode, NSEvent.ModifierFlags, UInt64) in [
      (55, .command, 0x100008), (54, .command, 0x100010),
      (58, .option, 0x80020), (61, .option, 0x80040),
      (59, .control, 0x40001), (62, .control, 0x42000),
      (56, .shift, 0x20002), (60, .shift, 0x20004),
      (63, .function, 0x800000), (57, .capsLock, 0x10000),
    ] {
      for flags: NSEvent.ModifierFlags in [[], flag] {
        let single = try keyboardChord(keyCode: code, flags: flags)
        try check(single.press, [(.flagsChanged, Int64(code), mask)])
        try check(single.release, [(.flagsChanged, Int64(code), 0)])
      }
    }
    let right = try keyboardChord(keyCode: 60, flags: [.control, .shift])
    try check(right.press, [(.flagsChanged, 59, 0x40001), (.flagsChanged, 60, 0x60005)])
    try check(right.release, [(.flagsChanged, 60, 0x40001), (.flagsChanged, 59, 0)])
    let all = try keyboardChord(
      keyCode: nil, flags: [.shift, .option, .command, .function, .capsLock, .control])
    try require(all.press.map { $0.getIntegerValueField(.keyboardEventKeycode) } == [55, 58, 59, 56, 63, 57])
    var events = [CGEvent]()
    _ = try await keyboard(
      "key", ["modifiers": ["shift", "ctrl"], "allowFocus": true], ActionDispatch(), window: nil, ref: nil,
      post: { event, pid in
        expect(pid == nil)
        events.append(event)
      })
    try check(events, controlShift + unwind)

    let windowField = try requireValue(CGEventField(rawValue: 51))
    events.removeAll()
    let dispatch = ActionDispatch()
    let task = Task { @MainActor in
      let target = KeyboardTarget(pid: 12345, windowId: 7, post: { event, pid in
        expect(pid == 12345)
        expect(event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid()))
        expect(event.getIntegerValueField(.eventTargetUnixProcessID) == 12345)
        expect(event.getIntegerValueField(windowField) == 7)
        events.append(event)
        if event.type == .keyDown { withUnsafeCurrentTask { $0?.cancel() } }
      }) {}
      try await target.send(chord, dispatch, duration: 1000)
    }
    do {
      try await task.value
      throw TestFailure("Cancelled key hold completed")
    } catch is CancellationError {}
    try require(dispatch.sent && dispatch.postedBackgroundInput)
    try check(events, presses + releases)
    for (earlier, later) in zip(events, events.dropFirst()) {
      try require(earlier.timestamp <= later.timestamp, "Chord timestamps must be non-decreasing")
    }
    try require(requireValue(events.last).timestamp >= requireValue(events.first).timestamp)

    // Session delivery must preserve the fields Quartz supplied, including a nonzero source PID.
    let fields: [CGEventField] = [.eventSourceUnixProcessID, .eventTargetUnixProcessID, windowField]
    for event in plain.press + plain.release {
      for field in fields { event.setIntegerValueField(field, value: 42) }
    }
    events.removeAll()
    let session = KeyboardTarget(pid: nil, windowId: nil, post: { event, pid in
      expect(pid == nil && fields.allSatisfy { event.getIntegerValueField($0) == 42 })
      events.append(event)
    }) {}
    try await session.send(plain, ActionDispatch(), duration: 0)
    try check(events, [(.keyDown, 0, 0), (.keyUp, 0, 0)])
  }

  private static func checkKeyboardLayout() async throws {
    let map = activeKeyboardLayoutMap()
    if !map.isEmpty { try require(map[" "]?.keyCode == CGKeyCode(kVK_Space)) }
    try require(map["\n"] == nil && map["\t"] == nil && map["\u{1F4DD}"] == nil)
    if !map.isEmpty, let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() {
      try withExtendedLifetime(source) {
        guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return }
        let id = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
        if id == "com.apple.keylayout.US" || id == "com.apple.keylayout.ABC" {
          try require(map["h"] == KeyboardLayoutEntry(keyCode: 4, modifiers: []))
          try require(map["!"] == KeyboardLayoutEntry(keyCode: 18, modifiers: .shift))
          try require(map["+"] == KeyboardLayoutEntry(keyCode: CGKeyCode(kVK_ANSI_Equal), modifiers: .shift))
          try require(map["*"] == KeyboardLayoutEntry(keyCode: CGKeyCode(kVK_ANSI_8), modifiers: .shift))
          try require(map["\u{00E5}"] == KeyboardLayoutEntry(keyCode: 0, modifiers: .option))
          // Option-E starts a composition. It must never be sent alone for a standalone acute.
          try require(map["\u{00B4}"] != KeyboardLayoutEntry(keyCode: 14, modifiers: .option))
        }
      }
    }
    let text = "hello! 123+*\u{00E5}\u{00B4}\u{1F4DD}"
    var events = [CGEvent]()
    _ = try await keyboard(
      "type", ["text": text + "\r\n\t\n\r", "allowFocus": true], ActionDispatch(), window: nil, ref: nil,
      post: { event, pid in
        expect(pid == nil)
        events.append(event)
      })
    for type: CGEventType in [.keyDown, .keyUp] {
      let keys = events.filter { $0.type == type }
      try require(keys.count == text.count + 4)
      for (char, event) in zip(text, keys) {
        let mapped = map[char]
        try require(event.getIntegerValueField(.keyboardEventKeycode) == Int64(mapped?.keyCode ?? 0))
        // NSEvent.characters re-translates key-up events from the virtual code.
        var units = [UniChar](repeating: 0, count: char.utf16.count + 1)
        var length = 0
        event.keyboardGetUnicodeString(
          maxStringLength: units.count, actualStringLength: &length, unicodeString: &units)
        try require(units.prefix(length).elementsEqual(char.utf16))
        try require(event.flags.contains(.maskShift) == (mapped?.modifiers.contains(.shift) ?? false))
        try require(event.flags.contains(.maskAlternate) == (mapped?.modifiers.contains(.option) ?? false))
      }
      try require(keys.suffix(4).map { $0.getIntegerValueField(.keyboardEventKeycode) } == [36, 48, 36, 36])
    }
  }

  private static func checkMachO() throws {
    func words(_ values: [UInt32], big: Bool = false) -> Data {
      values.map { big ? $0.bigEndian : $0.littleEndian }.withUnsafeBytes { Data($0) }
    }
    func thin(_ name: String, command: UInt32 = 0xc) -> Data {
      let path = Data(name.utf8)
      let size = (24 + path.count + 8) & ~7
      return words([0xfeedfacf, 0x100000c, 0, 2, 1, UInt32(size), 0, 0])
        + words([command, UInt32(size), 24, 0, 0, 0]) + path + Data(count: size - 24 - path.count)
    }
    let linked = thin("@rpath/libSDL3.0.dylib")
    let other = thin("/usr/lib/libSystem.B.dylib")
    try require(machOLinksSDL3(linked) && !machOLinksSDL3(other))
    let files = FileManager.default
    let directory = files.temporaryDirectory.appendingPathComponent("macuse-sdl3-\(UUID().uuidString)")
    try files.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: directory) }
    let executable = directory.appendingPathComponent("sdl-freerdp3")
    let symlink = directory.appendingPathComponent("sdl-freerdp")
    try linked.write(to: executable)
    // A short relative link's own size cannot cover even the 64-bit Mach-O header.
    try files.createSymbolicLink(atPath: symlink.path, withDestinationPath: executable.lastPathComponent)
    try require(machOLinksSDL3(at: symlink))
    for command: UInt32 in [0x80000018, 0x8000001f, 0x20] {
      try require(machOLinksSDL3(thin("@rpath/SDL3.framework/Versions/A/SDL3", command: command)))
    }
    try require(!machOLinksSDL3(thin("libSDL3.dylib", command: 0xd)))
    for big in [true, false] {
      let fat = words([
        0xcafebabe, 2, 0x1000007, 3, 48, UInt32(other.count), 0,
        0x100000c, 0, UInt32(48 + other.count), UInt32(linked.count), 0,
      ], big: big) + other + linked
      try require(machOLinksSDL3(fat))
      let wide = words([0xcafebabf, 1, 0x100000c, 0], big: big)
        + [UInt64(40), UInt64(linked.count)].map { big ? $0.bigEndian : $0.littleEndian }
          .withUnsafeBytes { Data($0) }
        + words([0, 0]) + linked
      try require(machOLinksSDL3(wide))
      for data in [fat, wide, linked] {
        for count in 0..<data.count { try require(!machOLinksSDL3(data.prefix(count))) }
      }
      var overflow = wide
      overflow.replaceSubrange(16..<24, with: Data(repeating: 0xff, count: 8))
      try require(!machOLinksSDL3(overflow))
    }
    for (offset, value): (Int, UInt32) in [(16, .max), (20, .max), (36, 0), (36, .max), (40, 4), (40, .max)] {
      var malformed = linked
      malformed.replaceSubrange(offset..<(offset + 4), with: words([value]))
      try require(!machOLinksSDL3(malformed))
    }
    var unterminated = linked
    for i in 56..<unterminated.count where unterminated[i] == 0 { unterminated[i] = 65 }
    try require(!machOLinksSDL3(unterminated))
    try require(machOLinksSDL3((Data([0]) + linked).dropFirst()))
  }

  private static func checkSessionPointer(_ window: NativeWindow) async throws {
    let frame = try requireValue(window.frame)
    let hit = CGEntry(
      id: try requireValue(window.id), pid: window.pid, frame: frame, layer: 0, zOrder: 0, onScreen: true, name: nil)
    let from = CGPoint(x: frame.minX + 5, y: frame.minY + 8)
    let to = CGPoint(x: frame.minX + 17, y: frame.minY + 10)
    let mid = CGPoint(x: frame.minX + 11, y: frame.minY + 9)
    typealias Edge = (CGEventType, CGPoint)
    let move: Edge = (.mouseMoved, from)
    let click: [Edge] = [(.leftMouseDown, from), (.leftMouseUp, from)]
    let drag: [Edge] = [
      (.leftMouseDown, from), (.leftMouseDragged, mid), (.leftMouseDragged, to), (.leftMouseUp, to),
    ]
    let down: [Edge] = [(.rightMouseDown, from)]
    let up: [Edge] = [(.rightMouseUp, to)]
    for (kind, normal, primed): (String, [Edge], [Edge]) in [
      ("click", click, [move] + click),
      ("mouse_down", down, [move] + down),
      ("mouse_up", up, [(.rightMouseDragged, to)] + up),
      ("drag", drag, [move] + drag),
      ("hover", [move], [move]),
      ("scroll", [move, (.scrollWheel, from)], [move, (.scrollWheel, from)]),
    ] {
      let params: Object = [
        "delivery": "session", "allowFocus": true, "steps": 2, "durationMs": 0,
        "clickCount": kind == "mouse_up" ? 2 : 1,
        "x": kind == "mouse_up" ? 17 : 5, "y": kind == "mouse_up" ? 10 : 8,
        "fromX": 5, "fromY": 8, "toX": 17, "toY": 10, "direction": "down",
        "button": kind.hasPrefix("mouse_") ? "right" : "left",
      ]
      if kind == "mouse_up" {
        let expired = ActionDispatch()
        expired.liveDeadline = .now
        do {
          _ = try await pointer(
            kind, params, expired, dragHit: { _ in hit }, window: window, fromRef: nil, toRef: nil,
            frameOf: { _ in frame }, raiseWindow: { _, _ in }, isFreeRDPSDL3: { _ in true },
            post: { _, _ in expect(false, "Expired mouse_up posted input") })
          throw TestFailure("Expired mouse_up accepted")
        } catch let error as RPCError {
          try require(error.code == .targetNotFound && !expired.sent)
        }
      }
      for (freeRDP, cancel) in [(false, false), (true, false), (true, true)] {
        if cancel && (kind == "hover" || kind == "scroll") { continue }
        let dispatch = ActionDispatch()
        var posted = [CGEvent]()
        let task = Task { @MainActor in
          let result = try await pointer(
            kind, params, dispatch, dragHit: { _ in hit }, window: window, fromRef: nil, toRef: nil,
            frameOf: { _ in frame }, raiseWindow: { _, _ in },
            isFreeRDPSDL3: { _ in freeRDP },
            post: { event, pid in
              expect(pid == nil)
              posted.append(event)
              // Cancel at the start of the hold, before the next button edge.
              if cancel && (kind == "drag" || kind == "mouse_up" ? event.location == to : event.type == .mouseMoved) {
                withUnsafeCurrentTask { $0?.cancel() }
              }
            })
          try require(result["delivery"] as? String == "session")
        }
        do {
          try await task.value
          try require(!cancel)
        } catch is CancellationError { try require(cancel) }
        let expected = cancel && (kind == "click" || kind == "mouse_down") ? [move] : (freeRDP ? primed : normal)
        try require(dispatch.sent && !dispatch.postedBackgroundInput && posted.count == expected.count)
        for (event, edge) in zip(posted, expected) {
          try require(event.type == edge.0 && event.location == edge.1, kind)
        }
        if kind == "mouse_up" {
          try require(posted.last?.getIntegerValueField(.mouseEventClickState) == 2)
        }
      }
    }
    // Recheck session visibility after FreeRDP's 16 ms motion primer before pressing.
    let occluder = CGEntry(
      id: 99, pid: window.pid - 1, frame: frame, layer: 0, zOrder: 0, onScreen: true, name: nil)
    var obscured = false
    var postedAfterMove = [CGEventType]()
    let obscuredDispatch = ActionDispatch()
    do {
      _ = try await pointer(
        "click", ["delivery": "session", "allowFocus": true, "x": 5, "y": 8], obscuredDispatch,
        dragHit: { _ in obscured ? occluder : hit }, window: window, fromRef: nil, toRef: nil,
        frameOf: { _ in frame }, raiseWindow: { _, _ in }, isFreeRDPSDL3: { _ in true },
        post: { event, _ in
          postedAfterMove.append(event.type)
          if event.type == .mouseMoved { obscured = true }
        })
      throw TestFailure("Click continued after target became obscured during motion settle")
    } catch let error as RPCError {
      try require(error.code == .targetChanged && obscuredDispatch.sent)
      try require(postedAfterMove == [.mouseMoved])
    }
  }

  private static func checkSDL3Routing(_ window: NativeWindow) async throws {
    let pointerKinds = ["click", "hover", "mouse_down", "mouse_up", "drag", "scroll"]
    let keyboardKinds = ["key", "type", "paste"]
    for kind in keyboardKinds + pointerKinds {
      var action: Object = [
        "key": "a", "text": "a", "direction": "down", "durationMs": 0, "steps": 2,
        "x": 5, "y": 8, "fromX": 5, "fromY": 8, "toX": 17, "toY": 10,
      ]
      for (sdl, freeRDP) in [(false, false), (true, false), (true, true)] {
        let keyboardAction = keyboardKinds.contains(kind)
        if keyboardAction && !sdl { continue }  // Non-SDL keyboard uses the normal recipient check below.
        let blocked = keyboardAction || (freeRDP && kind != "scroll")
        for (delivery, allow) in [("auto", false), ("background", false), ("background", true), ("session", false)] {
          if !blocked && delivery == "session" { continue }
          action["allowFocus"] = allow
          action["delivery"] = delivery
          let dispatch = ActionDispatch()
          var posted = [CGEventType]()
          let windowField = try requireValue(CGEventField(rawValue: 51))
          func post(_ event: CGEvent, _ pid: pid_t?) {
            expect(pid == window.pid)
            expect(event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid()))
            expect(event.getIntegerValueField(.eventTargetUnixProcessID) == Int64(window.pid))
            expect(event.getIntegerValueField(windowField) == 7)
            posted.append(event.type)
          }
          do {
            let result: Object
            if keyboardAction {
              result = try await keyboard(
                kind, action, dispatch, window: window, ref: nil,
                isSDL3: { _ in sdl }, frontmostPid: { nil }, post: post)
            } else {
              result = try await pointer(
                kind, action, dispatch, window: window, fromRef: nil, toRef: nil,
                isSDL3: { _ in sdl }, isFreeRDPSDL3: { _ in freeRDP }, post: post)
            }
            try require(!blocked && dispatch.sent && dispatch.postedBackgroundInput)
            try require(result["delivery"] as? String == "background" && !posted.isEmpty)
            if kind == "scroll" {
              try require(posted == (sdl ? [.scrollWheel] : [.mouseMoved, .scrollWheel]))
            } else if kind == "click" {
              let click: [CGEventType] = [.leftMouseDown, .leftMouseUp]
              try require(posted == (sdl ? click : [.mouseMoved] + click))
            }
          } catch let error as RPCError {
            try require(blocked && !dispatch.sent && posted.isEmpty, error.message)
            try require(error.code == (allow ? .unsupportedAction : .focusRequired), error.message)
            try require(error.message.contains("SDL3"))
          }
        }
      }
    }
  }

  private static func checkInputRouting() async throws {
    try await checkKeyboardChords()
    try await checkKeyboardLayout()
    try checkMachO()
    try require(systemKeyCode(["key": "volume_up"]) != nil)
    try require(systemKeyCode(["key": "volume_up", "keyCode": 0]) == nil)
    // Without a window, recipient preparation would refuse session input. Invalid
    // arguments and empty typing must finish before even reaching that decision.
    for params: Object in [
      ["key": "not-a-key"], ["keyCode": -1], ["key": "a", "modifiers": ["bogus"]],
      ["key": "a", "durationMs": -1], ["key": 3, "modifiers": ["shift"]], ["text": 42],
    ] {
      let dispatch = ActionDispatch()
      do {
        _ = try await dispatchAction(
          params["text"] == nil ? "key" : "type", params.merging(["allowFocus": false]) { a, _ in a },
          nil, SnapshotStore(), dispatch) { _ in }
        throw TestFailure("Invalid keyboard input accepted")
      } catch let error as RPCError {
        try require(error.code == .invalidArgument && !dispatch.sent, error.message)
      }
    }
    let empty = ActionDispatch()
    _ = try await dispatchAction(
      "type", ["text": "", "allowFocus": false], nil, SnapshotStore(), empty) { _ in }
    try require(!empty.sent)
    let pid = Int32.max
    let frame = CGRect(x: 300, y: 500, width: 100, height: 200)
    let window = NativeWindow(
      app: NativeApp(pid: pid), birth: "fixture", el: AXUIElementCreateApplication(pid),
      id: 7, cg: nil, role: kAXWindowRole, title: nil, document: nil, frame: frame,
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    try await checkSDL3Routing(window)
    try await checkSessionPointer(window)
    for (kind, params, expected): (String, Object, ErrorCode) in [
      ("key", ["delivery": "background", "key": "a"], .focusRequired),
      ("type", ["delivery": "background", "text": "a"], .focusRequired),
      ("select_menu", ["path": ["File", ""]], .invalidArgument),
    ] {
      let dispatch = ActionDispatch()
      do {
        _ = try await dispatchAction(kind, params, window, SnapshotStore(), dispatch) { _ in }
        throw TestFailure("Input dispatched to a nonexistent recipient")
      } catch let error as RPCError {
        try require(error.code == expected && !dispatch.sent, error.message)
      }
    }
    var events = [CGEventType]()
    _ = try await pointer(
      "click", ["delivery": "background", "x": 5, "y": 8], ActionDispatch(),
      window: window, fromRef: nil, toRef: nil,
      post: { event, recipient in
        expect(recipient == pid && event.location == CGPoint(x: 305, y: 508))
        expect(event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
        events.append(event.type)
      })
    try require(events == [.mouseMoved, .leftMouseDown, .leftMouseUp])
    var births = [pid_t: String?]()
    let button = StoredElement(el: window.el, role: kAXButtonRole, enabled: true, secure: false,
      inWebArea: false, hostPid: pid, remoteBirths: &births)
    let clipped = CGRect(x: frame.minX, y: frame.maxY - 5, width: 100, height: 30)
    var presses = 0
    func clippedClick(_ input: Object, advertised: Bool) async throws -> Object {
      try await pointer(
        "click", input, ActionDispatch(), window: window, fromRef: button, toRef: nil,
        frameOf: { _ in clipped },
        pressButton: { el, _ in
          try require(el == button.el)
          if advertised { presses += 1 }
          return advertised
        },
        isSDL3: { _ in true }, isFreeRDPSDL3: { _ in true },
        post: { _, _ in expect(false, "Posted a mouse event outside the window") })
    }
    let click = try await clippedClick(["allowFocus": false], advertised: true)
    try require(click["method"] as? String == kAXPressAction && presses == 1)
    for (params, advertised): (Object, Bool) in [
      (["delivery": "background"], true), (["clickCount": 2], true), ([:], false),
    ] {
      do {
        _ = try await clippedClick(params, advertised: advertised)
        throw TestFailure("Accepted a clipped pointer click")
      } catch let error as RPCError {
        try require(error.code == .invalidArgument && presses == 1)
      }
    }
    do {
      _ = try await pointer(
        "click", ["delivery": "background"], ActionDispatch(), window: window,
        fromRef: button, toRef: nil,
        post: { _, _ in expect(false, "Posted a click without a target point") })
      throw TestFailure("Missing bounds accepted for pointer delivery")
    } catch let error as RPCError {
      try require(error.code == .targetChanged && error.message.contains("scroll_to_visible, press, or page_click"))
    }
    for kind in ["window_focus", "app_activate", "launch_app", "open_url", "open_file"] {
      let dispatch = ActionDispatch()
      do {
        _ = try await dispatchAction(
          kind, ["allowFocus": false, "activate": true], nil, SnapshotStore(), dispatch
        ) { _ in }
        throw TestFailure("Unexpected activation: \(kind)")
      } catch let error as RPCError {
        try require(error.code == .focusRequired && !dispatch.sent)
      }
    }
    for option in ["screenshotAfter", "ocrAfter"] {
      let p: Object = ["displayId": 42, option: true]
      let plan = try ActObservePlan(p)
      let obs = plan.buildObserveParams(topParams: p, target: p, surface: nil, priorWindow: nil)
      try require(obs["scope"] as? String == "display" && obs["displayId"] as? Int == 42)
      try require(obs["includeAx"] as? Bool == false)
      let pinned = plan.buildObserveParams(
        topParams: p, target: ["displayId": 42, "windowId": 1], surface: nil, priorWindow: nil)
      try require(pinned["scope"] as? String == "window" && pinned["displayId"] == nil)
    }
    let crop = ["cropRect": ["x": 10, "y": 20, "width": 300, "height": 100]]
    for screenshot in [false, true] {
      let p: Object = [
        "displayId": 42, "ocrAfter": "text", "observeOptions": crop, "screenshotAfter": screenshot,
      ]
      let plan = try ActObservePlan(p)
      let obs = plan.buildObserveParams(topParams: p, target: p, surface: nil, priorWindow: nil)
      try require(plan.captureAfter && obs["scope"] as? String == "display")
      try require(obs["ocr"] as? String == "text" && obs["screenshot"] as? Bool == screenshot)
      try require(obs["includeAx"] as? Bool == false && obs["cropRect"] != nil)
    }
  }

  private static func checkShortcutCancellation() async throws {
    let ready = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: ready) }
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/bin/sh")
    child.arguments = ["-c", #"trap '' TERM; : > "$1"; exec /bin/sleep 5"#, "test", ready.path]
    let task = Task { @MainActor in
      _ = try await Shortcut.execute(child, stage: nil)
    }
    do {
      let deadline = ContinuousClock.now + .seconds(2)
      while !FileManager.default.fileExists(atPath: ready.path) {
        try require(ContinuousClock.now < deadline, "Child failed to start")
        try await Task.sleep(for: .milliseconds(10))
      }
      task.cancel()
      do {
        try await task.value
        throw TestFailure("Cancelled child reported success")
      } catch let error as RPCError {
        try require(error.code == .unknownOutcome)
        try require(!child.isRunning && child.terminationStatus == SIGKILL)
        try require(kill(child.processIdentifier, 0) == -1 && errno == ESRCH)
      }
    } catch {
      task.cancel()
      if child.isRunning {
        kill(child.processIdentifier, SIGKILL)
      }
      _ = await task.result
      throw error
    }
  }

  private static func checkShortcutPostExitPipeDrain() async throws {
    func runWithDescendant(
      _ script: String, stdoutTruncated: Bool, stderrTruncated: Bool
    ) async throws {
      let pidFile = FileManager.default.temporaryDirectory
        .appendingPathComponent("macuse-descendant-\(UUID().uuidString).pid")
      var descendantPid: pid_t?
      defer {
        if let pid = descendantPid
          ?? (try? String(contentsOf: pidFile, encoding: .utf8))
          .flatMap({ pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) })
        {
          kill(pid, SIGKILL)
        }
        try? FileManager.default.removeItem(at: pidFile)
      }
      let child = Process()
      child.executableURL = URL(fileURLWithPath: "/bin/sh")
      child.arguments = ["-c", script, "test", pidFile.path]
      let clock = ContinuousClock()
      let started = clock.now
      let result = try await Shortcut.execute(child, stage: nil)
      let elapsed = clock.now - started
      let pidText = try String(contentsOf: pidFile, encoding: .utf8)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard let pid = pid_t(pidText) else {
        throw RPCError(.verificationFailed, "Missing background descendant PID")
      }
      descendantPid = pid
      try require(kill(pid, 0) == 0, "Descendant exited before post-exit drain finished")
      try require(elapsed < .seconds(2), "Shortcut hung waiting for open descendant pipes: \(elapsed)")
      try require(result["exitStatus"] as? Int32 == 0, "Expected exit status 0")
      try require(result["stdout"] as? String == "buffered-out\n", "Unexpected stdout")
      try require(result["stderr"] as? String == "buffered-err\n", "Unexpected stderr")
      try require(
        (result["stdoutTruncated"] as? Bool == true) == stdoutTruncated,
        "Unexpected stdoutTruncated: \(String(describing: result["stdoutTruncated"]))")
      try require(
        (result["stderrTruncated"] as? Bool == true) == stderrTruncated,
        "Unexpected stderrTruncated: \(String(describing: result["stderrTruncated"]))")
    }
    try await runWithDescendant(
      #"printf 'buffered-out\n'; printf 'buffered-err\n' >&2; /bin/sleep 10 & echo $! > "$1"; exit 0"#,
      stdoutTruncated: true,
      stderrTruncated: true)
    try await runWithDescendant(
      #"printf 'buffered-out\n'; printf 'buffered-err\n' >&2; /bin/sleep 10 2>&- & echo $! > "$1"; exit 0"#,
      stdoutTruncated: true,
      stderrTruncated: false)
    let clean = Process()
    clean.executableURL = URL(fileURLWithPath: "/bin/sh")
    clean.arguments = ["-c", #"printf 'clean-out\n'; printf 'clean-err\n' >&2; exit 0"#]
    let cleanResult = try await Shortcut.execute(clean, stage: nil)
    try require(cleanResult["stdout"] as? String == "clean-out\n", "Unexpected clean stdout")
    try require(cleanResult["stderr"] as? String == "clean-err\n", "Unexpected clean stderr")
    try require(cleanResult["stdoutTruncated"] == nil, "Unexpected clean stdoutTruncated")
    try require(cleanResult["stderrTruncated"] == nil, "Unexpected clean stderrTruncated")
    print("Passed shortcut post-exit pipe drain with open descendant")
  }

  private static func printObserveOptionKeys() throws {
    let payload = try JSONSerialization.data(withJSONObject: [
      "allowed": allowedObserveOptionKeys.sorted(),
      "ax": axObserveOptionKeys.sorted(),
    ])
    print("OBSERVE_OPTION_KEYS=" + String(decoding: payload, as: UTF8.self))
  }

  nonisolated private static func expectRPCError(
    _ expected: ErrorCode, _ label: String, _ body: () throws -> Void
  ) throws {
    do {
      try body()
      throw TestFailure("\(label): expected \(expected.rawValue), succeeded instead")
    } catch let error as RPCError {
      try require(
        error.code == expected,
        "\(label): expected \(expected.rawValue), got \(error.code.rawValue) (\(error.message))")
    } catch {
      throw TestFailure("\(label): unexpected error \(error)")
    }
  }

  private static func checkReadActionSnapshots(_ window: WindowSnapshot) throws {
    let store = SnapshotStore()
    let source = store.retain(.window(window))
    let root = store.retain(.window(window))
    let baseline = store.retain(.window(window))
    let unrelated = store.retain(.window(window))
    let params: Object = [
      "snapshotId": source, "actions": [["type": "read_text", "ref": "e1"], ["type": "read_rows"]],
      "observeOptions": ["snapshotId": root, "rootRef": "e1", "diffFromSnapshotId": baseline],
    ]
    let plan = try ActObservePlan(params)
    let inputs = store.actionInputs(for: RPCRequest("act", params), observeOptions: plan.options)
    let write = RPCRequest("act", ["action": "press", "snapshotId": source])
    try require(store.actionInputs(for: write, observeOptions: [:]) === store)
    // Simulate the next page of observations arriving while the batch is suspended.
    for _ in 0..<64 { _ = store.retain(.window(window)) }
    try expectRPCError(.staleSnapshot, "evicted session input") { _ = try store.get(source) }
    try expectRPCError(.staleSnapshot, "unrelated input") { _ = try inputs.get(unrelated) }
    _ = try inputs.get(source).requireWindow().element("e1")
    _ = try inputs.get(root).requireWindow().element("e1")
    let diff = try diffBaseline(plan.options, inputs)
    try require(diff?.id == baseline)
  }

  private static func checkPreDispatchActValidation() throws {
    let hostPid = getpid()
    let remotePid = getppid()
    let hostBirth = try processBirthToken(pid: hostPid)
    let remoteBirth = try processBirthToken(pid: remotePid)
    let axA = AXUIElementCreateApplication(hostPid)
    let axB = AXUIElementCreateApplication(remotePid)
    let subEl = AXUIElementCreateSystemWide()
    try require(!CFEqual(axA, axB) && !CFEqual(axA, subEl) && !CFEqual(axB, subEl))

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
      truncated: false, truncatedReasons: [])
    let windowAMenuBar = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: subEl,
      elements: ["e1": normalEl], root: subEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowASubtree = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: nil,
      elements: ["e1": normalEl], root: subEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowB = WindowSnapshot(
      pid: remotePid, birthToken: remoteBirth, windowId: 202, windowDocument: nil,
      windowFrame: CGRect(x: 50, y: 50, width: 400, height: 300), windowElement: axB, menuBar: nil,
      elements: ["e1": otherEl], root: axB, projection: projection, records: [], truncated: false,
      truncatedReasons: [])

    let store = SnapshotStore()
    let snapA = store.retain(.window(windowA))
    let snapAMenuBar = store.retain(.window(windowAMenuBar))
    let snapASubtree = store.retain(.window(windowASubtree))
    let snapB = store.retain(.window(windowB))
    let targetA: Object = ["windowId": 101, "pid": hostPid]
    let targetB: Object = ["windowId": 202, "pid": remotePid]
    try checkReadActionSnapshots(windowA)
    try checkRowActions(snapshot: windowA)
    try checkDragActions(snapshot: windowA, menu: windowAMenuBar, other: windowB)

    // 1. Retained ref validation pre-dispatch: rootRef, cropRef, textRange.
    try expectRPCError(.staleSnapshot, "missing rootRef") {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["rootRef": "e999"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["rootRef": "e1"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()
    try expectRPCError(.staleSnapshot, "missing cropRef") {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["cropRef": "e999"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["cropRef": "e1"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()
    try expectRPCError(.staleSnapshot, "missing textRange rootRef") {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e999", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try expectRPCError(.permissionDenied, "secure textRange rootRef") {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e2", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try expectRPCError(.invalidArgument, "menubar textRange snapshot") {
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
    try expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via windowId") {
      let p: Object = ["windowId": 202, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["windowId": 202], surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via pid") {
      let p: Object = ["pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["pid": remotePid], surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via priorWindow") {
      let p: Object = ["snapshotId": snapB, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: windowB, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window cropRef") {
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
    try expectRPCError(.targetChanged, "moved window cropRef pre-dispatch") {
      let p: Object = ["windowId": 101, "observeOptions": ["cropRef": "e1", "snapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, pinned: movedPin, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window rootRef") {
      let p: Object = [
        "windowId": 202, "observeOptions": ["rootRef": "e1", "snapshotId": snapA],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: nil, store: store)
    }
    // Same-process live element (appEl owned by hostPid) inside a snapshot pinned to a distinct
    // window element (subEl) passes hasLiveProcess and must fail specifically on membership.
    let appEl = AXUIElementCreateApplication(hostPid)
    let detachedSameProcess = StoredElement(
      el: appEl, role: kAXApplicationRole, enabled: nil, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let windowDetached = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 103, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: subEl, menuBar: nil,
      elements: ["e1": detachedSameProcess], root: subEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowDetachedSubtree = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 103, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: subEl, menuBar: nil,
      elements: ["e1": detachedSameProcess], root: appEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let snapDetached = store.retain(.window(windowDetached))
    let snapDetachedSubtree = store.retain(.window(windowDetachedSubtree))
    let targetDetached: Object = ["windowId": 103, "pid": hostPid]
    let detachedPin = NativeWindow(
      app: selfApp, birth: hostBirth, el: subEl, id: 103, cg: nil, role: kAXWindowRole,
      title: "Detached", document: nil, frame: CGRect(x: 0, y: 0, width: 400, height: 300),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    func expectMembershipRejected(_ label: String, requireExactMessage: Bool, _ block: () throws -> Void) throws {
      do {
        try block()
        throw TestFailure("Expected target_changed membership rejection for \(label)")
      } catch let error as RPCError {
        try require(
          error.code == .targetChanged,
          "Expected target_changed for \(label), got \(error.code.rawValue)")
        if requireExactMessage {
          try require(
            error.message.contains("no longer belongs to the observed target"),
            "Expected membership rejection message for \(label), got: \(error.message)")
        }
      } catch {
        throw TestFailure("Expected RPCError for \(label), got \(error)")
      }
    }
    try expectMembershipRejected("stale live diff rootRef membership pre-dispatch", requireExactMessage: true) {
      let p: Object = [
        "windowId": 103,
        "observeOptions": [
          "diffFromSnapshotId": snapDetachedSubtree, "rootRef": "e1", "snapshotId": snapDetached,
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    // On trusted AX hosts, resolve reads live kAXApplicationRole on appEl and reaches validateMembership directly.
    let axTrusted = AXIsProcessTrusted() && (ax(appEl, kAXRoleAttribute) as? String == kAXApplicationRole)
    try expectMembershipRejected("stale live rootRef membership pre-dispatch", requireExactMessage: axTrusted) {
      let p: Object = [
        "windowId": 103, "observeOptions": ["rootRef": "e1", "snapshotId": snapDetached],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    try expectMembershipRejected("stale live textRange rootRef membership pre-dispatch", requireExactMessage: axTrusted) {
      let p: Object = [
        "windowId": 103,
        "observeOptions": [
          "rootRef": "e1", "snapshotId": snapDetached, "textRange": ["location": 0, "length": 5],
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    try expectMembershipRejected("stale live cropRef membership pre-dispatch", requireExactMessage: axTrusted) {
      let p: Object = [
        "windowId": 103, "observeOptions": ["cropRef": "e1", "snapshotId": snapDetached],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    if axTrusted {
      // Live preflight for cropRef allows a currently zero-bounds element (such as an off-viewport
      // web node before scroll_to_visible) while still rejecting missing bounds in cropBounds().
      let windowAppRoot = WindowSnapshot(
        pid: hostPid, birthToken: hostBirth, windowId: 104, windowDocument: nil,
        windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: appEl,
        menuBar: nil, elements: ["e1": detachedSameProcess], root: appEl, projection: projection,
        records: [], truncated: false, truncatedReasons: [])
      let snapAppRoot = store.retain(.window(windowAppRoot))
      let appPin = NativeWindow(
        app: selfApp, birth: hostBirth, el: appEl, id: 104, cg: nil, role: kAXWindowRole,
        title: "AppRoot", document: nil, frame: CGRect(x: 0, y: 0, width: 400, height: 300),
        minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
      let p: Object = [
        "windowId": 104, "observeOptions": ["cropRef": "e1", "snapshotId": snapAppRoot],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["windowId": 104, "pid": hostPid], surface: nil, priorWindow: nil,
        pinned: appPin, store: store)
      try expectRPCError(.captureUnavailable, "zero-bounds cropBounds at capture time") {
        _ = try windowAppRoot.cropBounds("e1", appPin)
      }
    }
    try expectRPCError(.invalidArgument, "diffFromSnapshotId root mismatch") {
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

    // 2b. observeOptions role and matchMode validation (window, diff projection, and surface).
    try {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["role": "AXButton", "query": "Save", "matchMode": "prefix"],
      ]
      let plan = try ActObservePlan(p)
      try require(plan.observeAfter)
      try plan.validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }()
    try expectRPCError(.invalidArgument, "observeOptions role with observeAfter false") {
      _ = try ActObservePlan(["observeAfter": false, "observeOptions": ["role": "AXButton"]])
    }
    try expectRPCError(.invalidArgument, "observeOptions matchMode with observeAfter false") {
      _ = try ActObservePlan(["observeAfter": false, "observeOptions": ["matchMode": "exact"]])
    }
    try expectRPCError(.invalidArgument, "observeOptions empty role") {
      let p: Object = ["windowId": 101, "observeOptions": ["role": ""]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "observeOptions invalid matchMode") {
      let p: Object = ["windowId": 101, "observeOptions": ["matchMode": "regex"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "observeOptions diffFromSnapshotId role mismatch") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["diffFromSnapshotId": snapA, "role": "AXButton"],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "observeOptions diffFromSnapshotId matchMode mismatch") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["diffFromSnapshotId": snapA, "matchMode": "exact"],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    let surface = SurfaceSnapshot(scope: .menus, elements: [:], owners: [])
    try {
      let p: Object = [
        "observeOptions": ["role": "AXMenuItem", "query": "Copy", "matchMode": "exact"]
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }()
    try expectRPCError(.invalidArgument, "surface observeOptions empty role") {
      let p: Object = ["observeOptions": ["role": ""]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "surface observeOptions invalid matchMode") {
      let p: Object = ["observeOptions": ["matchMode": "regex"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }

    // 3. Conflicting top-level snapshotId vs explicit target windowId/pid.
    try expectRPCError(.targetChanged, "conflicting snapshotId + windowId") {
      try windowA.validateExplicitTarget(["windowId": 202])
    }
    try expectRPCError(.targetChanged, "conflicting snapshotId + pid") {
      try windowA.validateExplicitTarget(["pid": remotePid])
    }
    try expectRPCError(.targetChanged, "matching windowId + conflicting pid") {
      try windowA.validateExplicitTarget(["windowId": 101, "pid": remotePid])
    }
    try expectRPCError(.invalidArgument, "non-integer windowId with snapshotId") {
      try windowA.validateExplicitTarget(["windowId": "bad"])
    }
    try windowA.validateExplicitTarget(["windowId": 101, "pid": hostPid])
    try windowA.validateExplicitTarget([:])

    // 4. Action-level open_url.windowId folds into a separate preflight target without seeding
    //    dispatch target/pinning for earlier steps (e.g. scroll before open_url).
    let liveWindowB = NativeWindow(
      app: NativeApp(pid: remotePid), birth: remoteBirth, el: windowB.windowElement, id: 202,
      cg: nil,
      role: kAXWindowRole, title: "B", document: nil,
      frame: CGRect(x: 50, y: 50, width: 400, height: 300),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let twoWindowResolve: (Object) throws -> NativeWindow = { sel in
      if let wid = sel["windowId"] as? CGWindowID, wid == 202 { return liveWindowB }
      throw RPCError(.ambiguousTarget, "Multiple matching windows.")
    }
    var dispatchTarget: Object = ["pid": remotePid]
    var dispatchPinned: NativeWindow?
    let mixedActions: [(String, Object)] = [
      ("scroll", ["type": "scroll", "x": 10, "y": 10, "deltaY": -20]),
      ("open_url", ["type": "open_url", "url": "https://example.com", "windowId": 202]),
    ]
    let foldedTarget = try GlobalAction.preflightTarget(
      for: mixedActions, baseTarget: dispatchTarget, store: store).target
    try require(foldedTarget["windowId"] as? CGWindowID == 202)
    let down: (String, Object) = ("mouse_down", ["x": 10, "y": 20])
    let pinnedURL = mixedActions[1]
    for ref in [["ocr": "Drop"], ["text": "Drop"]] {
      let up: (String, Object) = ("mouse_up", ["ref": ref])
      try expectRPCError(.invalidArgument, "a later open_url cannot target an earlier live ref") {
        _ = try GlobalAction.preflightTarget(for: [down, up, pinnedURL], baseTarget: [:], store: store)
      }
      let earlier = try GlobalAction.preflightTarget(for: [pinnedURL, up], baseTarget: [:], store: store).target
      try require(earlier["windowId"] as? CGWindowID == 202)
      for target: Object in [["windowId": 202], ["pid": remotePid], ["app": "Test"], ["snapshotId": snapB]] {
        _ = try GlobalAction.preflightTarget(for: [up], baseTarget: target, store: store)
      }
    }
    _ = try GlobalAction.preflightTarget(
      for: [down, ("mouse_up", ["x": 10, "y": 20]), ("key", ["key": "escape"])],
      baseTarget: [:], store: store)
    let matchingBaselineParams: Object = [
      "pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapB],
    ]
    try ActObservePlan(matchingBaselineParams).preflightLiveWindow(
      topParams: matchingBaselineParams, actions: mixedActions, preflightTarget: foldedTarget,
      target: &dispatchTarget, pinned: &dispatchPinned, surface: nil, priorWindow: nil,
      store: store, resolveWindow: twoWindowResolve)
    try require(
      dispatchPinned == nil && dispatchTarget["windowId"] == nil,
      "open_url-seeded live preflight must not seed dispatch target or pin earlier steps")
    try expectRPCError(.ambiguousTarget, "earlier scroll still refuses ambiguous multi-window target") {
      _ = try twoWindowResolve(dispatchTarget)
    }
    // By contrast, an explicit batch windowId IS pinned by preflightLiveWindow.
    var explicitTarget: Object = ["windowId": CGWindowID(202), "pid": remotePid]
    var explicitPinned: NativeWindow?
    let explicitParams: Object = [
      "windowId": 202, "pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapB],
    ]
    try ActObservePlan(explicitParams).preflightLiveWindow(
      topParams: explicitParams, actions: [("scroll", ["type": "scroll"])],
      preflightTarget: explicitTarget,
      target: &explicitTarget, pinned: &explicitPinned, surface: nil, priorWindow: nil,
      store: store, resolveWindow: twoWindowResolve)
    try require(explicitPinned?.id == 202)

    try expectRPCError(.targetChanged, "action-level open_url.windowId vs wrong-window diff baseline") {
      let p: Object = ["observeOptions": ["diffFromSnapshotId": snapA]]
      var wrongTarget: Object = ["pid": remotePid]
      var wrongPinned: NativeWindow?
      try ActObservePlan(p).preflightLiveWindow(
        topParams: p, actions: mixedActions, preflightTarget: foldedTarget,
        target: &wrongTarget, pinned: &wrongPinned,
        surface: nil, priorWindow: nil, store: store,
        resolveWindow: twoWindowResolve)
    }
    // 5. A later launch_app must not bypass live preflight for an already-selected window,
    //    whereas a leading launch_app for an app-only batch still defers live resolution.
    try expectRPCError(.targetChanged, "scroll then launch_app rejects moved cropRef pre-dispatch") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["cropRef": "e1", "snapshotId": snapA],
      ]
      var t: Object = ["windowId": CGWindowID(101), "pid": hostPid]
      var pin: NativeWindow?
      let acts: [(String, Object)] = [
        ("scroll", ["type": "scroll", "x": 10, "y": 10, "deltaY": -20]),
        ("launch_app", ["type": "launch_app", "app": "Calculator"]),
      ]
      try ActObservePlan(p).preflightLiveWindow(
        topParams: p, actions: acts, preflightTarget: t, target: &t, pinned: &pin,
        surface: nil, priorWindow: nil, store: store, resolveWindow: { _ in movedPin })
    }
    var launchResolveCalls = 0
    var appOnlyTarget: Object = ["app": "Calculator"]
    var appOnlyPinned: NativeWindow?
    let launchParams: Object = [
      "app": "Calculator", "observeOptions": ["diffFromSnapshotId": snapA],
    ]
    try ActObservePlan(launchParams).preflightLiveWindow(
      topParams: launchParams,
      actions: [("launch_app", ["type": "launch_app", "app": "Calculator"])],
      preflightTarget: appOnlyTarget, target: &appOnlyTarget, pinned: &appOnlyPinned,
      surface: nil, priorWindow: nil, store: store,
      resolveWindow: { _ in
        launchResolveCalls += 1
        return movedPin
      })
    try require(
      launchResolveCalls == 0 && appOnlyPinned == nil,
      "Leading launch_app on app-only batch must defer live window preflight")
    let titled: Object = [
      "app": "Fixture", "windowTitle": "Report", "windowTitleMatchMode": "prefix",
      "observeAfter": true,
    ]
    let plan = try ActObservePlan(titled)
    var launched = titled
    launched["pid"] = hostPid
    let unpinned = plan.buildObserveParams(
      topParams: titled, target: launched, surface: nil, priorWindow: nil)
    try require(
      unpinned["windowTitle"] as? String == "Report"
        && unpinned["windowTitleMatchMode"] as? String == "prefix",
      "A launch-only observation needs the original window selector")
    launched["windowId"] = 101
    let selected = plan.buildObserveParams(
      topParams: titled, target: launched, surface: nil, priorWindow: nil)
    try require(
      selected["windowId"] as? Int == 101 && selected["windowTitle"] == nil
        && selected["windowTitleMatchMode"] == nil,
      "Post-action observation must follow the selected window after its title changes")
    try expectRPCError(.invalidArgument, "conflicting open_url.windowId vs batch windowId") {
      _ = try GlobalAction.preflightTarget(
        for: [("open_url", ["type": "open_url", "url": "https://example.com", "windowId": 202])],
        baseTarget: ["windowId": 101], store: store)
    }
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
    try require(dockTargets.count == 1)
    try require(dockTargets[0].pid == hostPid && dockTargets[0].elements.count == 2)
    try require(CFEqual(dockTargets[0].elements[0], rootA))
    try require(CFEqual(dockTargets[0].elements[1], appAX(hostPid)))

    // Matches surface-action watch arming contract.
    let actionElements = ownerA.watchElements(element: itemEl)
    try require(actionElements.count == 3)
    try require(CFEqual(actionElements[0], rootA))
    try require(CFEqual(actionElements[1], itemEl))
    try require(CFEqual(actionElements[2], appAX(hostPid)))

    // Multi-owner extras snapshot arms all owners or respects pid filter.
    let extras = SurfaceSnapshot(
      scope: .extras,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerB, stored: storedB, subrole: nil),
      ],
      owners: [ownerA, ownerB])
    let allExtras = try extras.settleWatchTargets(filterParams: [:])
    try require(allExtras.count == 2)
    let filteredExtras = try extras.settleWatchTargets(filterParams: ["pid": hostPid])
    try require(filteredExtras.count == 1 && filteredExtras[0].pid == hostPid)
    // Stale-birth retained owner (simulating a recycled PID) must not arm settle watches.
    let staleOwner = SurfaceOwner(
      pid: hostPid, birth: "stale-birth-token", bundleId: "com.example.stale", appName: "Stale",
      root: rootA)
    let staleExtras = SurfaceSnapshot(scope: .extras, elements: [:], owners: [staleOwner])
    let staleTargets = try staleExtras.settleWatchTargets(filterParams: [:])
    try require(staleTargets.isEmpty, "Stale-birth surface owner must not arm settle watches")
    try expectRPCError(.invalidArgument, "invalid pid filter") {
      _ = try extras.settleWatchTargets(filterParams: ["pid": "bad"])
    }
    try expectRPCError(.invalidArgument, "empty app filter") {
      _ = try extras.settleWatchTargets(filterParams: ["app": ""])
    }

    // Retained owners on empty-elements surface snapshot still arm watches.
    let notifications = SurfaceSnapshot(scope: .notifications, elements: [:], owners: [ownerA])
    let ncTargets = try notifications.settleWatchTargets(filterParams: [:])
    try require(ncTargets.count == 1 && ncTargets[0].pid == hostPid)
    let watches = ncTargets.flatMap { entry in
      entry.elements.flatMap { AXWatch.on(axPid($0) ?? entry.pid, $0, [kAXLayoutChangedNotification]) }
    }
    try require(watches.count == 2)
    print("Passed surface sleep settle watch arming")
  }

  private static func checkCloseSheetConfirmation() throws {
    let buttons = [
      CloseSheetButton(id: 1, title: "Cancel"),
      CloseSheetButton(id: 2, title: "Close All"),
    ]
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole, buttons: buttons, complete: true, cancelId: 1) == 2)
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole, buttons: buttons, complete: false, cancelId: 1) == nil)
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXPopoverRole, buttons: buttons, complete: true, cancelId: 1) == nil)
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole,
        buttons: [CloseSheetButton(id: 1, title: "Close"), CloseSheetButton(id: 2, title: "Leave")],
        complete: true, cancelId: nil) == nil)
  }

  private static func checkBrowserPageEvents() throws {
    try require(RPCRequest("browser_page", ["mutating": false]).isRead)
    for invalidOrMutating: Object in [[:], ["mutating": true], ["mutating": 0], ["mutating": "false"]] {
      try require(!RPCRequest("browser_page", invalidOrMutating).isRead)
    }
    // Inspect the actual Apple Event descriptors without sending them.
    let target = NSAppleEventDescriptor(processIdentifier: getpid())
    let tab = NSAppleEventDescriptor(int32: 17)
    let script = "JSON.stringify({title:'🧭'})"
    let direct = NSHFSTypeCodeFromFileType("'----'")
    let chromium = BrowserFamily.chromium.pageEvent(target: target, tab: tab, script: script)
    try require(chromium.eventClass == NSHFSTypeCodeFromFileType("'CrSu'"))
    try require(chromium.eventID == NSHFSTypeCodeFromFileType("'ExJa'"))
    try require(chromium.paramDescriptor(forKeyword: direct)?.int32Value == 17)
    try require(chromium.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'JvSc'"))?.stringValue == script)
    let safari = BrowserFamily.safari.pageEvent(target: target, tab: tab, script: script)
    try require(safari.eventClass == NSHFSTypeCodeFromFileType("'sfri'"))
    try require(safari.eventID == NSHFSTypeCodeFromFileType("'dojs'"))
    try require(safari.paramDescriptor(forKeyword: direct)?.stringValue == script)
    try require(safari.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'dcnm'"))?.int32Value == 17)
    try require(BrowserFamily.safari.pagePermissionHint(8)?.contains("Show features for web developers") == true)
    try require(BrowserFamily.chromium.pagePermissionHint(8) == nil)
    try require(BrowserFamily.chromium.pagePermissionHint(12)?.contains("macuse_list") == true)
    try require(BrowserFamily.chromium.pagePermissionHint(13) != nil)
    for status in [-1728, -1719, -600] {
      try require(browserTargetError(status)?.code == .targetNotFound)
    }
    try require(browserTargetError(-1712) == nil, "A timeout is not proof that the target disappeared")
    try expectRPCError(.unknownOutcome, "missing page mutation reply") {
      _ = try browserPageReply(.null(), mutating: true)
    }
    try expectRPCError(.actionFailed, "missing page read reply") {
      _ = try browserPageReply(.null(), mutating: false)
    }
  }

  private static func checkBrowserMetadata() async throws {
    try checkBrowserPageEvents()
    for (pid, expected): (pid_t, ErrorCode) in [(getpid(), .targetChanged), (Int32.max, .targetNotFound)] {
      let (result, sent) = await browserWork { op in
        try op.checkTarget(pid: pid, birth: "stale", mutating: true)
      }
      try require(!sent)
      try expectRPCError(expected, "Browser identity changed before sending the event") { try result.get() }
    }
    let tinySnapshot = try axWalkLimits(["maxDepth": 1, "maxElements": 1])
    var scan = BrowserScan(maxDepth: tinySnapshot.maxDepth)
    for pid in 1...4000 {
      try require(scan.admit(AXUIElementCreateApplication(pid_t(pid)), depth: 24))
    }
    try require(scan.admit(AXUIElementCreateApplication(2), depth: 24))
    try require(!scan.truncated && scan.walked.isEmpty)
    scan.webAreaUrls = ["https://example.com/"]
    try require(scan.result(document: nil)["urlSource"] as? String == "AXURL")
    try require(!scan.admit(AXUIElementCreateApplication(4001), depth: 1))
    try require(scan.truncated && scan.result(document: nil)["url"] is NSNull)
    try require(scan.result(document: "https://example.com/")["urlSource"] as? String == "AXDocument")
    var expiredTabs = BrowserScan(maxDepth: 1, maxElements: 1, deadline: .now)
    expiredTabs.roleTabs = [AXUIElementCreateApplication(getpid())]
    let partial = expiredTabs.result(document: nil)
    try require(partial["truncated"] as? Bool == true && (partial["tabs"] as? [Object])?.isEmpty == true)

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
    try require(match == 1)
    let differentIndex = try correlatedBrowserWindow(target, [firstOnScreen, moved, otherTab, renamed])
    try require(differentIndex == 0)
    do {
      _ = try correlatedBrowserWindow(target, [moved, otherTab, renamed])
      throw TestFailure("Changed bounds, URL or title must refuse correlation.")
    } catch let error as RPCError {
      try require(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(target, [target, rounded])
      throw TestFailure("An ambiguous browser window must refuse correlation.")
    } catch let error as RPCError {
      try require(error.code == .ambiguousTarget)
    }
    do {
      // The hidden scripting window can claim index 1 while the intended window is first only on-screen.
      _ = try correlatedBrowserWindow(firstOnScreen, [firstOnScreen, target])
      throw TestFailure("Different scripting indices cannot disambiguate otherwise identical windows across Spaces.")
    } catch let error as RPCError {
      try require(error.code == .ambiguousTarget)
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
    try require(nativeMatch == 1)
    let fallbackMatch = try correlatedBrowserWindow(chromiumWithoutNative, [otherTab, nativeCandidate])
    try require(fallbackMatch == 1)
    // Audio-decorated NSWindow.title ("Example 🔊") with AXTitle ("Example - Audio playing - Google Chrome")
    // correlates via activeTabTitle when kCGWindowName is unavailable, and RTL/localized suffix works too.
    let chromiumAudioAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Audio playing - Google Chrome", nativeTitle: nil)
    let audioCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example \u{1F50A}", activeTabTitle: "Example")
    let audioMatch = try correlatedBrowserWindow(chromiumAudioAX, [otherTab, audioCandidate])
    try require(audioMatch == 1)
    let chromiumRtlAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Google Chrome - Example", nativeTitle: nil)
    let rtlMatch = try correlatedBrowserWindow(chromiumRtlAX, [otherTab, nativeCandidate])
    try require(rtlMatch == 1)
    // Browser scripting defaults to 4s without a deadline. With one, use the remaining
    // request-wide budget across multi-step batches. Consent prompts cap at 30s.
    let t0 = DispatchTime(uptimeNanoseconds: 10_000_000_000)
    try require(browserWorkBudgetMs(prompt: false, requestDeadline: nil, now: t0) == 4_000)
    try require(browserWorkBudgetMs(prompt: true, requestDeadline: nil, now: t0) == 30_000)
    let d2000 = requestWorkDeadline(2_000, now: t0)
    try require(browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0) == 1_500)
    // After 1,200 ms elapsed in an earlier step, only 300 ms remains on the request deadline.
    try require(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_200))
        == 300)
    // Once the request deadline is reached, refuse before dispatching browser work.
    try require(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_500))
        == nil)
    try require(
      browserWorkBudgetMs(prompt: false, requestDeadline: requestWorkDeadline(400, now: t0), now: t0)
        == 300)
    try require(
      browserWorkBudgetMs(
        prompt: false, requestDeadline: requestWorkDeadline(10_000, now: t0), now: t0) == 9_500)
    // AESendMessage takes 60 ticks per second; zero would disable its timeout.
    try require(browserTimeoutTicks(until: t0 - .milliseconds(1), now: t0) == 1)
    try require(browserTimeoutTicks(until: t0 + .milliseconds(1), now: t0) == 1)
    try require(browserTimeoutTicks(until: t0 + .milliseconds(999), now: t0) == 59)
    try require(browserTimeoutTicks(until: t0 + .milliseconds(1_250), now: t0) == 75)
    let distant = try requireValue(requestWorkDeadline((1 << 53) - 1, now: t0))
    try require(browserTimeoutTicks(until: distant, now: t0) == 1_106_804_643_822)
    let (expiredResult, expiredSent) = await browserWork(
      requestDeadline: DispatchTime.now() - .milliseconds(10)
    ) { _ in
      throw TestFailure("Expired request deadline must refuse before running browser work.")
    }
    try require(!expiredSent)
    if case .failure(let err as RPCError) = expiredResult {
      try require(err.code == .actionFailed)
    } else {
      throw TestFailure("Expected pre-dispatch actionFailed error for expired request deadline.")
    }
    try await checkBrowserCancellation()
    do {
      _ = try correlatedBrowserWindow(chromiumWithNative, [axOnlyCandidate])
      throw TestFailure("When kCGWindowName is present, correlation must require exact native title equality.")
    } catch let error as RPCError {
      try require(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [emptyCandidate, renamed])
      throw TestFailure("Empty or mismatched native titles must not match a suffixed Chromium AXTitle.")
    } catch let error as RPCError {
      try require(error.code == .targetChanged)
    }
    do {
      let otherSpaceNative = BrowserWindowSignature(
        index: 1, bounds: frame, url: target.url, title: "Example")
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [otherSpaceNative, nativeCandidate])
      throw TestFailure("Suffixed Chromium AXTitle correlation must still reject ambiguous windows across Spaces.")
    } catch let error as RPCError {
      try require(error.code == .ambiguousTarget)
    }
    print("Passed offline browser scan and window correlation")
  }

  private static func checkBrowserCancellation() async throws {
    // Hold the worker without touching a browser or invoking a permission prompt.
    for mutating in [false, true] {
      let release = DispatchSemaphore(value: 0)
      let (started, signal) = AsyncStream<BrowserOperation>.makeStream()
      let task = Task {
        await browserWork(prompt: !mutating) { operation in
          try operation.check(mutating: mutating)
          signal.yield(operation)
          signal.finish()
          guard release.wait(timeout: .now() + 3) == .success else {
            throw TestFailure("Browser cancellation did not release the caller")
          }
          try operation.check()
        }
      }
      defer {
        task.cancel()
        release.signal()
      }
      for await operation in started {
        if mutating {
          task.cancel()
          release.signal()
        } else {
          var position = CGPoint.zero
          var reads = [String]()
          do {
            _ = try axFrame(check: { try operation.check() }) { key in
              reads.append(key)
              task.cancel()
              return AXValueCreate(.cgPoint, &position)
            }
            throw TestFailure("Cancelled browser scan continued")
          } catch is CancellationError {}
          try require(reads == [kAXPositionAttribute])
        }
        let (result, sent) = await task.value
        try require(sent == mutating)
        if mutating {
          try result.get()
        } else {
          release.signal()
          guard case .failure(is CancellationError) = result else {
            throw TestFailure("Expected the pending browser read to cancel")
          }
        }
      }
    }
  }

  private static func checkRemoteViewDiagnostics() throws {
    try require(remoteViewDescription(role: kAXWindowRole, pid: 42)
      == "Window containing a remote/out-of-process view (pid 42)")
    for role in [kAXSheetRole, kAXPopoverRole] {
      try require(remoteViewDescription(role: role, pid: 42)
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
    try require(host.pid == hostPid && host.birthToken == nil && remoteBirths.isEmpty)
    let remote = store(remotePid)
    let birth = try processBirthToken(pid: remotePid)
    try require(remote.pid == remotePid && remote.birthToken == birth)
    try require(remoteBirths.keys.count == 1 && (remoteBirths[remotePid] ?? nil) == birth)
    print("Passed offline AX process pins: actual element PID and remote-only birth token")
  }

  private static func checkDisplayRects() throws {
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

  private static func checkWindowTiles() throws {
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
      visibleFrame: CGRect(x: -1280, y: 25, width: 1280, height: 751), scaleFactor: 1, isMain: false)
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
    let result = try fill.apply(on: screens, readFrame: { current }, canSet: { _ in true }, write: write)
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
      visibleFrame: CGRect(x: 1440, y: 24, width: 1920, height: 1176), scaleFactor: 1, isMain: false)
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
    try expectRPCError(.targetNotFound, "an unavailable display must not fall back to the window's display") {
      _ = try center.apply(
        on: [secondary], readFrame: { secondary.visibleFrame }, canSet: { _ in true }, write: write)
    }
    try expectRPCError(.invalidArgument, "unrecognized tile") { _ = try WindowTile(["position": "full"]) }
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
        _ = try corner.apply(on: screens, readFrame: { current }, canSet: { _ in true }) { key, value in
          if partial && key == kAXPositionAttribute {
            throw RPCError(.unknownOutcome, "AXPosition timed out.")
          }
          try write(key, value)
          if key == kAXSizeAttribute { current.size.width = 800 }
        }
        throw TestFailure("Expected a constrained or partially applied tile")
      } catch let error as RPCError {
        try require(error.code == (partial ? .unknownOutcome : .verificationFailed))
        let details = error.details as? Object
        try require(details?["verified"] as? Bool == false && details?["displayId"] as? UInt32 == 1)
        try require((details?["frame"] as? Object)?["width"] as? CGFloat == 800)
        try require((details?["requestedFrame"] as? Object)?["width"] as? CGFloat == 720)
        try require(writes == (partial ? [kAXSizeAttribute] : [kAXSizeAttribute, kAXPositionAttribute]))
      }
    }
    var readable: CGRect? = secondary.visibleFrame
    do {
      _ = try center.apply(on: screens, readFrame: { readable }, canSet: { _ in true }) { _, _ in
        readable = nil
      }
      throw TestFailure("A missing readback must not reuse the old or requested frame")
    } catch let error as RPCError {
      let details = error.details as? Object
      try require(error.code == .verificationFailed && details?["verified"] as? Bool == false)
      try require(details?["frame"] is NSNull && details?["displayId"] is NSNull)
    }
  }

  private static func checkAXLines() throws {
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
    let controls = "\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"
    let escaped = #"\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"#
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
    try require(!extrasMultiline.contains("\n"), "Extras line must stay single-line: \(extrasMultiline)")
    try require(
      extrasMultiline
        == #"[e3] MenuBarAgent pid=44 "Bluetooth" id="com.apple.menuextra.bluetooth" (AXPress, Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null))"#,
      "Extras multiline action escape: \(extrasMultiline)")
  }

  nonisolated private static func expectInvalidArg(_ block: () throws -> Void, _ label: String) throws {
    do {
      try block()
      throw TestFailure("Expected invalid_argument for \(label)")
    } catch let error as RPCError {
      try require(
        error.code == .invalidArgument,
        "Expected invalid_argument for \(label), got \(error.code.rawValue)")
    } catch {
      throw TestFailure("Expected RPCError for \(label), got \(error)")
    }
  }

  private static func checkTextMatchingAndFilters() throws {
    // Empty query always fails across all modes and case settings, even against empty candidates.
    for mode in [TextMatchMode.contains, .exact, .prefix] {
      for caseSensitive in [false, true] {
        try require(
          !matchesText(["", "Save", nil], query: "", mode: mode, caseSensitive: caseSensitive),
          "Empty query must not match for \(mode) caseSensitive=\(caseSensitive)")
      }
    }

    // Candidates are tested individually, never concatenated.
    try require(!matchesText(["Save", "As"], query: "Save As", mode: .contains, caseSensitive: false))
    try require(!matchesText(["Save", "As"], query: "veA", mode: .contains, caseSensitive: false))

    // Case-insensitive modes (observe).
    try require(matchesText([nil, "Save As"], query: "ave a", mode: .contains, caseSensitive: false))
    try require(!matchesText(["Save As"], query: "save", mode: .exact, caseSensitive: false))
    try require(matchesText(["Save", "Save As"], query: "save", mode: .exact, caseSensitive: false))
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
    try require(!exactButton.matches(role: "AXRadioButton", candidates: ["Save", nil, "AXRadioButton"]))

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

  private static func checkWaitPredicates() throws {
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
      !prefixWithTitle.matches(title: "Export PDF", desc: nil, id: "doc-1", value: nil, enabled: true))
    try require(
      !prefixWithTitle.matches(title: "Export", desc: nil, id: "my-doc-1", value: nil, enabled: true))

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
    for nonElementKind in ["window_present", "window_absent", "title_contains", "document_contains"]
    {
      try expectInvalidArg(
        { _ = try WaitPredicate(["text": "Save", "matchMode": "exact"], kind: nonElementKind) },
        "matchMode on \(nonElementKind)")
    }
    print("Passed offline WaitPredicate matchMode and strict validation checks")
  }

  private static func checkLiveCrops() throws {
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
    attrs.merge(AXBatch.identity + [kAXChildrenAttribute], [
      kAXWindowRole as CFString, kCFNull, [] as CFArray,
    ])
    tree.cachedPrefix[root] = attrs
    tree.walk(root, depth: 0, indent: 0, web: false)
    try require(tree.visitedCount == 1 && !tree.truncated)
    try expectRPCError(.targetNotFound, "completed crop miss") { _ = try selector.cropMatch(in: tree) }
    tree.lazyWebPending = true
    try expectRPCError(.actionFailed, "unloaded web area") { _ = try selector.cropMatch(in: tree) }
    tree.lazyWebPending = false
    tree.truncation.record(.timeout)
    try expectRPCError(.actionFailed, "incomplete crop scan") { _ = try selector.cropMatch(in: tree) }
    for bad: Object in [
      [:], ["text": ""], ["role": kAXButtonRole, "matchMode": "prefix"],
      ["ocr": "Show"], ["text": "Show", "childRole": kAXSheetRole],
      ["text": "Show", "within": ["text": "Berlin"]],
    ] {
      try expectInvalidArg({
        let invalid: Object = ["observeOptions": ["cropRef": bad]]
        try ActObservePlan(invalid).validatePreDispatch(
          topParams: invalid, target: target, surface: nil, priorWindow: nil, store: store)
      }, "invalid post-action crop \(bad)")
    }
    for conflict: Object in [
      ["displayId": 2], ["scope": "menubar"], ["scope": "dock"],
      ["cropRect": ["x": 0, "y": 0, "width": 10, "height": 10]],
    ] {
      try expectInvalidArg({ _ = try ObserveGeometry(conflict.merging(["cropRef": ref]) { _, v in v }) },
        "incompatible crop options \(conflict)")
    }
  }

  private static func checkLiveActionRefs() async throws {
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
      attrs.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute], [
        kAXTextAreaRole as CFString, kCFNull, kCFNull, try axError(error), NSAttributedString(string: rich),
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
    unreadable.merge(AXBatch.identity + AXBatch.textLabels + [kAXValueAttribute], [
      kAXTextAreaRole as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, try axError(.failure),
    ])
    try expectRPCError(.actionFailed, "unreadable value could conceal another match") {
      _ = try textOnly.matches(&unreadable)
    }

    // Calculator buttons can have no usable subrole or attributed description.
    // A failed subrole must not authorize reading or matching the value.
    let eight = try selector(["role": kAXButtonRole, "text": "8"])
    var button = AXBatch(AXUIElementCreateApplication(pid), [])
    button.merge(AXBatch.identity + AXBatch.labels, [
      kAXButtonRole as CFString, try axError(.failure), "8" as CFString, kCFNull,
      try axError(.failure), kCFNull, kCFBooleanTrue,
    ])
    let hit = try eight.matches(&button)
    try require(hit && !button.canReadValue)
    try expectRPCError(.actionFailed, "preserve raw subrole error") {
      _ = try button.checked(kAXSubroleAttribute)
    }
    button.merge([kAXTitleAttribute, kAXValueAttribute, kAXEnabledAttribute], [
      "Other" as CFString, "8" as CFString, try axError(.cannotComplete),
    ])
    let miss = try eight.matches(&button)
    try require(!miss)
    button.merge([kAXTitleAttribute], ["8" as CFString])
    try expectRPCError(.actionFailed, "matching button readiness") { _ = try eight.matches(&button) }
    button.merge(AXBatch.textLabels, nil, status: .failure)
    try expectRPCError(.actionFailed, "whole metadata batch failed") { _ = try eight.matches(&button) }
    try button.merge([kAXRoleAttribute, kAXChildrenAttribute], [axError(.failure), axError(.failure)])
    try expectRPCError(.actionFailed, "missing role") { _ = try eight.matches(&button) }
    var truncation = TruncationTracker()
    _ = button.children(truncation: &truncation)
    try require(truncation.reasons == [.axError])

    var births = [pid_t: String?]()
    func element(_ pid: pid_t, enabled: Bool) -> StoredElement {
      StoredElement(el: AXUIElementCreateApplication(pid), role: kAXButtonRole, enabled: enabled,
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
      let candidate = try lookup.candidate(for: ref, in: scan, parentDocument: parent, document: document)
      try require(candidate == nil && lookup.error.code == expected,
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
    try expectRPCError(.actionFailed, "cannot prove unique") { _ = try ref.uniqueMatch(in: partial) }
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

  private static func checkDragActions(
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
        for: actions, baseTarget: target, store: store, priorWindow: prior).drags[1]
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
    try require(end.to.element?.el == other.elements["e1"]?.el && end.destination.id == other.windowId)
    _ = try plan(["fromRef": ax, "toX": 1, "toY": 2])
    _ = try plan(["fromX": 1, "fromY": 2, "toRef": visual])
    let global = try plan(["fromX": 1, "fromY": 2, "toX": 3, "toY": 4], target: [:])
    let explicit = try plan(["fromRef": "e1", "toRef": "e2"], prior: menu)
    try require(global == nil && explicit == nil)
    for target: Object in [[:], ["displayId": 1], ["scope": "dock", "snapshotId": "dock"]] {
      try expectInvalidArg({ _ = try plan(paired, target: target) }, "live endpoints outside a window")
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
        id: prior.windowId, cg: nil, role: kAXWindowRole, title: nil, document: prior.windowDocument,
        frame: prior.windowFrame?.offsetBy(dx: 80, dy: 40), minimized: false,
        focused: false, main: true, parentWindowId: nil, parentEl: nil)
    }
    let a = moved(snapshot), b = moved(other)
    let live = try requireValue(plan(["fromRef": visual, "toRef": ax], prior: snapshot))
    try live.validateSnapshots(source: a, end: a)
    let liveAcross = try requireValue(plan(["fromRef": ax, "toRef": visual, "toSnapshotId": destination], prior: snapshot))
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

  private static func checkVisualDrags() async throws {
    @Sendable func window(
      _ id: CGWindowID, width: CGFloat = 500, x: CGFloat = 300, doc: String = "board",
      parent: NativeWindow? = nil
    ) -> NativeWindow {
      let cg = CGEntry(
        id: id, pid: getpid(), frame: CGRect(x: x, y: 200, width: width, height: 400),
        layer: 0, zOrder: nil, onScreen: true, name: nil)
      return NativeWindow(
        app: NativeApp(pid: getpid()), birth: "fixture", el: AXUIElementCreateApplication(getpid()),
        id: id, cg: cg, role: parent == nil ? kAXWindowRole : kAXSheetRole, title: nil, document: doc,
        frame: CGRect(x: x, y: 200, width: 500, height: 400), minimized: false,
        focused: false, main: true, parentWindowId: parent?.id, parentEl: parent?.el)
    }
    func line(_ text: String, _ x: CGFloat, _ y: CGFloat = 100) -> OCRMatch {
      OCRMatch(text: text, confidence: 1, frame: CGRect(x: x, y: y, width: 40, height: 12))
    }
    let source = window(7), other = window(8)
    let card = OCRQuery(text: "Card", sameRowAs: "Staging", sameColumnAs: "Queue")
    let drop = OCRQuery(text: "Drop", sameRowAs: "Staging", sameColumnAs: "Ready")
    let deadline = ContinuousClock.now + .seconds(10)
    var frames = [CGWindowID]()
    var current = source
    func attempt(_ destination: NativeWindow, _ lines: [OCRMatch]) async throws -> (OCRMatch, OCRMatch)? {
      try await LiveDrag.visualPair(
        from: source, query: card, to: destination, destination: drop, deadline: deadline,
        checkPresentation: { try validateOCRFrame(current, $0) }
      ) { window in
        frames.append(try requireValue(window.id))
        return OCRPage(lines: lines)
      }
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
      if sheet { action["toRef"] = ["ocr": "Drop", "childRole": kAXSheetRole] }
      else { action["toWindowId"] = 8 }
      let drag = try LiveDrag(action, prior: nil, store: SnapshotStore())
      let captures = TestCounter()
      return try await drag.resolve(
        target: ["windowId": 7], pinned: nil, deadline: .now + .seconds(2),
        resolveWindow: { target, role in
          let x: CGFloat = captures.value < 2 ? 300 : 450
          let parent = try window(target.integer("windowId"), x: x)
          let id: CGWindowID = role == nil ? try requireValue(parent.id) : 8
          return window(id, x: x, doc: captures.value >= 2 && changedDocument == id ? "replacement" : "board",
            parent: role == nil ? nil : parent)
        },
        checkPresentation: { _ in },
        capture: { w in
          let count = captures.increment()
          let label = w.id == 7 ? "Card" : "Drop"
          return OCRPage(lines: count <= 2 && label == missing ? [] : [line(label, count <= 2 ? 5 : 25)])
        })
    }
    for (missing, sheet) in [("Card", false), ("Drop", false), ("Drop", true)] {
      let resolved = try await afterMiss(missing: missing, sheet: sheet)
      try require(resolved.from.window.frame?.minX == 450 && resolved.to.window.frame?.minX == 450)
      try require(resolved.from.visual?.match.frame.minX == 25 && resolved.to.visual?.match.frame.minX == 25)
    }
    for changed: CGWindowID in [7, 8] {
      do {
        _ = try await afterMiss(missing: "Drop", changedDocument: changed)
        throw TestFailure("Retargeted a different document after an OCR miss")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
    }
  }

  private static func checkRowActions(snapshot: WindowSnapshot) throws {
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
    try preflight(["type": "read_rows", "columns": [1, "Name"], "rowScope": "visible", "where": criteria])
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
      ["columns": [-1]], ["columns": [0.5]], ["columns": [NSDecimalNumber(string: "1.000000000000000001")]],
    ] {
      try expectInvalidArg({ try preflight(read.merging(bad) { _, v in v }) }, "read_rows \(bad)")
    }
    for bad: Any in [
      [], criteria[0], [["column": "Name"]], [["text": "Prod"]], [["column": true, "text": "x"]],
      [["column": -1, "text": "x"]], [["column": "", "text": "x"]],
      [["column": 0, "text": "", "matchMode": "prefix"]], [["column": 1, "text": "", "matchMode": "contains"]],
      [["column": 1, "text": "x", "matchMode": "regex"]],
      [criteria[0], ["column": 0, "text": "x", "role": "AXCell"]],
    ] {
      try expectInvalidArg({ try preflight(["type": "read_rows", "where": bad]) }, "read_rows where \(bad)")
      try expectInvalidArg({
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
      try expectInvalidArg({ _ = try LiveActionRef(["type": kind, "ref": ["ocr": "Staging"]]) }, kind)
    }
  }

  private static func checkRecycledRows() async throws {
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
          kAXRoleAttribute: kAXRowRole, kAXTitleAttribute: row == target.wrappedValue ? title : "Other",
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
    try await writeSelectedRows(rows, changes: rows.map { ($0, true) }, reader: reader, named: indexed) {
      row, _, _ in writes.append(row)
    }
    try require(writes == rows)
    let pending = Array(rows.dropFirst().dropLast())
    try require(reads == Array(rows.dropLast()) + pending, "Row reads: \(reads.count)")

    func expectNoWrite(
      _ expected: ErrorCode, _ requested: [AXUIElement], _ named: [LiveRowMatch], reader: AXTableRows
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
    try expectRPCError(.actionFailed, "expired clear must not skip the deadline") { _ = try expired.resolve([]) }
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
      fixture.withLock { $0.title = "Staging East" }  // Recycled during setup, before even the first deselection.
      try await expectNoWrite(.targetChanged, [target], named, reader: reader)
      fixture.withLock { $0.title = "Staging West" }
      writes.removeAll()
      do {
        try await writeSelectedRows(
          [target], changes: [(old, false), (target, true)], reader: reader, named: named
        ) { row, _, _ in
          writes.append(row)
          fixture.withLock { $0.title = "Staging East" }  // Deselecting recycles the same handle and slot.
        }
        throw TestFailure("Selected the replacement row")
      } catch let error as RPCError {
        try require(error.code == .targetChanged && writes == [old])
      }
    }
  }

  private static func checkVisualPointers() throws {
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
    let hit = OCRMatch(text: "Next step", confidence: 0.93, frame: CGRect(x: 12, y: 50, width: 71, height: 18))
    let parent = window(sheet: false), sheet = window(sheet: true)
    let visual = VisualPointer(match: hit, parent: parent, window: sheet, childRole: ref.childRole)
    let coordinates = visual.coordinates(params)
    let x = try coordinates.number("x"), y = try coordinates.number("y")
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

  private static func checkOCRPresentationRetry() async throws {
    let pid = getpid(), root = AXUIElementCreateApplication(pid)
    let bounds = CGRect(x: 300, y: 200, width: 500, height: 400)
    func window(_ presentation: CGRect, ax: CGRect? = nil, doc: String = "initial") -> NativeWindow {
      let cg = CGEntry(id: 7, pid: pid, frame: presentation, layer: 0, zOrder: nil, onScreen: true, name: nil)
      return NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: root, id: cg.id, cg: cg,
        role: kAXWindowRole, title: "Board", document: doc, frame: ax ?? bounds,
        minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    }
    let opening = window(bounds.insetBy(dx: 4, dy: 2))
    let stable = window(bounds)
    let moved = window(bounds, ax: bounds.offsetBy(dx: 5, dy: 0))
    let selector = try requireValue(LiveActionRef(["type": "click", "ref": ["ocr": "Card"]]))
    var captures = 0
    do {
      _ = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .milliseconds(100),
        resolveWindow: { _, _ in stable }
      ) { _, _, _ in
        captures += 1
        if captures == 1 { throw OCRFrameChanged() }
        try await Task.sleep(for: .seconds(2))
        throw TestFailure("A retried OCR capture received a fresh budget")
      }
      throw TestFailure("Expired visual lookup succeeded")
    } catch let error as RPCError {
      try require(error.code == .targetNotFound && captures == 2)
    }
    func lookup(
      during: NativeWindow, next: NativeWindow, afterMiss: NativeWindow? = nil
    ) async throws -> VisualPointer {
      captures = 0
      let windows = OSAllocatedUnfairLock(initialState: [opening, next, afterMiss].compactMap { $0 }.makeIterator())
      let result = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .seconds(2),
        resolveWindow: { _, _ in try requireValue(windows.withLock { $0.next() }) }
      ) { _, window, query in
        captures += 1
        let hit = OCRMatch(text: "Card", confidence: 1, frame: CGRect(x: captures * 10, y: 0, width: 5, height: 5))
        let page = OCRPage(lines: captures == 2 && afterMiss != nil ? [] : [hit])
        try await checkOCRPresentation(window, current: { _ in during.cg }) { target in
          try require(target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid)
          try require(window.cg?.frame == opening.cg?.frame, "Stable frames need no extra AX lookup")
          return during
        }
        return try page.uniqueMatch(query)
      }
      guard case .visual(let pointer) = result.match else { throw TestFailure("Missing visual match") }
      return pointer
    }
    let result = try await lookup(during: stable, next: stable)
    try require(captures == 2 && result.match.frame.minX == 20 && sameOCRWindow(result.window, stable))
    try expectRPCError(.targetChanged, "Presentation changed after lookup") {
      try result.validate { _, _ in opening }
    }
    // An ordinary miss leaves no point to protect. The next frame must use the new AX bounds.
    let later = try await lookup(during: stable, next: stable, afterMiss: moved)
    try require(captures == 3 && later.match.frame.minX == 30 && sameOCRWindow(later.window, moved))
    for (during, next) in [(moved, stable), (stable, moved), (window(bounds, doc: "new"), stable)] {
      do {
        _ = try await lookup(during: during, next: next)
        throw TestFailure("Retried a different window, document or AX frame")
      } catch let error as RPCError { try require(error.code == .targetChanged && captures == 1) }
    }
  }

  private static func checkLiveLookupTransitions() async throws {
    let pid = getpid()
    let el = AXUIElementCreateApplication(pid)
    let window = NativeWindow(
      app: NativeApp(pid: pid), birth: try processBirthToken(pid: pid), el: el, id: 7, cg: nil,
      role: kAXWindowRole, title: "Browser", document: "about:blank", frame: nil,
      minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    // A batch can expire between resolving the table and starting AXRows work.
    var births = [pid_t: String?]()
    let table = StoredElement(
      el: el, role: kAXTableRole, enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &births)
    for kind in ["read_rows", "select_rows"] {
      let dispatch = ActionDispatch()
      var action: Object = ["type": kind, "allowFocus": false]
      if kind == "select_rows" { action["rowRefs"] = [["text": "Staging"]] }
      do {
        _ = try await dispatchAction(
          kind, action, window, SnapshotStore(), dispatch, liveMatch: .element(table),
          requestDeadline: .now(), onElement: { _ in })
        throw TestFailure("\(kind) ignored the expired request")
      } catch let error as RPCError {
        try require(error.code == .actionFailed && error.axError == nil && !dispatch.sent)
      }
    }
    let ref = try requireValue(LiveActionRef(["type": "press", "ref": ["text": "Reload"]]))
    let attempts = TestCounter()
    do {
      _ = try await ref.resolve(
        target: ["pid": Int32.max], pinned: nil, prior: nil, deadline: .now + .seconds(1),
        resolveWindow: { params, _ in
          attempts.increment()
          _ = try Discovery().resolveApp(params)
          throw TestFailure("Unexpected running process")
        })
      throw TestFailure("Dead PID resolved")
    } catch let error as RPCError {
      try require(error.code == .targetNotFound && attempts.value == 1 && !error.message.contains("Timed out"))
    }
    var button = AXBatch(el, [])
    button.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
      kAXButtonRole as CFString, kCFNull, "Reload" as CFString, kCFNull, kCFNull,
      kCFNull, kCFBooleanTrue, kCFNull, kCFNull,
    ])
    let now = ContinuousClock.now
    var chrome = try Tree(
      projection: AXProjection([:]), focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: pid, liveRef: ref, now: { now })
    chrome.cachedPrefix[el] = button
    func lookup(
      _ wake: ContinuousClock.Instant?, refreshed: AXBatch? = nil, lazyHost: Bool = true
    ) async throws -> StoredElement? {
      var until = wake
      let scan = try await chrome.collect(
        root: el, window: window, web: false, manual: false, lazyWebWakeUntil: &until,
        isLazyHost: { _ in lazyHost }, readEmptyWebArea: { [seed = refreshed.map(AXBatch.Seed.init)] element in
          guard let attrs = seed?.makeBatch() else {
            TestFailure.record(TestFailure("Unexpected web area read"))
            return AXBatch(element, [])
          }
          return attrs
        }, wakeLazyAX: { _ in wake != nil })
      try require(!scan.truncated && !scan.liveMatches.isEmpty)
      return try ref.uniqueMatch(in: scan)
    }
    let missing = try await lookup(nil)
    let expired = try await lookup(now - .seconds(1))
    try require(missing == nil && expired == nil,
      "A missing document renderer cannot establish uniqueness, even after wake grace")
    let native = try await lookup(nil, lazyHost: false)
    try require(native != nil)

    let area = AXUIElementCreateApplication(Int32.max)
    let pageButton = AXUIElementCreateApplication(Int32.max - 1)
    var web = AXBatch(area, [])
    web.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
      "AXWebArea" as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull,
      kCFBooleanTrue, kCFNull, [] as CFArray,
    ])
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    chrome.cachedPrefix[area] = web
    let unknown = try await lookup(nil, refreshed: web)
    web.merge([kAXLoadedAttribute], [kCFBooleanFalse])
    let loading = try await lookup(now - .seconds(1), refreshed: web)
    // A populated sibling cannot clear a pending area.
    let sibling = AXUIElementCreateApplication(Int32.max - 2)
    var populated = AXBatch(sibling, [])
    populated.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
      "AXWebArea" as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, kCFBooleanTrue, kCFNull, [pageButton] as CFArray,
    ])
    var body = AXBatch(pageButton, [])
    body.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
      kAXGroupRole as CFString, kCFNull, kCFNull, kCFNull, kCFNull, kCFNull, kCFBooleanTrue, kCFNull, [] as CFArray,
    ])
    chrome.cachedPrefix[sibling] = populated
    chrome.cachedPrefix[pageButton] = body
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[sibling, area] as CFArray])
    let mixed = try await lookup(nil, refreshed: web)
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    try require(unknown == nil && loading == nil && mixed == nil)
    web.merge([kAXLoadedAttribute], [kCFBooleanTrue])
    let blank = try await lookup(now + .seconds(1), refreshed: web)
    try require(blank != nil, "Loaded empty content must not delay a unique chrome control")

    // A page button appeared between reading the empty area and checking AXLoaded.
    web.merge([kAXChildrenAttribute], [[pageButton] as CFArray])
    chrome.cachedPrefix[pageButton] = button
    do {
      _ = try await lookup(nil, refreshed: web)
      throw TestFailure("A newly published duplicate must prevent dispatch")
    } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

    func recheck(_ key: String, _ value: CFTypeRef) throws -> ErrorCode? {
      var attrs = button
      attrs.merge([key], [value])
      do { try ref.recheck(&attrs); return nil }
      catch let error as RPCError { return error.code }
    }
    var invalid = AXError.invalidUIElement
    let recycled = try recheck(kAXRoleAttribute, requireValue(AXValueCreate(.axError, &invalid)))
    let relabeled = try recheck(kAXTitleAttribute, "Stop" as CFString)
    let disabled = try recheck(kAXEnabledAttribute, kCFBooleanFalse)
    var hoverButton = button
    hoverButton.merge([kAXEnabledAttribute], [kCFBooleanFalse])
    let hover = try requireValue(LiveActionRef(["type": "hover", "ref": ["text": "Reload"]]))
    try hover.recheck(&hoverButton)
    var denied = AXError.apiDisabled
    let permission = try recheck(kAXRoleAttribute, requireValue(AXValueCreate(.axError, &denied)))
    try ref.recheck(&button)
    try require(permission == .permissionDenied)
    try require([recycled, relabeled, disabled].allSatisfy { $0 == .targetNotFound },
      "Expected a fresh lookup for stale, relabeled and disabled controls: \([recycled, relabeled, disabled])")
  }

  private static func checkOuterTableLookup() throws {
    guard let read = try LiveActionRef(["type": "read_rows"]),
      let select = try LiveActionRef(["type": "select_rows", "rowRefs": []])
    else { throw TestFailure("Row actions without refs must resolve the outer table") }
    let snapshot = try LiveActionRef(["type": "read_rows", "ref": "e1"])
    let unrelated = try LiveActionRef(["type": "click", "x": 1, "y": 2])
    try require(snapshot == nil && unrelated == nil)

    let window = AXUIElementCreateApplication(getpid())
    let table = AXUIElementCreateApplication(Int32.max)
    let nested = AXUIElementCreateApplication(Int32.max - 1)
    let outline = AXUIElementCreateApplication(Int32.max - 2)
    func node(_ el: AXUIElement, _ role: String, _ children: [AXUIElement], enabled: Bool = true)
      -> AXBatch
    {
      var attrs = AXBatch(el, [])
      attrs.merge(AXBatch.identity + [kAXEnabledAttribute, kAXChildrenAttribute], [
        role as CFString, kCFNull, enabled as CFBoolean, children as CFArray,
      ])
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
    let match = try read.uniqueMatch(in: single)
    try require(single.visitedCount == 2 && match?.el == table)
    let explicit = try requireValue(LiveActionRef(["type": "read_rows", "ref": ["role": kAXTableRole]]))
    try expectRPCError(.ambiguousTarget, "explicit refs include nested tables") {
      _ = try explicit.uniqueMatch(in: scan(explicit, [table]))
    }
    let disabled = try scan(select, [outline])
    let unavailable = try select.uniqueMatch(in: disabled)
    try require(!disabled.truncated && disabled.liveMatches.first?.el == outline && unavailable == nil)
    try expectRPCError(.ambiguousTarget, "disabled sibling outlines still count") {
      _ = try select.uniqueMatch(in: scan(select, [table, outline]))
    }
    try expectRPCError(.actionFailed, "incomplete sibling scan cannot prove uniqueness") {
      _ = try select.uniqueMatch(in: scan(select, [table, outline], limit: 2))
    }
    var recycled = node(table, kAXGroupRole, [])
    try expectRPCError(.targetNotFound, "table changed before dispatch") { try read.recheck(&recycled) }
  }

  private static func checkWalkBudgetsAndTruncation() async throws {
    // Unfiltered vs filtered maxDepth and visitLimit decoupling.
    let unfiltered = try AXProjection([:])
    try require(unfiltered.maxDepth == 24)
    try require(unfiltered.effectiveVisitLimit() == 8_000)
    try require(unfiltered.effectiveVisitLimit(hasPredicate: true) == 50_000)

    let unfilteredLarge = try AXProjection(["maxElements": 1000])
    try require(unfilteredLarge.maxDepth == 24)
    try require(unfilteredLarge.effectiveVisitLimit() == 12_000)

    let filteredByQuery = try AXProjection(["query": "Authorize", "maxElements": 30])
    try require(filteredByQuery.maxDepth == 48)
    try require(filteredByQuery.effectiveVisitLimit() == 50_000)

    let filteredByRole = try AXProjection(["role": "AXButton", "maxElements": 10])
    try require(filteredByRole.maxDepth == 48)
    try require(filteredByRole.effectiveVisitLimit() == 50_000)

    let filteredExplicitDepth = try AXProjection(["query": "Authorize", "maxDepth": 24])
    try require(filteredExplicitDepth.maxDepth == 24)
    try require(filteredExplicitDepth.effectiveVisitLimit() == 50_000)

    let waitProjection = try AXProjection(["compact": false], defaultFilteredDepth: true)
    try require(waitProjection.maxDepth == 48)
    try require(waitProjection.effectiveVisitLimit(hasPredicate: true) == 50_000)

    // Deterministic AXProjection equality for diffFromSnapshotId.
    let queryDefault = try AXProjection(["query": "Save"])
    let queryDepth48 = try AXProjection(["query": "Save", "maxDepth": 48])
    let queryDepth24 = try AXProjection(["query": "Save", "maxDepth": 24])
    let roleDefault = try AXProjection(["role": "AXButton"])
    let roleDepth48 = try AXProjection(["role": "AXButton", "maxDepth": 48])
    let unfilteredDepth24 = try AXProjection(["maxDepth": 24])
    let unfilteredDepth48 = try AXProjection(["maxDepth": 48])
    try require(queryDefault == queryDepth48)
    try require(queryDefault != queryDepth24)
    try require(roleDefault == roleDepth48)
    try require(unfiltered == unfilteredDepth24)
    try require(unfiltered != unfilteredDepth48)

    // Observe scan deadline derivation and validation.
    let baseTime = ContinuousClock().now
    let defaultDeadline = try observeScanDeadline([:], now: baseTime)
    try require(defaultDeadline == baseTime.advanced(by: .milliseconds(AXWalkDefaults.observeScanBudgetMs)))
    let explicitDeadline = try observeScanDeadline(["timeoutMs": 3000], now: baseTime)
    try require(explicitDeadline == baseTime.advanced(by: .milliseconds(2500)))
    let shortDeadline = try observeScanDeadline(["timeoutMs": 250], now: baseTime)
    try require(shortDeadline == baseTime.advanced(by: .milliseconds(188)))
    let minDeadline = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    try require(minDeadline == baseTime.advanced(by: .milliseconds(1)))
    // Monotonicity across key adjacent inputs (no cliff at 500 -> 501 or 2000 -> 2001).
    let keyTimeouts = [100, 500, 501, 1000, 2000, 2001, 5000, 20000]
    var previousDeadline: ContinuousClock.Instant?
    for timeoutMs in keyTimeouts {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      try require(current > baseTime && current <= baseTime.advanced(by: .milliseconds(timeoutMs)))
      if let previousDeadline {
        try require(
          current > previousDeadline,
          "Expected observeScanDeadline to increase strictly at timeoutMs=\(timeoutMs)")
      }
      previousDeadline = current
    }
    var prevSweep = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    for timeoutMs in 2...2500 {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      try require(
        current >= prevSweep,
        "Expected observeScanDeadline to stay monotonic at timeoutMs=\(timeoutMs)")
      prevSweep = current
    }
    try expectInvalidArg({ _ = try observeScanDeadline(["timeoutMs": 0], now: baseTime) }, "zero timeoutMs")
    try expectInvalidArg({ _ = try observeScanDeadline(["timeoutMs": -5], now: baseTime) }, "negative timeoutMs")

    // Canonical TruncationReason raw values, ordering, deduplication, and merge.
    var tracker = TruncationTracker()
    try require(!tracker.isTruncated && tracker.rawValues.isEmpty)
    tracker.record(.maxDepth)
    tracker.record(.visitLimit)
    tracker.record(.maxDepth)
    var second = TruncationTracker()
    second.record(.visitLimit)
    second.record(.maxElements)
    second.record(.timeout)
    second.record(.axError)
    tracker.merge(second)
    try require(tracker.isTruncated)
    try require(
      tracker.rawValues == ["max_depth", "visit_limit", "max_elements", "timeout", "ax_error"],
      "Unexpected truncation reasons: \(tracker.rawValues)")

    // waitMatch / Tree with predicate must NOT cap at 600 non-matching elements.
    let predicate = try WaitPredicate(
      ["role": "AXButton", "title": "Authorize"], kind: "element_present")
    let dummyEl = AXUIElementCreateApplication(0)
    var waitTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: predicate, maxRecords: 600)
    try require(waitTree.visitLimit == 50_000)
    for i in 0..<700 {
      let role = i.isMultiple(of: 2) ? "AXStaticText" : "AXButton"
      let visible = waitTree.project(
        dummyEl, role: role, inWeb: true, childCount: 0, indent: 0, selectableRows: false)
      try require(!visible)
    }
    try require(waitTree.projectedCount == 0)
    try require(!waitTree.truncated && waitTree.truncatedReasons.isEmpty)
    try require(!waitTree.checkBudget())

    // The invalid element fails every attempted read. Projection-only slots must stay unread.
    let rowQuery = try AXProjection([
      "query": "AXRow", "matchMode": "exact", "includeBounds": true, "interactiveOnly": true,
    ])
    var queryTree = Tree(
      projection: rowQuery,
      focused: nil, menu: false, renderLines: true, markWindow: nil, hostPid: getpid())
    queryTree.waitPrefix = [:]
    let missed = queryTree.project(
      dummyEl, role: kAXCellRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
    try require(!missed && queryTree.projectedCount == 0 && !queryTree.truncated)
    let rejected = try requireValue(queryTree.waitPrefix?[dummyEl])
    try require(rejected.didRead(kAXTitleAttribute))
    do {
      _ = try rejected.checked(kAXTitleAttribute)
      throw TestFailure("The query must check the label before rejecting the cell")
    } catch is RPCError {}
    for key in [kAXPositionAttribute, kAXFocusedAttribute, kAXIndexAttribute, kAXSelectedAttribute] {
      try require(!rejected.didRead(key), "Unexpected projection read: \(key)")
    }
    let hit = queryTree.project(
      dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
    try require(hit && queryTree.projectedCount == 1 && queryTree.records.first?.ref == "e1")

    // Annotation alone needs interactivity, even with no filter or compact wrappers.
    var annotated = try Tree(
      projection: AXProjection(["compact": false]), focused: nil, menu: false, renderLines: false,
      markWindow: (AXUIElementCreateSystemWide(), .zero), hostPid: getpid())
    var row = AXBatch(dummyEl, [])
    var point = CGPoint(x: 8, y: 12)
    var size = CGSize(width: 80, height: 22)
    try row.merge(AXBatch.geometry, [requireValue(AXValueCreate(.cgPoint, &point)), requireValue(AXValueCreate(.cgSize, &size))])
    for selectable in [false, true] {
      let visible = annotated.project(
        dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0,
        selectableRows: selectable, base: row)
      try require(visible && annotated.records.last?.fields["settable"] as? Bool == false)
      try require(annotated.records.last?.fields["actions"] as? [String] == [])
    }
    try require(annotated.marks.map(\.ref) == ["e2"])

    // Tree.walk records max_elements, visit_limit, timeout, and ax_error accurately.
    var maxElTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), maxRecords: 0)
    maxElTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(maxElTree.truncated && maxElTree.truncatedReasons == [.maxElements])
    try require(maxElTree.visitedCount == 0)

    var visitCapTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), visitLimit: 0)
    visitCapTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(visitCapTree.truncated && visitCapTree.truncatedReasons == [.visitLimit])
    try require(visitCapTree.visitedCount == 0)

    var expiredTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: ContinuousClock().now - .milliseconds(1))
    expiredTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(expiredTree.truncated && expiredTree.truncatedReasons == [.timeout])
    try require(expiredTree.visitedCount == 0)

    var axErrTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid())
    axErrTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    try require(axErrTree.truncated && axErrTree.truncatedReasons == [.axError])
    try require(axErrTree.visitedCount == 1)

    // waitMatch honors deadline and reports structured truncation reasons + visitedCount.
    let syntheticWindow = NativeWindow(
      app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
      el: dummyEl, id: 1, cg: nil, role: kAXWindowRole, title: "Test", document: nil, frame: nil,
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let timedOut = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now - .milliseconds(1))
    try require(timedOut.el == nil && timedOut.truncated)
    try require(timedOut.truncatedReasons == [.timeout] && timedOut.visitedCount == 0)

    let unreadable = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now + .seconds(5))
    try require(unreadable.el == nil && unreadable.truncated)
    try require(unreadable.truncatedReasons == [.axError] && unreadable.visitedCount == 1)

    // Tree.project rechecks deadline before accepting a wait match (no post-deadline match acceptance).
    let rolePredicate = try WaitPredicate(["role": "AXButton"], kind: "element_present")
    var expiredMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now - .milliseconds(1))
    let acceptedAfterDeadline = expiredMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(!acceptedAfterDeadline)
    try require(expiredMatchTree.records.isEmpty)
    try require(expiredMatchTree.truncated && expiredMatchTree.truncatedReasons == [.timeout])

    // Tree.project rechecks deadline again right before appending after trailing AX attribute reads.
    let midReadChecks = TestCounter()
    let midReadDeadline = baseTime.advanced(by: .milliseconds(10))
    var midReadExpiredTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate, deadline: midReadDeadline,
      now: {
        return midReadChecks.increment() == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    let acceptedMidReadTimeout = midReadExpiredTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(midReadChecks.value == 2, "Expected both pre- and post-attribute deadline checks to run")
    try require(!acceptedMidReadTimeout)
    try require(midReadExpiredTree.records.isEmpty)
    try require(midReadExpiredTree.projectedCount == 0)
    try require(midReadExpiredTree.truncated && midReadExpiredTree.truncatedReasons == [.timeout])

    var onTimeMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now + .seconds(5))
    let acceptedOnTime = onTimeMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(acceptedOnTime)
    try require(onTimeMatchTree.records.count == 1)
    try require(!onTimeMatchTree.truncated && onTimeMatchTree.truncatedReasons.isEmpty)

    // A non-matching final candidate whose AX read crosses the positive deadline must report
    // timeout truncation from waitMatchResult (never an untruncated absence), preserving earlier reasons.
    let titlePredicate = try WaitPredicate(["title": "DefinitelyMissing"], kind: "element_absent")
    let postDeadlineMissChecks = TestCounter()
    var postDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        return postDeadlineMissChecks.increment() == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    postDeadlineMissTree.truncation.record(.maxDepth)
    try require(!postDeadlineMissTree.checkBudget())
    let missProjected = postDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(!missProjected && postDeadlineMissTree.records.isEmpty)
    let postDeadlineMiss = postDeadlineMissTree.waitMatchResult()
    try require(postDeadlineMiss.el == nil && postDeadlineMiss.truncated)
    try require(postDeadlineMiss.truncatedReasons == [.maxDepth, .timeout])

    // A zero-timeout probe still cannot confirm an unreadable title is absent.
    var nilDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate, deadline: nil)
    _ = nilDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    let nilDeadlineMiss = nilDeadlineMissTree.waitMatchResult()
    try require(nilDeadlineMiss.el == nil && nilDeadlineMiss.truncated)
    try require(nilDeadlineMiss.truncatedReasons == [.axError])

    // An empty AXWebArea followed by an on-time predicate match must not trigger the Chromium
    // AXManualAccessibility retry (which would discard the accepted match and risk timing out).
    let emptyWebMatchChecks = TestCounter()
    var emptyWebMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        return emptyWebMatchChecks.increment() <= 2 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    emptyWebMatchTree.emptyWebArea = true
    try require(emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let matchedAfterEmptyWeb = emptyWebMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    try require(matchedAfterEmptyWeb && emptyWebMatchTree.records.count == 1)
    try require(!emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let preservedMatch = emptyWebMatchTree.waitMatchResult()
    try require(preservedMatch.el != nil && !preservedMatch.truncated)
    try require(preservedMatch.truncatedReasons.isEmpty)

    // Chromium hosts without any AXWebArea yet must still trigger lazy web AX wake until a
    // populated AXWebArea is observed (or a wait predicate already matched).
    var coldBrowserTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: baseTime.advanced(by: .milliseconds(10)), now: { baseTime })
    try require(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: false))
    try require(coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))
    coldBrowserTree.sawPopulatedWebArea = true
    try require(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))

    // Unfiltered surface/window scans ignore only known non-UI macOS system daemons
    // (ARDAgent, Universal Control) when windowless and returning cannotComplete; real windowless
    // menu-bar accessory apps (e.g. Amphetamine) or invalid roots remain reported in unavailable.
    try require(
      shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.RemoteDesktopAgent", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.if.Amphetamine", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: nil, activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .regular,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: true, axError: .cannotComplete))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .failure))
    try require(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: nil))
    let typedAXErr = RPCError(.actionFailed, "AX unavailable", axError: .cannotComplete)
    try require(typedAXErr.axError == .cannotComplete)
    try require(typedAXErr.json["axError"] == nil)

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
      let retained = try surfaceObs.observation.retain(in: store)
      try require(retained["truncated"] as? Bool == true)
      try require(retained["truncatedReasons"] as? [String] == ["ax_error"])
      try require((retained["unavailable"] as? [Object])?.count == 1)
      let waited = surfaceObs.match(rolePredicate)
      try require(waited.el == nil && waited.truncated)
      try require(waited.truncatedReasons == [.axError] && waited.visitedCount == 3)
    }
    var timedOutTracker = TruncationTracker()
    timedOutTracker.record(.timeout)
    let partialMenus = SurfaceObservation(
      snapshot: SurfaceSnapshot(scope: .menus, elements: [:]),
      records: [], text: "Menus", truncation: timedOutTracker, visitedCount: 5,
      unavailable: [unavailableEntry])
    let retainedPartial = try partialMenus.observation.retain(in: store)
    try require(retainedPartial["truncated"] as? Bool == true)
    try require(retainedPartial["truncatedReasons"] as? [String] == ["timeout", "ax_error"])
    try require((retainedPartial["unavailable"] as? [Object])?.count == 1)
    let waitedPartial = partialMenus.match(rolePredicate)
    try require(waitedPartial.el == nil && waitedPartial.truncated)
    try require(waitedPartial.truncatedReasons == [.timeout, .axError])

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
    try require(rejectedAlreadyTimedOut.el == nil && rejectedAlreadyTimedOut.truncated)
    try require(rejectedAlreadyTimedOut.truncatedReasons == [.timeout])

    // Zero-timeout single probe (deadline == nil) still returns a match already present in retained records,
    // while preserving timeout truncation on a miss so element_absent cannot succeed from a partial scan.
    let acceptedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(rolePredicate, deadline: nil)
    try require(acceptedTimedOutNilDeadline.el != nil && !acceptedTimedOutNilDeadline.truncated)
    let missPredicate = try WaitPredicate(["role": "AXTextField"], kind: "element_present")
    let missedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(missPredicate, deadline: nil)
    try require(missedTimedOutNilDeadline.el == nil && missedTimedOutNilDeadline.truncated)
    try require(missedTimedOutNilDeadline.truncatedReasons == [.timeout])

    let cleanSurfaceWithMatch = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus",
      truncation: TruncationTracker(), visitedCount: 1)
    let rejectedExpiredDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime, now: { baseTime.advanced(by: .milliseconds(1)) })
    try require(rejectedExpiredDeadline.el == nil && rejectedExpiredDeadline.truncated)
    try require(rejectedExpiredDeadline.truncatedReasons == [.timeout])

    var surfaceChecks = 0
    let rejectedMidMatchDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        surfaceChecks += 1
        return surfaceChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    try require(surfaceChecks == 2)
    try require(rejectedMidMatchDeadline.el == nil && rejectedMidMatchDeadline.truncated)
    try require(rejectedMidMatchDeadline.truncatedReasons == [.timeout])

    let acceptedSingleProbe = cleanSurfaceWithMatch.match(rolePredicate, deadline: nil)
    try require(acceptedSingleProbe.el != nil && !acceptedSingleProbe.truncated)
    try require(acceptedSingleProbe.truncatedReasons.isEmpty)

    let acceptedBeforeDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime })
    try require(acceptedBeforeDeadline.el != nil && !acceptedBeforeDeadline.truncated)
    try require(acceptedBeforeDeadline.truncatedReasons.isEmpty)

    print("Passed offline walk budgets, truncation reasons, and waitMatch deadline checks")
  }

  private static func checkTimedOutDiff() async throws {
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

    // The read fails before the renderer wake wait. Reach the deadline after the wait,
    // before the next walk can record a timeout on its own.
    let deadline = ContinuousClock.now
    let clockReads = TestCounter()
    let pendingTree = Tree(
      projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: hostPid, deadline: deadline,
      now: {
        return clockReads.increment() <= 4 ? deadline - .milliseconds(1) : deadline
      })
    let window = NativeWindow(
      app: NativeApp(pid: hostPid), birth: birth, el: windowEl, id: 7, cg: nil, role: kAXWindowRole,
      title: "Chromium fixture", document: "https://example.com", frame: nil,
      minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    var wakeUntil: ContinuousClock.Instant? = deadline + .seconds(1)
    let rendererTimedOut = try await pendingTree.collect(
      root: AXUIElementCreateApplication(Int32.max), window: window, web: false, manual: false,
      lazyWebWakeUntil: &wakeUntil, isLazyHost: { _ in true }, wakeLazyAX: { _ in false })
    try require(rendererTimedOut.truncatedReasons.contains(.axError))
    try require(rendererTimedOut.truncatedReasons.contains(.timeout))
    try require(rendererTimedOut.truncatedReasons.contains(.webContentNotReady))
    try require(TruncationReason.webContentNotReady.rawValue == "web_content_not_ready")
    let rendererDiff = makeSnapshot(
      rendererTimedOut.records, truncated: rendererTimedOut.truncated,
      truncatedReasons: rendererTimedOut.truncatedReasons).diff(from: baseline, id: "baseline-1")
    try require(rendererDiff.data["removalsUnknown"] as? Bool == true)
    try require((rendererDiff.data["removed"] as? [Object])?.isEmpty == true)

    // Timed-out partial scan of an unchanged tree must not claim unvisited elements were removed.
    let timedOutUnchanged = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.timeout])
    try require(timedOutUnchanged.truncatedReasons.contains(.timeout))
    let unchangedDiff = timedOutUnchanged.diff(from: baseline, id: "baseline-1")
    try require((unchangedDiff.data["added"] as? [Object])?.isEmpty == true)
    try require((unchangedDiff.data["removed"] as? [Object])?.isEmpty == true)
    try require((unchangedDiff.data["changed"] as? [Object])?.isEmpty == true)
    try require(unchangedDiff.data["removalsUnknown"] as? Bool == true)
    try require(
      unchangedDiff.text.contains("AX diff: 0 added, removals unknown (timed out), 0 changed"))
    try require(unchangedDiff.text.contains("New AX snapshot was truncated."))

    // Timed-out partial scan still reports visited added and changed elements while suppressing removals.
    let timedOutMutated = makeSnapshot(
      [
        observed("e1", elA, title: "Alpha Updated"),
        observed("e2", elD, title: "Delta"),
      ], truncated: true, truncatedReasons: [.timeout])
    let mutatedDiff = timedOutMutated.diff(from: baseline, id: "baseline-1")
    try require((mutatedDiff.data["added"] as? [Object])?.count == 1)
    try require((mutatedDiff.data["changed"] as? [Object])?.count == 1)
    try require((mutatedDiff.data["removed"] as? [Object])?.isEmpty == true)
    try require(mutatedDiff.data["removalsUnknown"] as? Bool == true)
    try require(
      mutatedDiff.text.contains("AX diff: 1 added, removals unknown (timed out), 1 changed"))
    try require(mutatedDiff.text.contains("Changed refs: e1"))

    // Non-timeout scans preserve normal removal reporting without removalsUnknown.
    let completeRemoved = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elC, title: "Gamma"),
    ])
    let normalDiff = completeRemoved.diff(from: baseline, id: "baseline-1")
    try require((normalDiff.data["removed"] as? [Object])?.count == 1)
    try require(normalDiff.data["removalsUnknown"] == nil)
    try require(normalDiff.text.contains("AX diff: 0 added, 1 removed, 0 changed"))

    let truncatedBaseline = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true,
      truncatedReasons: [.maxElements])
    let baselineUnknown = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elB, title: "Beta"),
      observed("e3", elC, title: "Gamma"),
    ]).diff(from: truncatedBaseline, id: "baseline-1")
    try require(baselineUnknown.data["additionsUnknown"] as? Bool == true)
    try require((baselineUnknown.data["added"] as? [Object])?.count == 2)
    try require(baselineUnknown.data["removalsUnknown"] == nil)
    try require(
      baselineUnknown.text.contains(
        "AX diff: 2 newly observed (baseline truncated), 0 removed, 0 changed"))
    try require(baselineUnknown.text.contains("Baseline AX snapshot was truncated."))

    for reason in [TruncationReason.maxElements, .axError] {
      let nonTimeoutTruncated = makeSnapshot(
        [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [reason])
      let nonTimeoutTruncatedDiff = nonTimeoutTruncated.diff(from: baseline, id: "baseline-1")
      try require((nonTimeoutTruncatedDiff.data["removed"] as? [Object])?.isEmpty == true)
      try require(nonTimeoutTruncatedDiff.data["removalsUnknown"] as? Bool == true)
      try require(
        nonTimeoutTruncatedDiff.text.contains(
          "AX diff: 0 added, removals unknown (truncated), 0 changed"))
    }

    // Window close confirmation must not report closed on inconclusive CG lookup while AX is valid.
    try require(
      !isWindowCloseConfirmed(axRoleError: .success, cgLookup: .unavailable, expectedPid: 42),
      "Inconclusive CG lookup must not confirm closure")
    try require(
      !isWindowCloseConfirmed(axRoleError: .success, cgLookup: .owned(42), expectedPid: 42),
      "Same-PID CG owner must not confirm closure")
    try require(
      isWindowCloseConfirmed(axRoleError: .success, cgLookup: .owned(99), expectedPid: 42),
      "Different-PID CG owner confirms closure")
    try require(
      isWindowCloseConfirmed(axRoleError: .success, cgLookup: .absent, expectedPid: 42),
      "Authoritative CG absence confirms closure")
    try require(
      isWindowCloseConfirmed(axRoleError: .invalidUIElement, cgLookup: .unavailable, expectedPid: 42),
      "AX invalidation confirms closure even when CG lookup is unavailable")

    print("Passed offline timed-out AX diff checks")
  }

  private static func checkSurfaceFixes() throws {
    let hostPid = getpid()
    let birth = try processBirthToken(pid: hostPid)
    // Dock scans skip destroyed items and unreadable lists/items without losing readable siblings.
    let app = NativeApp(pid: hostPid)
    let appEl = appAX(hostPid)
    let listA = AXUIElementCreateApplication(20_001)
    let listB = AXUIElementCreateApplication(20_002)
    let goodA = AXUIElementCreateApplication(20_003)
    let gone = AXUIElementCreateApplication(20_004)
    let busyItem = AXUIElementCreateApplication(20_005)
    let goodB = AXUIElementCreateApplication(20_006)
    let busyList = AXUIElementCreateApplication(20_007)
    var readBusyList = false
    let children: (AXUIElement) throws -> [AXUIElement] = { el in
      if el == appEl { return [listA, busyList, listB] }
      if el == listA { return [goodA, gone, busyItem] }
      if el == listB { return [goodB] }
      if el == busyList {
        readBusyList = true
        throw RPCError(.actionFailed, "Busy Dock list", axError: .cannotComplete)
      }
      return []
    }
    let readDock: (AXUIElement, [String]) -> AXBatch = { el, keys in
      var attrs = AXBatch(el, [])
      if el == gone {
        attrs.merge(keys, nil, status: .invalidUIElement)
        return attrs
      }
      if el == busyItem {
        attrs.merge(keys, nil, status: .cannotComplete)
        return attrs
      }
      for key in keys {
        let raw: CFTypeRef? = switch key {
        case kAXRoleAttribute:
          ([listA, busyList, listB].contains(el) ? kAXListRole : kAXDockItemRole) as CFString
        case kAXTitleAttribute:
          el == goodA ? ("Finder" as CFString) : (el == goodB ? ("Mail" as CFString) : nil)
        case kAXEnabledAttribute:
          kCFBooleanTrue
        case kAXIsApplicationRunningAttribute:
          kCFBooleanFalse
        default:
          nil
        }
        if let raw {
          attrs.merge([key], [raw])
        } else {
          attrs.merge([key], [NSNull()])
        }
      }
      return attrs
    }
    let dock = try dockSnapshot(
      [:], deadline: nil, dock: app, children: children, readAttributes: readDock,
      readActions: { _ in [kAXPressAction] })
    try require(readBusyList, "The busy list must fail during AXChildren, not role discovery")
    try require(dock.records.count == 2, "Dock must retain readable sibling items")
    try require(dock.records.allSatisfy { $0["actions"] as? [String] == [kAXPressAction] })
    try require(dock.records.compactMap { $0["title"] as? String } == ["Finder", "Mail"])
    try require(dock.truncated && dock.truncation.reasons == [.axError])

    let titleBusy = AXUIElementCreateApplication(20_008)
    let readTitleBusy: (AXUIElement, [String]) -> AXBatch = { el, keys in
      var attrs = AXBatch(el, [])
      for key in keys {
        if el == titleBusy && key == kAXTitleAttribute {
          attrs.merge([key], nil, status: .cannotComplete)
        } else if el == titleBusy || el == listA {
          let raw: CFTypeRef =
            key == kAXRoleAttribute
            ? ((el == listA ? kAXListRole : kAXDockItemRole) as CFString) : NSNull()
          attrs.merge([key], [raw])
        } else if key == kAXRoleAttribute {
          attrs.merge([key], [kAXListRole as CFString])
        } else {
          attrs.merge([key], [NSNull()])
        }
      }
      return attrs
    }
    let titleBusyDock = try dockSnapshot(
      [:], deadline: nil, dock: app,
      children: { el in el == appEl ? [listA] : [titleBusy] },
      readAttributes: readTitleBusy, readActions: { _ in [] })
    try require(titleBusyDock.records.count == 1)
    try require(titleBusyDock.records[0]["title"] is NSNull)
    try require(titleBusyDock.truncated && titleBusyDock.truncation.reasons == [.axError])

    // Menu capture bounds include submenu and menu-item frames beyond the owner root.
    let menuRoot = AXUIElementCreateApplication(21_001)
    let subMenu = AXUIElementCreateApplication(21_002)
    let menuItem = AXUIElementCreateApplication(21_003)
    let menuOwner = SurfaceOwner(
      pid: hostPid, birth: birth, bundleId: nil, appName: "Menus", root: menuRoot)
    var menuBirths = [pid_t: String?]()
    let menuStored = StoredElement(
      el: menuItem, role: kAXMenuItemRole, enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &menuBirths)
    let menuSnapshot = SurfaceSnapshot(
      scope: .menus,
      elements: ["e1": SurfaceItem(owner: menuOwner, stored: menuStored, subrole: nil)],
      owners: [menuOwner], captureElements: [AXReference(wrappedValue: subMenu)])
    let frames: [AXUIElement: CGRect] = [
      menuRoot: CGRect(x: 0, y: 0, width: 100, height: 20),
      subMenu: CGRect(x: 250, y: 0, width: 150, height: 200),
      menuItem: CGRect(x: 410, y: 0, width: 40, height: 20),
    ]
    let menuBounds = try requireValue(
      SurfaceObservation.screenFrame(menuSnapshot, readFrame: { frames[$0] }))
    try require(menuBounds.minX == 0 && menuBounds.maxX == 450 && menuBounds.maxY == 200)
    try require(menuBounds.width == 450 && menuBounds.height == 200)

    print("Passed Dock/list error resilience and menu capture bounds checks")
  }
}
