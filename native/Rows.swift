import AppKit

struct RowRange: Sendable {
  let start: Int, count: Int
  let scope: RowScope, query: RowQuery

  init(_ action: Object) throws {
    start = try action.int("start", 0)
    count = try action.int("count", Int.max)
    guard start >= 0, count > 0 else {
      throw RPCError(.invalidArgument, "read_rows requires nonnegative start and positive count.")
    }
    scope = try RowScope(action)
    query = try RowQuery(action)
  }

  func indices(total: Int) -> Range<Int> {
    guard total > 0 else { return 0..<0 }
    let first = min(start, total)
    return first..<(first + min(count, total - first))
  }
}

struct RowSelector: Sendable {
  let index: Int?, text: String?, mode: TextMatchMode
  let query: RowQuery?

  init(_ selector: Object) throws {
    index = try selector["index"].map { _ in try selector.integer("index") }
    text = try selector["text"].map { _ in try selector.string("text") }
    query = try selector["where"].map { _ in try RowQuery(selector) }
    guard index != nil || text != nil || query != nil, (index ?? 0) >= 0, text?.isEmpty != true,
      query == nil || text == nil,
      text != nil || selector["matchMode"] == nil,
      selector.keys.allSatisfy({ ["index", "text", "matchMode", "where"].contains($0) })
    else {
      throw RPCError(
        .invalidArgument,
        "Use a nonnegative index, nonempty text or where. matchMode requires text; where excludes text."
      )
    }
    mode = try TextMatchMode(selector["matchMode"] ?? "exact")
  }
}

func readRows(_ action: Object, table: StoredElement, deadline: DispatchTime? = nil) throws
  -> Object
{
  try AXTableRows(table: table.el, deadline: deadline).read(action)
}

struct LiveRowMatch: Sendable {
  @AXReference var el: AXUIElement
  let index: Int, text: String?
  fileprivate let columns: AXTableRows.Columns?, cells: [Int: String]
  var hasCellGuard: Bool { columns != nil }
}

private func checkRowsStatus(_ status: AXError) throws {
  if status == .attributeUnsupported || status == .noValue {
    throw RPCError(.unsupportedAction, "The element does not expose AXRows.", axError: status)
  }
  guard status == .success else {
    throw RPCError(
      status == .apiDisabled ? .permissionDenied : .actionFailed,
      "Reading AXRows returned AX error \(status.rawValue).", axError: status)
  }
}

private func rowCount(_ table: AXUIElement) throws -> Int {
  var count = 0
  try checkRowsStatus(
    AXUIElementGetAttributeValueCount(table, kAXRowsAttribute as CFString, &count))
  return count
}

private func rowSlice(_ table: AXUIElement, _ range: Range<Int>) throws -> [AXUIElement] {
  guard range.lowerBound >= 0 else {
    throw RPCError(.invalidArgument, "AXRows range start must be nonnegative.")
  }
  var raw: CFArray?
  try checkRowsStatus(
    AXUIElementCopyAttributeValues(
      table, kAXRowsAttribute as CFString, range.lowerBound, range.count, &raw))
  return try rowElements(raw, key: kAXRowsAttribute)
}

private func rowElements(_ raw: CFTypeRef?, key: String) throws -> [AXUIElement] {
  guard let elements = checkedAXElements(raw) else {
    throw RPCError(.actionFailed, "\(key) did not contain elements.")
  }
  return elements
}

extension AXBatch {
  func elements(_ key: String) throws -> [AXUIElement] {
    guard let raw = try checked(key) else { return [] }
    return try rowElements(raw, key: key)
  }

  fileprivate func header() throws -> AXUIElement? {
    checkedCF(try checked(kAXHeaderAttribute), as: AXUIElement.self)
  }
}

