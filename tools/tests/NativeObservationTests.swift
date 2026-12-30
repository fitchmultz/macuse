import AppKit
import Carbon.HIToolbox
import os

func rowSlice(_ rows: [AXReference], _ range: Range<Int>) -> [AXUIElement] {
  guard range.lowerBound >= 0, range.upperBound <= rows.count else {
    TestFailure.record(TestFailure("Invalid slice \(range) for \(rows.count) fixture rows"))
    return []
  }
  return rows[range].map(\.wrappedValue)
}

func requireRows(_ page: Object, file: StaticString = #fileID, line: UInt = #line) throws
  -> [Object]
{
  try requireValue(page["rows"] as? [Object], file: file, line: line)
}

@MainActor final class ManagedTestProcess {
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

  static func spawnSleeper() throws -> ManagedTestProcess {
    let helper = ManagedTestProcess()
    try helper.run(executablePath: "/bin/sleep", arguments: ["30"])
    return helper
  }

  func terminateAndWait() {
    guard started else { return }
    started = false
    if process.isRunning {
      process.terminate()
    }
    if exited.wait(timeout: .now() + .seconds(2)) != .success {
      let pid = process.processIdentifier
      if pid > 1 {
        kill(pid, SIGKILL)
      }
      _ = exited.wait(timeout: .now() + .seconds(2))
    }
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
    let first = node(
      kAXCellRole,
      [
        kAXColumnIndexRangeAttribute: try column(0), kAXChildrenAttribute: [text],
      ])
    let button = node(kAXButtonRole, [kAXTitleAttribute: "Pin", kAXValueAttribute: 1])
    let last = node(
      kAXCellRole,
      [
        kAXColumnIndexRangeAttribute: try column(2), kAXChildrenAttribute: [button],
      ])
    let secret = node(
      kAXTextFieldRole,
      [
        kAXSubroleAttribute: "AXSecureTextField", kAXValueAttribute: "classified",
      ])
    let live = node(kAXStaticTextRole, [kAXValueAttribute: "Staging"])
    let a = node(
      kAXRowRole, [kAXChildrenAttribute: [live, secret, button], kAXSelectedAttribute: false])
    let b = node(
      kAXRowRole,
      [
        "AXCells": [last, first], kAXIdentifierAttribute: "row-b", kAXSelectedAttribute: true,
      ])
    let c = node(kAXRowRole, [kAXTitleAttribute: "Staging UK"])
    let exposed = [a, b, c].map(AXReference.init)
    fixture.withLock { $0.exposed = exposed }
    var ranges: [Range<Int>] { fixture.withLock { $0.ranges } }
    var visits: [AXUIElement] { fixture.withLock { $0.visits }.map(\.wrappedValue) }
    var reader = AXTableRows(
      table: table, count: { _ in 3 },
      slice: { _, range in
        let rows = fixture.withLock { state in
          state.ranges.append(range)
          return state.exposed
        }
        return rowSlice(rows, range)
      },
      batch: {
        [
          table = AXReference(wrappedValue: table), lastRow = AXReference(wrappedValue: c),
          secret = AXReference(wrappedValue: secret)
        ] el, keys in
        let ref = AXReference(wrappedValue: el)
        let seed = fixture.withLock { state in
          state.visits.append(ref)
          if ref == lastRow, let change = state.onLastRow { change(&state) }
          for key in [kAXSelectedRowsAttribute, kAXVisibleRowsAttribute] where keys.contains(key) {
            expect(ref == table && state.scopeKey == key, "Unrequested row scope")
          }
          if ref == state.omittedCell {
            expect(
              Set(keys).isDisjoint(
                with: AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]))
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
        try expectRPCError(.actionFailed, "a failed AXIndex read cannot prove a partial page empty")
        {
          _ = try reader.read(["rowScope": "visible", "count": 2])
        }
      }
      fixture.withLock { $0.scopeKey = nil }
    }
    try checkScopes()

    func checkEmptyCells() throws {
      let unassigned = node(kAXTextFieldRole, [kAXValueAttribute: ""])
      let owner = node(
        kAXCellRole,
        [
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
      let another = node(
        kAXCellRole,
        [
          kAXColumnIndexRangeAttribute: try column(1), kAXValueAttribute: "",
        ])
      set(b, "AXCells", [last, first, another])
      try expectRPCError(.ambiguousTarget, "two unassigned rows need an index or another predicate")
      {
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
        return node(
          kAXCellRole,
          [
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
      try require(
        requireValue(requireRows(deepPage).first)["cells"] as? [String] == ["DeepMatch", "", ""])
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
      let tooWide = node(
        kAXCellRole,
        [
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
      let repeated = try reader.read([
        "start": 1, "count": 1, "where": [pin, pin], "columns": [2, 2],
      ])
      try require(
        requireValue(requireRows(repeated).first)["cells"] as? [String] == ["Pin", "Pin"])
      try require(
        visits.filter { $0 == button }.count == 1, "A guard and projection share one cell read")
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
      try require(
        requireValue(requireRows(numericHeader).first)["cells"] as? [String] == ["", "Staging"])
      set(blank, kAXTitleAttribute, nil)

      for (key, value) in [(1, "classified"), (0, "row-b"), (0, "Stag"), (0, "staging")] {
        try expectRPCError(.targetNotFound, "exact displayed text only: \(value)") {
          _ = try reader.resolve([["where": [["column": key, "text": value]]]])
        }
      }
      try expectRPCError(.targetChanged, "index guards must not drift to a different matching row")
      {
        _ = try reader.resolve([["index": 1, "where": [stage, pin]]])
      }
      set(a, kAXEnabledAttribute, false)
      try expectRPCError(.unsupportedAction, "disabled unique match") {
        _ = try reader.resolve([match])
      }
      try expectRPCError(.ambiguousTarget, "disabled matches count towards ambiguity") {
        _ = try reader.resolve([["where": [stage]]])
      }
      set(a, kAXEnabledAttribute, true)
      let guarded = try reader.resolve([["text": "row-b"], match, ["index": 0]])
      try require(guarded.map(\.el) == [b, a, a])
      set(button, kAXTitleAttribute, "Pinned")
      try expectRPCError(
        .targetChanged, "post-selection contains guard needs the full displayed value"
      ) {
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
    try require(
      dense["cells"] as? [String] == [long, "", "", "Pin", ""] && dense["columnIndices"] == nil)
    set(table, kAXColumnCountAttribute, nil)
    let unknownWidth = try reader.read(["start": 1, "count": 1])
    let compact = try requireValue(requireRows(unknownWidth).first)
    try require(
      compact["cells"] as? [String] == ["Pin", long]
        && compact["columnIndices"] as? [Int] == [3, 0])
    set(table, kAXColumnCountAttribute, 3)
    set(last, kAXColumnIndexRangeAttribute, try column(2))
    set(b, "AXCells", [last])
    let sparse = try reader.read(["start": 1, "count": 1])
    let sparseRow = try requireValue(requireRows(sparse).first)
    try require(sparse["columns"] as? [String] == ["Name", "", ""])
    try require(sparseRow["cells"] as? [String] == ["", "", "Pin"])
    let merged = node(
      kAXCellRole,
      [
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
      try expectRPCError(.targetChanged, "distinct cells claim the same column") {
        _ = try reader.read(page)
      }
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
    try require(
      requireValue(requireRows(onlyHeaders).first)["cells"] as? [String] == ["Staging", "", "Pin"])
    set(b, "AXCells", [last])
    let sparsePin: Object = ["column": 2, "text": "Pin"]
    let byPosition = try reader.read([
      "start": 1, "count": 1, "columns": [2, "Name", 2], "where": [sparsePin],
    ])
    let hit = try requireRows(byPosition)
    try require(hit.count == 1 && hit[0]["cells"] as? [String] == ["Pin", "", "Pin"])
    try require(
      hit[0]["columnIndices"] == nil && byPosition["columns"] as? [String] == ["", "Name", ""])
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
    let invalidPosition = node(
      kAXCellRole,
      [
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
    try expectRPCError(
      .targetChanged, "post-selection verification still requires the original label"
    ) {
      try reader.recheck(found, verifyPosition: false)
    }
    fixture.withLock { $0.exposed.swapAt(0, 1) }
    // The table may sort or reuse the same AX element while we scan later rows.
    set(c, kAXTitleAttribute, "QA")
    fixture.withLock { [ref = AXReference(wrappedValue: live)] state in
      state.onLastRow = { $0.set(ref, kAXValueAttribute, "Staging 2" as CFString) }
    }
    try expectRPCError(.targetChanged, "reused row still matches prefix") {
      let matches = try reader.resolve([
        ["text": "Stag", "matchMode": "prefix"], ["text": "row-b"],
      ])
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
    try expectRPCError(
      .actionFailed, "do not return a partial filtered page after a later AX failure"
    ) {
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
      let cancelled = AXTableRows(
        table: table,
        count: { _ in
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
    let fixture = OSAllocatedUnfairLock(
      initialState: IndexState(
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
      },
      batch: { el, keys in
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

}
