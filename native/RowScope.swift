import AppKit

enum RowScope: String {
  case all, selected, visible

  init(_ action: Object) throws {
    guard let name = (action["rowScope"] ?? "all") as? String, let scope = Self(rawValue: name) else {
      throw RPCError(.invalidArgument, "rowScope must be all, selected, or visible.")
    }
    self = scope
  }
}

extension AXTableRows {
  func scopedRows(
    _ scope: RowScope, range: Range<Int>, total: Int
  ) throws -> [(index: Int, el: AXUIElement)] {
    let key: String
    switch scope {
    case .all: return Array(zip(range, try rows(range)))
    case .selected: key = kAXSelectedRowsAttribute
    case .visible: key = kAXVisibleRowsAttribute
    }

    try check()
    let attrs = batch(table, [key])
    try check()
    guard try attrs.checked(key) != nil else {
      throw RPCError(.unsupportedAction, "The element does not expose \(key).")
    }
    let elements = try attrs.elements(key)
    guard !range.isEmpty, !elements.isEmpty else { return [] }

    let changed = RPCError(.targetChanged, "\(key) no longer matches AXRows.")
    let members = Set(elements)
    guard members.count == elements.count, members.count <= total else { throw changed }

    // For a small page, or when AXIndex is unavailable, intersect the requested
    // slice by handle. No row outside the intersection needs its cells read.
    let positions = members.count < range.count ? try rowPositions(elements, total: total) : nil
    let indices = positions.map { IndexSet($0.keys) } ?? IndexSet(integersIn: range)
    var result = [(index: Int, el: AXUIElement)]()
    var seen = Set<AXUIElement>()
    for span in indices.rangeView {
      for (index, el) in zip(span, try rows(span)) {
        try check()
        // Verify even out-of-page hints: a stale index could hide an in-page row.
        if let positions, positions[index] != el { throw changed }
        guard members.contains(el) else { continue }
        guard seen.insert(el).inserted else { throw changed }
        if range.contains(index) { result.append((index, el)) }
      }
    }
    if range.count == total, seen.count != members.count { throw changed }
    return result
  }

  private func rowPositions(_ elements: [AXUIElement], total: Int) throws -> [Int: AXUIElement]? {
    var positions = [Int: AXUIElement]()
    for el in elements {
      try check()
      let attrs = batch(el, [kAXIndexAttribute])
      try check()
      // A missing index permits a handle lookup; a failed row read does not.
      try attrs.checkSelectorMetadata(kAXIndexAttribute)
      guard let index = asAXInt(attrs[kAXIndexAttribute]), index != NSNotFound else {
        return nil
      }
      guard (0..<total).contains(index), positions.updateValue(el, forKey: index) == nil else {
        throw RPCError(.targetChanged, "The scoped rows have conflicting AXIndex values.")
      }
    }
    return positions
  }
}