struct AXTableRows: Sendable {
  @AXReference var table: AXUIElement
  var deadline: DispatchTime?
  var count: @Sendable (AXUIElement) throws -> Int = rowCount
  var slice: @Sendable (AXUIElement, Range<Int>) throws -> [AXUIElement] = rowSlice
  var batch: @Sendable (AXUIElement, [String]) -> AXBatch = AXBatch.init

  func check() throws {
    try Task.checkCancellation()
    if let deadline, DispatchTime.now() >= deadline {
      throw RPCError(.actionFailed, "The request timed out while reading AXRows.")
    }
  }

  private func validatedRowCount() throws -> Int {
    let total = try count(table)
    guard total >= 0 else {
      throw RPCError(.actionFailed, "AXRows returned a negative row count.")
    }
    return total
  }

  func rows(_ indices: Range<Int>) throws -> [AXUIElement] {
    try check()
    guard indices.lowerBound >= 0 else {
      throw RPCError(.invalidArgument, "AXRows range start must be nonnegative.")
    }
    guard !indices.isEmpty else { return [] }
    var result = [AXUIElement]()
    var cursor = indices.lowerBound
    while cursor < indices.upperBound {
      try check()
      let step = min(indices.upperBound - cursor, AXWalkDefaults.maxElements)
      let chunk = cursor..<(cursor + step)
      let elements = try slice(table, chunk)
      guard elements.count == chunk.count else {
        throw RPCError(.targetChanged, "AXRows changed while reading the requested range.")
      }
      result.append(contentsOf: elements)
      cursor += step
    }
    return result
  }

  private func row(at index: Int) throws -> AXUIElement {
    guard index >= 0 else {
      throw RPCError(.targetNotFound, "Row index \(index) is negative.")
    }
    let (end, overflow) = index.addingReportingOverflow(1)
    guard !overflow else {
      throw RPCError(.targetNotFound, "Row index \(index) is outside the table's rows.")
    }
    guard let element = try rows(index..<end).first else {
      throw RPCError(.targetChanged, "AXRows changed while reading the requested range.")
    }
    return element
  }

  func read(_ action: Object) throws -> Object {
    let range = try RowRange(action)
    try check()
    let total = try validatedRowCount()
    let columns = try columnLayout()
    let query = try range.query.resolve(names: columns.names, count: columns.reportedCount)
    let elements = try scopedRows(range.scope, range: range.indices(total: total), total: total)
    let sparse = range.query.hasPredicates || query.projection != nil
    let deferForLayout = query.projection == nil && columns.isOversized
    var width = columns.denseWidth() ?? columns.exposedCount
    var deferred = [(index: Int, row: RowData)]()
    var result = [Object]()
    for (index, el) in elements {
      var row = try readRow(el, columns: columns, selecting: false, sparse: sparse)
      guard try query.matches({ try load(&row, at: $0) }) else { continue }
      if deferForLayout {
        deferred.append((index, row))
      } else {
        result.append(
          try formatRow(index: index, row: &row, projection: query.projection, width: &width))
      }
    }
    try check()
    var page: Object = ["rowCount": total, "rows": result]
    if deferForLayout {
      // Oversized or sparse explicit header indices; keep page headers compacted to
      // exposed + observed indices and emit each row's actual cells so sparse rows
      // never expand into a cross-row Cartesian matrix of empty strings.
      var positions = columns.exposedIndices
      for item in deferred {
        positions.formUnion(item.row.cellIndices)
      }
      let sorted = positions.sorted()
      result = try deferred.map { index, row in
        try check()
        var mutable = row
        var entry: Object = ["index": index]
        let indices = mutable.cellIndices
        entry["cells"] = try indices.map { try load(&mutable, at: $0) ?? "" }
        entry["columnIndices"] = indices
        entry["selected"] = mutable.selected
        return entry
      }
      page["columns"] = sorted.map { columns.name(at: $0) }
      page["columnIndices"] = sorted
      page["rows"] = result
    } else if columns.hasNamedHeader {
      page["columns"] =
        query.project(header: columns.name(at:))
        ?? (0..<width).map { columns.name(at: $0) }
    }
    return page
  }

