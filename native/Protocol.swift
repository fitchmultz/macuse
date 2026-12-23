import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import os

typealias Object = [String: Any]

func isReadAction(_ kind: String) -> Bool {
  switch kind {
  case "read_rows", "read_text", "read_value", "find_text": return true
  default: return false
  }
}

struct RPCRequest {
  let method: String
  let params: Object
  let actions: Result<[(String, Object)], Error>

  init(_ method: String, _ params: Object = [:]) {
    self.method = method
    self.params = params
    // Schedule and dispatch the same parsed steps. Report invalid batches in queue order.
    actions = Result {
      guard method == "act" else { return [] }
      guard (params["action"] == nil) != (params["actions"] == nil) else {
        throw RPCError(.invalidArgument, "macuse_act requires exactly one of action or actions.")
      }
      let steps: [Object]
      if let batch = params["actions"] as? [Object] {
        steps = batch
      } else if let single = params["action"] as? Object {
        steps = [single]
      } else if let flat = params["action"] as? String {
        var single = params
        single["type"] = flat
        // A flat open_url's windowId selects post-action observation, not a URL destination.
        if flat == "open_url" { single.removeValue(forKey: "windowId") }
        steps = [single]
      } else {
        throw RPCError(.invalidArgument, "Expected actions.")
      }
      guard !steps.isEmpty else {
        throw RPCError(.invalidArgument, "Expected at least one action.")
      }
      return try steps.map { step in
        let kind = try step.string("type")
        if kind == "sleep" { _ = try step.milliseconds("ms") }
        return (kind, step)
      }
    }
  }

  var isRead: Bool {
    switch method {
    case "ping", "list", "observe", "snapshot", "screenshot", "record_status": return true
    case "browser_page": return (try? params.flag("mutating", true)) == false
    case "act":
      guard case .success(let steps) = actions else { return false }
      return steps.allSatisfy { isReadAction($0.0) }
    default: return false
    }
  }
}

enum AXWorker {
  private static let queue = DispatchQueue(
    label: "com.fitchmultz.macuse.ax-worker", qos: .userInitiated, attributes: .concurrent)

  // Capture this closure before concurrentPerform: its GCD threads have no Swift task.
  @TaskLocal static var cancellationCheck: @Sendable () -> Bool = { Task.isCancelled }

  // One executor per invocation lets jobs overlap on the concurrent queue while keeping
  // Swift's task context (including PermissionPrompt.request) inside synchronous AX calls.
  private actor Job {
    nonisolated let executor = DispatchSerialQueue(label: "macuse.ax.job", target: AXWorker.queue)
    nonisolated var unownedExecutor: UnownedSerialExecutor { executor.asUnownedSerialExecutor() }

    func perform<T: Sendable>(_ work: @Sendable () throws -> T) throws -> T {
      try Task.checkCancellation()
      let result = try work()
      try Task.checkCancellation()
      return result
    }
  }

  static func run<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
    try Task.checkCancellation()
    let cancelled = OSAllocatedUnfairLock(initialState: false)
    let job = Task {
      try await $cancellationCheck.withValue({ cancelled.withLock { $0 } }) {
        try await Job().perform(work)
      }
    }
    // Keep the caller's read lease until even an uncancellable AX call has returned.
    return try await withTaskCancellationHandler {
      try await job.value
    } onCancel: {
      cancelled.withLock { $0 = true }
      job.cancel()
    }
  }

  // The only possible failure of non-throwing work is cancellation.
  static func run<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T? {
    try? await run(work as @Sendable () throws -> T)
  }
}

/// Each connection owns its cancellation namespace and local session ordering.
/// Shared daemon serialization applies only while reads, active wait probes,
/// or mutations are actually executing—never while a wait is sleeping.
final class RPCQueue: @unchecked Sendable {
  @MainActor private final class Lease {
    private(set) var released = false
    private var waiters = [UUID: () -> Void]()

