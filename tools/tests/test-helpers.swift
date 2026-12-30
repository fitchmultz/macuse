import Foundation
import os

struct TestCounter: Sendable {
  private let count = OSAllocatedUnfairLock(initialState: 0)

  var value: Int { count.withLock { $0 } }

  @discardableResult func increment() -> Int {
    count.withLock {
      $0 += 1
      return $0
    }
  }
}

struct TestFailure: Error, CustomStringConvertible {
  let description: String

  init(_ message: String = "Assertion failed", file: StaticString = #fileID, line: UInt = #line) {
    description = "\(file):\(line): \(message)"
  }

  // Nonthrowing system callbacks cannot propagate a test failure directly.
  private static let pending = OSAllocatedUnfairLock(initialState: TestFailure?.none)

  static func record(_ failure: TestFailure) {
    pending.withLock { if $0 == nil { $0 = failure } }
  }

  static func checkCallbacks() throws {
    if let failure = pending.withLock({ $0 }) { throw failure }
  }
}

func expect(
  _ condition: Bool, _ message: String = "Assertion failed",
  file: StaticString = #fileID, line: UInt = #line
) {
  if !condition { TestFailure.record(TestFailure(message, file: file, line: line)) }
}

func require(
  _ condition: Bool, _ message: String = "Assertion failed",
  file: StaticString = #fileID, line: UInt = #line
) throws {
  try TestFailure.checkCallbacks()
  guard condition else { throw TestFailure(message, file: file, line: line) }
}

func requireValue<T>(_ value: T?, file: StaticString = #fileID, line: UInt = #line) throws -> T {
  guard let value else { throw TestFailure("Expected \(T.self)", file: file, line: line) }
  return value
}

func check(
  _ truth: @autoclosure () throws -> Bool, _ message: String,
  file: StaticString = #fileID, line: UInt = #line
) throws {
  if try !truth() { throw TestFailure(message, file: file, line: line) }
}

func requireField<T>(
  _ object: Object,
  _ key: String,
  as type: T.Type,
  _ context: String = "",
  file: StaticString = #fileID,
  line: UInt = #line
) throws -> T {
  guard let value = object[key] as? T else {
    throw TestFailure(
      "Expected \(type) for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func expectRPCError(
  _ expected: ErrorCode, _ label: String = "",
  file: StaticString = #fileID, line: UInt = #line,
  _ block: () throws -> Void
) throws {
  let prefix = label.isEmpty ? "" : "\(label): "
  do {
    try block()
    throw TestFailure(
      "\(prefix)expected \(expected.rawValue), succeeded instead", file: file, line: line)
  } catch let error as RPCError {
    guard error.code == expected else {
      throw TestFailure(
        "\(prefix)expected \(expected.rawValue), got \(error.code.rawValue) (\(error.message))",
        file: file, line: line)
    }
  } catch let failure as TestFailure {
    throw failure
  } catch {
    throw TestFailure("\(prefix)unexpected error \(error)", file: file, line: line)
  }
}

func expectRPCError(
  _ expected: ErrorCode, _ label: String = "",
  isolation: isolated (any Actor)? = #isolation,
  file: StaticString = #fileID, line: UInt = #line,
  _ block: () async throws -> Void
) async throws {
  let prefix = label.isEmpty ? "" : "\(label): "
  do {
    try await block()
    throw TestFailure(
      "\(prefix)expected \(expected.rawValue), succeeded instead", file: file, line: line)
  } catch let error as RPCError {
    guard error.code == expected else {
      throw TestFailure(
        "\(prefix)expected \(expected.rawValue), got \(error.code.rawValue) (\(error.message))",
        file: file, line: line)
    }
  } catch let failure as TestFailure {
    throw failure
  } catch {
    throw TestFailure("\(prefix)unexpected error \(error)", file: file, line: line)
  }
}

func expectInvalidArg(
  _ block: () throws -> Void, _ label: String,
  file: StaticString = #fileID, line: UInt = #line
) throws {
  try expectRPCError(.invalidArgument, label, file: file, line: line, block)
}