  private func formatRow(
    index: Int, row: inout RowData, projection: [Int]?, width: inout Int
  ) throws -> Object {
    var entry: Object = ["index": index]
    if let indices = projection ?? row.columnIndices {
      entry["cells"] = try indices.map { try load(&row, at: $0) ?? "" }
      if projection == nil { entry["columnIndices"] = indices }
    } else {
      entry["cells"] = try (0..<row.width).map { try load(&row, at: $0) ?? "" }
      width = max(width, row.width)
    }
    entry["selected"] = row.selected
    return entry
  }

  func resolve(_ selectors: [Object]) throws -> [LiveRowMatch] {
    let queries = try selectors.map(RowSelector.init)
    try check()
    guard !queries.isEmpty else { return [] }
    let total = try validatedRowCount()
    var positions = [Int: [Int]]()
    var searches = [Int]()
    for (i, query) in queries.enumerated() {
      if let index = query.index {
        guard index >= 0, index < total else {
          throw RPCError(
            .targetNotFound, "Row index \(index) is outside the table's \(total) rows.")
        }
        positions[index, default: []].append(i)
      } else {
        searches.append(i)
      }
    }
    let columns = try queries.contains { $0.query != nil } ? columnLayout() : nil
    let filters = try queries.map { selector -> ResolvedRowQuery? in
      guard let columns else { return nil }
      return try selector.query?.resolve(names: columns.names, count: columns.reportedCount)
    }
    var matches = [(row: LiveRowMatch, enabled: Bool)?](repeating: nil, count: queries.count)
    func visit(_ el: AXUIElement, index: Int) throws {
      let applicable = positions[index].map { $0 + searches } ?? searches
      var row = try selectionData(
        el, needsText: applicable.contains { queries[$0].text != nil },
        columns: applicable.contains { filters[$0] != nil } ? columns : nil)
      for i in applicable {
        let query = queries[i]
        var matched: String?
        var cells = [Int: String]()
        if let text = query.text {
          matched = row.strings.lazy.compactMap { $0 }.first {
            matchesText([$0], query: text, mode: query.mode, caseSensitive: true)
          }
          guard matched != nil else {
            if query.index != nil {
              throw RPCError(
                .targetChanged, "Row \(index) does not match \(text.debugDescription).")
            }
            continue
          }
        } else if let filter = filters[i] {
          guard try filter.matches({ try load(&row, at: $0) }) else {
            if query.index != nil {
              throw RPCError(.targetChanged, "Row \(index) does not match the column conditions.")
            }
            continue
          }
          for column in filter.predicateIndices { cells[column] = row.cells[column] }
        }
        guard matches[i] == nil else {
          let label = query.text?.debugDescription ?? "the column conditions"
          throw RPCError(.ambiguousTarget, "Multiple rows match \(label).")
        }
        matches[i] = (
          LiveRowMatch(
            el: el, index: index, text: matched,
            columns: filters[i] == nil ? nil : columns, cells: cells), row.enabled
        )
      }
    }
    // Only an unpositioned selector needs to prove uniqueness across the whole table.
    if searches.isEmpty {
      for index in positions.keys.sorted() { try visit(row(at: index), index: index) }
    } else {
      for (index, el) in try rows(0..<total).enumerated() { try visit(el, index: index) }
    }
    return try zip(queries, matches).map { query, match in
      try check()
      guard let match else {
        throw RPCError(
          .targetNotFound, "No row matches \(query.text?.debugDescription ?? "the selector").")
      }
      guard match.enabled else {
        throw RPCError(.unsupportedAction, "The matching row is disabled.")
      }
      return match.row
    }
  }