    func wait(until deadline: ContinuousClock.Instant? = nil) async {
      guard !released else { return }
      let id = UUID()
      guard let deadline else {
        // Ordinary reads and writes must keep their place even when cancelled.
        await withCheckedContinuation { cont in waiters[id] = { cont.resume() } }
        return
      }
      // A probe sleeps only until release, its deadline or caller cancellation.
      let timer = Task { try await Task.sleep(until: deadline, clock: .continuous) }
      waiters[id] = { timer.cancel() }
      defer { waiters[id] = nil }
      await withTaskCancellationHandler {
        _ = await timer.result
      } onCancel: {
        timer.cancel()
      }
    }

    func finish() {
      released = true
      for resume in waiters.values { resume() }
      waiters.removeAll()
    }
  }

  final class Barrier: @unchecked Sendable {
    fileprivate let lock = NSLock()
    @MainActor private var readers = [UUID: Lease]()
    @MainActor private var writer: Lease?

    @discardableResult @MainActor func withSharedRead<T>(
      until deadline: ContinuousClock.Instant? = nil, _ body: @MainActor () async throws -> T
    ) async rethrows -> T? {
      let token = UUID()
      let lease = Lease()
      readers[token] = lease
      defer {
        readers[token] = nil
        lease.finish()
      }
      if let writer {
        await writer.wait(until: deadline)
        guard writer.released else { return nil }
      }
      if let deadline, Task.isCancelled || .now >= deadline { return nil }
      return try await body()
    }

    @MainActor func withExclusiveWrite(_ body: @MainActor () async -> Void) async {
      let lease = Lease()
      let prevWriter = writer
      let prevReaders = readers.values
      writer = lease
      readers.removeAll()
      defer {
        if writer === lease { writer = nil }
        lease.finish()
      }
      await prevWriter?.wait()
      for reader in prevReaders { await reader.wait() }
      await body()
    }
  }

  let barrier: Barrier
  private var pending = [String: Task<Void, Never>]()
  private var sessionReads = [UUID: Task<Void, Never>]()
  private var sessionWriter: Task<Void, Never>?

  init(barrier: Barrier = Barrier()) { self.barrier = barrier }

  func cancel(_ id: String) {
    let task = barrier.lock.withLock { pending[id] }
    task?.cancel()
  }

  func cancelAll() -> [Task<Void, Never>] {
    let tasks = barrier.lock.withLock { Array(pending.values) }
    for task in tasks { task.cancel() }
    return tasks
  }

  func enqueue(id: String, request: RPCRequest, run: @escaping @MainActor () async -> Void) {
    let isWait = request.method == "wait"
    let tracing = request.method == "focus_next"
    let read = request.isRead
    let exclusive = !read && !isWait && !tracing
    barrier.lock.withLock {
      let token = UUID()
      let localWriter = sessionWriter
      // A read queued behind localWriter has no barrier lease yet. Swift can wake
      // the next writer first, so it must also wait for those earlier reads.
      let localReads = exclusive ? Array(sessionReads.values) : []
      let task = Task { @MainActor in
        defer {
          barrier.lock.withLock {
            pending[id] = nil
            if !exclusive { sessionReads[token] = nil }
          }
        }
        // Focus observations run alongside actions, including ones on this connection.
        if !tracing { await localWriter?.value }
        if isWait || tracing {
          await run()
        } else if read {
          await barrier.withSharedRead { await run() }
        } else {
          for prior in localReads { await prior.value }
          await barrier.withExclusiveWrite { await run() }
        }
      }
      pending[id] = task
      if exclusive {
        sessionWriter = task
        sessionReads.removeAll()
      } else if !tracing {
        sessionReads[token] = task
      }
    }
  }
}

/// Serialization and descriptor backpressure stay on this connection's writer,
/// independent of the main actor, request barrier and frame reader.
final class ResponseWriter: @unchecked Sendable {
  private let queue = DispatchQueue(label: "macuse.rpc.write", qos: .userInitiated)
  private let fd: Int32
  private var closed = false

  init(_ fd: Int32) { self.fd = fd }

