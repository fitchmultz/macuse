import AppKit

struct RowRange {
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
    let first = min(start, total)
    return first..<(first + min(count, total - first))
  }
}

struct RowSelector {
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
      throw RPCError(.invalidArgument,
        "Use a nonnegative index, nonempty text or where. matchMode requires text; where excludes text.")
    }
    mode = try TextMatchMode(selector["matchMode"] ?? "exact")
  }
}

func readRows(_ action: Object, table: StoredElement, deadline: DispatchTime? = nil) throws -> Object {
  try AXTableRows(table: table.el, deadline: deadline).read(action)
}

struct LiveRowMatch {
  let el: AXUIElement, index: Int, text: String?
  fileprivate let columns: AXTableRows.Columns?, cells: [Int: String]
  var hasCellGuard: Bool { columns != nil }
}

private func checkRowsStatus(_ status: AXError) throws {
  if status == .attributeUnsupported || status == .noValue {
    throw RPCError(.unsupportedAction, "The element does not expose AXRows.", axError: status)
  }
  guard status == .success else {
    throw RPCError(status == .apiDisabled ? .permissionDenied : .actionFailed,
      "Reading AXRows returned AX error \(status.rawValue).", axError: status)
  }
}

private func rowCount(_ table: AXUIElement) throws -> Int {
  var count = 0
  try checkRowsStatus(AXUIElementGetAttributeValueCount(table, kAXRowsAttribute as CFString, &count))
  return count
}

private func rowSlice(_ table: AXUIElement, _ range: Range<Int>) throws -> [AXUIElement] {
  var raw: CFArray?
  try checkRowsStatus(AXUIElementCopyAttributeValues(
    table, kAXRowsAttribute as CFString, range.lowerBound, range.count, &raw))
  return try rowElements(raw, key: kAXRowsAttribute)
}

private func rowElements(_ raw: CFTypeRef?, key: String) throws -> [AXUIElement] {
  // A conditional cast of a CFArray doesn't validate its members' CF types.
  guard let elements = raw as? [AXUIElement],
    elements.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() })
  else {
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
    guard let raw = try checked(kAXHeaderAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID()
    else { return nil }
    return (raw as! AXUIElement)
  }
}

struct AXTableRows {
  let table: AXUIElement
  var deadline: DispatchTime?
  var count = rowCount
  var slice = rowSlice
  var batch = AXBatch.init

  func check() throws {
    try Task.checkCancellation()
    if let deadline, DispatchTime.now() >= deadline {
      throw RPCError(.actionFailed, "The request timed out while reading AXRows.")
    }
  }

  func rows(_ indices: Range<Int>) throws -> [AXUIElement] {
    try check()
    let elements = try indices.isEmpty ? [] : slice(table, indices)
    guard elements.count == indices.count else {
      throw RPCError(.targetChanged, "AXRows changed while reading the requested range.")
    }
    return elements
  }

  private func row(at index: Int) throws -> AXUIElement {
    try rows(index..<(index + 1))[0]
  }

  func read(_ action: Object) throws -> Object {
    let range = try RowRange(action)
    try check()
    let total = try count(table)
    let elements = try scopedRows(range.scope, range: range.indices(total: total), total: total)
    let columns = try columnLayout()
    let query = try range.query.resolve(names: columns.names, count: columns.count)
    let predicates = query.predicateIndices
    let sparse = range.query.hasPredicates || query.projection != nil
    var width = columns.names.count
    let result: [Object] = try elements.compactMap { index, el in
      var row = try readRow(el, columns: columns, selecting: false, sparse: sparse)
      if sparse {
        try load(&row, indices: predicates)
        guard query.matches(row.cells) else { return nil }
        if let projection = query.projection {
          try load(&row, indices: projection)
        } else {
          try load(&row, indices: row.cells.indices)
        }
      }
      var entry: Object = ["index": index, "cells": query.project(row.cells)]
      entry["selected"] = row.selected
      width = max(width, row.cells.count)
      return entry
    }
    try check()
    var page: Object = ["rowCount": total, "rows": result]
    if columns.names.contains(where: { !$0.isEmpty }) {
      let headers = columns.names + [String](repeating: "", count: width - columns.names.count)
      page["columns"] = query.project(headers)
    }
    return page
  }

