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
  let text: String, mode: TextMatchMode

  init(_ selector: Object) throws {
    text = try selector.string("text")
    guard !text.isEmpty, selector.keys.allSatisfy({ $0 == "text" || $0 == "matchMode" }) else {
      throw RPCError(.invalidArgument, "A named row needs nonempty text and optional matchMode.")
    }
    mode = try TextMatchMode(selector["matchMode"] ?? "exact")
  }

  func match(in strings: [String?]) -> String? {
    strings.lazy.compactMap { $0 }.first {
      matchesText([$0], query: text, mode: mode, caseSensitive: true)
    }
  }
}

func readRows(_ action: Object, table: StoredElement, deadline: DispatchTime? = nil) throws -> Object {
  try AXTableRows(table: table.el, deadline: deadline).read(action)
}

func resolveLiveRows(
  _ selectors: [Object], table: StoredElement, deadline: DispatchTime? = nil
) throws -> [AXUIElement] {
  try AXTableRows(table: table.el, deadline: deadline).resolve(selectors)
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

  private func rows(_ range: RowRange) throws -> (total: Int, elements: [AXUIElement]) {
    try check()
    let total = try count(table)
    let indices = range.indices(total: total)
    try check()
    let elements = try indices.isEmpty ? [] : slice(table, indices)
    guard elements.count == indices.count else {
      throw RPCError(.targetChanged, "AXRows changed while reading the requested range.")
    }
    return (total, elements)
  }

  func read(_ action: Object) throws -> Object {
    let range = try RowRange(action)
    let (total, elements) = try rows(range)
    let columns = try columnNames()
    let result: [Object] = try elements.enumerated().map { offset, el in
      let row = try readRow(el, width: columns.count, selecting: false)
      var entry: Object = ["index": range.start + offset, "cells": row.cells]
      entry["selected"] = row.selected
      return entry
    }
    try check()
    var page: Object = ["rowCount": total, "rows": result]
    if columns.contains(where: { !$0.isEmpty }) { page["columns"] = columns }
    return page
  }

  func resolve(_ selectors: [Object]) throws -> [AXUIElement] {
    let queries = try selectors.map(RowSelector.init)
    guard !queries.isEmpty else { return [] }
    let (_, elements) = try rows(RowRange([:]))
    var matches = [(index: Int, text: String, enabled: Bool)?](repeating: nil, count: queries.count)
    for (index, el) in elements.enumerated() {
      let row = try readRow(el, width: 0, selecting: true)
      for (i, query) in queries.enumerated() {
        guard let text = query.match(in: row.strings) else { continue }
        guard matches[i] == nil else {
          throw RPCError(.ambiguousTarget, "Multiple rows match \(query.text.debugDescription).")
        }
        matches[i] = (index, text, row.enabled)
      }
    }

    // AppKit can reuse a row object after a sort. Recheck both its place in
    // AXRows and the original full string, even for prefix/contains queries.
    var verified = [Int: [String?]]()
    let result = try zip(queries, matches).map { query, match in
      try check()
      guard let match else {
        throw RPCError(.targetNotFound, "No row matches \(query.text.debugDescription).")
      }
      guard match.enabled else { throw RPCError(.unsupportedAction, "The matching row is disabled.") }
      let index = match.index
      let el = elements[index]
      if verified[index] == nil {
        guard try slice(table, index..<(index + 1)) == [el] else {
          throw RPCError(.targetChanged, "The matching AXRow moved or disappeared.")
        }
        let current = try readRow(el, width: 0, selecting: true)
        guard current.enabled else { throw RPCError(.targetChanged, "The matching row was disabled.") }
        verified[index] = current.strings
      }
      guard verified[index]?.contains(match.text) == true else {
        throw RPCError(.targetChanged, "The matching row's text changed.")
      }
      return el
    }
    try check()
    return result
  }

  private func attributes(_ el: AXUIElement, _ keys: [String]) throws -> AXBatch {
    try check()
    let attrs = batch(el, AXBatch.identity + AXBatch.textLabels + keys)
    try check()
    guard try attrs.checked(kAXRoleAttribute) is String else {
      throw RPCError(.actionFailed, "Could not identify an element in AXRows.")
    }
    return attrs
  }

  private func columnNames() throws -> [String] {
    try check()
    let attrs = batch(table, [kAXColumnsAttribute, kAXColumnHeaderUIElementsAttribute, kAXHeaderAttribute])
    let columns = try attrs.elements(kAXColumnsAttribute)
    var headers = try attrs.elements(kAXColumnHeaderUIElementsAttribute)
    if headers.isEmpty, let header = try attrs.header() {
      try check()
      headers = try batch(header, [kAXChildrenAttribute]).elements(kAXChildrenAttribute)
    }
    var names = [String](repeating: "", count: columns.isEmpty ? headers.count : columns.count)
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
    return names
  }

  private func display(_ attrs: AXBatch) -> String? {
    guard !attrs.secure else { return nil }
    let text = [attrs.scalar as? String, attrs[kAXTitleAttribute] as? String, attrs.description]
    return text.compactMap { $0 }.first { !$0.isEmpty }
      ?? (attrs.scalar as? NSNumber)?.stringValue ?? attrs.scalar as? String
  }

  private func readRow(_ el: AXUIElement, width: Int, selecting: Bool) throws -> (
    cells: [String], strings: [String?], selected: Bool?, enabled: Bool
  ) {
    let state = selecting ? kAXEnabledAttribute : kAXSelectedAttribute
    var attrs = try attributes(el, ["AXCells", kAXChildrenAttribute, state])
    var children = try attrs.elements("AXCells")
    if children.isEmpty { children = try attrs.elements(kAXChildrenAttribute) }
    var strings = try selecting || children.isEmpty ? attrs.selectorText() : []
    var cells = [String](repeating: "", count: width)
    var next = 0
    if children.isEmpty {
      let identifier = selecting ? attrs[kAXIdentifierAttribute] as? String : nil
      guard let own = display(attrs) ?? identifier else {
        throw RPCError(.unsupportedAction, "An AXRow exposes neither cells nor a readable label.")
      }
      if cells.isEmpty { cells.append(own) } else { cells[0] = own }
    }
    for child in children {
      var cell = try attributes(child, [kAXColumnIndexRangeAttribute, kAXChildrenAttribute])
      if cell.role == kAXDisclosureTriangleRole { continue }
      let text = try cellText(&cell, strings: &strings)
      if selecting { continue }
      // AXCell order can differ from column order. Missing columns stay blank.
      let span = axRange(try cell.checked(kAXColumnIndexRangeAttribute))
      let index = span.flatMap { $0.length > 0 && $0.location != NSNotFound ? $0.location : nil } ?? next
      guard width == 0 || index < max(width, children.count) else {
        throw RPCError(.targetChanged, "The cell is outside the table's columns.")
      }
      if index >= cells.count { cells += [String](repeating: "", count: index - cells.count + 1) }
      cells[index] = text
      next = index + 1
    }
    let selected = try attrs.checked(kAXSelectedAttribute) as? Bool
    let enabled = try attrs.checked(kAXEnabledAttribute) as? Bool
    return (cells, strings, selected, enabled != false)
  }

  private func cellText(_ cell: inout AXBatch, strings: inout [String?]) throws -> String {
    strings += try cell.selectorText()
    if cell.secure { return "" }
    let own = display(cell)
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
    return own ?? parts.joined(separator: " ")
  }
}