  // AppKit can reuse row objects after a sort. Before writing, require the
  // original slot and full strings. A successful selection may itself reorder rows.
  func recheck(_ matches: [LiveRowMatch], verifyPosition: Bool = true) throws {
    let columns = try matches.contains(where: \.hasCellGuard) ? columnLayout() : nil
    var grouped = Dictionary(grouping: matches, by: \.index)
    for match in matches {
      try check()
      let index = match.index
      guard let group = grouped.removeValue(forKey: index) else { continue }
      if verifyPosition, try row(at: index) != match.el {
        throw RPCError(.targetChanged, "The matching AXRow moved or disappeared.")
      }
      guard group.allSatisfy({ $0.columns == nil || $0.columns == columns }) else {
        throw RPCError(.targetChanged, "The table's columns changed.")
      }
      var current = try selectionData(
        match.el, needsText: group.contains { $0.text != nil },
        columns: group.contains(where: \.hasCellGuard) ? columns : nil)
      guard current.enabled else {
        throw RPCError(.targetChanged, "The matching row was disabled.")
      }
      for guardRow in group {
        if let text = guardRow.text, !current.strings.contains(text) {
          throw RPCError(.targetChanged, "The matching row's text changed.")
        }
        for (column, text) in guardRow.cells {
          guard try load(&current, at: column) == text else {
            throw RPCError(.targetChanged, "The matching row's cell in column \(column) changed.")
          }
        }
      }
    }
    try check()
  }

  private func selectionData(_ el: AXUIElement, needsText: Bool, columns: Columns?) throws
    -> RowData
  {
    if !needsText && columns == nil {
      let attrs = try attributes(el, [kAXEnabledAttribute], labels: false)
      return RowData(enabled: try attrs.checked(kAXEnabledAttribute) as? Bool != false)
    }
    return try readRow(el, columns: columns, selecting: true, sparse: !needsText)
  }

  private func attributes(_ el: AXUIElement, _ keys: [String], labels: Bool = true) throws
    -> AXBatch
  {
    try check()
    let attrs = batch(el, AXBatch.identity + (labels ? AXBatch.textLabels : []) + keys)
    try check()
    guard try attrs.checked(kAXRoleAttribute) is String else {
      throw RPCError(.actionFailed, "Could not identify an element in AXRows.")
    }
    return attrs
  }

  fileprivate struct Columns: Equatable, Sendable {
    // Keep reportedCount verbatim as bounds metadata; never substitute exposedCount.
    // Allow dense positional alignment only when backed by exposed AX columns/cells
    // or within AXWalkDefaults.maxElements so unbacked counts never trigger huge allocations.
    let reportedCount: Int?
    let names: [Int: String]
    let exposedIndices: Set<Int>
    let exposedCount: Int

    var hasNamedHeader: Bool { names.values.contains { !$0.isEmpty } }
    var isOversized: Bool {
      if let reportedCount, reportedCount > AXWalkDefaults.maxElements { return true }
      if exposedCount > AXWalkDefaults.maxElements { return true }
      return exposedIndices.contains { $0 >= AXWalkDefaults.maxElements }
    }
    func name(at index: Int) -> String { names[index] ?? "" }

    func denseWidth(backedBy cellCount: Int = 0) -> Int? {
      guard let reportedCount else { return nil }
      let limit = max(exposedCount, cellCount, AXWalkDefaults.maxElements)
      return reportedCount <= limit ? reportedCount : nil
    }
  }