  func send(_ response: Object, completion: (() -> Void)? = nil) {
    queue.async { [self] in
      defer { completion?() }
      guard !closed else { return }
      guard var data = try? JSONSerialization.data(
        withJSONObject: response, options: [.withoutEscapingSlashes])
      else { return fail() }
      data.append(10)
      data.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
          let n = Darwin.write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
          if n > 0 { offset += n; continue }
          if n < 0 && errno == EINTR { continue }
          if n < 0 && errno == EAGAIN {
            var event = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
            if poll(&event, 1, -1) > 0 || errno == EINTR { continue }
          }
          return fail()
        }
      }
    }
  }

  private func fail() {
    closed = true
    Darwin.shutdown(fd, SHUT_RDWR)
  }

  func close() {
    // Wake a backpressured writer before queuing the final descriptor close.
    Darwin.shutdown(fd, SHUT_RDWR)
    queue.async { [self] in
      closed = true
      Darwin.close(fd)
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

enum TextMatchMode: String {
  case contains, exact, prefix

  init(_ raw: Any?) throws {
    guard let raw else {
      self = .contains
      return
    }
    guard let value = raw as? String, let mode = Self(rawValue: value) else {
      throw RPCError(.invalidArgument, "matchMode must be contains, exact, or prefix.")
    }
    self = mode
  }
}

enum ErrorCode: String {
  case permissionDenied = "permission_denied"
  case ambiguousTarget = "ambiguous_target"
  case targetNotFound = "target_not_found"
  case staleSnapshot = "stale_snapshot"
  case targetChanged = "target_changed"
  case focusRequired = "focus_required"
  case captureUnavailable = "capture_unavailable"
  case clipboardUnavailable = "clipboard_unavailable"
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
  var isTransientAXReadFailure: Bool {
    code == .actionFailed && axError == .cannotComplete
  }
  func stepFailure(sent: Bool) -> (status: String, dispatched: Bool) {
    let dispatched = sent || (details as? Object)?["dispatched"] as? Bool == true
    switch code {
    case .unknownOutcome: return ("unknown", dispatched)
    case .actionFailed, .verificationFailed: return ("failed", dispatched)
    default: return (dispatched ? "failed" : "refused", dispatched)
    }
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
  func strings(_ key: String) throws -> [String] {
    guard let raw = self[key] else { return [] }
    guard let values = raw as? [String] else {
      throw RPCError(.invalidArgument, "Expected an array of strings for \(key).")
    }
    return values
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
  func milliseconds(_ key: String, minimum: Int = 0) throws -> Int {
    // The JSON client and NSNumber parser must agree on the exact number of milliseconds.
    let ms: Int = try integer(key)
    guard ms >= minimum, ms < 1 << 53 else {
      throw RPCError(.invalidArgument, "\(key) must be a safe integer of at least \(minimum).")
    }
    return ms
  }
  func validateInteger(_ key: String, in range: ClosedRange<Int>) throws {
    if self[key] != nil, try !range.contains(integer(key)) {
      throw RPCError(.invalidArgument, "\(key) must be \(range.lowerBound)...\(range.upperBound).")
    }
  }

  func validateWalkLimits() throws {
    try validateInteger("maxDepth", in: 1...120)
    try validateInteger("maxElements", in: 1...10_000)
  }

  func recordingDurationSec() throws -> Int {
    let duration = try int("maxDurationSec", 1800)
    // DispatchTime + Double converts larger intervals to .distantFuture.
    let maximum = Int(Int64.max / 1_000_000_000)
    guard (1...maximum).contains(duration) else {
      throw RPCError(.invalidArgument, "maxDurationSec must be an integer from 1 to \(maximum).")
    }
    return duration
  }

  func validateImageLimits() throws {
    try validateInteger("maxImageDimension", in: 1...9_007_199_254_740_991)
    if self["screenshotQuality"] != nil, try !(0.1...1).contains(number("screenshotQuality")) {
      throw RPCError(.invalidArgument, "screenshotQuality must be 0.1...1.")
    }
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
  return try p.milliseconds("timeoutMs", minimum: 1)
}

func requestWorkBudgetMs(_ timeoutMs: Int) -> Int {
  let marginMs = min(500, timeoutMs / 4)
  return max(1, timeoutMs - marginMs)
}

func requestWorkDeadline(_ timeoutMs: Int?, now: DispatchTime = .now()) -> DispatchTime? {
  guard let timeoutMs else { return nil }
  return now + .milliseconds(requestWorkBudgetMs(timeoutMs))
}
