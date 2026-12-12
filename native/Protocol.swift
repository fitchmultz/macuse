import ApplicationServices
import CoreGraphics
import Foundation

typealias Object = [String: Any]

/// Read cancellation frames even while a request is suspended. A wait yields
/// the main actor to inspections; mutations still join all earlier work.
@MainActor final class RPCQueue {
  private var pending = [String: Task<Void, Never>]()
  private var tail: Task<Void, Never>?
  private var wait: Task<Void, Never>?

  func cancel(_ id: String) {
    pending[id]?.cancel()
  }

  func enqueue(id: String, method: String, run: @escaping @MainActor () async -> Void) {
    let barrier = method == "list" || method == "observe" ? nil : wait
    let request = Task { @MainActor [tail] in
      await tail?.value
      await barrier?.value
      await run()
      pending[id] = nil
    }
    pending[id] = request
    if method == "wait" {
      wait = request
    } else {
      tail = request
    }
  }
}

let macuseSyntheticEventTag: Int64 = 0x4D41_4355_5345_0001

func isMacuseSyntheticEvent(_ event: CGEvent?) -> Bool {
  event?.getIntegerValueField(.eventSourceUserData) == macuseSyntheticEventTag
}

func isSecureAXRole(_ role: String?, _ subrole: String?) -> Bool {
  let secure = ["AXSecureTextField", "AXSecureTextArea"]
  return [role, subrole].compactMap { $0 }.contains { secure.contains($0) }
}

enum ErrorCode: String {
  case permissionDenied = "permission_denied"
  case ambiguousTarget = "ambiguous_target"
  case targetNotFound = "target_not_found"
  case staleSnapshot = "stale_snapshot"
  case targetChanged = "target_changed"
  case focusRequired = "focus_required"
  case captureUnavailable = "capture_unavailable"
  case unsupportedAction = "unsupported_action"
  case invalidArgument = "invalid_argument"
  case actionFailed = "action_failed"
  case verificationFailed = "verification_failed"
  case unknownOutcome = "unknown_outcome"
  case alreadyRecording = "already_recording"
}

enum TruncationReason: String, Equatable, Hashable {
  case maxElements = "max_elements"
  case visitLimit = "visit_limit"
  case maxDepth = "max_depth"
  case timeout = "timeout"
  case axError = "ax_error"
}

struct TruncationTracker: Equatable {
  private(set) var reasons: [TruncationReason] = []

  var isTruncated: Bool { !reasons.isEmpty }
  var rawValues: [String] { reasons.map(\.rawValue) }

  mutating func record(_ reason: TruncationReason) {
    if !reasons.contains(reason) {
      reasons.append(reason)
    }
  }

  mutating func merge(_ other: Self) {
    for reason in other.reasons {
      record(reason)
    }
  }
}

struct RPCError: Error {
  let code: ErrorCode, message: String, details: Any?, axError: AXError?
  init(_ code: ErrorCode, _ message: String, _ details: Any? = nil, axError: AXError? = nil) {
    self.code = code
    self.message = message
    self.details = details
    self.axError = axError
  }
  var json: Object {
    var object: Object = ["code": code.rawValue, "message": message]
    object["details"] = details
    return object
  }
}

func errorFor(_ error: Error) -> RPCError {
  error as? RPCError ?? RPCError(.actionFailed, error.localizedDescription)
}

extension Dictionary where Key == String, Value == Any {
  func string(_ key: String) throws -> String {
    guard let value = self[key] as? String else {
      throw RPCError(.invalidArgument, "Expected a string for \(key).")
    }
    return value
  }
  func number(_ key: String) throws -> Double {
    guard let n = self[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      n.doubleValue.isFinite
    else {
      throw RPCError(.invalidArgument, "Expected a finite number for \(key).")
    }
    return n.doubleValue
  }
  func integer<T: FixedWidthInteger>(_ key: String, as: T.Type = T.self) throws -> T {
    guard let i = T(exactly: try number(key)) else {
      throw RPCError(.invalidArgument, "Invalid integer for \(key).")
    }
    return i
  }
  func int(_ key: String, _ fallback: Int) throws -> Int {
    try self[key] == nil ? fallback : integer(key)
  }
  func flag(_ key: String, _ fallback: Bool = false) throws -> Bool {
    guard let raw = self[key] else { return fallback }
    guard let n = raw as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else {
      throw RPCError(.invalidArgument, "Expected a boolean for \(key).")
    }
    return n.boolValue
  }
}

func nullable<T>(_ value: T?) -> Any { value.map { $0 as Any } ?? NSNull() }
extension CGRect {
  var json: Object { ["x": origin.x, "y": origin.y, "width": width, "height": height] }
}

func delay(ms: Int) async throws { try await Task.sleep(for: .milliseconds(ms)) }

func optionalTimeoutMs(_ p: Object) throws -> Int? {
  guard p["timeoutMs"] != nil else { return nil }
  let ms = try p.integer("timeoutMs", as: Int.self)
  guard ms >= 1 else { throw RPCError(.invalidArgument, "timeoutMs must be at least 1.") }
  return ms
}

func requestWorkBudgetMs(_ timeoutMs: Int) -> Int {
  let marginMs = min(500, timeoutMs / 4)
  return max(1, timeoutMs - marginMs)
}

func requestWorkDeadline(_ timeoutMs: Int?, now: DispatchTime = .now()) -> DispatchTime? {
  guard let timeoutMs else { return nil }
  return now + .milliseconds(requestWorkBudgetMs(timeoutMs))
}