  func resolve(_ selectors: [Object]) throws -> [LiveRowMatch] {
    let queries = try selectors.map(RowSelector.init)
    guard !queries.isEmpty else { return [] }
    try check()
    let total = try count(table)
    var positions = [Int: [Int]](), searches = [Int]()
    for (i, query) in queries.enumerated() {
      if let index = query.index {
        guard index < total else {
          throw RPCError(.targetNotFound, "Row index \(index) is outside the table's \(total) rows.")
        }
        positions[index, default: []].append(i)
      } else {
        searches.append(i)
      }
    }
    let columns = try queries.contains { $0.query != nil } ? columnLayout() : nil
    let filters = try queries.map { selector -> ResolvedRowQuery? in
      guard let columns else { return nil }
      return try selector.query?.resolve(names: columns.names, count: columns.count)
    }
    let searchColumns = Set(searches.flatMap { filters[$0]?.predicateIndices ?? [] })
    var matches = [(row: LiveRowMatch, enabled: Bool)?](repeating: nil, count: queries.count)
    func visit(_ el: AXUIElement, index: Int) throws {
      let applicable = positions[index].map { $0 + searches } ?? searches
      var indices = searchColumns
      for i in positions[index] ?? [] {
        if let filter = filters[i] { indices.formUnion(filter.predicateIndices) }
      }
      let row = try selectionData(el, needsText: applicable.contains { queries[$0].text != nil },
        columns: columns, indices: indices)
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
              throw RPCError(.targetChanged, "Row \(index) does not match \(text.debugDescription).")
            }
            continue
          }
        } else if let filter = filters[i] {
          guard filter.matches(row.cells) else {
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
        matches[i] = (LiveRowMatch(el: el, index: index, text: matched,
          columns: filters[i] == nil ? nil : columns, cells: cells), row.enabled)
      }
    }
    // Only an unpositioned selector needs to prove uniqueness across the whole table.
    if searches.isEmpty {
      for index in positions.keys.sorted() { try visit(row(at: index), index: index) }
    } else {
      for (index, el) in try rows(0..<total).enumerated() { try visit(el, index: index) }
    }
    let result = try zip(queries, matches).map { query, match in
      try check()
      guard let match else {
        throw RPCError(.targetNotFound, "No row matches \(query.text?.debugDescription ?? "the selector").")
      }
      guard match.enabled else { throw RPCError(.unsupportedAction, "The matching row is disabled.") }
      return match.row
    }
    try recheck(result)
    return result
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
      let current = try selectionData(match.el, needsText: group.contains { $0.text != nil },
        columns: columns, indices: Set(group.flatMap { $0.cells.keys }))
      guard current.enabled else { throw RPCError(.targetChanged, "The matching row was disabled.") }
      for guardRow in group {
        if let text = guardRow.text, !current.strings.contains(text) {
          throw RPCError(.targetChanged, "The matching row's text changed.")
        }
        for (column, text) in guardRow.cells {
          guard current.cells.indices.contains(column), current.cells[column] == text else {
            throw RPCError(.targetChanged, "The matching row's cell in column \(column) changed.")
          }
        }
      }
    }
    try check()
  }

  private func selectionData(
    _ el: AXUIElement, needsText: Bool, columns: Columns?, indices: Set<Int>
  ) throws -> RowData {
    if !needsText && indices.isEmpty {
      let attrs = try attributes(el, [kAXEnabledAttribute], labels: false)
      return RowData(enabled: try attrs.checked(kAXEnabledAttribute) as? Bool != false)
    }
    var row = try readRow(el, columns: indices.isEmpty ? nil : columns,
      selecting: true, sparse: !needsText)
    if !needsText { try load(&row, indices: indices) }
    return row
  }

  private func attributes(_ el: AXUIElement, _ keys: [String], labels: Bool = true) throws -> AXBatch {
    try check()
    let attrs = batch(el, AXBatch.identity + (labels ? AXBatch.textLabels : []) + keys)
    try check()
    guard try attrs.checked(kAXRoleAttribute) is String else {
      throw RPCError(.actionFailed, "Could not identify an element in AXRows.")
    }
    return attrs
  }

  fileprivate struct Columns: Equatable {
    let count: Int?, names: [String]

    func arrange<Value>(_ cells: [(value: Value, span: CFRange?)], empty: Value) throws -> [Value] {
      // Header labels alone don't establish a width. If positions aren't backed
      // by the exposed shape, preserve AX order rather than expanding to a bogus index.
      let extent = max(names.count, cells.count)
      if count == nil, cells.contains(where: { cell in
        guard let span = cell.span else { return false }
        return span.location >= extent || span.length > extent - span.location
      }) {
        return cells.map(\.value) + Array(repeating: empty, count: extent - cells.count)
      }
      var values = Array(repeating: empty, count: names.count)
      var next = 0
      for (value, span) in cells {
        let index = span?.location ?? next
        let length = span?.length ?? 1
        if let count, index >= count || length > count - index {
          throw RPCError(.targetChanged, "The cell is outside the table's columns.")
        }
        next = index + length
        if next > values.count { values += Array(repeating: empty, count: next - values.count) }
        values[index] = value
      }
      return values
    }
  }

  private func columnLayout() throws -> Columns {
    try check()
    let attrs = batch(table, [
      kAXColumnCountAttribute, kAXColumnsAttribute, kAXColumnHeaderUIElementsAttribute, kAXHeaderAttribute,
    ])
    let columns = try attrs.elements(kAXColumnsAttribute)
    let reported = asAXInt(try attrs.checked(kAXColumnCountAttribute))
    let count = reported.flatMap { $0 > 0 && $0 != NSNotFound ? $0 : nil }
      ?? (columns.isEmpty ? nil : columns.count)
    var headers = try attrs.elements(kAXColumnHeaderUIElementsAttribute)
    if headers.isEmpty, let header = try attrs.header() {
      try check()
      headers = try batch(header, [kAXChildrenAttribute]).elements(kAXChildrenAttribute)
    }
    var names = [String](repeating: "", count: count ?? headers.count)
    for offset in names.indices {
      var index = offset
      var header: AXUIElement?
      if offset < columns.count {
        let column = try attributes(columns[offset], [kAXIndexAttribute, kAXHeaderAttribute])
        if let position = asAXInt(try column.checked(kAXIndexAttribute)), names.indices.contains(position) {
          index = position
        }
        header = try column.header()
        names[index] = column[kAXTitleAttribute] as? String ?? column.description ?? ""
      }
      if header == nil && index < headers.count { header = headers[index] }
      if let header {
        var label = try attributes(header, [])
        _ = try label.selectorText()
        names[index] = display(label) ?? names[index]
      }
    }
    return Columns(count: count, names: names)
  }

  private func display(_ attrs: AXBatch) -> String? {
    guard !attrs.secure else { return nil }
    let scalar = attrs.canReadValue ? attrs.scalar : nil
    let text = [scalar as? String, attrs[kAXTitleAttribute] as? String, attrs.description]
    return text.compactMap { $0 }.first { !$0.isEmpty }
      ?? (scalar as? NSNumber)?.stringValue ?? scalar as? String
  }

  private struct RowData {
    var cells = [String]()
    var strings = [String?]()
    var pending = [AXBatch?]()
    var selected: Bool?
    var enabled = true
  }

  // Resolve positions before fetching any projected text. AXCells may be sparse,
  // out of order or merged; the offset in AXChildren alone isn't a column index.
  private func load(_ row: inout RowData, indices: some Sequence<Int>) throws {
    for index in indices {
      guard row.pending.indices.contains(index), var cell = row.pending[index] else { continue }
      try check()
      var strings = [String?]()
      row.cells[index] = try cellText(&cell, strings: &strings)
      row.pending[index] = nil
    }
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
    var cells = [(value: String, span: CFRange?)]()
    var pending = [(value: AXBatch?, span: CFRange?)]()
    if children.isEmpty {
      if sparse { pending.append((attrs, nil)) }
      else if let own = display(attrs), !own.isEmpty { cells.append((own, nil)) }
    }
    let keys = columns == nil ? [kAXChildrenAttribute] : [kAXChildrenAttribute, kAXColumnIndexRangeAttribute]
    for child in children {
      var cell = try attributes(child, keys, labels: !sparse)
      if cell.role == kAXDisclosureTriangleRole { continue }
      let range = try columns == nil ? nil : axRange(cell.checked(kAXColumnIndexRangeAttribute))
      let span = range.flatMap { $0.location != NSNotFound && $0.length > 0 ? $0 : nil }
      if sparse { pending.append((cell, span)) }
      else { cells.append((try cellText(&cell, strings: &row.strings), span)) }
    }
    // A displayed cell is also a valid guard, independently of its individual AX labels.
    if names {
      for cell in cells where !cell.value.isEmpty { row.strings.append(cell.value) }
    }
    if let columns {
      if sparse {
        row.pending = try columns.arrange(pending, empty: nil)
        row.cells = [String](repeating: "", count: row.pending.count)
      } else {
        row.cells = try columns.arrange(cells, empty: "")
      }
    }
    row.selected = try attrs.checked(kAXSelectedAttribute) as? Bool
    row.enabled = try attrs.checked(kAXEnabledAttribute) as? Bool != false
    return row
  }

  private func cellText(_ cell: inout AXBatch, strings: inout [String?]) throws -> String {
    strings += try cell.selectorText()
    if cell.secure { return "" }
    var parts = [String]()
    var seen: Set<AXUIElement> = [cell.el]
    var pending = try Array(cell.elements(kAXChildrenAttribute).reversed())
    while let el = pending.popLast() {
      guard seen.insert(el).inserted else { continue }
      var attrs = try attributes(el, [kAXChildrenAttribute])
      strings += try attrs.selectorText()
      if attrs.secure || attrs.role == kAXDisclosureTriangleRole { continue }
      if let value = display(attrs), !value.isEmpty { parts.append(value) }
      pending += try attrs.elements(kAXChildrenAttribute).reversed()
    }
    if cell.role == kAXCellRole && !parts.isEmpty { return parts.joined(separator: " ") }
    return display(cell) ?? parts.joined(separator: " ")
  }
}
