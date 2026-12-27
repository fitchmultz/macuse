import AppKit
import Carbon.HIToolbox

@main enum NativeObservationTest {
  static func main() async throws {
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
    checkDisplayRects()
    try checkWindowTiles()
    checkWindowVisibility()
    try checkNestedSurfaces()
    try checkListQuery()
    try checkInactiveWindowHandles()
    checkFocusSampling()
    checkFocusTrace()
    checkAXLines()
    try await checkTableRows()
    try checkElementProcessPins()
    try checkPreDispatchActValidation()
    try checkSurfaceSettleWatchArming()
    try await checkBrowserMetadata()
    checkRemoteViewDiagnostics()
    checkCloseSheetConfirmation()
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
    print(
      "Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs"
    )
  }

  private static func checkTableRows() async throws {
    // Real AX identities, with every attribute supplied offline, including failed slots.
    var nodes = [AXUIElement: Object]()
    func node(_ role: String, _ fields: Object = [:]) -> AXUIElement {
      let el = AXUIElementCreateApplication(pid_t(1000 + nodes.count))
      nodes[el] = fields
      nodes[el]?[kAXRoleAttribute] = role
      return el
    }
    func column(_ index: Int, span: Int = 1) -> AXValue {
      var range = CFRange(location: index, length: span)
      return AXValueCreate(.cfRange, &range)!
    }
    let header = node(kAXButtonRole, [kAXTitleAttribute: "Name"])
    let name = node(kAXColumnRole, [kAXIndexAttribute: 0, kAXHeaderAttribute: header])
    let state = node(kAXColumnRole, [kAXIndexAttribute: 2, kAXTitleAttribute: "State"])
    let blank = node(kAXColumnRole, [kAXIndexAttribute: 1])
    let table = node(kAXTableRole, [kAXColumnsAttribute: [state, blank, name]])
    let long = "日本語 👩🏻‍💻\n" + String(repeating: "é", count: 8_000)
    let text = node(kAXStaticTextRole, [kAXValueAttribute: long])
    let first = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: column(0), kAXChildrenAttribute: [text],
    ])
    let button = node(kAXButtonRole, [kAXTitleAttribute: "Pin", kAXValueAttribute: 1])
    let last = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: column(2), kAXChildrenAttribute: [button],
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
    var ranges = [Range<Int>]()
    var visits = [AXUIElement]()
    var exposed = [a, b, c]
    var onLastRow: (() -> Void)?
    var scopeKey: String?
    var omittedCell: AXUIElement?
    var selecting = false
    var reader = AXTableRows(table: table, count: { _ in 3 }, slice: { _, range in
      ranges.append(range)
      return Array(exposed[range])
    }, batch: { el, keys in
      visits.append(el)
      if el == c { onLastRow?() }
      for key in [kAXSelectedRowsAttribute, kAXVisibleRowsAttribute] where keys.contains(key) {
        precondition(el == table && scopeKey == key, "Unrequested row scope")
      }
      if el == omittedCell {
        precondition(Set(keys).isDisjoint(with: AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]))
      }
      if selecting {
        precondition(el != table && !keys.contains(kAXColumnIndexRangeAttribute))
        precondition(!keys.contains(kAXSelectedAttribute) && !keys.contains(kAXHeaderAttribute))
      }
      precondition(el != secret || !keys.contains(kAXValueAttribute))
      var attrs = AXBatch(el, [])
      // Supply deferred slots offline too; the checks above inspect the actual positioning request.
      let all = keys + AXBatch.textLabels + [kAXValueAttribute, kAXChildrenAttribute]
      attrs.merge(all, all.map { nodes[el]?[$0] as CFTypeRef? ?? kCFNull! })
      return attrs
    })
    let page = try reader.read(["start": 1, "count": 1])
    let rows = page["rows"] as! [Object]
    precondition(ranges == [1..<2] && page["rowCount"] as? Int == 3)
    precondition(page["columns"] as? [String] == ["Name", "", "State"])
    precondition(rows.count == 1 && rows[0]["index"] as? Int == 1)
    precondition(rows[0]["cells"] as? [String] == [long, "", "Pin"])
    precondition(rows[0]["selected"] as? Bool == true)
    let empty = try reader.read(["start": 4])
    precondition((empty["rows"] as? [Object])?.isEmpty == true && ranges == [1..<2])

    func checkScopes() throws {
      let pin: Object = ["column": "State", "text": "Pin"]
      scopeKey = kAXSelectedRowsAttribute
      expectRPCError(.unsupportedAction, "missing AXSelectedRows is not an empty selection") {
        _ = try reader.read(["rowScope": "selected"])
      }
      nodes[table]?[kAXSelectedRowsAttribute] = [AXUIElement]()
      let none = try reader.read(["rowScope": "selected"])
      precondition((none["rows"] as? [Object])?.isEmpty == true && none["rowCount"] as? Int == 3)
      nodes[table]?[kAXSelectedRowsAttribute] = [b]
      nodes[b]?[kAXIndexAttribute] = 1
      visits.removeAll()
      let selection = try reader.read(["rowScope": "selected", "where": [pin], "columns": [0]])
      let selected = selection["rows"] as! [Object]
      precondition(selection["rowCount"] as? Int == 3 && selected.count == 1)
      precondition(selected[0]["index"] as? Int == 1 && selected[0]["cells"] as? [String] == [long])
      precondition(!visits.contains(live) && !visits.contains(secret))
      nodes[b]?[kAXIndexAttribute] = 0
      expectRPCError(.targetChanged, "stale AXIndex must not substitute another row with Pin") {
        _ = try reader.read(["rowScope": "selected", "where": [pin]])
      }
      for var missing in [AXError.attributeUnsupported, .noValue, .failure] {
        nodes[b]?[kAXIndexAttribute] = AXValueCreate(.axError, &missing)
        let fallback = try reader.read(["rowScope": "selected", "count": 2])
        precondition((fallback["rows"] as! [Object]).map { $0["index"] as! Int } == [1])
      }
      nodes[b]?[kAXIndexAttribute] = nil

      // With no AXIndex, use AXRows identity and order, not the order of AXVisibleRows.
      scopeKey = kAXVisibleRowsAttribute
      nodes[table]?[kAXVisibleRowsAttribute] = [c, a]
      visits.removeAll()
      let visible = try reader.read(["rowScope": "visible"])["rows"] as! [Object]
      precondition(visible.map { $0["index"] as! Int } == [0, 2] && !visits.contains(first))
      let filtered = try reader.read(["start": 1, "count": 1, "rowScope": "visible"])
      precondition((filtered["rows"] as? [Object])?.isEmpty == true)
      let detached = node(kAXRowRole, [kAXTitleAttribute: "Staging UK"])
      nodes[table]?[kAXVisibleRowsAttribute] = [detached]
      expectRPCError(.targetChanged, "a detached visible row has no source index") {
        _ = try reader.read(["rowScope": "visible"])
      }
      for var failure in [AXError.invalidUIElement, .cannotComplete] {
        nodes[detached]?[kAXIndexAttribute] = AXValueCreate(.axError, &failure)
        expectRPCError(.actionFailed, "a failed AXIndex read cannot prove a partial page empty") {
          _ = try reader.read(["rowScope": "visible", "count": 2])
        }
      }
      scopeKey = nil
    }
    try checkScopes()

    func checkEmptyCells() throws {
      let unassigned = node(kAXTextFieldRole, [kAXValueAttribute: ""])
      let owner = node(kAXCellRole, [
        kAXColumnIndexRangeAttribute: column(1), kAXChildrenAttribute: [unassigned],
      ])
      let empty: Object = ["column": 1, "text": ""]
      let named: Object = ["column": "Owner", "text": "", "matchMode": "exact"]
      nodes[blank]?[kAXTitleAttribute] = "Owner"
      nodes[c]?["AXCells"] = [owner]
      defer {
        nodes[blank]?[kAXTitleAttribute] = nil
        nodes[c]?["AXCells"] = nil
      }
      // A has a secure value and B has no such cell. Both render as "", but only C is empty.
      let page = try reader.read(["where": [named], "columns": [1]])
      let hits = page["rows"] as! [Object]
      precondition(hits.map { $0["index"] as! Int } == [2] && hits[0]["cells"] as? [String] == [""])
      let guards = try reader.resolve([["where": [empty]], ["index": 2, "where": [named]]])
      precondition(guards.map(\.el) == [c, c])
      try reader.recheck(guards)
      nodes[unassigned]?[kAXValueAttribute] = nil
      expectRPCError(.targetChanged, "an empty value disappeared before selection") {
        try reader.recheck(guards)
      }
      expectRPCError(.targetNotFound, "no value or labels is not an explicit empty value") {
        _ = try reader.resolve([["where": [empty]]])
      }
      nodes[owner]?[kAXChildrenAttribute] = [secret]
      nodes[owner]?[kAXValueAttribute] = ""
      expectRPCError(.targetNotFound, "a redacted child is not an empty cell") {
        _ = try reader.resolve([["where": [named]]])
      }
      nodes[owner]?[kAXChildrenAttribute] = nil
      let direct = try reader.resolve([["where": [named]]])
      precondition(direct.map(\.el) == [c])
      let another = node(kAXCellRole, [
        kAXColumnIndexRangeAttribute: column(1), kAXValueAttribute: "",
      ])
      nodes[b]?["AXCells"] = [last, first, another]
      expectRPCError(.ambiguousTarget, "two unassigned rows need an index or another predicate") {
        _ = try reader.resolve([["where": [empty]]])
      }
      nodes[b]?["AXCells"] = [last, first]
    }
    try checkEmptyCells()

    func checkQueries() throws {
      let stage: Object = ["column": "Name", "text": "Stag", "matchMode": "prefix"]
      let pin: Object = ["column": "State", "text": "in", "matchMode": "contains"]
      let match: Object = ["where": [stage, pin]]
      let projected = try reader.read([
        "rowScope": "all", "columns": ["State", 1, "Name", 2], "where": [stage, pin],
      ])
      let hits = projected["rows"] as! [Object]
      precondition(projected["columns"] as? [String] == ["State", "", "Name", "State"])
      precondition(projected["rowCount"] as? Int == 3 && hits.count == 1)
      precondition(hits[0]["index"] as? Int == 0 && hits[0]["selected"] as? Bool == false)
      precondition(hits[0]["cells"] as? [String] == ["Pin", "", "Staging", "Pin"])
      // Row 0 and row 2 match, but count limits the source range, not the number of hits.
      let middle = try reader.read(["start": 1, "count": 1, "where": [stage]])
      precondition((middle["rows"] as? [Object])?.isEmpty == true)

      // Inspect positions, but skip unrelated values and subtrees even on rejected rows.
      omittedCell = first
      var failure = AXError.cannotComplete
      nodes[first]?[kAXValueAttribute] = AXValueCreate(.axError, &failure)
      visits.removeAll()
      let sparsePage = try reader.read(["start": 1, "count": 1, "columns": [2, 1]])
      precondition(sparsePage["columns"] as? [String] == ["State", ""])
      precondition((sparsePage["rows"] as! [Object])[0]["cells"] as? [String] == ["Pin", ""])
      let wrongCase: Object = ["column": 2, "text": "pin"]
      let rejected = try reader.read(["start": 1, "count": 1, "where": [wrongCase]])
      precondition((rejected["rows"] as? [Object])?.isEmpty == true && !visits.contains(text))
      let shortCircuit = try reader.read(["start": 1, "count": 1, "where": [wrongCase, stage]])
      precondition((shortCircuit["rows"] as? [Object])?.isEmpty == true && !visits.contains(text))
      expectRPCError(.targetChanged, "a failed first guard skips the unreadable second cell") {
        _ = try reader.resolve([["index": 1, "where": [wrongCase, stage]]])
      }
      visits.removeAll()
      let repeated = try reader.read(["start": 1, "count": 1, "where": [pin, pin], "columns": [2, 2]])
      precondition((repeated["rows"] as! [Object])[0]["cells"] as? [String] == ["Pin", "Pin"])
      precondition(visits.filter { $0 == button }.count == 1, "A guard and projection share one cell read")
      ranges.removeAll()
      let indexed = try reader.resolve([["index": 1, "where": [pin]]])
      precondition(indexed.map(\.el) == [b] && !visits.contains(text))
      precondition(!ranges.isEmpty && ranges.allSatisfy { $0 == 1..<2 })
      nodes[first]?[kAXValueAttribute] = nil
      omittedCell = nil

      ranges.removeAll()
      for key: Any in ["name", 3] {
        expectRPCError(.targetNotFound, "unknown column \(key)") {
          _ = try reader.read(["columns": [key]])
        }
        expectRPCError(.targetNotFound, "unknown predicate column \(key)") {
          _ = try reader.read(["where": [["column": key, "text": "Pin"]]])
        }
      }
      precondition(ranges.isEmpty, "Resolve columns before fetching AXRows")
      nodes[blank]?[kAXTitleAttribute] = "Name"
      expectRPCError(.ambiguousTarget, "duplicate header") { _ = try reader.resolve([match]) }
      nodes[blank]?[kAXTitleAttribute] = "0"
      let numericHeader = try reader.read(["count": 1, "columns": ["0", 0]])
      precondition((numericHeader["rows"] as! [Object])[0]["cells"] as? [String] == ["", "Staging"])
      nodes[blank]?[kAXTitleAttribute] = nil

      for (key, value) in [(1, "classified"), (0, "row-b"), (0, "Stag"), (0, "staging")] {
        expectRPCError(.targetNotFound, "exact displayed text only: \(value)") {
          _ = try reader.resolve([["where": [["column": key, "text": value]]]])
        }
      }
      expectRPCError(.targetChanged, "index guards must not drift to a different matching row") {
        _ = try reader.resolve([["index": 1, "where": [stage, pin]]])
      }
      nodes[a]?[kAXEnabledAttribute] = false
      expectRPCError(.unsupportedAction, "disabled unique match") { _ = try reader.resolve([match]) }
      expectRPCError(.ambiguousTarget, "disabled matches count towards ambiguity") {
        _ = try reader.resolve([["where": [stage]]])
      }
      nodes[a]?[kAXEnabledAttribute] = true
      let guarded = try reader.resolve([["text": "row-b"], match, ["index": 0]])
      precondition(guarded.map(\.el) == [b, a, a])
      nodes[button]?[kAXTitleAttribute] = "Pinned"
      expectRPCError(.targetChanged, "post-selection contains guard needs the full displayed value") {
        try reader.recheck(guarded, verifyPosition: false)
      }
      nodes[button]?[kAXTitleAttribute] = "Pin"
      nodes[state]?[kAXTitleAttribute] = "Action"
      expectRPCError(.targetChanged, "predicate header changed before write") {
        try reader.recheck(guarded)
      }
      nodes[state]?[kAXTitleAttribute] = "State"
      onLastRow = { nodes[live]?[kAXValueAttribute] = "Staging 2" }
      expectRPCError(.targetChanged, "row recycled mid-scan still matches both predicates") {
        try reader.recheck(reader.resolve([match]))
      }
      onLastRow = nil
      nodes[live]?[kAXValueAttribute] = "Staging"
    }
    try checkQueries()

    nodes[table]?[kAXColumnsAttribute] = nil
    nodes[table]?[kAXColumnHeaderUIElementsAttribute] = [header]
    nodes[table]?[kAXColumnCountAttribute] = 5
    nodes[last]?[kAXColumnIndexRangeAttribute] = column(3)
    let knownWidth = try reader.read(["start": 1, "count": 1])
    let dense = (knownWidth["rows"] as! [Object])[0]
    precondition(knownWidth["columns"] as? [String] == ["Name", "", "", "", ""])
    precondition(dense["cells"] as? [String] == [long, "", "", "Pin", ""] && dense["columnIndices"] == nil)
    nodes[table]?[kAXColumnCountAttribute] = nil
    let unknownWidth = try reader.read(["start": 1, "count": 1])
    let compact = (unknownWidth["rows"] as! [Object])[0]
    precondition(compact["cells"] as? [String] == ["Pin", long] && compact["columnIndices"] as? [Int] == [3, 0])
    nodes[table]?[kAXColumnCountAttribute] = 3
    nodes[last]?[kAXColumnIndexRangeAttribute] = column(2)
    nodes[b]?["AXCells"] = [last]
    let sparse = try reader.read(["start": 1, "count": 1])
    precondition(sparse["columns"] as? [String] == ["Name", "", ""])
    precondition((sparse["rows"] as! [Object])[0]["cells"] as? [String] == ["", "", "Pin"])
    let merged = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: column(0, span: 2), kAXValueAttribute: "A",
    ])
    // A merged cell can be exposed once per column it spans.
    nodes[b]?["AXCells"] = [merged, merged, button]
    nodes[c]?[kAXTitleAttribute] = nil
    let withSpacer = try reader.read(["start": 1])
    let tail = withSpacer["rows"] as! [Object]
    precondition(tail[0]["cells"] as? [String] == ["A", "", "Pin"])
    precondition(tail[1]["cells"] as? [String] == ["", "", ""])
    let spanning = try reader.read([
      "start": 1, "columns": [1, "Name"], "where": [["column": 2, "text": "Pin"]],
    ])
    let afterSpan = spanning["rows"] as! [Object]
    precondition(afterSpan.count == 1 && afterSpan[0]["index"] as? Int == 1)
    precondition(afterSpan[0]["cells"] as? [String] == ["", "A"])
    let byName: Object = ["index": 1, "where": [["column": "Name", "text": "A"]]]
    try reader.recheck(reader.resolve([byName]))
    nodes[b]?["AXCells"] = [first, merged, button]
    for page: Object in [["start": 1], ["start": 1, "columns": ["Name"]]] {
      expectRPCError(.targetChanged, "distinct cells claim the same column") { _ = try reader.read(page) }
    }
    expectRPCError(.targetChanged, "conflicting cells cannot guard selection") {
      _ = try reader.resolve([byName])
    }
    nodes[b]?["AXCells"] = [live, secret, button, text]
    expectRPCError(.targetChanged, "extra cells must not silently widen an exposed table") {
      _ = try reader.read(["start": 1, "count": 1])
    }
    nodes[table]?[kAXColumnCountAttribute] = nil
    let onlyHeaders = try reader.read(["start": 0, "count": 1])
    precondition(onlyHeaders["columns"] as? [String] == ["Name", "", ""])
    precondition((onlyHeaders["rows"] as! [Object])[0]["cells"] as? [String] == ["Staging", "", "Pin"])
    nodes[b]?["AXCells"] = [last]
    let sparsePin: Object = ["column": 2, "text": "Pin"]
    let byPosition = try reader.read([
      "start": 1, "count": 1, "columns": [2, "Name", 2], "where": [sparsePin],
    ])
    let hit = byPosition["rows"] as! [Object]
    precondition(hit.count == 1 && hit[0]["cells"] as? [String] == ["Pin", "", "Pin"])
    precondition(hit[0]["columnIndices"] == nil && byPosition["columns"] as? [String] == ["", "Name", ""])
    expectRPCError(.targetNotFound, "sparse State must not masquerade as Name") {
      _ = try reader.resolve([["where": [["column": "Name", "text": "Pin"]]]])
    }
    let pinGuards = try reader.resolve([["index": 1, "where": [sparsePin]]])
    try reader.recheck(pinGuards)
    nodes[last]?[kAXColumnIndexRangeAttribute] = column(0)
    expectRPCError(.targetChanged, "same text moved to another column") {
      try reader.recheck(pinGuards)
    }
    nodes[last]?[kAXColumnIndexRangeAttribute] = column(2)
    nodes[table]?[kAXColumnHeaderUIElementsAttribute] = nil
    let noWidth = try reader.read(["start": 1, "where": [sparsePin]])["rows"] as! [Object]
    precondition(noWidth.count == 1 && noWidth[0]["cells"] as? [String] == ["Pin"])
    precondition(noWidth[0]["columnIndices"] as? [Int] == [2])
    let invalidPosition = node(kAXCellRole, [
      kAXColumnIndexRangeAttribute: column(Int.max - 1), kAXValueAttribute: "B",
    ])
    nodes[b]?["AXCells"] = [invalidPosition]
    let noLayout = try reader.read(["start": 1])
    let unknown = noLayout["rows"] as! [Object]
    precondition(unknown[0]["cells"] as? [String] == ["B"])
    precondition(unknown[0]["columnIndices"] as? [Int] == [Int.max - 1])
    precondition(unknown[1]["cells"] as? [String] == [])
    // A page's cell strings should be usable verbatim as guards, even when
    // their presentation is composed from more than one AX value.
    let region = node(kAXStaticTextRole, [kAXValueAttribute: "UK"])
    let composite = node(kAXCellRole, [kAXChildrenAttribute: [live, secret, region]])
    let numeric = node(kAXCellRole, [kAXValueAttribute: 42])
    nodes[b]?["AXCells"] = [composite, numeric]
    nodes[c]?[kAXValueAttribute] = 7
    let displayed = try reader.read(["start": 1])["rows"] as! [Object]
    let labels = displayed[0]["cells"] as! [String]
    let standalone = displayed[1]["cells"] as! [String]
    precondition(labels == ["Staging UK", "42"] && standalone == ["7"])
    let criteria: [Object] = [["column": 0, "text": labels[0]], ["column": 1, "text": labels[1]]]
    let projected = try reader.read(["columns": [1, Int.max, 0], "where": criteria])
    let matching = projected["rows"] as! [Object]
    precondition(projected["columns"] == nil && matching.count == 1)
    precondition(matching[0]["cells"] as? [String] == ["42", "", "Staging UK"])
    let byCell = try reader.resolve([["where": criteria], ["where": [["column": 0, "text": "7"]]]])
    precondition(byCell.map(\.el) == [b, c])
    expectRPCError(.targetNotFound, "individual descendants are not displayed cell values") {
      _ = try reader.resolve([["where": [["column": 0, "text": "UK"]]]])
    }
    visits.removeAll()
    let guards = try reader.resolve([
      ["index": 1, "text": labels[0]], ["index": 1, "text": labels[1]],
      ["index": 2, "text": standalone[0]],
    ])
    let pass = [b, composite, live, secret, region, numeric, c]
    precondition(guards.map(\.el) == [b, b, c] && visits == pass)
    try reader.recheck(guards)
    precondition(visits == pass + pass)
    let individual = try reader.resolve([["text": "UK"], ["text": labels[0]], ["text": labels[1]]])
    precondition(individual.map(\.el) == [b, b, b])
    for invalid in ["Staging UK 42", "Staging classified UK"] {
      expectRPCError(.targetChanged, "do not join separate cells or expose secure values") {
        _ = try reader.resolve([["index": 1, "text": invalid]])
      }
    }
    nodes[region]?[kAXValueAttribute] = "CA"
    expectRPCError(.targetChanged, "composite label changed before write") {
      try reader.recheck(guards)
    }
    nodes[region]?[kAXValueAttribute] = "UK"
    nodes[numeric]?[kAXValueAttribute] = 43
    expectRPCError(.targetChanged, "numeric display changed before write") {
      try reader.recheck(guards)
    }
    nodes[c]?[kAXValueAttribute] = nil
    nodes[b]?["AXCells"] = [last, first]
    nodes[c]?[kAXTitleAttribute] = "Staging UK"
    let full = try reader.read([:])
    let all = full["rows"] as! [Object]
    precondition(full["columns"] == nil && all.count == 3)
    precondition(all[0]["cells"] as? [String] == ["Staging", "", "Pin"])
    precondition(all[1]["cells"] as? [String] == ["Pin", long])
    precondition(all[1]["columnIndices"] as? [Int] == [2, 0] && all[0]["columnIndices"] == nil)
    precondition(all[0]["selected"] as? Bool == false && all[2]["selected"] == nil)
    precondition(all[2]["cells"] as? [String] == ["Staging UK"])
    ranges.removeAll()
    selecting = true
    let found = try reader.resolve([
      ["text": "UK", "matchMode": "contains"], ["text": "Staging"], ["text": "row-b"],
      ["text": "日本語", "matchMode": "prefix"],
    ])
    precondition(found.map(\.el) == [c, a, b, b])
    try reader.recheck(found)
    precondition(ranges == [0..<3, 2..<3, 0..<1, 1..<2])
    exposed.swapAt(0, 1)
    expectRPCError(.targetChanged, "prior toggle moved a pending named row") {
      try reader.recheck([found[1]])
    }
    try reader.recheck(found, verifyPosition: false)
    nodes[c]?[kAXTitleAttribute] = "Production UK"
    expectRPCError(.targetChanged, "post-selection verification still requires the original label") {
      try reader.recheck(found, verifyPosition: false)
    }
    exposed.swapAt(0, 1)
    // The table may sort or reuse the same AX element while we scan later rows.
    nodes[c]?[kAXTitleAttribute] = "QA"
    onLastRow = { nodes[live]?[kAXValueAttribute] = "Staging 2" }
    expectRPCError(.targetChanged, "reused row still matches prefix") {
      let matches = try reader.resolve([["text": "Stag", "matchMode": "prefix"], ["text": "row-b"]])
      try reader.recheck(matches)
    }
    nodes[live]?[kAXValueAttribute] = "Staging"
    onLastRow = { nodes[a]?[kAXEnabledAttribute] = false }
    expectRPCError(.targetChanged, "row disabled during scan") {
      try reader.recheck(reader.resolve([["text": "Staging"]]))
    }
    nodes[a]?[kAXEnabledAttribute] = true
    onLastRow = { exposed.swapAt(0, 1) }
    expectRPCError(.targetChanged, "row moved during scan") {
      try reader.recheck(reader.resolve([["text": "Staging"]]))
    }
    exposed = [a, b, c]
    onLastRow = nil
    nodes[c]?[kAXTitleAttribute] = "Staging UK"
    for text in ["staging", "classified", "Staging Pin"] {
      expectRPCError(.targetNotFound, "must match one nonsecure string: \(text)") {
        _ = try reader.resolve([["text": text]])
      }
    }
    expectRPCError(.ambiguousTarget, "same button in two rows") {
      _ = try reader.resolve([["text": "Staging"], ["text": "Pin"]])
    }
    nodes[c]?[kAXEnabledAttribute] = false
    expectRPCError(.unsupportedAction, "disabled named row") {
      _ = try reader.resolve([["text": "Staging UK"]])
    }
    expectRPCError(.ambiguousTarget, "disabled duplicates still count") {
      _ = try reader.resolve([["text": "Staging", "matchMode": "prefix"]])
    }
    var failed = AXError.cannotComplete
    nodes[c]?[kAXChildrenAttribute] = AXValueCreate(.axError, &failed)
    expectRPCError(.actionFailed, "failed read could hide a duplicate") {
      _ = try reader.resolve([["text": "Staging"]])
    }
    selecting = false
    nodes[c]?[kAXTitleAttribute] = nil
    expectRPCError(.actionFailed, "an inaccessible row is not a spacer") {
      _ = try reader.read(["start": 2])
    }
    let predicate: Object = ["column": 0, "text": "Staging"]
    expectRPCError(.actionFailed, "do not return a partial filtered page after a later AX failure") {
      _ = try reader.read(["where": [predicate], "columns": [0]])
    }
    expectRPCError(.actionFailed, "a failed predicate read cannot prove uniqueness") {
      _ = try reader.resolve([["where": [predicate]]])
    }
    for invalid: Object in [["start": -1], ["count": 0], ["count": 1.5], ["start": true]] {
      expectInvalidArg({ _ = try reader.read(invalid) }, "invalid row slice")
    }
    for invalid: Object in [[:], ["text": ""], ["text": "x", "role": "AXButton"]] {
      expectInvalidArg({ _ = try reader.resolve([invalid]) }, "invalid named row")
    }
    reader.slice = { _, _ in [a] }
    expectRPCError(.targetChanged, "short row slice") { _ = try reader.read([:]) }
    reader.deadline = .now()
    expectRPCError(.actionFailed, "row read expired") { _ = try reader.read([:]) }
    try await Task {
      let cancelled = AXTableRows(table: table, count: { _ in
        withUnsafeCurrentTask { $0?.cancel() }
        return 3
      }, slice: { _, _ in preconditionFailure("Read AXRows after cancellation") })
      do {
        _ = try cancelled.read([:])
        preconditionFailure("Ignored row read cancellation")
      } catch is CancellationError {}
    }.value
    try checkIndexedRows()
    print("Passed offline native row slices and named selection")
  }

  private static func checkIndexedRows() throws {
    let first = AXUIElementCreateApplication(1101)
    let last = AXUIElementCreateApplication(1102)
    let label = AXUIElementCreateApplication(1103)
    var ranges = [Range<Int>]()
    var visited = [AXUIElement]()
    var lastLabel = "Staging West"
    var lastEnabled = true
    var relocated = false
    var reader = AXTableRows(
      table: AXUIElementCreateSystemWide(), count: { _ in 10_000 },
      slice: { _, range in
        ranges.append(range)
        precondition(range == 0..<1 || range == 9_999..<10_000, "Fetched unrelated AXRows")
        return [range.lowerBound == 0 || relocated ? first : last]
      }, batch: { el, keys in
        visited.append(el)
        var fields: Object = [kAXRoleAttribute: kAXRowRole]
        if el == first {
          precondition(Set(keys) == Set(AXBatch.identity + [kAXEnabledAttribute]))
        } else if el == last {
          fields[kAXEnabledAttribute] = lastEnabled
          fields[kAXChildrenAttribute] = [label]
        } else {
          precondition(el == label)
          fields = [kAXRoleAttribute: kAXStaticTextRole, kAXValueAttribute: lastLabel]
        }
        var attrs = AXBatch(el, [])
        let all = keys + [kAXValueAttribute]
        attrs.merge(all, all.map { fields[$0] as CFTypeRef? ?? kCFNull! })
        return attrs
      })
    let indexed = try reader.resolve([
      ["index": 9_999], ["index": 0], ["index": 9_999, "text": "Stag", "matchMode": "prefix"],
    ])
    precondition(indexed.map(\.el) == [last, first, last])
    try reader.recheck(indexed)
    precondition(ranges.count == 4 && ranges.filter { $0.lowerBound == 0 }.count == 2)
    precondition(visited.count == 6 && visited.filter { $0 == label }.count == 2)
    lastLabel = "Staging East"
    expectRPCError(.targetChanged, "full label changed under same prefix at same index") {
      try reader.recheck(indexed)
    }
    relocated = true
    expectRPCError(.targetChanged, "index-only row identity changed") {
      try reader.recheck([indexed[0]])
    }
    relocated = false
    lastEnabled = false
    expectRPCError(.unsupportedAction, "disabled positional row") {
      _ = try reader.resolve([["index": 9_999]])
    }
    ranges.removeAll()
    expectRPCError(.targetNotFound, "position past end") {
      _ = try reader.resolve([["index": 10_000]])
    }
    precondition(ranges.isEmpty)
    for bad: Object in [
      ["index": -1], ["index": 0.5], ["index": true], ["index": "0"],
      ["index": 0, "text": ""], ["index": 0, "matchMode": "exact"],
    ] {
      expectInvalidArg({ _ = try reader.resolve([bad]) }, "invalid positional selector")
    }
    reader.count = { _ in 2 }
    reader.slice = { _, range in
      ranges.append(range)
      return Array([first, last][range])
    }
    reader.batch = { el, keys in
      let fields: Object = [
        kAXRoleAttribute: kAXRowRole, kAXTitleAttribute: "Deploy",
        kAXIdentifierAttribute: el == first ? "A" : "B",
      ]
      var attrs = AXBatch(el, [])
      let all = keys + [kAXValueAttribute]
      attrs.merge(all, all.map { fields[$0] as CFTypeRef? ?? kCFNull! })
      return attrs
    }
    expectRPCError(.targetChanged, "wrong slot must not find the label elsewhere") {
      _ = try reader.resolve([["index": 0, "text": "B"]])
    }
    precondition(ranges == [0..<1])
    ranges.removeAll()
    let mixed = try reader.resolve([
      ["index": 1, "text": "Deploy"], ["text": "A"], ["index": 0], ["text": "B"],
    ])
    precondition(mixed.map(\.el) == [last, first, first, last])
    try reader.recheck(mixed)
    precondition(ranges == [0..<2, 1..<2, 0..<1])
  }

  private static func checkWindowVisibility() {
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
    ) {
      let window = NativeWindow(
        app: app, birth: "fixture", el: AXUIElementCreateApplication(pid), id: cg?.id, cg: cg,
        role: kAXWindowRole, title: "Fixture", document: nil, frame: cg?.frame,
        minimized: minimized, focused: false, main: false, parentWindowId: nil, parentEl: nil,
        isOnDisplay: onDisplay)
      precondition(window.visibility.rawValue == expected)
      let json = window.json
      precondition(json["visibility"] as? String == expected)
      precondition(json["axAccessible"] as? Bool == true)
      precondition(json["isLikelyCapturable"] as? Bool == (reason == nil))
      precondition(json["captureBlockReason"] as? String == reason)
    }
    let visible = entry(1, onScreen: true)
    check(visible, "on_screen", reason: nil)
    check(visible, "minimized", reason: "minimized", minimized: true)
    check(visible, "off_display", reason: "off_display", onDisplay: false)
    check(entry(2), "off_space", reason: "off_space")
    check(entry(3, alpha: 0), "invisible", reason: "invisible")
    check(nil, "unknown", reason: "no_cg_window")
    check(entry(4, onScreen: true, sharing: 0), "on_screen", reason: "sharing_none")
    let hidden = classifyWindowVisibility(
      minimized: false, isAppHidden: true, cg: visible, frame: frame, isOnDisplay: true)
    precondition(hidden.rawValue == "app_hidden")
    precondition(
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
    precondition(pin?.id == 2 && pin?.pid == pid && pin?.zOrder == 2 && pin?.onScreen == false)
    precondition(discovery.pinnedWindow(99) { _ in nil } == nil)
    let partial = discovery.cgOnlyWindows(
      apps: [app], existingWindowIds: [8, 17], includeOffSpace: false)
    precondition(partial.map { $0["windowId"] as? CGWindowID } == [1, 12])
    precondition(partial[0]["axAccessible"] as? Bool == false)
    precondition(partial[0]["visibility"] as? String == "on_screen")
    let records = discovery.cgOnlyWindows(
      apps: [app], existingWindowIds: [8], includeOffSpace: true)
    precondition(records.map { $0["windowId"] as? CGWindowID } == [1, 2, 12, 17])
    let offSpace = records[1]
    precondition(offSpace["title"] as? String == "Fixture")
    precondition(offSpace["displayId"] as? CGDirectDisplayID == 42)
    precondition(offSpace["visibility"] as? String == "off_space")
    precondition(offSpace["isLikelyOffSpace"] as? Bool == true)
    precondition(offSpace["axAccessible"] as? Bool == false)
    precondition(offSpace["isLikelyCapturable"] as? Bool == false)
    precondition(offSpace["captureBlockReason"] as? String == "off_space")

    // WindowServer can omit the title of a visible window.
    let record = partial[1]
    precondition(record["title"] is NSNull && record["axAccessible"] as? Bool == false)
    precondition(record["visibility"] as? String == "on_screen")
    precondition(record["displayId"] as? CGDirectDisplayID == 42)
    precondition(record["isLikelyCapturable"] as? Bool == true)
    let single = untitled.windowJSON(
      app: app, birth: try? processBirthToken(pid: pid), displays: discovery.displays)
    precondition(NSDictionary(dictionary: record).isEqual(to: single))
    let empty = discovery.cgOnlyWindows(apps: [app], existingWindowIds: [], includeOffSpace: false)
    precondition(empty.map { $0["windowId"] as? CGWindowID } == [1, 12, 17])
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
        precondition(reads.insert(node).inserted, "Cycle or shared node revisited")
        let i = index[node]!
        if i == 0 { return Array(nodes[1...601]) }
        if i < 601 { return [root] }
        return [root, nodes[i + 1]]
      },
      add: { node, role, owner in
        precondition(node == popup && role == kAXPopoverRole && owner == root)
        found = true
        return 77
      })
    precondition(complete && found && reads.count == 639, "Stop at the last unmatched window")
    let expired = try scanNestedSurfaces(
      windows: [root], statusItems: [], unmatched: [77], deadline: .now,
      role: { _ in preconditionFailure("No AX reads after the deadline") },
      children: { _ in [] }, add: { _, _, _ in nil })
    precondition(!expired)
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
      preconditionFailure("Cancellation cannot mean there were no popovers")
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
      precondition(NSDictionary(dictionary: result).isEqual(to: expected))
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
    precondition(NSDictionary(dictionary: result).isEqual(to: fallback([selected])))
    for invalid: Object in [
      ["query": ""], ["query": 1], ["matchMode": "exact"], ["query": "a", "matchMode": "regex"],
    ] {
      expectInvalidArg({ _ = try ListQuery(invalid) }, "invalid list query")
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
    precondition(!handles.remember(window(a, entry(3), "Dialog", role: kAXSheetRole)))
    precondition(!handles.remember(window(a, entry(3, owner: pid + 1), "Foreign")))
    precondition(handles.remember(original) && !handles.remember(original))
    precondition(handles.remember(visible))
    let unavailable = RPCError(.actionFailed, "Window unavailable", axError: .cannotComplete)
    let listed = try handles.missing(from: [], entries: [entry(1), entry(2)], birth: birth, lookup: .listing) { el in
      if el == a { throw unavailable }
      return (pid, 2, kAXWindowRole)
    }
    precondition(listed.count == 1 && listed[0].0 == b)
    let parentLookup = WindowHandles.Lookup.target(id: 1, hasTitle: false, includeChildren: true)
    precondition(parentLookup == .parent(1))
    precondition(WindowHandles.Lookup.target(id: 1, hasTitle: true, includeChildren: true) == parentLookup)
    precondition(WindowHandles.Lookup.target(id: nil, hasTitle: false, includeChildren: true) == nil)
    let parents = handles.missing(from: [], entries: [entry(1), entry(2)], birth: birth, lookup: parentLookup) { el in
      precondition(el == a, "A sibling must not participate in a pinned child inventory")
      return (pid, 1, kAXWindowRole)
    }
    precondition(parents.count == 1 && parents[0].1.id == 1)
    do {
      _ = try handles.missing(from: [visible], entries: [entry(1)], birth: birth, lookup: .title) { _ in
        throw unavailable
      }
      preconditionFailure("Unreadable is neither absent nor proof of a unique match")
    } catch let error as RPCError { precondition(error.isTransientAXReadFailure) }
    do {
      _ = try handles.missing(from: [visible], entries: [entry(1)], birth: birth, lookup: .listing) { _ in
        throw CancellationError()
      }
      preconditionFailure("Off-Space inventory swallowed cancellation")
    } catch is CancellationError {}
    func absent(_ entries: [CGEntry], process: String, current: [NativeWindow] = [visible]) -> Bool {
      handles.missing(from: current, entries: entries, birth: process) { _ in
        preconditionFailure("Must not query a live, absent, or recycled window")
      }.isEmpty
    }
    precondition(absent([entry(1), entry(2)], process: birth, current: [original, visible]))
    precondition(absent([entry(2), entry(3)], process: birth))
    precondition(absent([entry(1, owner: pid + 1)], process: birth))
    precondition(absent([entry(1)], process: "new process"))
    for invalid in [(pid + 1, CGWindowID(1), kAXWindowRole), (pid, 3, kAXWindowRole), (pid, 1, kAXSheetRole)] {
      precondition(handles.missing(from: [visible], entries: [entry(1)], birth: birth) { _ in invalid }.isEmpty)
    }

    let recovered = handles.missing(from: [visible], entries: [entry(1), entry(2)], birth: birth) { el in
      precondition(el == a)
      return (pid, 1, kAXWindowRole)
    }.map { window($0, $1, "Renamed") }
    precondition(recovered.count == 1 && sameWindow(recovered[0], original))
    precondition(recovered[0].visibility == .offSpace && recovered[0].json["axAccessible"] as? Bool == true)
    let discovery = Discovery(inventory: [], displays: [])
    func select(_ target: Object, sibling: NativeWindow) throws -> NativeWindow {
      try discovery.resolveWindow(target, inventory: .init(
        targets: [app], windows: [.success([sibling] + recovered)], pinned: nil))
    }
    let named: Object = ["pid": pid, "windowTitle": "Renamed"]
    let byTitle = try select(named, sibling: visible)
    let byID = try select(["windowId": 1], sibling: visible)
    precondition(sameWindow(byTitle, original) && sameWindow(byID, original))
    do {
      _ = try select(named, sibling: window(b, entry(2), "Renamed"))
      preconditionFailure("A matching inactive tab must count toward ambiguity")
    } catch let error as RPCError { precondition(error.code == .ambiguousTarget) }
    handles.forget(a)
    precondition(absent([entry(1), entry(2)], process: birth))
    precondition(handles.elements.count == 1 && handles.elements[2] == b)
    precondition(handles.remember(window(b, entry(1), "Moved")))
    handles.forget(a)  // A late close for A must not drop B at A's old ID.
    precondition(handles.elements.count == 1 && handles.elements[1] == b)

    // A creation event can be the only opportunity to see a window before the
    // next tab opens. It still needs a live WindowServer owner on lookup.
    handles.forget(b)
    precondition(!handles.remember(a, id: 3, birth: "prior process"))
    precondition(handles.remember(a, id: 3, birth: birth))
    precondition(!handles.remember(a, id: 3, birth: birth))
    precondition(absent([entry(3, owner: pid + 1)], process: birth))
    let created = handles.missing(from: [visible], entries: [entry(3)], birth: birth) { _ in
      (pid, 3, kAXWindowRole)
    }
    precondition(created.count == 1 && created[0].0 == a && created[0].1.id == 3)
    handles.forget(a)
    precondition(absent([entry(3)], process: birth))
  }

  private static func checkFocusTrace() {
    let first = AXUIElementCreateApplication(1001), second = AXUIElementCreateApplication(1002)
    let field = FocusTarget(pid: 1, app: "Editor", windowId: 7, role: kAXTextFieldRole)
    let sheet = FocusTarget(pid: 2, app: "Browser", windowId: 8, role: kAXSheetRole)
    let empty = FocusTarget()
    func focus(_ element: AXUIElement?) -> FocusState {
      FocusState(pid: 1, app: "Editor", window: 7, recipient: element, target: nil, targetWindow: nil)
    }
    let at = Date(timeIntervalSince1970: 1.125)
    var log = FocusLog()
    let initial = log.sample(focus(first), keyboard: field, pointer: empty, at: at)!
    precondition(initial["event"] as? String == "initial" && initial["source"] as? String == "focus")
    precondition(initial["at"] as? String == "1970-01-01T00:00:01.125Z")
    precondition((initial["keyboard"] as? Object)?["recipient"] as? Int == 1)
    precondition((initial["pointer"] as? Object)?.values.allSatisfy { $0 is NSNull } == true)
    precondition(log.sample(focus(AXUIElementCreateApplication(1001)), keyboard: field, pointer: empty) == nil)

    // A queued activation and sheet can belong to another app than the later sample.
    let activated = FocusNotice(activated: FocusTarget(pid: 2, app: "Browser"), at: at)
      .row { _ in preconditionFailure("Activation should not query AX") }
    precondition(activated["event"] as? String == "activated")
    let notice = FocusNotice(kAXSheetCreatedNotification, element: second, at: at)!
    let changed = notice.row { el in
      precondition(CFEqual(el, second))
      return sheet
    }
    for row in [activated, changed] {
      precondition(Set(row.keys) == ["source", "at", "event", "changed"])
      precondition(row["at"] as? String == initial["at"] as? String)
      precondition((row["changed"] as? Object)?["pid"] as? pid_t == 2)
    }
    precondition((changed["changed"] as? Object)?["role"] as? String == kAXSheetRole)
    precondition(FocusNotice(kAXWindowCreatedNotification, element: second) != nil)
    precondition(FocusNotice("AXCustomNotification", element: second) == nil)
    precondition(FocusTarget(role: "AXCustomRole").json["role"] is NSNull)

    // A stalled reader must retain only the newest subjects, even across multiple wraps.
    var pending = FocusNotice.Buffer()
    let capacity = FocusNotice.Buffer.capacity
    let elements = (0..<(2 * capacity + 3)).map { AXUIElementCreateApplication(pid_t(2000 + $0)) }
    for (i, element) in elements.enumerated() {
      let event = i.isMultiple(of: 2)
        ? kAXFocusedWindowChangedNotification : kAXFocusedUIElementChangedNotification
      pending.append(FocusNotice(event, element: element, at: at.addingTimeInterval(Double(i)))!)
    }
    var resolved = [AXUIElement]()
    let burst = pending.drain().map { notice in
      notice.row { element in
        resolved.append(element)
        return empty
      }
    }
    precondition(burst.count == capacity + 1 && resolved == Array(elements.suffix(capacity)))
    let loss = burst[0]
    precondition(Set(loss.keys) == ["source", "event", "at", "count"])
    precondition(loss["source"] as? String == "focus" && loss["event"] as? String == "dropped")
    precondition(loss["count"] as? Int == elements.count - capacity)
    precondition(loss["at"] as? String == initial["at"] as? String)
    precondition(JSONSerialization.isValidJSONObject(burst) && pending.drain().isEmpty)
    pending.append(notice)
    let recovered = pending.drain().map { $0.row { _ in sheet } }
    precondition(recovered.count == 1 && recovered[0]["event"] as? String == kAXSheetCreatedNotification)

    let hovered = log.sample(focus(first), keyboard: field, pointer: sheet)!
    precondition((hovered["keyboard"] as? Object)?["recipient"] as? Int == 1)
    let moved = log.sample(focus(second), keyboard: field, pointer: sheet)!
    precondition(moved["event"] as? String == "sample" && moved["changed"] == nil)
    precondition((moved["keyboard"] as? Object)?["recipient"] as? Int == 2)
    precondition(log.sample(focus(second), keyboard: field, pointer: sheet) == nil)
    let missing = log.sample(focus(nil), keyboard: empty, pointer: empty)!
    precondition((missing["keyboard"] as? Object)?.values.allSatisfy { $0 is NSNull } == true)
    precondition(JSONSerialization.isValidJSONObject([initial, activated, changed, hovered, moved, missing]))
  }

  private static func checkFocusSampling() {
    let front = NSRunningApplication.current
    let pid = front.processIdentifier
    let field = AXUIElementCreateApplication(pid)
    let otherField = AXUIElementCreateSystemWide()
    var reads = [pid_t]()
    func sample(_ owner: pid_t, _ frontmost: Bool) -> (CGWindowID?, AXUIElement?) {
      precondition(frontmost == (owner == pid))
      reads.append(owner)
      return (CGWindowID(reads.count), frontmost ? field : nil)
    }
    let same = focusState(pid, frontmost: front, lookup: sample).json
    precondition(reads == [pid])
    precondition(same["frontmostWindowId"] as? CGWindowID == 1)
    precondition(same["targetFocusedWindowId"] as? CGWindowID == 1)
    let other = focusState(pid + 1, frontmost: front, lookup: sample).json
    precondition(reads == [pid, pid, pid + 1])
    precondition(other["frontmostWindowId"] as? CGWindowID == 2)
    precondition(other["targetFocusedWindowId"] as? CGWindowID == 3)
    precondition(JSONSerialization.isValidJSONObject(other) && other.count == 4)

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
    precondition(a.change(to: state(AXUIElementCreateApplication(pid))) == unchanged)
    precondition(a.change(to: state(nil)) == FocusChange(any: false, user: nil))
    precondition(a.change(to: b) == user)
    precondition(a.change(to: state(field, window: 8)) == user)
    let noWindow = state(field, window: nil)
    let noApp = focusState(nil, frontmost: nil)
    let missing = FocusChange(any: true, user: nil)
    for sample in [noWindow, noApp] {
      var recovery = BatchFocus()
      precondition(recovery.record(a, sample) == missing)
      precondition(recovery.record(sample, a) == missing && recovery.change == missing)
      precondition(sample.change(to: sample) == FocusChange(any: false, user: nil))
    }
    precondition(noWindow.change(to: noApp) == missing)
    precondition(noWindow.change(to: state(otherField, window: nil)) == user)
    let otherApp = FocusState(
      pid: pid + 1, app: nil, window: nil, recipient: nil, target: nil, targetWindow: nil)
    precondition(noWindow.change(to: otherApp) == user)
    let background = state(field, background: 12)
    precondition(background.change(to: state(otherField, background: 12)) == user)
    precondition(background.change(to: state(field, background: 13)) == local)
    // A background document closes; the frontmost app keeps the same keyboard recipient.
    let closed = focusState(pid + 1, frontmost: front) { _, frontmost in
      frontmost ? (7, field) : (nil, nil)
    }
    var documents = BatchFocus()
    precondition(documents.record(background, closed) == local && documents.change == local)
    precondition(documents.record(closed, background) == local && documents.change == local)
    let incomplete = state(nil, background: 13)
    precondition(documents.record(background, incomplete) == FocusChange(any: true, user: nil))
    precondition(documents.change == FocusChange(any: true, user: nil))
    // Activation can arrive after the last step, during settling or observation.
    var delayed = BatchFocus()
    let immediate = delayed.record(background, background)
    let activated = FocusState(
      pid: pid + 1, app: nil, window: 12, recipient: otherField, target: pid + 1, targetWindow: 12)
    _ = delayed.record(nil, activated)
    precondition(immediate == unchanged && delayed.change == user)
    precondition(delayed.first?.pid == pid && delayed.last?.pid == pid + 1)
    var batch = BatchFocus()
    precondition(batch.record(a, b) == user)
    precondition(batch.record(b, a) == user)
    precondition(batch.record(a, a) == unchanged)
    _ = batch.record(nil, a)
    precondition(batch.change == user && batch.first?.window == 7 && batch.last?.window == 7)
    var mixed = BatchFocus()
    precondition(mixed.record(a, a) == unchanged)
    precondition(mixed.record(background, background) == unchanged && mixed.change == unchanged)
    precondition(mixed.record(b, b) == unchanged && mixed.change == user)
    var gap = BatchFocus()
    precondition(gap.record(a, state(nil))?.user == nil)
    precondition(gap.record(state(nil), b)?.user == nil && gap.change == user)
    var refused = BatchFocus()
    precondition(refused.record(nil, a) == nil && refused.change == nil)
  }

  private static func checkPermissionPrompts() async throws {
    let diagnostic = try PermissionRequests(["promptOnFirstUse": true], onUse: nil)
    precondition(diagnostic.accessibility == .check && diagnostic.screenCapture == .check
      && diagnostic.automation == .check)
    let windows = try PermissionRequests([:], onUse: .firstUse)
    precondition(windows.accessibility == .firstUse && windows.screenCapture == .check)
    for enabled in [false, true] {
      let params: Object = ["promptOnFirstUse": enabled]
      let expected: PermissionPrompt = enabled ? .firstUse : .check
      let prompts = try PermissionRequests(params, onUse: enabled ? .check : .firstUse)
      precondition(prompts.accessibility == expected && prompts.automation == expected)
      PermissionPrompt.$request.withValue(PermissionPrompt.override(params)) {
        precondition(PermissionPrompt.onUse == expected)
      }
    }
    let suppressed = try PermissionRequests(
      ["promptAccessibility": false, "promptAutomation": false], onUse: .firstUse)
    precondition(suppressed.accessibility == .check && suppressed.automation == .check)
    let explicit = try PermissionRequests(["promptScreenCapture": true], onUse: .firstUse)
    precondition(explicit.screenCapture == .explicit && explicit.accessibility == .check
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
    precondition(!access(.check) && access(.firstUse, trusted: true) && count == 0)
    precondition(!access(.firstUse) && !access(.firstUse) && count == 1)
    precondition(!access(.explicit) && !access(.firstUse) && count == 2)
    precondition(access(.firstUse, trusted: true) && count == 2)
    try FileManager.default.removeItem(at: bundle)
    try FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: false)
    precondition(!access(.firstUse) && !access(.firstUse) && count == 3)
    precondition(!PermissionPrompt.check.screenCapture(granted: { false }) { fatalError() })
    precondition(PermissionPrompt.firstUse.screenCapture(granted: { true }) { fatalError() })
    precondition(PermissionPrompt.firstUse.screenCapture(granted: { false }) { true })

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
        precondition(calls == (shouldAsk ? [false, true] : [false]))
        precondition(answer == (shouldAsk ? .granted : initial))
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
        preconditionFailure("Missing system application: \(id)")
      }
      precondition(installedApplicationURL(name) == expected, name)
      precondition(installedApplicationURL(id) == expected, id)
      let path = try applicationURL(expected.path)
      precondition(path == expected)
      let parent = expected.deletingLastPathComponent()
      let relative = try applicationURL("./" + expected.lastPathComponent, cwd: parent.path)
      let sibling = try applicationURL("../" + expected.lastPathComponent, cwd: expected.path)
      precondition(relative == expected && sibling == expected)
    }
    precondition(installedApplicationURL("calculator.app") == installedApplicationURL("Calculator"))
    precondition(installedApplicationURL("Calculat*r") == nil)
  }

  private static func checkLaunchBundles() throws {
    let a = URL(fileURLWithPath: "/Applications/Fixture.app")
    let b = URL(fileURLWithPath: "/Other/Fixture.app")
    let selected = try launchBundleURL([a, a], newInstance: true)
    precondition(selected == a)
    expectRPCError(.ambiguousTarget, "A running process is still ambiguous") {
      _ = try launchBundleURL([a, a], newInstance: false)
    }
    for choices: [URL?] in [[a, b], [a, nil], [nil, nil]] {
      expectRPCError(.ambiguousTarget, "New instances still need a unique application bundle") {
        _ = try launchBundleURL(choices, newInstance: true)
      }
    }
  }

  private static func checkAppFiltersAndLaunches() throws {
    // Two disposable command-line processes provide a real shared name and distinct birth tokens.
    let processes = [Process(), Process()]
    defer {
      for process in processes where process.isRunning {
        process.terminate()
        process.waitUntilExit()
      }
    }
    for process in processes {
      process.executableURL = URL(fileURLWithPath: "/bin/sleep")
      process.arguments = ["30"]
      try process.run()
    }
    let pids = processes.map(\.processIdentifier)
    let discovery = Discovery(inventory: [], applications: pids.map(NativeApp.init(pid:)) + [NativeApp(pid: getpid())])
    let listed = try discovery.listApps(["app": "SLEEP"])
    precondition(listed.map(\.processIdentifier) == pids)
    let none = try discovery.listApps(["app": "Not Running"])
    precondition(none.isEmpty)
    expectRPCError(.ambiguousTarget, "Single-process actions still require a PID") {
      _ = try discovery.resolveApp(["app": "sleep"])
    }
    let pinned = try discovery.resolveApp(["app": "sleep", "pid": pids[1]])
    precondition(pinned.processIdentifier == pids[1])

    let args = ["--title", "two words", ""]
    let config = try launchConfiguration(["app": "build/Test.app", "args": args, "allowFocus": false])
    precondition(!config.activates && !config.promptsUserIfNeeded && !config.allowsRunningApplicationSubstitution)
    precondition(config.arguments == args)
    expectInvalidArg({ _ = try launchConfiguration(["app": "Test", "args": "bad"]) }, "Invalid launch args")
    let launches = pids.map { pid in
      BatchLaunch(pid: pid, selector: "./Test.app", result: [
        "app": "Test", "bundleId": "org.example.test", "bundlePath": "/tmp/Test.app",
      ])
    }
    for selector in ["./Test.app", "test", "org.example.test", "/tmp/Test.app"] {
      var target: Object = ["app": selector, "windowTitle": "Board"]
      try BatchLaunch.bind(&target, from: launches)
      precondition(target["pid"] as? pid_t == pids[1] && target["windowTitle"] as? String == "Board")
    }
    for original: Object in [
      ["app": "Test", "pid": pids[0]], ["app": "Test", "windowId": 9], ["app": "Other"], [:],
    ] {
      var target = original
      try BatchLaunch.bind(&target, from: launches)
      precondition(NSDictionary(dictionary: target).isEqual(to: original))
    }
    processes[1].terminate()
    processes[1].waitUntilExit()
    expectRPCError(.targetChanged, "Never rebind a dead launch to another running copy") {
      var target: Object = ["app": "Test"]
      try BatchLaunch.bind(&target, from: launches)
    }
  }

  @MainActor private static func checkBackgroundDrags() async throws {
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
        "drag", action, dispatch, dragHit: { _ in preconditionFailure("A tear-off has no pinned destination") },
        window: source, fromRef: nil, toRef: nil,
        post: { event, pid in
          precondition(pid == source.pid && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
          points.append(event.location)
        })
      precondition(dispatch.sent && result["delivery"] as? String == "background")
      precondition(result["verified"] as? Bool == false)
      precondition(points == [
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
    precondition(sessionPointVisible(end, in: destination, windows: windows, hitWindow: { _ in receiver }))
    precondition(!sessionPointVisible(end, in: destination, windows: windows, hitWindow: { _ in overlay }))
    precondition(sessionPointVisible(end, in: destination, windows: [receiver], hitWindow: { _ in nil }))
    var births = [pid_t: String?]()
    func ref(_ window: NativeWindow) -> StoredElement {
      StoredElement(el: window.el, role: kAXApplicationRole, enabled: true, secure: false,
        inWebArea: false, hostPid: window.pid, remoteBirths: &births)
    }
    let fromRef = ref(source), toRef = ref(destination)
    precondition(fromRef.pid == source.pid && toRef.pid == destination.pid && fromRef.pid != toRef.pid)
    for delivery in [nil, "background"] {
      drop["delivery"] = delivery
      var events = [CGEvent]()
      let result = try await pointer(
        "drag", drop, ActionDispatch(), dragHit: { point in point == end ? receiver : nil },
        window: source, fromRef: nil, toRef: nil, toWindow: destination,
        post: { event, pid in
          precondition(pid == source.pid)
          precondition(event.getIntegerValueField(.eventTargetUnixProcessID) == Int64(source.pid))
          precondition(event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
          events.append(event)
        })
      precondition(result["delivery"] as? String == "background" && result["verified"] as? Bool == false)
      precondition(events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp])
      precondition(events.map(\.location) == [CGPoint(x: 320, y: 530), CGPoint(x: 470, y: 520), end, end])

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
          precondition(pid == source.pid)
          events.append(event)
        })
      precondition(byRef["delivery"] as? String == "background")
      precondition(events.map(\.location) == [CGPoint(x: 320, y: 530), CGPoint(x: 470, y: 520), end, end])
    }

    // Cancel over another window, both with a pinned drop and with an unclaimed tear-off.
    for target in [destination, nil] {
      try await Task {
        var action = target == nil ? params : drop
        if target == nil { action["durationMs"] = 10 }
        let dispatch = ActionDispatch()
        var events = [CGEvent]()
        do {
          _ = try await pointer(
            "drag", action, dispatch, dragHit: { _ in receiver },
            window: source, fromRef: nil, toRef: nil, toWindow: target,
            post: { event, pid in
              precondition(pid == source.pid && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
              events.append(event)
              if event.type == .leftMouseDragged { withUnsafeCurrentTask { $0?.cancel() } }
            })
          preconditionFailure("Drag ignored cancellation")
        } catch is CancellationError {}
        precondition(dispatch.sent && events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
        precondition(frame.contains(events[1].location))
        precondition(events[2].location == CGPoint(x: 320, y: 530), "Cancelled drag released outside the source")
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
            precondition(pid == receiver.pid && id == receiver.id)
            if obstruction == .moved || (obstruction == .movedOnRaise && raises > 0) {
              return receivingWindow(moved, birthToken: birth)
            }
            if obstruction == .replaced { return receivingWindow(receiver, birthToken: "replacement") }
            return destination
          },
          raiseWindow: { window, dispatch in
            precondition(sameWindow(window, destination) && !dispatch.sent)
            raises += 1
            dispatch.sent = true
            hit = receiver
          },
          post: { event, pid in
            precondition(pid == source.pid)
            events.append(event)
            if obstruction == .during && event.type == .leftMouseDragged { hit = covered }
          })
        precondition(obstruction == .before && raises == 1 && result["delivery"] as? String == "background")
        precondition(events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp])
        precondition(events.last?.location == end)
      } catch let error as RPCError {
        precondition(obstruction != .before && error.code == .targetChanged)
        precondition(raises == (obstruction == .movedOnRaise ? 1 : 0))
        if obstruction == .movedOnRaise {
          precondition(dispatch.sent && events.isEmpty)
        } else if obstruction == .during {
          precondition(dispatch.sent && events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
          precondition(events.last?.location == CGPoint(x: 320, y: 530))
        } else {
          precondition(!dispatch.sent && events.isEmpty)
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
            precondition(pid == source.pid)
            events.append(event)
            if event.type == .leftMouseDragged { hit = moved }
          })
        preconditionFailure("Dropped onto an obscured or moved destination")
      } catch let error as RPCError {
        precondition(error.code == .targetChanged)
      }
      if initial.id == covered.id {
        precondition(!dispatch.sent && events.isEmpty)
      } else {
        precondition(dispatch.sent && events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
        precondition(events.last?.location == CGPoint(x: 320, y: 530))
      }
    }
    for window in [source, nil] {
      var action = params
      if window != nil { action["delivery"] = "session" }
      let dispatch = ActionDispatch()
      do {
        _ = try await pointer(
          "drag", action, dispatch, window: window, fromRef: nil, toRef: nil,
          post: { _, _ in preconditionFailure("Session drag posted without allowFocus") })
        preconditionFailure("Session drag accepted without allowFocus")
      } catch let error as RPCError {
        precondition(error.code == .focusRequired && !dispatch.sent)
      }
    }
  }

  @MainActor private static func checkKeyboardChords() async throws {
    typealias Expected = (CGEventType, Int64, UInt64)
    func check(_ events: [CGEvent], _ expected: [Expected]) {
      precondition(events.count == expected.count)
      for (event, (type, code, flags)) in zip(events, expected) {
        precondition(event.type == type && event.getIntegerValueField(.keyboardEventKeycode) == code)
        precondition(event.flags.rawValue == flags, "Key \(code): \(event.flags.rawValue) != \(flags)")
      }
    }
    let plain = try keyboardChord(keyCode: 0, flags: [])
    // .privateState requests a new ID; Quartz assigns a concrete ID on creation.
    let state = plain.source!.sourceStateID
    precondition(state != .combinedSessionState && state != .hidSystemState)
    precondition((plain.press + plain.release).allSatisfy { CGEventSource(event: $0)?.sourceStateID == state })
    check(plain.press, [(.keyDown, 0, 0)])
    check(plain.release, [(.keyUp, 0, 0)])
    let controlShift: [Expected] = [(.flagsChanged, 59, 0x40001), (.flagsChanged, 56, 0x60003)]
    let unwind: [Expected] = [(.flagsChanged, 56, 0x40001), (.flagsChanged, 59, 0)]
    let chord = try keyboardChord(keyCode: 17, flags: [.control, .shift])
    let presses = controlShift + [(.keyDown, 17, 0x60003)]
    let releases: [Expected] = [(.keyUp, 17, 0x60003)] + unwind
    check(chord.press, presses)
    check(chord.release, releases)
    for code: CGKeyCode in [9, 13] {  // Paste and close.
      let command = try keyboardChord(keyCode: code, flags: .command)
      check(command.press, [(.flagsChanged, 55, 0x100008), (.keyDown, Int64(code), 0x100008)])
      check(command.release, [(.keyUp, Int64(code), 0x100008), (.flagsChanged, 55, 0)])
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
        check(single.press, [(.flagsChanged, Int64(code), mask)])
        check(single.release, [(.flagsChanged, Int64(code), 0)])
      }
    }
    let right = try keyboardChord(keyCode: 60, flags: [.control, .shift])
    check(right.press, [(.flagsChanged, 59, 0x40001), (.flagsChanged, 60, 0x60005)])
    check(right.release, [(.flagsChanged, 60, 0x40001), (.flagsChanged, 59, 0)])
    let all = try keyboardChord(
      keyCode: nil, flags: [.shift, .option, .command, .function, .capsLock, .control])
    precondition(all.press.map { $0.getIntegerValueField(.keyboardEventKeycode) } == [55, 58, 59, 56, 63, 57])
    var events = [CGEvent]()
    _ = try await keyboard(
      "key", ["modifiers": ["shift", "ctrl"], "allowFocus": true], ActionDispatch(), window: nil, ref: nil,
      post: { event, pid in
        precondition(pid == nil)
        events.append(event)
      })
    check(events, controlShift + unwind)

    let windowField = CGEventField(rawValue: 51)!
    events.removeAll()
    let dispatch = ActionDispatch()
    let task = Task { @MainActor in
      let target = KeyboardTarget(pid: 12345, windowId: 7, post: { event, pid in
        precondition(pid == 12345)
        precondition(event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid()))
        precondition(event.getIntegerValueField(.eventTargetUnixProcessID) == 12345)
        precondition(event.getIntegerValueField(windowField) == 7)
        events.append(event)
        if event.type == .keyDown { withUnsafeCurrentTask { $0?.cancel() } }
      }) {}
      try await target.send(chord, dispatch, duration: 1000)
    }
    do {
      try await task.value
      preconditionFailure("Cancelled key hold completed")
    } catch is CancellationError {}
    precondition(dispatch.sent && dispatch.postedBackgroundInput)
    check(events, presses + releases)
    for (earlier, later) in zip(events, events.dropFirst()) {
      precondition(earlier.timestamp <= later.timestamp, "Chord timestamps must be non-decreasing")
    }
    precondition(events.last!.timestamp >= events.first!.timestamp)

    // Session delivery must preserve the fields Quartz supplied, including a nonzero source PID.
    let fields: [CGEventField] = [.eventSourceUnixProcessID, .eventTargetUnixProcessID, windowField]
    for event in plain.press + plain.release {
      for field in fields { event.setIntegerValueField(field, value: 42) }
    }
    events.removeAll()
    let session = KeyboardTarget(pid: nil, windowId: nil, post: { event, pid in
      precondition(pid == nil && fields.allSatisfy { event.getIntegerValueField($0) == 42 })
      events.append(event)
    }) {}
    try await session.send(plain, ActionDispatch(), duration: 0)
    check(events, [(.keyDown, 0, 0), (.keyUp, 0, 0)])
  }

  @MainActor private static func checkKeyboardLayout() async throws {
    let map = activeKeyboardLayoutMap()
    if !map.isEmpty { precondition(map[" "]?.keyCode == CGKeyCode(kVK_Space)) }
    precondition(map["\n"] == nil && map["\t"] == nil && map["\u{1F4DD}"] == nil)
    if !map.isEmpty, let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() {
      withExtendedLifetime(source) {
        guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return }
        let id = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
        if id == "com.apple.keylayout.US" || id == "com.apple.keylayout.ABC" {
          precondition(map["h"] == KeyboardLayoutEntry(keyCode: 4, modifiers: []))
          precondition(map["!"] == KeyboardLayoutEntry(keyCode: 18, modifiers: .shift))
          precondition(map["+"] == KeyboardLayoutEntry(keyCode: CGKeyCode(kVK_ANSI_Equal), modifiers: .shift))
          precondition(map["*"] == KeyboardLayoutEntry(keyCode: CGKeyCode(kVK_ANSI_8), modifiers: .shift))
          precondition(map["\u{00E5}"] == KeyboardLayoutEntry(keyCode: 0, modifiers: .option))
          // Option-E starts a composition. It must never be sent alone for a standalone acute.
          precondition(map["\u{00B4}"] != KeyboardLayoutEntry(keyCode: 14, modifiers: .option))
        }
      }
    }
    let text = "hello! 123+*\u{00E5}\u{00B4}\u{1F4DD}"
    var events = [CGEvent]()
    _ = try await keyboard(
      "type", ["text": text + "\r\n\t\n\r", "allowFocus": true], ActionDispatch(), window: nil, ref: nil,
      post: { event, pid in
        precondition(pid == nil)
        events.append(event)
      })
    for type: CGEventType in [.keyDown, .keyUp] {
      let keys = events.filter { $0.type == type }
      precondition(keys.count == text.count + 4)
      for (char, event) in zip(text, keys) {
        let mapped = map[char]
        precondition(event.getIntegerValueField(.keyboardEventKeycode) == Int64(mapped?.keyCode ?? 0))
        // NSEvent.characters re-translates key-up events from the virtual code.
        var units = [UniChar](repeating: 0, count: char.utf16.count + 1)
        var length = 0
        event.keyboardGetUnicodeString(
          maxStringLength: units.count, actualStringLength: &length, unicodeString: &units)
        precondition(units.prefix(length).elementsEqual(char.utf16))
        precondition(event.flags.contains(.maskShift) == (mapped?.modifiers.contains(.shift) ?? false))
        precondition(event.flags.contains(.maskAlternate) == (mapped?.modifiers.contains(.option) ?? false))
      }
      precondition(keys.suffix(4).map { $0.getIntegerValueField(.keyboardEventKeycode) } == [36, 48, 36, 36])
    }
  }

  @MainActor private static func checkMachO() throws {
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
    precondition(machOLinksSDL3(linked) && !machOLinksSDL3(other))
    let files = FileManager.default
    let directory = files.temporaryDirectory.appendingPathComponent("macuse-sdl3-\(UUID().uuidString)")
    try files.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: directory) }
    let executable = directory.appendingPathComponent("sdl-freerdp3")
    let symlink = directory.appendingPathComponent("sdl-freerdp")
    try linked.write(to: executable)
    // A short relative link's own size cannot cover even the 64-bit Mach-O header.
    try files.createSymbolicLink(atPath: symlink.path, withDestinationPath: executable.lastPathComponent)
    precondition(machOLinksSDL3(at: symlink))
    for command: UInt32 in [0x80000018, 0x8000001f, 0x20] {
      precondition(machOLinksSDL3(thin("@rpath/SDL3.framework/Versions/A/SDL3", command: command)))
    }
    precondition(!machOLinksSDL3(thin("libSDL3.dylib", command: 0xd)))
    for big in [true, false] {
      let fat = words([
        0xcafebabe, 2, 0x1000007, 3, 48, UInt32(other.count), 0,
        0x100000c, 0, UInt32(48 + other.count), UInt32(linked.count), 0,
      ], big: big) + other + linked
      precondition(machOLinksSDL3(fat))
      let wide = words([0xcafebabf, 1, 0x100000c, 0], big: big)
        + [UInt64(40), UInt64(linked.count)].map { big ? $0.bigEndian : $0.littleEndian }
          .withUnsafeBytes { Data($0) }
        + words([0, 0]) + linked
      precondition(machOLinksSDL3(wide))
      for data in [fat, wide, linked] {
        for count in 0..<data.count { precondition(!machOLinksSDL3(data.prefix(count))) }
      }
      var overflow = wide
      overflow.replaceSubrange(16..<24, with: Data(repeating: 0xff, count: 8))
      precondition(!machOLinksSDL3(overflow))
    }
    for (offset, value): (Int, UInt32) in [(16, .max), (20, .max), (36, 0), (36, .max), (40, 4), (40, .max)] {
      var malformed = linked
      malformed.replaceSubrange(offset..<(offset + 4), with: words([value]))
      precondition(!machOLinksSDL3(malformed))
    }
    var unterminated = linked
    for i in 56..<unterminated.count where unterminated[i] == 0 { unterminated[i] = 65 }
    precondition(!machOLinksSDL3(unterminated))
    precondition(machOLinksSDL3((Data([0]) + linked).dropFirst()))
  }

  @MainActor private static func checkSessionPointer(_ window: NativeWindow) async throws {
    let frame = window.frame!
    let hit = CGEntry(
      id: window.id!, pid: window.pid, frame: frame, layer: 0, zOrder: 0, onScreen: true, name: nil)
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
            post: { _, _ in preconditionFailure("Expired mouse_up posted input") })
          preconditionFailure("Expired mouse_up accepted")
        } catch let error as RPCError {
          precondition(error.code == .targetNotFound && !expired.sent)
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
              precondition(pid == nil)
              posted.append(event)
              // Cancel at the start of the hold, before the next button edge.
              if cancel && (kind == "drag" || kind == "mouse_up" ? event.location == to : event.type == .mouseMoved) {
                withUnsafeCurrentTask { $0?.cancel() }
              }
            })
          precondition(result["delivery"] as? String == "session")
        }
        do {
          try await task.value
          precondition(!cancel)
        } catch is CancellationError { precondition(cancel) }
        let expected = cancel && (kind == "click" || kind == "mouse_down") ? [move] : (freeRDP ? primed : normal)
        precondition(dispatch.sent && !dispatch.postedBackgroundInput && posted.count == expected.count)
        for (event, edge) in zip(posted, expected) {
          precondition(event.type == edge.0 && event.location == edge.1, kind)
        }
        if kind == "mouse_up" {
          precondition(posted.last?.getIntegerValueField(.mouseEventClickState) == 2)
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
      preconditionFailure("Click continued after target became obscured during motion settle")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged && obscuredDispatch.sent)
      precondition(postedAfterMove == [.mouseMoved])
    }
  }

  @MainActor private static func checkSDL3Routing(_ window: NativeWindow) async throws {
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
          func post(_ event: CGEvent, _ pid: pid_t?) {
            precondition(pid == window.pid)
            precondition(event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid()))
            precondition(event.getIntegerValueField(.eventTargetUnixProcessID) == Int64(window.pid))
            precondition(event.getIntegerValueField(CGEventField(rawValue: 51)!) == 7)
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
            precondition(!blocked && dispatch.sent && dispatch.postedBackgroundInput)
            precondition(result["delivery"] as? String == "background" && !posted.isEmpty)
            if kind == "scroll" {
              precondition(posted == (sdl ? [.scrollWheel] : [.mouseMoved, .scrollWheel]))
            } else if kind == "click" {
              let click: [CGEventType] = [.leftMouseDown, .leftMouseUp]
              precondition(posted == (sdl ? click : [.mouseMoved] + click))
            }
          } catch let error as RPCError {
            precondition(blocked && !dispatch.sent && posted.isEmpty, error.message)
            precondition(error.code == (allow ? .unsupportedAction : .focusRequired), error.message)
            precondition(error.message.contains("SDL3"))
          }
        }
      }
    }
  }

  @MainActor private static func checkInputRouting() async throws {
    try await checkKeyboardChords()
    try await checkKeyboardLayout()
    try checkMachO()
    precondition(systemKeyCode(["key": "volume_up"]) != nil)
    precondition(systemKeyCode(["key": "volume_up", "keyCode": 0]) == nil)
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
        preconditionFailure("Invalid keyboard input accepted")
      } catch let error as RPCError {
        precondition(error.code == .invalidArgument && !dispatch.sent, error.message)
      }
    }
    let empty = ActionDispatch()
    _ = try await dispatchAction(
      "type", ["text": "", "allowFocus": false], nil, SnapshotStore(), empty) { _ in }
    precondition(!empty.sent)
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
        preconditionFailure("Input dispatched to a nonexistent recipient")
      } catch let error as RPCError {
        precondition(error.code == expected && !dispatch.sent, error.message)
      }
    }
    var events = [CGEventType]()
    _ = try await pointer(
      "click", ["delivery": "background", "x": 5, "y": 8], ActionDispatch(),
      window: window, fromRef: nil, toRef: nil,
      post: { event, recipient in
        precondition(recipient == pid && event.location == CGPoint(x: 305, y: 508))
        precondition(event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
        events.append(event.type)
      })
    precondition(events == [.mouseMoved, .leftMouseDown, .leftMouseUp])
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
          precondition(el == button.el)
          if advertised { presses += 1 }
          return advertised
        },
        isSDL3: { _ in true }, isFreeRDPSDL3: { _ in true },
        post: { _, _ in preconditionFailure("Posted a mouse event outside the window") })
    }
    let click = try await clippedClick(["allowFocus": false], advertised: true)
    precondition(click["method"] as? String == kAXPressAction && presses == 1)
    for (params, advertised): (Object, Bool) in [
      (["delivery": "background"], true), (["clickCount": 2], true), ([:], false),
    ] {
      do {
        _ = try await clippedClick(params, advertised: advertised)
        preconditionFailure("Accepted a clipped pointer click")
      } catch let error as RPCError {
        precondition(error.code == .invalidArgument && presses == 1)
      }
    }
    do {
      _ = try await pointer(
        "click", ["delivery": "background"], ActionDispatch(), window: window,
        fromRef: button, toRef: nil,
        post: { _, _ in preconditionFailure("Posted a click without a target point") })
      preconditionFailure("Missing bounds accepted for pointer delivery")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged && error.message.contains("scroll_to_visible, press, or page_click"))
    }
    for kind in ["window_focus", "app_activate", "launch_app", "open_url", "open_file"] {
      let dispatch = ActionDispatch()
      do {
        _ = try await dispatchAction(
          kind, ["allowFocus": false, "activate": true], nil, SnapshotStore(), dispatch
        ) { _ in }
        preconditionFailure("Unexpected activation: \(kind)")
      } catch let error as RPCError {
        precondition(error.code == .focusRequired && !dispatch.sent)
      }
    }
    for option in ["screenshotAfter", "ocrAfter"] {
      let p: Object = ["displayId": 42, option: true]
      let plan = try ActObservePlan(p)
      let obs = plan.buildObserveParams(topParams: p, target: p, surface: nil, priorWindow: nil)
      precondition(obs["scope"] as? String == "display" && obs["displayId"] as? Int == 42)
      precondition(obs["includeAx"] as? Bool == false)
      let pinned = plan.buildObserveParams(
        topParams: p, target: ["displayId": 42, "windowId": 1], surface: nil, priorWindow: nil)
      precondition(pinned["scope"] as? String == "window" && pinned["displayId"] == nil)
    }
    let crop = ["cropRect": ["x": 10, "y": 20, "width": 300, "height": 100]]
    for screenshot in [false, true] {
      let p: Object = [
        "displayId": 42, "ocrAfter": "text", "observeOptions": crop, "screenshotAfter": screenshot,
      ]
      let plan = try ActObservePlan(p)
      let obs = plan.buildObserveParams(topParams: p, target: p, surface: nil, priorWindow: nil)
      precondition(plan.captureAfter && obs["scope"] as? String == "display")
      precondition(obs["ocr"] as? String == "text" && obs["screenshot"] as? Bool == screenshot)
      precondition(obs["includeAx"] as? Bool == false && obs["cropRect"] != nil)
    }
  }

  private static func checkShortcutCancellation() async throws {
    let ready = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: ready) }
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/bin/sh")
    child.arguments = ["-c", #"trap '' TERM; : > "$1"; exec /bin/sleep 5"#, "test", ready.path]
    let task = Task { try await Shortcut.execute(child, stage: nil) }
    let deadline = ContinuousClock.now + .seconds(2)
    while !FileManager.default.fileExists(atPath: ready.path) {
      precondition(ContinuousClock.now < deadline, "Child failed to start")
      try await Task.sleep(for: .milliseconds(10))
    }
    task.cancel()
    do {
      _ = try await task.value
      preconditionFailure("Cancelled child reported success")
    } catch let error as RPCError {
      precondition(error.code == .unknownOutcome)
      precondition(!child.isRunning && child.terminationStatus == SIGKILL)
      precondition(kill(child.processIdentifier, 0) == -1 && errno == ESRCH)
    }
  }

  private static func checkShortcutPostExitPipeDrain() async throws {
    func require(_ condition: Bool, _ message: String) throws {
      guard condition else { throw RPCError(.verificationFailed, message) }
    }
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
    precondition(store.actionInputs(for: write, observeOptions: [:]) === store)
    // Simulate the next page of observations arriving while the batch is suspended.
    for _ in 0..<64 { _ = store.retain(.window(window)) }
    expectRPCError(.staleSnapshot, "evicted session input") { _ = try store.get(source) }
    expectRPCError(.staleSnapshot, "unrelated input") { _ = try inputs.get(unrelated) }
    _ = try inputs.get(source).requireWindow().element("e1")
    _ = try inputs.get(root).requireWindow().element("e1")
    let diff = try diffBaseline(plan.options, inputs)
    precondition(diff?.id == baseline)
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
    func expectMembershipRejected(_ label: String, requireExactMessage: Bool, _ block: () throws -> Void) {
      do {
        try block()
        preconditionFailure("Expected target_changed membership rejection for \(label)")
      } catch let error as RPCError {
        precondition(
          error.code == .targetChanged,
          "Expected target_changed for \(label), got \(error.code.rawValue)")
        if requireExactMessage {
          precondition(
            error.message.contains("no longer belongs to the observed target"),
            "Expected membership rejection message for \(label), got: \(error.message)")
        }
      } catch {
        preconditionFailure("Expected RPCError for \(label), got \(error)")
      }
    }
    expectMembershipRejected("stale live diff rootRef membership pre-dispatch", requireExactMessage: true) {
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
    expectMembershipRejected("stale live rootRef membership pre-dispatch", requireExactMessage: axTrusted) {
      let p: Object = [
        "windowId": 103, "observeOptions": ["rootRef": "e1", "snapshotId": snapDetached],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    expectMembershipRejected("stale live textRange rootRef membership pre-dispatch", requireExactMessage: axTrusted) {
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
    expectMembershipRejected("stale live cropRef membership pre-dispatch", requireExactMessage: axTrusted) {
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
      expectRPCError(.captureUnavailable, "zero-bounds cropBounds at capture time") {
        _ = try windowAppRoot.cropBounds("e1", appPin)
      }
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

    // 2b. observeOptions role and matchMode validation (window, diff projection, and surface).
    try {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["role": "AXButton", "query": "Save", "matchMode": "prefix"],
      ]
      let plan = try ActObservePlan(p)
      precondition(plan.observeAfter)
      try plan.validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }()
    expectRPCError(.invalidArgument, "observeOptions role with observeAfter false") {
      _ = try ActObservePlan(["observeAfter": false, "observeOptions": ["role": "AXButton"]])
    }
    expectRPCError(.invalidArgument, "observeOptions matchMode with observeAfter false") {
      _ = try ActObservePlan(["observeAfter": false, "observeOptions": ["matchMode": "exact"]])
    }
    expectRPCError(.invalidArgument, "observeOptions empty role") {
      let p: Object = ["windowId": 101, "observeOptions": ["role": ""]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    expectRPCError(.invalidArgument, "observeOptions invalid matchMode") {
      let p: Object = ["windowId": 101, "observeOptions": ["matchMode": "regex"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    expectRPCError(.invalidArgument, "observeOptions diffFromSnapshotId role mismatch") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["diffFromSnapshotId": snapA, "role": "AXButton"],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    expectRPCError(.invalidArgument, "observeOptions diffFromSnapshotId matchMode mismatch") {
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
    expectRPCError(.invalidArgument, "surface observeOptions empty role") {
      let p: Object = ["observeOptions": ["role": ""]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }
    expectRPCError(.invalidArgument, "surface observeOptions invalid matchMode") {
      let p: Object = ["observeOptions": ["matchMode": "regex"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }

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
    precondition(foldedTarget["windowId"] as? CGWindowID == 202)
    let down: (String, Object) = ("mouse_down", ["x": 10, "y": 20])
    let pinnedURL = mixedActions[1]
    for ref in [["ocr": "Drop"], ["text": "Drop"]] {
      let up: (String, Object) = ("mouse_up", ["ref": ref])
      expectRPCError(.invalidArgument, "a later open_url cannot target an earlier live ref") {
        _ = try GlobalAction.preflightTarget(for: [down, up, pinnedURL], baseTarget: [:], store: store)
      }
      let earlier = try GlobalAction.preflightTarget(for: [pinnedURL, up], baseTarget: [:], store: store).target
      precondition(earlier["windowId"] as? CGWindowID == 202)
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
    precondition(
      dispatchPinned == nil && dispatchTarget["windowId"] == nil,
      "open_url-seeded live preflight must not seed dispatch target or pin earlier steps")
    expectRPCError(.ambiguousTarget, "earlier scroll still refuses ambiguous multi-window target") {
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
    precondition(explicitPinned?.id == 202)

    expectRPCError(.targetChanged, "action-level open_url.windowId vs wrong-window diff baseline") {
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
    expectRPCError(.targetChanged, "scroll then launch_app rejects moved cropRef pre-dispatch") {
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
    precondition(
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
    precondition(
      unpinned["windowTitle"] as? String == "Report"
        && unpinned["windowTitleMatchMode"] as? String == "prefix",
      "A launch-only observation needs the original window selector")
    launched["windowId"] = 101
    let selected = plan.buildObserveParams(
      topParams: titled, target: launched, surface: nil, priorWindow: nil)
    precondition(
      selected["windowId"] as? Int == 101 && selected["windowTitle"] == nil
        && selected["windowTitleMatchMode"] == nil,
      "Post-action observation must follow the selected window after its title changes")
    expectRPCError(.invalidArgument, "conflicting open_url.windowId vs batch windowId") {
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
    // Stale-birth retained owner (simulating a recycled PID) must not arm settle watches.
    let staleOwner = SurfaceOwner(
      pid: hostPid, birth: "stale-birth-token", bundleId: "com.example.stale", appName: "Stale",
      root: rootA)
    let staleExtras = SurfaceSnapshot(scope: .extras, elements: [:], owners: [staleOwner])
    let staleTargets = try staleExtras.settleWatchTargets(filterParams: [:])
    precondition(staleTargets.isEmpty, "Stale-birth surface owner must not arm settle watches")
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

  private static func checkBrowserPageEvents() {
    precondition(RPCRequest("browser_page", ["mutating": false]).isRead)
    for invalidOrMutating: Object in [[:], ["mutating": true], ["mutating": 0], ["mutating": "false"]] {
      precondition(!RPCRequest("browser_page", invalidOrMutating).isRead)
    }
    // Inspect the actual Apple Event descriptors without sending them.
    let target = NSAppleEventDescriptor(processIdentifier: getpid())
    let tab = NSAppleEventDescriptor(int32: 17)
    let script = "JSON.stringify({title:'🧭'})"
    let direct = NSHFSTypeCodeFromFileType("'----'")
    let chromium = BrowserFamily.chromium.pageEvent(target: target, tab: tab, script: script)
    precondition(chromium.eventClass == NSHFSTypeCodeFromFileType("'CrSu'"))
    precondition(chromium.eventID == NSHFSTypeCodeFromFileType("'ExJa'"))
    precondition(chromium.paramDescriptor(forKeyword: direct)?.int32Value == 17)
    precondition(chromium.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'JvSc'"))?.stringValue == script)
    let safari = BrowserFamily.safari.pageEvent(target: target, tab: tab, script: script)
    precondition(safari.eventClass == NSHFSTypeCodeFromFileType("'sfri'"))
    precondition(safari.eventID == NSHFSTypeCodeFromFileType("'dojs'"))
    precondition(safari.paramDescriptor(forKeyword: direct)?.stringValue == script)
    precondition(safari.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'dcnm'"))?.int32Value == 17)
    precondition(BrowserFamily.safari.pagePermissionHint(8)?.contains("Show features for web developers") == true)
    precondition(BrowserFamily.chromium.pagePermissionHint(8) == nil)
    precondition(BrowserFamily.chromium.pagePermissionHint(12)?.contains("macuse_list") == true)
    precondition(BrowserFamily.chromium.pagePermissionHint(13) != nil)
    for status in [-1728, -1719, -600] {
      precondition(browserTargetError(status)?.code == .targetNotFound)
    }
    precondition(browserTargetError(-1712) == nil, "A timeout is not proof that the target disappeared")
    expectRPCError(.unknownOutcome, "missing page mutation reply") {
      _ = try browserPageReply(.null(), mutating: true)
    }
    expectRPCError(.actionFailed, "missing page read reply") {
      _ = try browserPageReply(.null(), mutating: false)
    }
  }

  private static func checkBrowserMetadata() async throws {
    checkBrowserPageEvents()
    for (pid, expected): (pid_t, ErrorCode) in [(getpid(), .targetChanged), (Int32.max, .targetNotFound)] {
      let (result, sent) = await browserWork { op in
        try op.checkTarget(pid: pid, birth: "stale", mutating: true)
      }
      precondition(!sent)
      expectRPCError(expected, "Browser identity changed before sending the event") { try result.get() }
    }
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
    var expiredTabs = BrowserScan(maxDepth: 1, maxElements: 1, deadline: .now)
    expiredTabs.roleTabs = [AXUIElementCreateApplication(getpid())]
    let partial = expiredTabs.result(document: nil)
    precondition(partial["truncated"] as? Bool == true && (partial["tabs"] as? [Object])?.isEmpty == true)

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
    let differentIndex = try correlatedBrowserWindow(target, [firstOnScreen, moved, otherTab, renamed])
    precondition(differentIndex == 0)
    do {
      _ = try correlatedBrowserWindow(target, [moved, otherTab, renamed])
      preconditionFailure("Changed bounds, URL or title must refuse correlation.")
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
    precondition(nativeMatch == 1)
    let fallbackMatch = try correlatedBrowserWindow(chromiumWithoutNative, [otherTab, nativeCandidate])
    precondition(fallbackMatch == 1)
    // Audio-decorated NSWindow.title ("Example 🔊") with AXTitle ("Example - Audio playing - Google Chrome")
    // correlates via activeTabTitle when kCGWindowName is unavailable, and RTL/localized suffix works too.
    let chromiumAudioAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Audio playing - Google Chrome", nativeTitle: nil)
    let audioCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example \u{1F50A}", activeTabTitle: "Example")
    let audioMatch = try correlatedBrowserWindow(chromiumAudioAX, [otherTab, audioCandidate])
    precondition(audioMatch == 1)
    let chromiumRtlAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Google Chrome - Example", nativeTitle: nil)
    let rtlMatch = try correlatedBrowserWindow(chromiumRtlAX, [otherTab, nativeCandidate])
    precondition(rtlMatch == 1)
    // Browser scripting defaults to 4s without a deadline. With one, use the remaining
    // request-wide budget across multi-step batches. Consent prompts cap at 30s.
    let t0 = DispatchTime(uptimeNanoseconds: 10_000_000_000)
    precondition(browserWorkBudgetMs(prompt: false, requestDeadline: nil, now: t0) == 4_000)
    precondition(browserWorkBudgetMs(prompt: true, requestDeadline: nil, now: t0) == 30_000)
    let d2000 = requestWorkDeadline(2_000, now: t0)
    precondition(browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0) == 1_500)
    // After 1,200 ms elapsed in an earlier step, only 300 ms remains on the request deadline.
    precondition(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_200))
        == 300)
    // Once the request deadline is reached, refuse before dispatching browser work.
    precondition(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_500))
        == nil)
    precondition(
      browserWorkBudgetMs(prompt: false, requestDeadline: requestWorkDeadline(400, now: t0), now: t0)
        == 300)
    precondition(
      browserWorkBudgetMs(
        prompt: false, requestDeadline: requestWorkDeadline(10_000, now: t0), now: t0) == 9_500)
    // AESendMessage takes 60 ticks per second; zero would disable its timeout.
    precondition(browserTimeoutTicks(until: t0 - .milliseconds(1), now: t0) == 1)
    precondition(browserTimeoutTicks(until: t0 + .milliseconds(1), now: t0) == 1)
    precondition(browserTimeoutTicks(until: t0 + .milliseconds(999), now: t0) == 59)
    precondition(browserTimeoutTicks(until: t0 + .milliseconds(1_250), now: t0) == 75)
    let distant = requestWorkDeadline((1 << 53) - 1, now: t0)!
    precondition(browserTimeoutTicks(until: distant, now: t0) == 1_106_804_643_822)
    let (expiredResult, expiredSent) = await browserWork(
      requestDeadline: DispatchTime.now() - .milliseconds(10)
    ) { _ in
      preconditionFailure("Expired request deadline must refuse before running browser work.")
    }
    precondition(!expiredSent)
    if case .failure(let err as RPCError) = expiredResult {
      precondition(err.code == .actionFailed)
    } else {
      preconditionFailure("Expected pre-dispatch actionFailed error for expired request deadline.")
    }
    try await checkBrowserCancellation()
    do {
      _ = try correlatedBrowserWindow(chromiumWithNative, [axOnlyCandidate])
      preconditionFailure("When kCGWindowName is present, correlation must require exact native title equality.")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [emptyCandidate, renamed])
      preconditionFailure("Empty or mismatched native titles must not match a suffixed Chromium AXTitle.")
    } catch let error as RPCError {
      precondition(error.code == .targetChanged)
    }
    do {
      let otherSpaceNative = BrowserWindowSignature(
        index: 1, bounds: frame, url: target.url, title: "Example")
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [otherSpaceNative, nativeCandidate])
      preconditionFailure("Suffixed Chromium AXTitle correlation must still reject ambiguous windows across Spaces.")
    } catch let error as RPCError {
      precondition(error.code == .ambiguousTarget)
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
            preconditionFailure("Browser cancellation did not release the caller")
          }
          try operation.check()
        }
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
            preconditionFailure("Cancelled browser scan continued")
          } catch is CancellationError {}
          precondition(reads == [kAXPositionAttribute])
        }
        let (result, sent) = await task.value
        precondition(sent == mutating)
        if mutating {
          try result.get()
        } else {
          release.signal()
          guard case .failure(is CancellationError) = result else {
            preconditionFailure("Expected the pending browser read to cancel")
          }
        }
      }
    }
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
      precondition(tile.frame(in: visible, currentSize: size) == expected, position)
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
    func write(_ key: String, _ value: AXValue) {
      writes.append(key)
      switch key {
      case kAXPositionAttribute: precondition(AXValueGetValue(value, .cgPoint, &current.origin))
      case kAXSizeAttribute: precondition(AXValueGetValue(value, .cgSize, &current.size))
      default: preconditionFailure("Unexpected layout attribute \(key)")
      }
    }
    let fill = try WindowTile(["position": "fill"])
    let result = try fill.apply(on: screens, readFrame: { current }, canSet: { _ in true }, write: write)
    precondition(current == secondary.visibleFrame && result["displayId"] as? UInt32 == 2)
    precondition(result["verified"] as? Bool == true && writes.count == 2)
    writes.removeAll()
    _ = try fill.apply(on: screens, readFrame: { current }, canSet: { _ in false }, write: write)
    precondition(writes.isEmpty, "An already tiled window needs no writable attributes")
    let center = try WindowTile(["position": "center", "displayId": 1])
    _ = try center.apply(
      on: screens, readFrame: { current }, canSet: { $0 == kAXPositionAttribute }, write: write)
    precondition(writes == [kAXPositionAttribute] && current.size == secondary.visibleFrame.size)
    precondition(current.origin == CGPoint(x: 80, y: 63))
    let wide = center.frame(in: primary.visibleFrame, currentSize: CGSize(width: 1600, height: 600))
    precondition(wide == CGRect(x: 0, y: 138, width: 1440, height: 600))
    let tall = center.frame(in: primary.visibleFrame, currentSize: CGSize(width: 900, height: 1000))
    precondition(tall == CGRect(x: 270, y: 24, width: 900, height: 828))
    let larger = DisplayArea(
      display: ActiveDisplay(id: 3, bounds: CGRect(x: 1440, y: 0, width: 1920, height: 1200)),
      visibleFrame: CGRect(x: 1440, y: 24, width: 1920, height: 1176), scaleFactor: 1, isMain: false)
    current = CGRect(x: 1600, y: 100, width: 1600, height: 1000)
    precondition(center.frame(in: visible, currentSize: current.size) == visible)
    writes.removeAll()
    let fitted = try center.apply(
      on: [primary, larger], readFrame: { current }, canSet: { _ in true }, write: write)
    precondition(current == primary.visibleFrame && fitted["verified"] as? Bool == true)
    precondition(writes == [kAXSizeAttribute, kAXPositionAttribute])
    writes.removeAll()
    expectRPCError(.targetNotFound, "off-display window needs an explicit destination") {
      _ = try fill.apply(
        on: screens, readFrame: { visible }, canSet: { _ in true }, write: write)
    }
    expectRPCError(.targetNotFound, "an unavailable display must not fall back to the window's display") {
      _ = try center.apply(
        on: [secondary], readFrame: { secondary.visibleFrame }, canSet: { _ in true }, write: write)
    }
    expectRPCError(.invalidArgument, "unrecognized tile") { _ = try WindowTile(["position": "full"]) }
    expectRPCError(.invalidArgument, "fractional display ID") {
      _ = try WindowTile(["position": "left", "displayId": 1.5])
    }
    let corner = try WindowTile(["position": "bottom_right"])
    expectRPCError(.unsupportedAction, "avoid a known partial resize") {
      _ = try corner.apply(
        on: screens, readFrame: { current }, canSet: { $0 != kAXPositionAttribute }, write: write)
    }
    precondition(writes.isEmpty)
    for partial in [false, true] {
      current = primary.visibleFrame
      writes.removeAll()
      do {
        _ = try corner.apply(on: screens, readFrame: { current }, canSet: { _ in true }) { key, value in
          if partial && key == kAXPositionAttribute {
            throw RPCError(.unknownOutcome, "AXPosition timed out.")
          }
          write(key, value)
          if key == kAXSizeAttribute { current.size.width = 800 }
        }
        preconditionFailure("Expected a constrained or partially applied tile")
      } catch let error as RPCError {
        precondition(error.code == (partial ? .unknownOutcome : .verificationFailed))
        let details = error.details as? Object
        precondition(details?["verified"] as? Bool == false && details?["displayId"] as? UInt32 == 1)
        precondition((details?["frame"] as? Object)?["width"] as? CGFloat == 800)
        precondition((details?["requestedFrame"] as? Object)?["width"] as? CGFloat == 720)
        precondition(writes == (partial ? [kAXSizeAttribute] : [kAXSizeAttribute, kAXPositionAttribute]))
      }
    }
    var readable: CGRect? = secondary.visibleFrame
    do {
      _ = try center.apply(on: screens, readFrame: { readable }, canSet: { _ in true }) { _, _ in
        readable = nil
      }
      preconditionFailure("A missing readback must not reuse the old or requested frame")
    } catch let error as RPCError {
      let details = error.details as? Object
      precondition(error.code == .verificationFailed && details?["verified"] as? Bool == false)
      precondition(details?["frame"] is NSNull && details?["displayId"] is NSNull)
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
    let controls = "\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"
    let escaped = #"\u{85}\u{2028}\u{2029}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}"#
    check(
      ["title": "Save\(controls)", "actions": ["AXPress\(controls)"]],
      equals: "  [e1] AXButton \"Save\(escaped)\" (AXPress\(escaped))")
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
    let multilineAction = "Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null)"
    let extrasMultiline = AXText.extrasLine(
      ref: "e3", appName: "MenuBarAgent", pid: 44, role: kAXMenuBarItemRole,
      fields: [
        "title": "Bluetooth", "identifier": "com.apple.menuextra.bluetooth",
        "actions": ["AXPress", multilineAction], "enabled": true,
      ],
      frame: nil)
    precondition(!extrasMultiline.contains("\n"), "Extras line must stay single-line: \(extrasMultiline)")
    precondition(
      extrasMultiline
        == #"[e3] MenuBarAgent pid=44 "Bluetooth" id="com.apple.menuextra.bluetooth" (AXPress, Name:Remove from Menu Bar\nTarget:0x0\nSelector:(null))"#,
      "Extras multiline action escape: \(extrasMultiline)")
  }

  private static func expectInvalidArg(_ block: () throws -> Void, _ label: String) {
    do {
      try block()
      preconditionFailure("Expected invalid_argument for \(label)")
    } catch let error as RPCError {
      precondition(
        error.code == .invalidArgument,
        "Expected invalid_argument for \(label), got \(error.code.rawValue)")
    } catch {
      preconditionFailure("Expected RPCError for \(label), got \(error)")
    }
  }

  private static func checkTextMatchingAndFilters() throws {
    // Empty query always fails across all modes and case settings, even against empty candidates.
    for mode in [TextMatchMode.contains, .exact, .prefix] {
      for caseSensitive in [false, true] {
        precondition(
          !matchesText(["", "Save", nil], query: "", mode: mode, caseSensitive: caseSensitive),
          "Empty query must not match for \(mode) caseSensitive=\(caseSensitive)")
      }
    }

    // Candidates are tested individually, never concatenated.
    precondition(!matchesText(["Save", "As"], query: "Save As", mode: .contains, caseSensitive: false))
    precondition(!matchesText(["Save", "As"], query: "veA", mode: .contains, caseSensitive: false))

    // Case-insensitive modes (observe).
    precondition(matchesText([nil, "Save As"], query: "ave a", mode: .contains, caseSensitive: false))
    precondition(!matchesText(["Save As"], query: "save", mode: .exact, caseSensitive: false))
    precondition(matchesText(["Save", "Save As"], query: "save", mode: .exact, caseSensitive: false))
    precondition(matchesText(["Save As"], query: "save", mode: .prefix, caseSensitive: false))
    precondition(!matchesText(["AutoSave"], query: "save", mode: .prefix, caseSensitive: false))

    // Case-sensitive modes (wait).
    precondition(matchesText(["Save As"], query: "Save", mode: .contains, caseSensitive: true))
    precondition(!matchesText(["Save As"], query: "save", mode: .contains, caseSensitive: true))
    precondition(matchesText(["Save"], query: "Save", mode: .exact, caseSensitive: true))
    precondition(!matchesText(["Save"], query: "save", mode: .exact, caseSensitive: true))
    precondition(!matchesText(["Save As"], query: "Save", mode: .exact, caseSensitive: true))
    precondition(matchesText(["Save As"], query: "Save", mode: .prefix, caseSensitive: true))
    precondition(!matchesText(["Save As"], query: "save", mode: .prefix, caseSensitive: true))
    precondition(!matchesText(["AutoSave"], query: "Save", mode: .prefix, caseSensitive: true))

    // AXFilter: exact role (never substring) + query + matchMode.
    let buttonOnly = try AXFilter(["role": "AXButton"])
    precondition(buttonOnly.matches(role: "AXButton", candidates: ["OK"]))
    precondition(!buttonOnly.matches(role: "AXRadioButton", candidates: ["OK"]))

    let exactButton = try AXFilter(["role": "AXButton", "query": "save", "matchMode": "exact"])
    precondition(exactButton.matches(role: "AXButton", candidates: ["Save", nil, "AXButton"]))
    precondition(!exactButton.matches(role: "AXButton", candidates: ["Save As", nil, "AXButton"]))
    precondition(!exactButton.matches(role: "AXRadioButton", candidates: ["Save", nil, "AXRadioButton"]))

    let prefixSubrole = try AXFilter(["query": "axclose", "matchMode": "prefix"])
    precondition(prefixSubrole.matches(role: "AXButton", candidates: [nil, "AXCloseButton"]))
    precondition(!prefixSubrole.matches(role: "AXButton", candidates: [nil, "MyAXCloseButton"]))

    // AXProjection equality: omitted matchMode and explicit "contains" normalize identically.
    let baselineDefault = try AXProjection(["query": "Save", "role": "AXButton"])
    let baselineExplicit = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "contains",
    ])
    let differentMode = try AXProjection([
      "query": "Save", "role": "AXButton", "matchMode": "exact",
    ])
    let differentRole = try AXProjection(["query": "Save", "role": "AXLink"])
    precondition(baselineDefault == baselineExplicit)
    precondition(baselineDefault != differentMode)
    precondition(baselineDefault != differentRole)

    expectInvalidArg({ _ = try AXProjection(["role": ""]) }, "empty role")
    expectInvalidArg({ _ = try AXProjection(["role": 42]) }, "non-string role")
    expectInvalidArg({ _ = try AXProjection(["query": 42]) }, "non-string query")
    expectInvalidArg({ _ = try AXProjection(["matchMode": "regex"]) }, "invalid matchMode")
    expectInvalidArg({ _ = try AXProjection(["matchMode": true]) }, "boolean matchMode")
    print("Passed offline text matching, AXFilter, and AXProjection equality checks")
  }

  private static func checkWaitPredicates() throws {
    // Omitted matchMode stays case-sensitive contains on text and exact on title.
    let omitted = try WaitPredicate(["text": "Save"], kind: "element_present")
    precondition(omitted.matchMode == .contains)
    precondition(omitted.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))
    precondition(!omitted.matches(title: "save as", desc: nil, id: nil, value: nil, enabled: true))

    // Explicit matchMode governs text (case-sensitive) without relaxing exact title matching.
    let exactText = try WaitPredicate(
      ["text": "Save", "matchMode": "exact"], kind: "element_present")
    precondition(exactText.matches(title: "Save", desc: nil, id: nil, value: nil, enabled: true))
    precondition(!exactText.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))
    precondition(!exactText.matches(title: "save", desc: nil, id: nil, value: nil, enabled: true))

    let prefixWithTitle = try WaitPredicate(
      ["title": "Export", "text": "doc-", "matchMode": "prefix"], kind: "element_enabled")
    precondition(
      prefixWithTitle.matches(title: "Export", desc: nil, id: "doc-1", value: nil, enabled: true))
    precondition(
      !prefixWithTitle.matches(title: "Export PDF", desc: nil, id: "doc-1", value: nil, enabled: true))
    precondition(
      !prefixWithTitle.matches(title: "Export", desc: nil, id: "my-doc-1", value: nil, enabled: true))

    // Empty text never matches even with exact or prefix.
    for mode in ["contains", "exact", "prefix"] {
      let empty = try WaitPredicate(["text": "", "matchMode": mode], kind: "element_present")
      precondition(!empty.matches(title: "", desc: "", id: "", value: "", enabled: true))
    }

    // Strict type check on text and scope/text requirements for matchMode.
    expectInvalidArg(
      { _ = try WaitPredicate(["text": 123], kind: "element_present") }, "non-string wait text")
    expectInvalidArg(
      { _ = try WaitPredicate(["title": "Save", "matchMode": "exact"], kind: "element_present") },
      "matchMode without text")
    expectInvalidArg(
      { _ = try WaitPredicate(["text": "Save", "matchMode": "regex"], kind: "element_present") },
      "invalid wait matchMode")
    for nonElementKind in ["window_present", "window_absent", "title_contains", "document_contains"]
    {
      expectInvalidArg(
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
    precondition(plan.captureAfter && !plan.referencesRetainedSnapshot)
    let obs = plan.buildObserveParams(
      topParams: ["snapshotId": "action-only"], target: target, surface: nil, priorWindow: nil)
    let prior = try windowReferenceSnapshot(obs, store, baseline: nil)
    precondition(prior == nil && obs["snapshotId"] == nil && obs["includeAx"] as? Bool == false)
    guard case .live(let selector, false) = try ObserveGeometry(obs).cropRef,
      case .element(let predicate) = selector.query
    else { preconditionFailure("Expected live AX crop") }
    precondition(!selector.enabledRequired && predicate.matchMode == .exact)
    precondition(selector.within?.text == "Berlin" && selector.within?.matchMode == .prefix)
    var manual = obs
    manual["enableManualAX"] = true
    guard case .live(_, true) = try ObserveGeometry(manual).cropRef else {
      preconditionFailure("Crop-only observations must honor manual AX")
    }
    manual["includeAx"] = true
    guard case .live(_, false) = try ObserveGeometry(manual).cropRef else {
      preconditionFailure("The AX projection already requested manual accessibility")
    }

    // A completed miss is final, unlike an action lookup that can wait for the next AX event.
    var tree = try Tree(
      projection: AXProjection([:]), focused: nil, menu: false, renderLines: false,
      markWindow: nil, hostPid: getpid(), liveRef: selector)
    let root = AXUIElementCreateApplication(getpid())
    var attrs = AXBatch(root, [])
    attrs.merge(AXBatch.identity + [kAXChildrenAttribute], [
      kAXWindowRole as CFString, kCFNull!, [] as CFArray,
    ])
    tree.cachedPrefix[root] = attrs
    tree.walk(root, depth: 0, indent: 0, web: false)
    precondition(tree.visitedCount == 1 && !tree.truncated)
    expectRPCError(.targetNotFound, "completed crop miss") { _ = try selector.cropMatch(in: tree) }
    tree.lazyWebPending = true
    expectRPCError(.actionFailed, "unloaded web area") { _ = try selector.cropMatch(in: tree) }
    tree.lazyWebPending = false
    tree.truncation.record(.timeout)
    expectRPCError(.actionFailed, "incomplete crop scan") { _ = try selector.cropMatch(in: tree) }
    for bad: Object in [
      [:], ["text": ""], ["role": kAXButtonRole, "matchMode": "prefix"],
      ["ocr": "Show"], ["text": "Show", "childRole": kAXSheetRole],
      ["text": "Show", "within": ["text": "Berlin"]],
    ] {
      expectInvalidArg({
        let invalid: Object = ["observeOptions": ["cropRef": bad]]
        try ActObservePlan(invalid).validatePreDispatch(
          topParams: invalid, target: target, surface: nil, priorWindow: nil, store: store)
      }, "invalid post-action crop \(bad)")
    }
    for conflict: Object in [
      ["displayId": 2], ["scope": "menubar"], ["scope": "dock"],
      ["cropRect": ["x": 0, "y": 0, "width": 10, "height": 10]],
    ] {
      expectInvalidArg({ _ = try ObserveGeometry(conflict.merging(["cropRef": ref]) { _, v in v }) },
        "incompatible crop options \(conflict)")
    }
  }

  private static func checkLiveActionRefs() async throws {
    func selector(_ ref: Object, kind: String = "press") throws -> LiveActionRef {
      try LiveActionRef(["type": kind, "ref": ref])!
    }
    let retained = try LiveActionRef(["type": "press", "ref": "e1"])
    precondition(retained == nil)
    precondition(GlobalAction.needsWindow("key", ["ref": ["text": "Search"]], target: [:]))
    precondition(!GlobalAction.needsWindow("key", ["key": "escape"], target: [:]))
    for bad: Object in [
      [:], ["childRole": "AXSheet"], ["role": ""], ["text": ""],
      ["role": "AXButton", "matchMode": "prefix"], ["text": "Save", "matchMode": "regex"],
      ["role": "AXButton", "childRole": "AXWindow"], ["text": "Save", "index": 0],
    ] {
      expectInvalidArg({ _ = try selector(bad) }, "invalid live selector \(bad)")
    }
    let ref = try selector(["role": "AXButton", "text": "Save", "childRole": "AXSheet"])
    guard case .element(let exact) = ref.query else { preconditionFailure("Expected AX ref") }
    precondition(ref.childRole == kAXSheetRole && !exact.accepts(role: "AXStaticText"))
    precondition(exact.matches(title: nil, desc: nil, id: "Save", value: nil, enabled: true))
    precondition(!exact.matches(title: "Save As", desc: "save", id: nil, value: nil, enabled: true))
    let prefix = try selector(["text": "Save", "matchMode": "prefix"])
    guard case .element(let startsWith) = prefix.query else { preconditionFailure("Expected AX ref") }
    precondition(startsWith.matches(title: "Save As", desc: nil, id: nil, value: nil, enabled: true))

    let pid = getpid()
    // AppKit text areas can advertise AXDescription but report kAXErrorFailure
    // for that slot. Use the actual AX batch representation, without querying a UI.
    let textOnly = try selector(["text": "agent-rich-text"])
    func axError(_ error: AXError) -> AXValue {
      var code = error
      return AXValueCreate(.axError, &code)!
    }
    func textArea(_ error: AXError, id: String, rich: String = "") throws -> Bool {
      var attrs = AXBatch(AXUIElementCreateApplication(pid), [])
      attrs.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute], [
        kAXTextAreaRole as CFString, kCFNull!, kCFNull!, axError(error), NSAttributedString(string: rich),
        id as CFString, kCFBooleanTrue!, "Beta" as CFString,
      ])
      return try textOnly.matches(&attrs)
    }
    let identified = try textArea(.failure, id: "agent-rich-text")
    let unrelated = try textArea(.failure, id: "agent-notes")
    let duplicate = try textArea(.failure, id: "agent-notes", rich: "agent-rich-text")
    precondition(identified && !unrelated && duplicate)
    expectRPCError(.actionFailed, "unreadable label") {
      _ = try textArea(.cannotComplete, id: "agent-notes")
    }
    expectRPCError(.permissionDenied, "inaccessible label") {
      _ = try textArea(.apiDisabled, id: "agent-notes")
    }
    var unreadable = AXBatch(AXUIElementCreateApplication(pid), [])
    unreadable.merge(AXBatch.identity + AXBatch.textLabels + [kAXValueAttribute], [
      kAXTextAreaRole as CFString, kCFNull!, kCFNull!, kCFNull!, kCFNull!, kCFNull!, axError(.failure),
    ])
    expectRPCError(.actionFailed, "unreadable value could conceal another match") {
      _ = try textOnly.matches(&unreadable)
    }

    // Calculator buttons can have no usable subrole or attributed description.
    // A failed subrole must not authorize reading or matching the value.
    let eight = try selector(["role": kAXButtonRole, "text": "8"])
    var button = AXBatch(AXUIElementCreateApplication(pid), [])
    button.merge(AXBatch.identity + AXBatch.labels, [
      kAXButtonRole as CFString, axError(.failure), "8" as CFString, kCFNull!,
      axError(.failure), kCFNull!, kCFBooleanTrue!,
    ])
    let hit = try eight.matches(&button)
    precondition(hit && !button.canReadValue)
    expectRPCError(.actionFailed, "preserve raw subrole error") {
      _ = try button.checked(kAXSubroleAttribute)
    }
    button.merge([kAXTitleAttribute, kAXValueAttribute, kAXEnabledAttribute], [
      "Other" as CFString, "8" as CFString, axError(.cannotComplete),
    ])
    let miss = try eight.matches(&button)
    precondition(!miss)
    button.merge([kAXTitleAttribute], ["8" as CFString])
    expectRPCError(.actionFailed, "matching button readiness") { _ = try eight.matches(&button) }
    button.merge(AXBatch.textLabels, nil, status: .failure)
    expectRPCError(.actionFailed, "whole metadata batch failed") { _ = try eight.matches(&button) }
    button.merge([kAXRoleAttribute, kAXChildrenAttribute], [axError(.failure), axError(.failure)])
    expectRPCError(.actionFailed, "missing role") { _ = try eight.matches(&button) }
    var truncation = TruncationTracker()
    _ = button.children(truncation: &truncation)
    precondition(truncation.reasons == [.axError])

    var births = [pid_t: String?]()
    func element(_ pid: pid_t, enabled: Bool) -> StoredElement {
      StoredElement(el: AXUIElementCreateApplication(pid), role: kAXButtonRole, enabled: enabled,
        secure: false, inWebArea: false, hostPid: getpid(), remoteBirths: &births)
    }
    var tree = try Tree(
      projection: AXProjection([:], defaultFilteredDepth: true), focused: nil, menu: false,
      renderLines: false, markWindow: nil, hostPid: pid, liveRef: ref)
    precondition(tree.visitLimit == AXWalkDefaults.filteredVisitLimit)
    tree.liveMatches = [element(pid, enabled: false)]
    let disabled = try ref.uniqueMatch(in: tree)
    let hovered = try selector(["role": "AXButton"], kind: "hover").uniqueMatch(in: tree)
    precondition(disabled == nil && hovered?.enabled == false)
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
      precondition(candidate == nil && lookup.error.code == expected,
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
    precondition(lookup.error.code == .targetNotFound, "Late validation must not report disabled")
    precondition(enabled?.enabled == true && !tree.stopped)
    var partial = tree
    partial.truncation.record(.axError)
    let incomplete = try ref.uniqueMatch(in: partial)
    precondition(incomplete == nil)
    partial.truncation.record(.maxDepth)
    expectRPCError(.actionFailed, "cannot prove unique") { _ = try ref.uniqueMatch(in: partial) }
    tree.liveMatches.append(element(getppid(), enabled: true))
    precondition(tree.stopped)
    expectRPCError(.ambiguousTarget, "two live matches") {
      _ = try lookup.candidate(for: ref, in: tree, parentDocument: "parent", document: nil)
    }

    let dispatch = ActionDispatch()
    dispatch.liveDeadline = .now
    expectRPCError(.targetNotFound, "expired lookup") { try dispatch.checkBeforeInput() }
    precondition(!dispatch.sent)
    // A lookup deadline must not split a selection change from its text write.
    dispatch.sent = true
    try dispatch.checkBeforeInput()
    let cancelled = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      try dispatch.checkBeforeInput()
    }
    do {
      try await cancelled.value
      preconditionFailure("cancelled lookup allowed dispatch")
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
    precondition(GlobalAction.needsWindow("drag", paired, target: [:]))
    let mixed = try plan(paired)!
    precondition(mixed.destination.id == 202 && mixed.to.selector?.childRole == kAXSheetRole)
    guard case .ocr(let query) = mixed.from.selector?.query else { preconditionFailure() }
    precondition(query.sameRowAs == "Staging" && query.sameColumnAs == "Queue")
    precondition(mixed.to.selector?.within != nil && mixed.to.selector?.enabledRequired == true)
    let source = try plan(["fromRef": "e1", "toRef": visual], prior: snapshot)!
    let end = try plan(["fromRef": ax, "toRef": "e1", "toSnapshotId": destination])!
    precondition(source.from.element?.el == snapshot.elements["e1"]?.el)
    precondition(end.to.element?.el == other.elements["e1"]?.el && end.destination.id == other.windowId)
    _ = try plan(["fromRef": ax, "toX": 1, "toY": 2])
    _ = try plan(["fromX": 1, "fromY": 2, "toRef": visual])
    let global = try plan(["fromX": 1, "fromY": 2, "toX": 3, "toY": 4], target: [:])
    let explicit = try plan(["fromRef": "e1", "toRef": "e2"], prior: menu)
    precondition(global == nil && explicit == nil)
    for target: Object in [[:], ["displayId": 1], ["scope": "dock", "snapshotId": "dock"]] {
      expectInvalidArg({ _ = try plan(paired, target: target) }, "live endpoints outside a window")
    }
    expectInvalidArg({ _ = try plan(paired, prior: menu) }, "live drag in a menu")
    for invalid: Object in [
      ["fromRef": ax, "fromX": 1, "toRef": visual],
      ["fromRef": ax, "toY": 2, "toRef": visual],
      ["fromRef": visual, "toRef": ["text": "Drop", "ocr": "Drop"]],
      ["fromRef": ["ocr": "Card", "sameColumnAs": ""], "toRef": ax],
      ["fromRef": visual, "toX": 1],
    ] {
      expectInvalidArg({ _ = try plan(invalid) }, "invalid live drag after a click")
    }
    expectRPCError(.staleSnapshot, "mixed drag needs a source snapshot") {
      _ = try plan(["fromRef": "e1", "toRef": visual])
    }
    expectRPCError(.staleSnapshot, "unknown destination ref") {
      _ = try plan(["fromRef": ax, "toRef": "e3"], prior: snapshot)
    }
    expectRPCError(.targetChanged, "destination snapshot belongs to another window") {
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
    let live = try plan(["fromRef": visual, "toRef": ax], prior: snapshot)!
    try live.validateSnapshots(source: a, end: a)
    let liveAcross = try plan(["fromRef": ax, "toRef": visual, "toSnapshotId": destination], prior: snapshot)!
    try liveAcross.validateSnapshots(source: a, end: b)
    expectRPCError(.targetChanged, "a live endpoint must still honor snapshot identity") {
      try liveAcross.validateSnapshots(source: a, end: a)
    }
    for fields: Object in [
      ["fromRef": "e1", "toRef": visual], ["fromX": 1, "fromY": 2, "toRef": visual],
      ["fromRef": ax, "toRef": "e1"], ["fromRef": visual, "toX": 1, "toY": 2],
      ["fromRef": ax, "toRef": "e1", "toWindowId": snapshot.windowId],
      ["fromRef": ax, "toX": 1, "toY": 2, "toWindowId": snapshot.windowId],
    ] {
      let mixed = try plan(fields, prior: snapshot)!
      expectRPCError(.targetChanged, "retained endpoint bounds after a move") {
        try mixed.validateSnapshots(source: a, end: a)
      }
    }
    expectRPCError(.targetChanged, "destination snapshot moved") {
      try end.validateSnapshots(source: a, end: b)
    }
  }

  @MainActor private static func checkVisualDrags() async throws {
    func window(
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
        frames.append(window.id!)
        return OCRPage(lines: lines)
      }
    }
    let headers = [line("Staging", 0), line("Queue", 100, 10), line("Ready", 200, 10)]
    let missing = try await attempt(source, headers + [line("Card", 100)])
    precondition(missing == nil && frames == [7])
    let next = headers + [line("Card", 113), line("Card", 100, 150), line("Drop", 201)]
    let pair = try await attempt(source, next)!
    precondition(pair.0.frame.minX == 113 && pair.1.frame.minX == 201 && frames == [7, 7])
    _ = try await attempt(other, next)
    precondition(frames == [7, 7, 7, 8])
    current = window(7, width: 497)
    do {
      _ = try await attempt(other, next)
      preconditionFailure("Used a source that moved while capturing the destination")
    } catch is OCRFrameChanged {}
    current = source
    let moved = headers + [line("Card", 105), line("Drop", 217)]
    let fresh = try await attempt(other, moved)!
    precondition(frames.suffix(4) == [7, 8, 7, 8])
    precondition(fresh.0.frame.minX == 105 && fresh.1.frame.minX == 217)
    let late = try await LiveDrag.visualPair(
      from: source, query: card, to: other, destination: drop, deadline: .now,
      checkPresentation: { _ in preconditionFailure("Expired capture") },
      capture: { _ in preconditionFailure("Expired lookup started a capture") })
    precondition(late == nil)
    do {
      _ = try await attempt(source, next + [line("Drop", 210)])
      preconditionFailure("A duplicate destination must prevent a drag")
    } catch let error as RPCError { precondition(error.code == .ambiguousTarget) }

    // The first successful read is an ordinary miss, not an interrupted
    // capture. Both windows may be laid out again before the labels appear.
    func afterMiss(missing: String, sheet: Bool = false, changedDocument: CGWindowID? = nil)
      async throws -> ResolvedDrag
    {
      var action: Object = ["fromRef": ["ocr": "Card"], "toRef": ["ocr": "Drop"]]
      if sheet { action["toRef"] = ["ocr": "Drop", "childRole": kAXSheetRole] }
      else { action["toWindowId"] = 8 }
      let drag = try LiveDrag(action, prior: nil, store: SnapshotStore())
      var captures = 0
      return try await drag.resolve(
        target: ["windowId": 7], pinned: nil, deadline: .now + .seconds(2),
        resolveWindow: { target, role in
          let x: CGFloat = captures < 2 ? 300 : 450
          let parent = try window(target.integer("windowId"), x: x)
          let id: CGWindowID = role == nil ? parent.id! : 8
          return window(id, x: x, doc: captures >= 2 && changedDocument == id ? "replacement" : "board",
            parent: role == nil ? nil : parent)
        },
        checkPresentation: { _ in },
        capture: { w in
          captures += 1
          let label = w.id == 7 ? "Card" : "Drop"
          return OCRPage(lines: captures <= 2 && label == missing ? [] : [line(label, captures <= 2 ? 5 : 25)])
        })
    }
    for (missing, sheet) in [("Card", false), ("Drop", false), ("Drop", true)] {
      let resolved = try await afterMiss(missing: missing, sheet: sheet)
      precondition(resolved.from.window.frame?.minX == 450 && resolved.to.window.frame?.minX == 450)
      precondition(resolved.from.visual?.match.frame.minX == 25 && resolved.to.visual?.match.frame.minX == 25)
    }
    for changed: CGWindowID in [7, 8] {
      do {
        _ = try await afterMiss(missing: "Drop", changedDocument: changed)
        preconditionFailure("Retargeted a different document after an OCR miss")
      } catch let error as RPCError { precondition(error.code == .targetChanged) }
    }
  }

  private static func checkRowActions(snapshot: WindowSnapshot) throws {
    let table = ["role": kAXTableRole]
    let read: Object = ["type": "read_rows", "ref": table, "start": 0, "count": 1]
    let select: Object = ["type": "select_rows", "ref": table, "rowRefs": [["text": "Staging"]]]
    let reader = try LiveActionRef(read)!
    let writer = try LiveActionRef(select)!
    precondition(!reader.enabledRequired && writer.enabledRequired)
    precondition(isPassiveStep("read_rows") && !isPassiveStep("select_rows"))
    let next = ActionDispatch(following: [("read_rows", read), ("key", ["key": "return"])])
    precondition(next.needsKeyboardRecipient)
    // Simulate a fast table lookup followed by a scan longer than the default lookup wait.
    let started = ContinuousClock.now - .seconds(31)
    for kind in ["read_rows", "select_rows", "press"] {
      let dispatch = ActionDispatch()
      let lookup = dispatch.beginLiveLookup(kind, requestDeadline: nil, now: started)
      precondition(lookup < .now)
      if kind == "press" {
        expectRPCError(.targetNotFound, "expired control") { try dispatch.checkBeforeInput() }
      } else {
        try dispatch.checkBeforeInput()
      }
      _ = dispatch.beginLiveLookup(kind, requestDeadline: .now())
      expectRPCError(.targetNotFound, "expired request") { try dispatch.checkBeforeInput() }
      precondition(!dispatch.sent)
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
      precondition(GlobalAction.needsWindow(kind, action, target: [:]))
      try preflight(action)
      expectRPCError(.invalidArgument, "\(kind) without a target") {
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
      expectInvalidArg({ try preflight(read.merging(bad) { _, v in v }) }, "read_rows \(bad)")
    }
    for bad: Any in [
      [], criteria[0], [["column": "Name"]], [["text": "Prod"]], [["column": true, "text": "x"]],
      [["column": -1, "text": "x"]], [["column": "", "text": "x"]],
      [["column": 0, "text": "", "matchMode": "prefix"]], [["column": 1, "text": "", "matchMode": "contains"]],
      [["column": 1, "text": "x", "matchMode": "regex"]],
      [criteria[0], ["column": 0, "text": "x", "role": "AXCell"]],
    ] {
      expectInvalidArg({ try preflight(["type": "read_rows", "where": bad]) }, "read_rows where \(bad)")
      expectInvalidArg({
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
      expectInvalidArg({ try preflight(action) }, "select_rows \(bad)")
    }
    expectRPCError(.staleSnapshot, "mixed selectors still need a snapshot for row refs") {
      try preflight(["type": "select_rows", "ref": table, "rowRefs": mixed])
    }
    expectRPCError(.staleSnapshot, "unknown row avoids earlier click") {
      try preflight(["type": "select_rows", "ref": table, "rowRefs": ["e3"]], prior: snapshot)
    }
    for kind in ["read_rows", "select_rows"] {
      expectInvalidArg({ _ = try LiveActionRef(["type": kind, "ref": ["ocr": "Staging"]]) }, kind)
    }
  }

  @MainActor private static func checkRecycledRows() async throws {
    let rows = (1001...1010).map { AXUIElementCreateApplication(pid_t($0)) }
    let old = rows[0]
    let target = rows[1]
    var slots = rows
    var title = "Staging West"
    var reads = [AXUIElement]()
    let reader = AXTableRows(
      table: AXUIElementCreateSystemWide(), count: { _ in rows.count },
      slice: { _, range in Array(slots[range]) },
      batch: { row, keys in
        reads.append(row)
        let fields: Object = [
          kAXRoleAttribute: kAXRowRole, kAXTitleAttribute: row == target ? title : "Other",
        ]
        var attrs = AXBatch(row, [])
        let all = keys + AXBatch.textLabels + [kAXValueAttribute]
        attrs.merge(all, all.map { fields[$0] as CFTypeRef? ?? kCFNull! })
        return attrs
      })
    // Validate all guards once before writing, then only pending guards after earlier toggles.
    // The final handle is a snapshot ref.
    let indexed = try reader.resolve(rows.indices.dropLast().map { ["index": $0] })
    precondition(reads == Array(rows.dropLast()))
    reads.removeAll()
    var writes = [AXUIElement]()
    try await writeSelectedRows(rows, changes: rows.map { ($0, true) }, reader: reader, named: indexed) {
      row, _, _ in writes.append(row)
    }
    precondition(writes == rows)
    let pending = Array(rows.dropFirst().dropLast())
    precondition(reads == Array(rows.dropLast()) + pending, "Row reads: \(reads.count)")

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
          preconditionFailure("Dispatched an expired or stale row selection")
        } catch let error as RPCError {
          precondition(error.code == expected && writes.isEmpty)
        }
      }
    }
    var expired = reader
    expired.deadline = .now()
    expectRPCError(.actionFailed, "expired clear must not skip the deadline") { _ = try expired.resolve([]) }
    try await expectNoWrite(.actionFailed, [], [], reader: expired)
    try await expectNoWrite(.actionFailed, [target], [], reader: expired)
    slots.swapAt(0, 1)
    try await expectNoWrite(.targetChanged, [target], [indexed[1]], reader: reader)
    slots = rows

    // The index still matches after recycling, but the label on the same handle must also match.
    let prefix: Object = ["text": "Staging", "matchMode": "prefix"]
    let cell: Object = ["where": [["column": 0, "text": "Staging", "matchMode": "prefix"]]]
    for selector in [prefix, cell] {
      title = "Staging West"
      let named = try reader.resolve([["index": 1], selector])
      title = "Staging East"  // Recycled during setup, before even the first deselection.
      try await expectNoWrite(.targetChanged, [target], named, reader: reader)
      title = "Staging West"
      writes.removeAll()
      do {
        try await writeSelectedRows(
          [target], changes: [(old, false), (target, true)], reader: reader, named: named
        ) { row, _, _ in
          writes.append(row)
          title = "Staging East"  // Deselecting recycles the same handle and slot.
        }
        preconditionFailure("Selected the replacement row")
      } catch let error as RPCError {
        precondition(error.code == .targetChanged && writes == [old])
      }
    }
  }

  private static func checkVisualPointers() throws {
    let ocr = ["ocr": "Continue"]
    for kind in ["click", "hover", "mouse_down", "mouse_up", "scroll"] {
      guard case .ocr(let query) = try LiveActionRef(["type": kind, "ref": ocr])?.query,
        query.text == "Continue", query.mode == .exact,
        query.sameRowAs == nil, query.sameColumnAs == nil
      else { preconditionFailure("Expected exact visual lookup for \(kind)") }
    }
    let params: Object = [
      "type": "click", "delivery": "background",
      "ref": [
        "ocr": "Next", "matchMode": "prefix", "childRole": "AXSheet",
        "sameRowAs": "Staging", "sameColumnAs": "Ready",
      ],
    ]
    let ref = try LiveActionRef(params)!
    guard case .ocr(let query) = ref.query, query.text == "Next", query.mode == .prefix,
      query.sameRowAs == "Staging", query.sameColumnAs == "Ready", ref.childRole == kAXSheetRole
    else { preconditionFailure("Expected scoped visual lookup in a sheet") }
    let drag = try LiveActionRef(["type": "drag", "fromRef": ocr, "toRef": ["text": "Drop"]])
    precondition(drag == nil, "Drag endpoints must be resolved separately")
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
      expectInvalidArg({ _ = try LiveActionRef(action) }, "invalid visual ref: \(action)")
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
    precondition(x == 47.5 && y == 59 && coordinates["ref"] == nil)
    precondition(coordinates["delivery"] as? String == "background")
    try visual.validate { target, role in
      precondition(target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid)
      return role == kAXSheetRole ? sheet : parent
    }
    expectRPCError(.targetChanged, "OCR sheet moved") {
      try visual.validate { _, role in role == nil ? parent : window(sheet: true, x: 305) }
    }
    expectRPCError(.targetChanged, "OCR parent navigated") {
      try visual.validate { _, role in role == nil ? window(sheet: false, doc: "new") : sheet }
    }
    expectRPCError(.targetChanged, "OCR sheet replaced") {
      try visual.validate { _, _ in parent }
    }
  }

  @MainActor private static func checkOCRPresentationRetry() async throws {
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
    let selector = try LiveActionRef(["type": "click", "ref": ["ocr": "Card"]])!
    var captures = 0
    do {
      _ = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .milliseconds(100),
        resolveWindow: { _, _ in stable }
      ) { _, _, _ in
        captures += 1
        if captures == 1 { throw OCRFrameChanged() }
        try await Task.sleep(for: .seconds(2))
        preconditionFailure("A retried OCR capture received a fresh budget")
      }
      preconditionFailure("Expired visual lookup succeeded")
    } catch let error as RPCError {
      precondition(error.code == .targetNotFound && captures == 2)
    }
    func lookup(
      during: NativeWindow, next: NativeWindow, afterMiss: NativeWindow? = nil
    ) async throws -> VisualPointer {
      captures = 0
      var windows = [opening, next]
      if let afterMiss { windows.append(afterMiss) }
      let result = try await selector.resolve(
        target: ["windowId": 7], pinned: nil, prior: nil, deadline: .now + .seconds(2),
        resolveWindow: { _, _ in windows.removeFirst() }
      ) { _, window, query in
        captures += 1
        let hit = OCRMatch(text: "Card", confidence: 1, frame: CGRect(x: captures * 10, y: 0, width: 5, height: 5))
        let page = OCRPage(lines: captures == 2 && afterMiss != nil ? [] : [hit])
        try await checkOCRPresentation(window, current: { _ in during.cg }) { target in
          precondition(target["windowId"] as? CGWindowID == 7 && target["pid"] as? pid_t == pid)
          precondition(window.cg?.frame == opening.cg?.frame, "Stable frames need no extra AX lookup")
          return during
        }
        return try page.uniqueMatch(query)
      }
      guard case .visual(let pointer) = result.match else { preconditionFailure("Missing visual match") }
      return pointer
    }
    let result = try await lookup(during: stable, next: stable)
    precondition(captures == 2 && result.match.frame.minX == 20 && sameOCRWindow(result.window, stable))
    expectRPCError(.targetChanged, "Presentation changed after lookup") {
      try result.validate { _, _ in opening }
    }
    // An ordinary miss leaves no point to protect. The next frame must use the new AX bounds.
    let later = try await lookup(during: stable, next: stable, afterMiss: moved)
    precondition(captures == 3 && later.match.frame.minX == 30 && sameOCRWindow(later.window, moved))
    for (during, next) in [(moved, stable), (stable, moved), (window(bounds, doc: "new"), stable)] {
      do {
        _ = try await lookup(during: during, next: next)
        preconditionFailure("Retried a different window, document or AX frame")
      } catch let error as RPCError { precondition(error.code == .targetChanged && captures == 1) }
    }
  }

  @MainActor private static func checkLiveLookupTransitions() async throws {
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
        preconditionFailure("\(kind) ignored the expired request")
      } catch let error as RPCError {
        precondition(error.code == .actionFailed && error.axError == nil && !dispatch.sent)
      }
    }
    let ref = try LiveActionRef(["type": "press", "ref": ["text": "Reload"]])!
    var attempts = 0
    do {
      _ = try await ref.resolve(
        target: ["pid": Int32.max], pinned: nil, prior: nil, deadline: .now + .seconds(1),
        resolveWindow: { params, _ in
          attempts += 1
          _ = try Discovery().resolveApp(params)
          preconditionFailure("Unexpected running process")
        })
      preconditionFailure("Dead PID resolved")
    } catch let error as RPCError {
      precondition(error.code == .targetNotFound && attempts == 1 && !error.message.contains("Timed out"))
    }
    var button = AXBatch(el, [])
    button.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
      kAXButtonRole as CFString, kCFNull!, "Reload" as CFString, kCFNull!, kCFNull!,
      kCFNull!, kCFBooleanTrue!, kCFNull!, kCFNull!,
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
        isLazyHost: { _ in lazyHost }, readEmptyWebArea: { _ in
          guard let refreshed else { preconditionFailure("Unexpected web area read") }
          return refreshed
        }, wakeLazyAX: { _ in wake != nil })
      precondition(!scan.truncated && !scan.liveMatches.isEmpty)
      return try ref.uniqueMatch(in: scan)
    }
    let missing = try await lookup(nil)
    let expired = try await lookup(now - .seconds(1))
    precondition(missing == nil && expired == nil,
      "A missing document renderer cannot establish uniqueness, even after wake grace")
    let native = try await lookup(nil, lazyHost: false)
    precondition(native != nil)

    let area = AXUIElementCreateApplication(Int32.max)
    let pageButton = AXUIElementCreateApplication(Int32.max - 1)
    var web = AXBatch(area, [])
    web.merge(AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute], [
      "AXWebArea" as CFString, kCFNull!, kCFNull!, kCFNull!, kCFNull!, kCFNull!,
      kCFBooleanTrue!, kCFNull!, [] as CFArray,
    ])
    chrome.cachedPrefix[el]?.merge([kAXChildrenAttribute], [[area] as CFArray])
    chrome.cachedPrefix[area] = web
    let unknown = try await lookup(nil, refreshed: web)
    web.merge([kAXLoadedAttribute], [kCFBooleanFalse!])
    let loading = try await lookup(now - .seconds(1), refreshed: web)
    chrome.sawPopulatedWebArea = true  // A populated sibling cannot clear a pending area.
    let mixed = try await lookup(nil, refreshed: web)
    chrome.sawPopulatedWebArea = false
    precondition(unknown == nil && loading == nil && mixed == nil)
    web.merge([kAXLoadedAttribute], [kCFBooleanTrue!])
    let blank = try await lookup(now + .seconds(1), refreshed: web)
    precondition(blank != nil, "Loaded empty content must not delay a unique chrome control")

    // A page button appeared between reading the empty area and checking AXLoaded.
    web.merge([kAXChildrenAttribute], [[pageButton] as CFArray])
    chrome.cachedPrefix[pageButton] = button
    do {
      _ = try await lookup(nil, refreshed: web)
      preconditionFailure("A newly published duplicate must prevent dispatch")
    } catch let error as RPCError { precondition(error.code == .ambiguousTarget) }

    func recheck(_ key: String, _ value: CFTypeRef) throws -> ErrorCode? {
      var attrs = button
      attrs.merge([key], [value])
      do { try ref.recheck(&attrs); return nil }
      catch let error as RPCError { return error.code }
    }
    var invalid = AXError.invalidUIElement
    let recycled = try recheck(kAXRoleAttribute, AXValueCreate(.axError, &invalid)!)
    let relabeled = try recheck(kAXTitleAttribute, "Stop" as CFString)
    let disabled = try recheck(kAXEnabledAttribute, kCFBooleanFalse)
    var hoverButton = button
    hoverButton.merge([kAXEnabledAttribute], [kCFBooleanFalse!])
    let hover = try LiveActionRef(["type": "hover", "ref": ["text": "Reload"]])!
    try hover.recheck(&hoverButton)
    var denied = AXError.apiDisabled
    let permission = try recheck(kAXRoleAttribute, AXValueCreate(.axError, &denied)!)
    try ref.recheck(&button)
    precondition(permission == .permissionDenied)
    precondition([recycled, relabeled, disabled].allSatisfy { $0 == .targetNotFound },
      "Expected a fresh lookup for stale, relabeled and disabled controls: \([recycled, relabeled, disabled])")
  }

  private static func checkOuterTableLookup() throws {
    guard let read = try LiveActionRef(["type": "read_rows"]),
      let select = try LiveActionRef(["type": "select_rows", "rowRefs": []])
    else { preconditionFailure("Row actions without refs must resolve the outer table") }
    let snapshot = try LiveActionRef(["type": "read_rows", "ref": "e1"])
    let unrelated = try LiveActionRef(["type": "click", "x": 1, "y": 2])
    precondition(snapshot == nil && unrelated == nil)

    let window = AXUIElementCreateApplication(getpid())
    let table = AXUIElementCreateApplication(Int32.max)
    let nested = AXUIElementCreateApplication(Int32.max - 1)
    let outline = AXUIElementCreateApplication(Int32.max - 2)
    func node(_ el: AXUIElement, _ role: String, _ children: [AXUIElement], enabled: Bool = true)
      -> AXBatch
    {
      var attrs = AXBatch(el, [])
      attrs.merge(AXBatch.identity + [kAXEnabledAttribute, kAXChildrenAttribute], [
        role as CFString, kCFNull!, enabled as CFBoolean, children as CFArray,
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
    precondition(single.visitedCount == 2 && match?.el == table)
    let explicit = try LiveActionRef(["type": "read_rows", "ref": ["role": kAXTableRole]])!
    expectRPCError(.ambiguousTarget, "explicit refs include nested tables") {
      _ = try explicit.uniqueMatch(in: scan(explicit, [table]))
    }
    let disabled = try scan(select, [outline])
    let unavailable = try select.uniqueMatch(in: disabled)
    precondition(!disabled.truncated && disabled.liveMatches.first?.el == outline && unavailable == nil)
    expectRPCError(.ambiguousTarget, "disabled sibling outlines still count") {
      _ = try select.uniqueMatch(in: scan(select, [table, outline]))
    }
    expectRPCError(.actionFailed, "incomplete sibling scan cannot prove uniqueness") {
      _ = try select.uniqueMatch(in: scan(select, [table, outline], limit: 2))
    }
    var recycled = node(table, kAXGroupRole, [])
    expectRPCError(.targetNotFound, "table changed before dispatch") { try read.recheck(&recycled) }
  }

  @MainActor private static func checkWalkBudgetsAndTruncation() async throws {
    // Unfiltered vs filtered maxDepth and visitLimit decoupling.
    let unfiltered = try AXProjection([:])
    precondition(unfiltered.maxDepth == 24)
    precondition(unfiltered.effectiveVisitLimit() == 8_000)
    precondition(unfiltered.effectiveVisitLimit(hasPredicate: true) == 50_000)

    let unfilteredLarge = try AXProjection(["maxElements": 1000])
    precondition(unfilteredLarge.maxDepth == 24)
    precondition(unfilteredLarge.effectiveVisitLimit() == 12_000)

    let filteredByQuery = try AXProjection(["query": "Authorize", "maxElements": 30])
    precondition(filteredByQuery.maxDepth == 48)
    precondition(filteredByQuery.effectiveVisitLimit() == 50_000)

    let filteredByRole = try AXProjection(["role": "AXButton", "maxElements": 10])
    precondition(filteredByRole.maxDepth == 48)
    precondition(filteredByRole.effectiveVisitLimit() == 50_000)

    let filteredExplicitDepth = try AXProjection(["query": "Authorize", "maxDepth": 24])
    precondition(filteredExplicitDepth.maxDepth == 24)
    precondition(filteredExplicitDepth.effectiveVisitLimit() == 50_000)

    let waitProjection = try AXProjection(["compact": false], defaultFilteredDepth: true)
    precondition(waitProjection.maxDepth == 48)
    precondition(waitProjection.effectiveVisitLimit(hasPredicate: true) == 50_000)

    // Deterministic AXProjection equality for diffFromSnapshotId.
    let queryDefault = try AXProjection(["query": "Save"])
    let queryDepth48 = try AXProjection(["query": "Save", "maxDepth": 48])
    let queryDepth24 = try AXProjection(["query": "Save", "maxDepth": 24])
    let roleDefault = try AXProjection(["role": "AXButton"])
    let roleDepth48 = try AXProjection(["role": "AXButton", "maxDepth": 48])
    let unfilteredDepth24 = try AXProjection(["maxDepth": 24])
    let unfilteredDepth48 = try AXProjection(["maxDepth": 48])
    precondition(queryDefault == queryDepth48)
    precondition(queryDefault != queryDepth24)
    precondition(roleDefault == roleDepth48)
    precondition(unfiltered == unfilteredDepth24)
    precondition(unfiltered != unfilteredDepth48)

    // Observe scan deadline derivation and validation.
    let baseTime = ContinuousClock().now
    let defaultDeadline = try observeScanDeadline([:], now: baseTime)
    precondition(defaultDeadline == baseTime.advanced(by: .milliseconds(AXWalkDefaults.observeScanBudgetMs)))
    let explicitDeadline = try observeScanDeadline(["timeoutMs": 3000], now: baseTime)
    precondition(explicitDeadline == baseTime.advanced(by: .milliseconds(2500)))
    let shortDeadline = try observeScanDeadline(["timeoutMs": 250], now: baseTime)
    precondition(shortDeadline == baseTime.advanced(by: .milliseconds(188)))
    let minDeadline = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    precondition(minDeadline == baseTime.advanced(by: .milliseconds(1)))
    // Monotonicity across key adjacent inputs (no cliff at 500 -> 501 or 2000 -> 2001).
    let keyTimeouts = [100, 500, 501, 1000, 2000, 2001, 5000, 20000]
    var previousDeadline: ContinuousClock.Instant?
    for timeoutMs in keyTimeouts {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      precondition(current > baseTime && current <= baseTime.advanced(by: .milliseconds(timeoutMs)))
      if let previousDeadline {
        precondition(
          current > previousDeadline,
          "Expected observeScanDeadline to increase strictly at timeoutMs=\(timeoutMs)")
      }
      previousDeadline = current
    }
    var prevSweep = try observeScanDeadline(["timeoutMs": 1], now: baseTime)
    for timeoutMs in 2...2500 {
      let current = try observeScanDeadline(["timeoutMs": timeoutMs], now: baseTime)
      precondition(
        current >= prevSweep,
        "Expected observeScanDeadline to stay monotonic at timeoutMs=\(timeoutMs)")
      prevSweep = current
    }
    expectInvalidArg({ _ = try observeScanDeadline(["timeoutMs": 0], now: baseTime) }, "zero timeoutMs")
    expectInvalidArg({ _ = try observeScanDeadline(["timeoutMs": -5], now: baseTime) }, "negative timeoutMs")

    // Canonical TruncationReason raw values, ordering, deduplication, and merge.
    var tracker = TruncationTracker()
    precondition(!tracker.isTruncated && tracker.rawValues.isEmpty)
    tracker.record(.maxDepth)
    tracker.record(.visitLimit)
    tracker.record(.maxDepth)
    var second = TruncationTracker()
    second.record(.visitLimit)
    second.record(.maxElements)
    second.record(.timeout)
    second.record(.axError)
    tracker.merge(second)
    precondition(tracker.isTruncated)
    precondition(
      tracker.rawValues == ["max_depth", "visit_limit", "max_elements", "timeout", "ax_error"],
      "Unexpected truncation reasons: \(tracker.rawValues)")

    // waitMatch / Tree with predicate must NOT cap at 600 non-matching elements.
    let predicate = try WaitPredicate(
      ["role": "AXButton", "title": "Authorize"], kind: "element_present")
    let dummyEl = AXUIElementCreateApplication(0)
    var waitTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: predicate, maxRecords: 600)
    precondition(waitTree.visitLimit == 50_000)
    for i in 0..<700 {
      let role = i.isMultiple(of: 2) ? "AXStaticText" : "AXButton"
      let visible = waitTree.project(
        dummyEl, role: role, inWeb: true, childCount: 0, indent: 0, selectableRows: false)
      precondition(!visible)
    }
    precondition(waitTree.projectedCount == 0)
    precondition(!waitTree.truncated && waitTree.truncatedReasons.isEmpty)
    precondition(!waitTree.checkBudget())

    // An invalid element returns an AX error for every requested attribute. In a retained
    // prefix, checked() can therefore distinguish a skipped read (nil) from an attempted one.
    let rowQuery = try AXProjection([
      "query": "AXRow", "matchMode": "exact", "includeBounds": true, "interactiveOnly": true,
    ])
    var queryTree = Tree(
      projection: rowQuery,
      focused: nil, menu: false, renderLines: true, markWindow: nil, hostPid: getpid())
    queryTree.waitPrefix = [:]
    let missed = queryTree.project(
      dummyEl, role: kAXCellRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
    precondition(!missed && queryTree.projectedCount == 0 && !queryTree.truncated)
    let rejected = queryTree.waitPrefix![dummyEl]!
    do {
      _ = try rejected.checked(kAXTitleAttribute)
      preconditionFailure("The query must check the label before rejecting the cell")
    } catch is RPCError {}
    for key in [kAXPositionAttribute, kAXFocusedAttribute, kAXIndexAttribute, kAXSelectedAttribute] {
      let skipped = try rejected.checked(key)
      precondition(skipped == nil)
    }
    let hit = queryTree.project(
      dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0, selectableRows: true)
    precondition(hit && queryTree.projectedCount == 1 && queryTree.records.first?.ref == "e1")

    // Annotation alone needs interactivity, even with no filter or compact wrappers.
    var annotated = try Tree(
      projection: AXProjection(["compact": false]), focused: nil, menu: false, renderLines: false,
      markWindow: (AXUIElementCreateSystemWide(), .zero), hostPid: getpid())
    var row = AXBatch(dummyEl, [])
    var point = CGPoint(x: 8, y: 12)
    var size = CGSize(width: 80, height: 22)
    row.merge(AXBatch.geometry, [AXValueCreate(.cgPoint, &point)!, AXValueCreate(.cgSize, &size)!])
    for selectable in [false, true] {
      let visible = annotated.project(
        dummyEl, role: kAXRowRole, inWeb: false, childCount: 0, indent: 0,
        selectableRows: selectable, base: row)
      precondition(visible && annotated.records.last?.fields["settable"] as? Bool == false)
      precondition(annotated.records.last?.fields["actions"] as? [String] == [])
    }
    precondition(annotated.marks.map(\.ref) == ["e2"])

    // Tree.walk records max_elements, visit_limit, timeout, and ax_error accurately.
    var maxElTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), maxRecords: 0)
    maxElTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(maxElTree.truncated && maxElTree.truncatedReasons == [.maxElements])
    precondition(maxElTree.visitedCount == 0)

    var visitCapTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), visitLimit: 0)
    visitCapTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(visitCapTree.truncated && visitCapTree.truncatedReasons == [.visitLimit])
    precondition(visitCapTree.visitedCount == 0)

    var expiredTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: ContinuousClock().now - .milliseconds(1))
    expiredTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(expiredTree.truncated && expiredTree.truncatedReasons == [.timeout])
    precondition(expiredTree.visitedCount == 0)

    var axErrTree = Tree(
      projection: unfiltered, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid())
    axErrTree.walk(dummyEl, depth: 0, indent: 0, web: false)
    precondition(axErrTree.truncated && axErrTree.truncatedReasons == [.axError])
    precondition(axErrTree.visitedCount == 1)

    // waitMatch honors deadline and reports structured truncation reasons + visitedCount.
    let syntheticWindow = NativeWindow(
      app: NativeApp(pid: getpid()), birth: try processBirthToken(pid: getpid()),
      el: dummyEl, id: 1, cg: nil, role: kAXWindowRole, title: "Test", document: nil, frame: nil,
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let timedOut = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now - .milliseconds(1))
    precondition(timedOut.el == nil && timedOut.truncated)
    precondition(timedOut.truncatedReasons == [.timeout] && timedOut.visitedCount == 0)

    let unreadable = try await waitMatch(
      predicate, in: syntheticWindow, deadline: ContinuousClock().now + .seconds(5))
    precondition(unreadable.el == nil && unreadable.truncated)
    precondition(unreadable.truncatedReasons == [.axError] && unreadable.visitedCount == 1)

    // Tree.project rechecks deadline before accepting a wait match (no post-deadline match acceptance).
    let rolePredicate = try WaitPredicate(["role": "AXButton"], kind: "element_present")
    var expiredMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now - .milliseconds(1))
    let acceptedAfterDeadline = expiredMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(!acceptedAfterDeadline)
    precondition(expiredMatchTree.records.isEmpty)
    precondition(expiredMatchTree.truncated && expiredMatchTree.truncatedReasons == [.timeout])

    // Tree.project rechecks deadline again right before appending after trailing AX attribute reads.
    var midReadChecks = 0
    let midReadDeadline = baseTime.advanced(by: .milliseconds(10))
    var midReadExpiredTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate, deadline: midReadDeadline,
      now: {
        midReadChecks += 1
        return midReadChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    let acceptedMidReadTimeout = midReadExpiredTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(midReadChecks == 2, "Expected both pre- and post-attribute deadline checks to run")
    precondition(!acceptedMidReadTimeout)
    precondition(midReadExpiredTree.records.isEmpty)
    precondition(midReadExpiredTree.projectedCount == 0)
    precondition(midReadExpiredTree.truncated && midReadExpiredTree.truncatedReasons == [.timeout])

    var onTimeMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: ContinuousClock.now + .seconds(5))
    let acceptedOnTime = onTimeMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(acceptedOnTime)
    precondition(onTimeMatchTree.records.count == 1)
    precondition(!onTimeMatchTree.truncated && onTimeMatchTree.truncatedReasons.isEmpty)

    // A non-matching final candidate whose AX read crosses the positive deadline must report
    // timeout truncation from waitMatchResult (never an untruncated absence), preserving earlier reasons.
    let titlePredicate = try WaitPredicate(["title": "DefinitelyMissing"], kind: "element_absent")
    var postDeadlineMissChecks = 0
    var postDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        postDeadlineMissChecks += 1
        return postDeadlineMissChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    postDeadlineMissTree.truncation.record(.maxDepth)
    precondition(!postDeadlineMissTree.checkBudget())
    let missProjected = postDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(!missProjected && postDeadlineMissTree.records.isEmpty)
    let postDeadlineMiss = postDeadlineMissTree.waitMatchResult()
    precondition(postDeadlineMiss.el == nil && postDeadlineMiss.truncated)
    precondition(postDeadlineMiss.truncatedReasons == [.maxDepth, .timeout])

    // Zero-timeout single probe (deadline == nil) leaves untruncated misses unchanged.
    var nilDeadlineMissTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: titlePredicate, deadline: nil)
    _ = nilDeadlineMissTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    let nilDeadlineMiss = nilDeadlineMissTree.waitMatchResult()
    precondition(nilDeadlineMiss.el == nil && !nilDeadlineMiss.truncated)
    precondition(nilDeadlineMiss.truncatedReasons.isEmpty)

    // An empty AXWebArea followed by an on-time predicate match must not trigger the Chromium
    // AXManualAccessibility retry (which would discard the accepted match and risk timing out).
    var emptyWebMatchChecks = 0
    var emptyWebMatchTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), predicate: rolePredicate,
      deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        emptyWebMatchChecks += 1
        return emptyWebMatchChecks <= 2 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    emptyWebMatchTree.emptyWebArea = true
    precondition(emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let matchedAfterEmptyWeb = emptyWebMatchTree.project(
      dummyEl, role: "AXButton", inWeb: false, childCount: 0, indent: 0, selectableRows: false)
    precondition(matchedAfterEmptyWeb && emptyWebMatchTree.records.count == 1)
    precondition(!emptyWebMatchTree.shouldRetryLazyWebAX(lazyHost: true))
    let preservedMatch = emptyWebMatchTree.waitMatchResult()
    precondition(preservedMatch.el != nil && !preservedMatch.truncated)
    precondition(preservedMatch.truncatedReasons.isEmpty)

    // Chromium hosts without any AXWebArea yet must still trigger lazy web AX wake until a
    // populated AXWebArea is observed (or a wait predicate already matched).
    var coldBrowserTree = Tree(
      projection: waitProjection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: getpid(), deadline: baseTime.advanced(by: .milliseconds(10)), now: { baseTime })
    precondition(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: false))
    precondition(coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))
    coldBrowserTree.sawPopulatedWebArea = true
    precondition(!coldBrowserTree.shouldRetryLazyWebAX(lazyHost: true))

    // Unfiltered surface/window scans ignore only known non-UI macOS system daemons
    // (ARDAgent, Universal Control) when windowless and returning cannotComplete; real windowless
    // menu-bar accessory apps (e.g. Amphetamine) or invalid roots remain reported in unavailable.
    precondition(
      shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    precondition(
      shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.RemoteDesktopAgent", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    precondition(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.if.Amphetamine", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    precondition(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: nil, activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    precondition(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .regular,
        hasMeasurableCGWindow: false, axError: .cannotComplete))
    precondition(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: true, axError: .cannotComplete))
    precondition(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: .failure))
    precondition(
      !shouldIgnoreUnfilteredSurfaceFailure(
        bundleIdentifier: "com.apple.universalcontrol", activationPolicy: .accessory,
        hasMeasurableCGWindow: false, axError: nil))
    let typedAXErr = RPCError(.actionFailed, "AX unavailable", axError: .cannotComplete)
    precondition(typedAXErr.axError == .cannotComplete)
    precondition(typedAXErr.json["axError"] == nil)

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
      precondition(retained["truncated"] as? Bool == true)
      precondition(retained["truncatedReasons"] as? [String] == ["ax_error"])
      precondition((retained["unavailable"] as? [Object])?.count == 1)
      let waited = surfaceObs.match(rolePredicate)
      precondition(waited.el == nil && waited.truncated)
      precondition(waited.truncatedReasons == [.axError] && waited.visitedCount == 3)
    }
    var timedOutTracker = TruncationTracker()
    timedOutTracker.record(.timeout)
    let partialMenus = SurfaceObservation(
      snapshot: SurfaceSnapshot(scope: .menus, elements: [:]),
      records: [], text: "Menus", truncation: timedOutTracker, visitedCount: 5,
      unavailable: [unavailableEntry])
    let retainedPartial = try partialMenus.observation.retain(in: store)
    precondition(retainedPartial["truncated"] as? Bool == true)
    precondition(retainedPartial["truncatedReasons"] as? [String] == ["timeout", "ax_error"])
    precondition((retainedPartial["unavailable"] as? [Object])?.count == 1)
    let waitedPartial = partialMenus.match(rolePredicate)
    precondition(waitedPartial.el == nil && waitedPartial.truncated)
    precondition(waitedPartial.truncatedReasons == [.timeout, .axError])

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
    precondition(rejectedAlreadyTimedOut.el == nil && rejectedAlreadyTimedOut.truncated)
    precondition(rejectedAlreadyTimedOut.truncatedReasons == [.timeout])

    // Zero-timeout single probe (deadline == nil) still returns a match already present in retained records,
    // while preserving timeout truncation on a miss so element_absent cannot succeed from a partial scan.
    let acceptedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(rolePredicate, deadline: nil)
    precondition(acceptedTimedOutNilDeadline.el != nil && !acceptedTimedOutNilDeadline.truncated)
    let missPredicate = try WaitPredicate(["role": "AXTextField"], kind: "element_present")
    let missedTimedOutNilDeadline = timedOutSurfaceWithMatch.match(missPredicate, deadline: nil)
    precondition(missedTimedOutNilDeadline.el == nil && missedTimedOutNilDeadline.truncated)
    precondition(missedTimedOutNilDeadline.truncatedReasons == [.timeout])

    let cleanSurfaceWithMatch = SurfaceObservation(
      snapshot: surfaceSnap, records: [surfaceRecord], text: "Menus",
      truncation: TruncationTracker(), visitedCount: 1)
    let rejectedExpiredDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime, now: { baseTime.advanced(by: .milliseconds(1)) })
    precondition(rejectedExpiredDeadline.el == nil && rejectedExpiredDeadline.truncated)
    precondition(rejectedExpiredDeadline.truncatedReasons == [.timeout])

    var surfaceChecks = 0
    let rejectedMidMatchDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .milliseconds(10)),
      now: {
        surfaceChecks += 1
        return surfaceChecks == 1 ? baseTime : baseTime.advanced(by: .milliseconds(20))
      })
    precondition(surfaceChecks == 2)
    precondition(rejectedMidMatchDeadline.el == nil && rejectedMidMatchDeadline.truncated)
    precondition(rejectedMidMatchDeadline.truncatedReasons == [.timeout])

    let acceptedSingleProbe = cleanSurfaceWithMatch.match(rolePredicate, deadline: nil)
    precondition(acceptedSingleProbe.el != nil && !acceptedSingleProbe.truncated)
    precondition(acceptedSingleProbe.truncatedReasons.isEmpty)

    let acceptedBeforeDeadline = cleanSurfaceWithMatch.match(
      rolePredicate, deadline: baseTime.advanced(by: .seconds(5)), now: { baseTime })
    precondition(acceptedBeforeDeadline.el != nil && !acceptedBeforeDeadline.truncated)
    precondition(acceptedBeforeDeadline.truncatedReasons.isEmpty)

    print("Passed offline walk budgets, truncation reasons, and waitMatch deadline checks")
  }

  @MainActor private static func checkTimedOutDiff() async throws {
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
    var clockReads = 0
    let pendingTree = Tree(
      projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
      hostPid: hostPid, deadline: deadline,
      now: {
        clockReads += 1
        return clockReads <= 4 ? deadline - .milliseconds(1) : deadline
      })
    let window = NativeWindow(
      app: NativeApp(pid: hostPid), birth: birth, el: windowEl, id: 7, cg: nil, role: kAXWindowRole,
      title: "Chromium fixture", document: "https://example.com", frame: nil,
      minimized: false, focused: false, main: true, parentWindowId: nil, parentEl: nil)
    var wakeUntil: ContinuousClock.Instant? = deadline + .seconds(1)
    let rendererTimedOut = try await pendingTree.collect(
      root: AXUIElementCreateApplication(Int32.max), window: window, web: false, manual: false,
      lazyWebWakeUntil: &wakeUntil, isLazyHost: { _ in true }, wakeLazyAX: { _ in false })
    precondition(rendererTimedOut.truncatedReasons.contains(.axError))
    precondition(rendererTimedOut.truncatedReasons.contains(.timeout))
    let rendererDiff = makeSnapshot(
      rendererTimedOut.records, truncated: rendererTimedOut.truncated,
      truncatedReasons: rendererTimedOut.truncatedReasons).diff(from: baseline, id: "baseline-1")
    precondition(rendererDiff.data["removalsUnknown"] as? Bool == true)
    precondition((rendererDiff.data["removed"] as? [Object])?.isEmpty == true)

    // Timed-out partial scan of an unchanged tree must not claim unvisited elements were removed.
    let timedOutUnchanged = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.timeout])
    precondition(timedOutUnchanged.truncatedReasons.contains(.timeout))
    let unchangedDiff = timedOutUnchanged.diff(from: baseline, id: "baseline-1")
    precondition((unchangedDiff.data["added"] as? [Object])?.isEmpty == true)
    precondition((unchangedDiff.data["removed"] as? [Object])?.isEmpty == true)
    precondition((unchangedDiff.data["changed"] as? [Object])?.isEmpty == true)
    precondition(unchangedDiff.data["removalsUnknown"] as? Bool == true)
    precondition(
      unchangedDiff.text.contains("AX diff: 0 added, removals unknown (timed out), 0 changed"))
    precondition(unchangedDiff.text.contains("New AX snapshot was truncated."))

    // Timed-out partial scan still reports visited added and changed elements while suppressing removals.
    let timedOutMutated = makeSnapshot(
      [
        observed("e1", elA, title: "Alpha Updated"),
        observed("e2", elD, title: "Delta"),
      ], truncated: true, truncatedReasons: [.timeout])
    let mutatedDiff = timedOutMutated.diff(from: baseline, id: "baseline-1")
    precondition((mutatedDiff.data["added"] as? [Object])?.count == 1)
    precondition((mutatedDiff.data["changed"] as? [Object])?.count == 1)
    precondition((mutatedDiff.data["removed"] as? [Object])?.isEmpty == true)
    precondition(mutatedDiff.data["removalsUnknown"] as? Bool == true)
    precondition(
      mutatedDiff.text.contains("AX diff: 1 added, removals unknown (timed out), 1 changed"))
    precondition(mutatedDiff.text.contains("Changed refs: e1"))

    // Non-timeout scans preserve normal removal reporting without removalsUnknown.
    let completeRemoved = makeSnapshot([
      observed("e1", elA, title: "Alpha"),
      observed("e2", elC, title: "Gamma"),
    ])
    let normalDiff = completeRemoved.diff(from: baseline, id: "baseline-1")
    precondition((normalDiff.data["removed"] as? [Object])?.count == 1)
    precondition(normalDiff.data["removalsUnknown"] == nil)
    precondition(normalDiff.text.contains("AX diff: 0 added, 1 removed, 0 changed"))

    let nonTimeoutTruncated = makeSnapshot(
      [observed("e1", elA, title: "Alpha")], truncated: true, truncatedReasons: [.maxElements])
    let nonTimeoutTruncatedDiff = nonTimeoutTruncated.diff(from: baseline, id: "baseline-1")
    precondition((nonTimeoutTruncatedDiff.data["removed"] as? [Object])?.count == 2)
    precondition(nonTimeoutTruncatedDiff.data["removalsUnknown"] == nil)
    precondition(nonTimeoutTruncatedDiff.text.contains("AX diff: 0 added, 2 removed, 0 changed"))

    // Window close confirmation must not report closed on inconclusive CG lookup while AX is valid.
    precondition(
      !isWindowCloseConfirmed(axRoleError: .success, cgLookup: .unavailable, expectedPid: 42),
      "Inconclusive CG lookup must not confirm closure")
    precondition(
      !isWindowCloseConfirmed(axRoleError: .success, cgLookup: .owned(42), expectedPid: 42),
      "Same-PID CG owner must not confirm closure")
    precondition(
      isWindowCloseConfirmed(axRoleError: .success, cgLookup: .owned(99), expectedPid: 42),
      "Different-PID CG owner confirms closure")
    precondition(
      isWindowCloseConfirmed(axRoleError: .success, cgLookup: .absent, expectedPid: 42),
      "Authoritative CG absence confirms closure")
    precondition(
      isWindowCloseConfirmed(axRoleError: .invalidUIElement, cgLookup: .unavailable, expectedPid: 42),
      "AX invalidation confirms closure even when CG lookup is unavailable")

    print("Passed offline timed-out AX diff checks")
  }
}