  private func columnLayout() throws -> Columns {
    try check()
    let attrs = batch(
      table,
      [
        kAXColumnCountAttribute, kAXColumnsAttribute, kAXColumnHeaderUIElementsAttribute,
        kAXHeaderAttribute,
      ])
    try check()
    let columns = try attrs.elements(kAXColumnsAttribute)
    let reported = asAXInt(try attrs.checked(kAXColumnCountAttribute))
    if let reported, reported < 0 {
      throw RPCError(.actionFailed, "AXColumnCount returned a negative column count.")
    }
    let reportedCount =
      reported.flatMap { $0 > 0 && $0 != NSNotFound ? $0 : nil }
      ?? (columns.isEmpty ? nil : columns.count)
    var headers = try attrs.elements(kAXColumnHeaderUIElementsAttribute)
    if headers.isEmpty, let header = try attrs.header() {
      try check()
      headers = try batch(header, [kAXChildrenAttribute]).elements(kAXChildrenAttribute)
    }
    let exposedCount = min(
      max(columns.count, headers.count), reportedCount ?? max(columns.count, headers.count))
    // Iterate only over columns/headers returned by AX; never allocate or loop to an unbacked AXColumnCount.
    var names = [Int: String]()
    var exposedIndices = Set<Int>()
    for offset in 0..<exposedCount {
      try check()
      var index = offset
      var header: AXUIElement?
      if offset < columns.count {
        let column = try attributes(columns[offset], [kAXIndexAttribute, kAXHeaderAttribute])
        if let position = asAXInt(try column.checked(kAXIndexAttribute)), position >= 0,
          position != NSNotFound, reportedCount.map({ position < $0 }) ?? true
        {
          index = position
        }
        header = try column.header()
        names[index] = column[kAXTitleAttribute] as? String ?? column.description ?? ""
      }
      if header == nil && index < headers.count { header = headers[index] }
      if let header {
        var label = try attributes(header, [])
        _ = try label.selectorText()
        names[index] = display(label) ?? names[index] ?? ""
      }
      exposedIndices.insert(index)
    }
    return Columns(
      reportedCount: reportedCount, names: names,
      exposedIndices: exposedIndices, exposedCount: exposedCount)
  }

  private func display(_ attrs: AXBatch) -> String? {
    guard !attrs.secure else { return nil }
    let scalar = attrs.canReadValue ? attrs.scalar : nil
    let text = [scalar as? String, attrs[kAXTitleAttribute] as? String, attrs.description]
    return text.compactMap { $0 }.first { !$0.isEmpty }
      ?? (scalar as? NSNumber)?.stringValue ?? scalar as? String
  }

  private struct RowData {
    // Only actual values participate in predicates. Pad missing cells at output, never at lookup.
    var cells = [Int: String]()
    var strings = [String?]()
    var pending = [Int: AXBatch]()
    var width = 0
    var cellIndices = [Int]()
    var columnIndices: [Int]?
    var selected: Bool?
    var enabled = true
  }

  // Resolve positions before fetching any projected text. AXCells may be sparse,
  // out of order or merged; the offset in AXChildren alone isn't a column index.
  private func load(_ row: inout RowData, at index: Int) throws -> String? {
    if var cell = row.pending.removeValue(forKey: index) {
      try check()
      // Fetch missing labels and safe value; cellText fetches bounded children separately.
      if !cell.secure {
        cell.read(AXBatch.textLabels + (cell.canReadValue ? [kAXValueAttribute] : []))
      }
      var strings = [String?]()
      row.cells[index] = try cellText(&cell, strings: &strings)
    }
    return row.cells[index]
  }

