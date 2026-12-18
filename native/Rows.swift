import AppKit

struct RowRange {
  let start: Int, count: Int

  init(_ action: Object) throws {
    start = try action.int("start", 0)
    count = try action.int("count", Int.max)
    guard start >= 0, count > 0 else {
      throw RPCError(.invalidArgument, "read_rows requires nonnegative start and positive count.")
    }
  }

  func indices(total: Int) -> Range<Int> {
    let first = min(start, total)
    return first..<(first + min(count, total - first))
  }
}

struct RowSelector {
  let index: Int?, text: String?, mode: TextMatchMode

  init(_ selector: Object) throws {
    index = try selector["index"].map { _ in try selector.integer("index") }
    text = try selector["text"].map { _ in try selector.string("text") }
    guard index != nil || text != nil, (index ?? 0) >= 0, text?.isEmpty != true,
      text != nil || selector["matchMode"] == nil,
      selector.keys.allSatisfy({ ["index", "text", "matchMode"].contains($0) })
    else {
      throw RPCError(.invalidArgument,
        "A row selector needs a nonnegative index or nonempty text. matchMode requires text.")
    }
    mode = try TextMatchMode(selector["matchMode"] ?? "exact")
  }
}

func readRows(_ action: Object, table: StoredElement, deadline: DispatchTime? = nil) throws -> Object {
  try AXTableRows(table: table.el, deadline: deadline).read(action)
}

struct LiveRowMatch {
  let el: AXUIElement, index: Int, text: String?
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
  guard let rows = raw as? [AXUIElement] else {
    throw RPCError(.actionFailed, "AXRows did not contain elements.")
  }
  return rows
}

private extension AXBatch {
  func elements(_ key: String) throws -> [AXUIElement] {
    guard let raw = try checked(key) else { return [] }
    guard let elements = raw as? [AXUIElement] else {
      throw RPCError(.actionFailed, "\(key) did not contain elements.")
    }
    return elements
  }

