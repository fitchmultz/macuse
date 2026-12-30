import CoreGraphics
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

func requireString(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> String {
  guard let value = object[key] as? String else {
    throw TestFailure(
      "Expected String for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireInt(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> Int {
  guard let value = object[key] as? Int else {
    throw TestFailure(
      "Expected Int for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireInt64(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> Int64 {
  guard let value = object[key] as? Int64 else {
    throw TestFailure(
      "Expected Int64 for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireDouble(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> Double {
  guard let value = object[key] as? Double else {
    throw TestFailure(
      "Expected Double for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireBool(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> Bool {
  guard let value = object[key] as? Bool else {
    throw TestFailure(
      "Expected Bool for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireCGFloat(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> CGFloat {
  guard let value = object[key] as? CGFloat else {
    throw TestFailure(
      "Expected CGFloat for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireObject(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> Object {
  guard let value = object[key] as? Object else {
    throw TestFailure(
      "Expected Object for \(key)\(context.isEmpty ? "" : " in \(context)")",
      file: file, line: line)
  }
  return value
}

func requireObjectArray(
  _ object: Object, _ key: String, _ context: String = "",
  file: StaticString = #fileID, line: UInt = #line
) throws -> [Object] {
  guard let value = object[key] as? [Object] else {
    throw TestFailure(
      "Expected [Object] for \(key)\(context.isEmpty ? "" : " in \(context)")",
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