  private func readRow(
    _ el: AXUIElement, columns: Columns?, selecting: Bool, sparse: Bool
  ) throws -> RowData {
    var row = RowData()
    let state = selecting ? kAXEnabledAttribute : kAXSelectedAttribute
    let names = selecting && !sparse
    var attrs = try attributes(el, ["AXCells", kAXChildrenAttribute, state], labels: !sparse)
    var children = try attrs.elements("AXCells")
    if children.isEmpty { children = try attrs.elements(kAXChildrenAttribute) }
    if names || (children.isEmpty && !sparse) { row.strings = try attrs.selectorText() }
    var indices = [Int]()
    if children.isEmpty {
      if sparse {
        row.pending[0] = attrs
        indices.append(0)
      } else if let own = display(attrs) {
        row.cells[0] = own
        indices.append(0)
      }
    }
    var keys = [String]()
    if columns != nil { keys.append(kAXColumnIndexRangeAttribute) }
    var next = 0
    // AXCells may repeat the same merged cell for each covered column.
    var seen = Set<AXUIElement>()
    var occupied = Set<Int>()
    for child in children {
      try check()
      guard seen.insert(child).inserted else { continue }
      var cell = try attributes(child, keys, labels: !sparse)
      if cell.role == kAXDisclosureTriangleRole { continue }
      let range = try columns == nil ? nil : axRange(cell.checked(kAXColumnIndexRangeAttribute))
      let span = range.flatMap { $0.location != NSNotFound && $0.length > 0 ? $0 : nil }
      let index = span?.location ?? next
      let length = span?.length ?? 1
      let limit = columns?.reportedCount ?? Int.max
      guard index >= 0, index <= limit, length > 0, length <= limit - index else {
        throw RPCError(.targetChanged, "The cell is outside the table's columns.")
      }
      guard occupied.insert(index).inserted else {
        throw RPCError(.targetChanged, "Multiple cells occupy column \(index).")
      }
      next = index + length
      indices.append(index)
      if sparse {
        row.pending[index] = cell
      } else {
        row.cells[index] = try cellText(&cell, strings: &row.strings)
      }
    }
    // A displayed cell is also a valid guard, independently of its individual AX labels.
    if names {
      for index in indices {
        if let value = row.cells[index], !value.isEmpty { row.strings.append(value) }
      }
    }
    row.cellIndices = indices
    if let columns {
      // Never allocate padding out to an unverified AXColumnIndexRange or a huge
      // unbacked AXColumnCount. Keep AX order and return source indices instead.
      let denseWidth = columns.denseWidth(backedBy: indices.count)
      row.width = denseWidth ?? max(columns.exposedCount, indices.count)
      if denseWidth == nil, indices.contains(where: { $0 >= row.width }) {
        row.columnIndices = indices
      }
    }
    if selecting {
      row.enabled = try attrs.checked(kAXEnabledAttribute) as? Bool != false
    } else {
      row.selected = try attrs.checked(kAXSelectedAttribute) as? Bool
    }
    return row
  }

  private func cellText(_ cell: inout AXBatch, strings: inout [String?]) throws -> String? {
    strings += try cell.selectorText()
    if cell.secure { return nil }
    let visitLimit = AXWalkDefaults.filteredVisitLimit
    let overflow = RPCError(
      .actionFailed, "Cell text traversal exceeded its safe accessibility limit.")
    var parts = [String]()
    var explicitEmpty = false
    var redacted = false
    var seen: Set<AXUIElement> = [cell.el]
    var pending = [(el: AXUIElement, depth: Int)]()
    func enqueue(_ children: [AXUIElement], depth: Int) throws {
      // Reject oversized child slices before deduplication so repeated references
      // in the prefix cannot hide trailing elements past the slice bound.
      guard children.count <= visitLimit else { throw overflow }
      var fresh = [AXUIElement]()
      for child in children {
        try check()
        guard seen.insert(child).inserted else { continue }
        if depth > AXWalkDefaults.maximumDepth || seen.count > visitLimit {
          throw overflow
        }
        fresh.append(child)
      }
      pending += fresh.reversed().map { ($0, depth) }
    }
    try enqueue(boundedChildren(cell, limit: visitLimit + 1), depth: 1)
    while let (el, depth) = pending.popLast() {
      try check()
      var attrs = try attributes(el, [])
      strings += try attrs.selectorText()
      if attrs.secure {
        redacted = true
        continue
      }
      if attrs.role == kAXDisclosureTriangleRole { continue }
      if let value = display(attrs) {
        if value.isEmpty { explicitEmpty = true } else { parts.append(value) }
      }
      try enqueue(boundedChildren(attrs, limit: visitLimit + 1), depth: depth + 1)
    }
    let own = display(cell)
    if !parts.isEmpty, cell.role == kAXCellRole || own?.isEmpty != false {
      return parts.joined(separator: " ")
    }
    if let own, !own.isEmpty { return own }
    return !redacted && (own == "" || explicitEmpty) ? "" : nil
  }