  func header() throws -> AXUIElement? {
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

  private func check() throws {
    try Task.checkCancellation()
    if let deadline, DispatchTime.now() >= deadline {
      throw RPCError(.actionFailed, "The request timed out while reading AXRows.")
    }
  }

  private func rows(_ indices: Range<Int>) throws -> [AXUIElement] {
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
    let elements = try rows(range.indices(total: total))
    let columns = try columnLayout()
    var width = columns.names.count
    let result: [Object] = try elements.enumerated().map { offset, el in
      let row = try readRow(el, columns: columns)
      var entry: Object = ["index": range.start + offset, "cells": row.cells]
      entry["selected"] = row.selected
      width = max(width, row.cells.count)
      return entry
    }
    try check()
    var page: Object = ["rowCount": total, "rows": result]
    if columns.names.contains(where: { !$0.isEmpty }) {
      page["columns"] = columns.names + [String](repeating: "", count: width - columns.names.count)
    }
    return page
  }

  func resolve(_ selectors: [Object]) throws -> [LiveRowMatch] {
    let queries = try selectors.map(RowSelector.init)
    guard !queries.isEmpty else { return [] }
    try check()
    let total = try count(table)
    var positions = [Int: [Int]](), names = [Int]()
    for (i, query) in queries.enumerated() {
      if let index = query.index {
        guard index < total else {
          throw RPCError(.targetNotFound, "Row index \(index) is outside the table's \(total) rows.")
        }
        positions[index, default: []].append(i)
      } else {
        names.append(i)
      }
    }
    var matches = [(row: LiveRowMatch, enabled: Bool)?](repeating: nil, count: queries.count)
    func visit(_ el: AXUIElement, index: Int) throws {
      let applicable = positions[index].map { $0 + names } ?? names
      let row = try selectionData(el, needsText: applicable.contains { queries[$0].text != nil })
      for i in applicable {
        let query = queries[i]
        var matched: String?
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
          guard matches[i] == nil else {
            throw RPCError(.ambiguousTarget, "Multiple rows match \(text.debugDescription).")
          }
        }
        matches[i] = (LiveRowMatch(el: el, index: index, text: matched), row.enabled)
      }
    }
    // Only an unpositioned name needs to prove uniqueness across the whole table.
    if names.isEmpty {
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
  // original slot and full string. A successful selection may itself reorder rows.
  func recheck(_ matches: [LiveRowMatch], verifyPosition: Bool = true) throws {
    let withText = Set(matches.compactMap { $0.text == nil ? nil : $0.index })
    var verified = [Int: [String?]]()
    for match in matches {
      try check()
      let index = match.index
      if verified[index] == nil {
        if verifyPosition, try row(at: index) != match.el {
          throw RPCError(.targetChanged, "The matching AXRow moved or disappeared.")
        }
        let current = try selectionData(match.el, needsText: withText.contains(index))
        guard current.enabled else { throw RPCError(.targetChanged, "The matching row was disabled.") }
        verified[index] = current.strings
      }
      if let text = match.text, verified[index]?.contains(text) != true {
        throw RPCError(.targetChanged, "The matching row's text changed.")
      }
    }
    try check()
  }

  private func selectionData(_ el: AXUIElement, needsText: Bool) throws -> (
    strings: [String?], enabled: Bool
  ) {
    if needsText {
      let row = try readRow(el)
      return (row.strings, row.enabled)
    }
    let attrs = try attributes(el, [kAXEnabledAttribute], labels: false)
    return ([], try attrs.checked(kAXEnabledAttribute) as? Bool != false)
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

  private struct Columns {
    let count: Int?, names: [String]

    func arrange(_ cells: [(text: String, span: CFRange?)]) throws -> [String] {
      // Header labels alone don't establish a width. If positions aren't backed
      // by the exposed shape, preserve AX order rather than expanding to a bogus index.
      let extent = max(names.count, cells.count)
      if count == nil, cells.contains(where: { cell in
        guard let span = cell.span else { return false }
        return span.location >= extent || span.length > extent - span.location
      }) {
        return cells.map(\.text) + [String](repeating: "", count: extent - cells.count)
      }
      var values = [String](repeating: "", count: names.count)
      var next = 0
      for (text, span) in cells {
        let index = span?.location ?? next
        let length = span?.length ?? 1
        if let count, index >= count || length > count - index {
          throw RPCError(.targetChanged, "The cell is outside the table's columns.")
        }
        next = index + length
        if next > values.count { values += [String](repeating: "", count: next - values.count) }
        values[index] = text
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

  private func readRow(_ el: AXUIElement, columns: Columns? = nil) throws -> (
    cells: [String], strings: [String?], selected: Bool?, enabled: Bool
  ) {
    let selecting = columns == nil
    let state = selecting ? kAXEnabledAttribute : kAXSelectedAttribute
    var attrs = try attributes(el, ["AXCells", kAXChildrenAttribute, state])
    var children = try attrs.elements("AXCells")
    if children.isEmpty { children = try attrs.elements(kAXChildrenAttribute) }
    var strings = try selecting || children.isEmpty ? attrs.selectorText() : []
    var cells = [(text: String, span: CFRange?)]()
    if children.isEmpty, let own = display(attrs), !own.isEmpty {
      cells.append((own, nil))
    }
    let keys = selecting ? [kAXChildrenAttribute] : [kAXChildrenAttribute, kAXColumnIndexRangeAttribute]
    for child in children {
      var cell = try attributes(child, keys)
      if cell.role == kAXDisclosureTriangleRole { continue }
      let text = try cellText(&cell, strings: &strings)
      let span = try selecting ? nil : axRange(cell.checked(kAXColumnIndexRangeAttribute))
      cells.append((text, span.flatMap { $0.location != NSNotFound && $0.length > 0 ? $0 : nil }))
    }
    // A displayed cell is also a valid guard, independently of its individual AX labels.
    if selecting {
      for cell in cells where !cell.text.isEmpty { strings.append(cell.text) }
    }
    let selected = try attrs.checked(kAXSelectedAttribute) as? Bool
    let enabled = try attrs.checked(kAXEnabledAttribute) as? Bool
    return (try columns?.arrange(cells) ?? [], strings, selected, enabled != false)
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
