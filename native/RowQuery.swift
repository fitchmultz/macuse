import Foundation

private typealias RowPredicate<Column: Sendable> = (
  column: Column, text: String, mode: TextMatchMode
)

struct RowQuery: Sendable {
  private enum Column: Sendable {
    case index(Int)
    case header(String)

    init(_ raw: Any) throws {
      if let name = raw as? String, !name.isEmpty {
        self = .header(name)
      } else if let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        // Int(exactly:) alone can round a fractional NSDecimalNumber to an integer.
        let index = Int(exactly: number), index >= 0, number.decimalValue == Decimal(index)
      {
        self = .index(index)
      } else {
        throw RPCError(
          .invalidArgument, "A column must be a nonempty header or a nonnegative integer index.")
      }
    }
  }

  private let columns: [Column]?
  private let predicates: [RowPredicate<Column>]
  var hasPredicates: Bool { !predicates.isEmpty }

  init(_ fields: Object) throws {
    columns = try fields["columns"].map { raw in
      guard let values = raw as? [Any], !values.isEmpty else {
        throw RPCError(.invalidArgument, "columns must be a nonempty array of headers or indices.")
      }
      return try values.map(Column.init)
    }
    predicates =
      try fields["where"].map { raw in
        guard let conditions = raw as? [Object], !conditions.isEmpty else {
          throw RPCError(.invalidArgument, "where must be a nonempty array of column conditions.")
        }
        return try conditions.map { condition in
          guard let column = condition["column"], let text = condition["text"] as? String,
            condition.keys.allSatisfy({ ["column", "text", "matchMode"].contains($0) })
          else {
            throw RPCError(
              .invalidArgument,
              "Each where condition requires column and text, with optional matchMode.")
          }
          let mode = try TextMatchMode(condition["matchMode"] ?? "exact")
          guard !text.isEmpty || mode == .exact else {
            throw RPCError(.invalidArgument, "Empty cell text requires exact matching.")
          }
          return try (Column(column), text, mode)
        }
      } ?? []
  }

  func resolve(names: [Int: String], count: Int?) throws -> ResolvedRowQuery {
    lazy var headers = Dictionary(grouping: names, by: \.value).mapValues { $0.map(\.key) }
    func index(_ column: Column) throws -> Int {
      let index: Int
      switch column {
      case .index(let position):
        index = position
      case .header(let name):
        guard let positions = headers[name], let position = positions.first else {
          throw RPCError(.targetNotFound, "No column has header \(name.debugDescription).")
        }
        guard positions.count == 1 else {
          throw RPCError(
            .ambiguousTarget,
            "Multiple columns have header \(name.debugDescription). Use a column index.")
        }
        index = position
      }
      // Header labels alone don't establish the width of a sparse table.
      if let count, index >= count {
        throw RPCError(
          .targetNotFound, "Column index \(index) is outside the table's \(count) columns.")
      }
      return index
    }
    return try ResolvedRowQuery(
      projection: columns?.map(index),
      predicates: predicates.map { (try index($0.column), $0.text, $0.mode) })
  }
}

struct ResolvedRowQuery: Sendable {
  let projection: [Int]?
  fileprivate let predicates: [RowPredicate<Int>]
  var predicateIndices: Set<Int> { Set(predicates.map(\.column)) }

  func matches(_ cell: (Int) throws -> String?) rethrows -> Bool {
    try predicates.allSatisfy { predicate in
      guard let text = try cell(predicate.column) else { return false }
      if predicate.text.isEmpty { return text.isEmpty }
      return matchesText([text], query: predicate.text, mode: predicate.mode, caseSensitive: true)
    }
  }

  func project(header: (Int) -> String) -> [String]? {
    projection?.map(header)
  }
}