  private func boundedChildren(_ attrs: AXBatch, limit: Int) throws -> [AXUIElement] {
    if attrs.didRead(kAXChildrenAttribute) {
      return try attrs.elements(kAXChildrenAttribute)
    }
    // Live calls omit AXChildren from AXBatch; bound the IPC slice to the remaining walk budget.
    var raw: CFArray?
    let status = AXUIElementCopyAttributeValues(
      attrs.el, kAXChildrenAttribute as CFString, 0, CFIndex(limit), &raw)
    if status == .attributeUnsupported || status == .noValue { return [] }
    guard status == .success else {
      throw RPCError(
        status == .apiDisabled ? .permissionDenied : .actionFailed,
        "Reading \(kAXChildrenAttribute) returned AX error \(status.rawValue).", axError: status)
    }
    return try rowElements(raw, key: kAXChildrenAttribute)
  }
}

func resolveSelectedRows(
  _ refs: [Any], reader: AXTableRows, snapshot: WindowSnapshot?, window: NativeWindow
) throws -> (rows: [AXUIElement], named: [LiveRowMatch]) {
  let selectors = refs.compactMap { $0 as? Object }
  var retained = [AXUIElement?]()
  if selectors.count != refs.count {
    guard let snapshot else { throw RPCError(.staleSnapshot, "Row refs require snapshotId.") }
    // A live table in a sheet uses refs retained against its parent window.
    let parent =
      try window.parentEl == snapshot.windowElement
      ? Discovery().resolveWindow(["windowId": snapshot.windowId, "pid": snapshot.pid]) : window
    retained = try refs.map { ref in
      try reader.check()
      if ref is Object { return nil }
      guard let key = ref as? String else {
        throw RPCError(.invalidArgument, "Expected a row ref or row selector.")
      }
      return try snapshot.resolve(key, parent).el
    }
  }
  let named = try reader.resolve(selectors)
  guard !retained.isEmpty else { return (named.map(\.el), named) }
  let members = checkedAXElements(try readAX(reader.table, kAXRowsAttribute)).map { Set($0) }
  var matches = named.makeIterator()
  let rows = try retained.map { entry in
    guard let row = entry ?? matches.next()?.el,
      members?.contains(row) ?? (row != reader.table && isDescendant(row, of: reader.table))
    else {
      throw RPCError(.targetChanged, "A requested row does not belong to the target table.")
    }
    return row
  }
  return (rows, named)
}

@MainActor func writeSelectedRows(
  _ rows: [AXUIElement], changes: [(AXUIElement, Bool)]?, reader: AXTableRows,
  named: [LiveRowMatch],
  write: (AXUIElement, String, CFTypeRef) throws -> Void
) async throws {
  let matchesByRow = changes == nil ? [:] : Dictionary(grouping: named, by: \.el)
  // Window validation, fallback planning and observer setup can all outlive a
  // table refresh. Check every guard before the first write, even a deselection.
  if !named.isEmpty {
    try await AXWorker.run { try reader.recheck(named) }
  }
  try reader.check()
  guard let changes else {
    try write(reader.table, kAXSelectedRowsAttribute, rows as CFArray)
    return
  }
  for (index, (row, selected)) in changes.enumerated() {
    // A previous toggle can recycle this handle. Recheck all selectors for this write only.
    if index > 0, let matches = matchesByRow[row] {
      try await AXWorker.run { try reader.recheck(matches) }
    }
    try write(row, kAXSelectedAttribute, selected ? kCFBooleanTrue : kCFBooleanFalse)
  }
}
