import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import os

typealias Object = [String: Any]

/// Foundation dictionaries are convenient while constructing an RPC, but are
/// never shared with a worker. Snapshot only the JSON types the wire can carry.
enum JSONValue: Sendable {
  case null, boolean(Bool), number(NSNumber), string(String)
  case array([JSONValue]), object([String: JSONValue])

  init?(_ value: Any) {
    switch value {
    case is NSNull: self = .null
    case let n as NSNumber:
      guard n.doubleValue.isFinite else { return nil }
      self = CFGetTypeID(n) == CFBooleanGetTypeID() ? .boolean(n.boolValue) : .number(n)
    case let string as String: self = .string(string)
    case let array as [Any]:
      let values = array.compactMap(JSONValue.init)
      guard values.count == array.count else { return nil }
      self = .array(values)
    case let object as Object:
      let values = object.compactMapValues(JSONValue.init)
      guard values.count == object.count else { return nil }
      self = .object(values)
    default: return nil
    }
  }

  var foundation: Any {
    switch self {
    case .null: return NSNull()
    case .boolean(let flag): return flag
    case .number(let n): return n
    case .string(let string): return string
    case .array(let array): return array.map(\.foundation)
    case .object(let object): return object.mapValues(\.foundation)
    }
  }
}

@propertyWrapper struct JSONPayload: Sendable {
  private let fields: [String: JSONValue]
  init(_ object: Object) {
    // Preserve field presence for optional metadata that represents a missing value.
    fields = object.mapValues { JSONValue($0) ?? .null }
  }
  init(wrappedValue: Object) { self.init(wrappedValue) }
  var object: Object { fields.mapValues(\.foundation) }
  var wrappedValue: Object {
    get { object }
    set { self = Self(newValue) }
  }
}

/// ARC pins the opaque CF identity across workers. Set timeouts before sharing
/// a handle or use setAXMessagingTimeout to serialize updates on shared handles.
/// AX attributes, observers, and mutable caches do not cross this boundary.
@propertyWrapper struct AXReference: @unchecked Sendable, Hashable {
  let wrappedValue: AXUIElement
}

private let axTimeoutLock = OSAllocatedUnfairLock()

func setAXMessagingTimeout(_ element: AXUIElement, _ seconds: Float) {
  let reference = AXReference(wrappedValue: element)
  axTimeoutLock.withLock { _ = AXUIElementSetMessagingTimeout(reference.wrappedValue, seconds) }
}

@propertyWrapper struct OptionalAXReference: Sendable {
  private let reference: AXReference?
  init(wrappedValue: AXUIElement?) { reference = wrappedValue.map(AXReference.init) }
  var wrappedValue: AXUIElement? { reference?.wrappedValue }
}

@propertyWrapper struct OptionalJSONPayload: Sendable {
  private let payload: JSONPayload?
  init(wrappedValue: Object?) { payload = wrappedValue.map { JSONPayload($0) } }
  var wrappedValue: Object? {
    get { payload?.object }
    set { self = Self(wrappedValue: newValue) }
  }
}

struct OwnedFD: ~Copyable, Sendable {
  let raw: Int32
  init?(taking fd: Int32) {
    guard fd >= 0 else { return nil }
    raw = fd
  }
  deinit { _ = Darwin.close(raw) }
  consuming func take() -> Int32 {
    let fd = raw
    discard self
    return fd
  }
}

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

    func perform<T>(_ work: @Sendable () throws -> sending T) throws -> sending T {
      try Task.checkCancellation()
      let result = try work()
      try Task.checkCancellation()
      return result
    }
  }

  static func run<T>(_ work: @escaping @Sendable () throws -> sending T) async throws -> sending T {
    try Task.checkCancellation()
    let cancelled = OSAllocatedUnfairLock(initialState: false)
    // Await the executor directly. The caller's lease now spans the synchronous
    // AX call even if it ignores cancellation, with no detached work to join.
    return try await withTaskCancellationHandler {
      try await $cancellationCheck.withValue({ cancelled.withLock { $0 } }) {
        try await Job().perform(work)
      }
    } onCancel: {
      cancelled.withLock { $0 = true }
    }
  }

  // The only possible failure of non-throwing work is cancellation.
  static func run<T>(_ work: @escaping @Sendable () -> sending T) async -> sending T? {
    try? await run(work as @Sendable () throws -> sending T)
  }
}

/// Each connection owns its cancellation namespace and local session ordering.
/// Shared daemon serialization applies only while reads, active wait probes,
/// or mutations are actually executing—never while a wait is sleeping.
@MainActor final class RPCQueue {
  @MainActor private final class Lease {
    private(set) var released = false
    private var waiters = [UUID: () -> Void]()

    func wait(until deadline: ContinuousClock.Instant? = nil, cancellable: Bool = false) async {
      guard !released else { return }
      let id = UUID()
      guard let deadline else {
        await withTaskCancellationHandler {
          await withCheckedContinuation { cont in waiters[id] = { cont.resume() } }
        } onCancel: {
          // Ordinary reads and writes must keep their place even when cancelled.
          if cancellable { Task { @MainActor in self.waiters.removeValue(forKey: id)?() } }
        }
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

  @MainActor final class Barrier {
    private var readers = [UUID: Lease]()
    private var writer: Lease?

    @discardableResult func withSharedRead<T>(
      until deadline: ContinuousClock.Instant? = nil, cancellable: Bool = false,
      _ body: @MainActor () async throws -> T
    ) async rethrows -> T? {
      let token = UUID()
      let lease = Lease()
      readers[token] = lease
      defer {
        readers[token] = nil
        lease.finish()
      }
      if let writer {
        await writer.wait(until: deadline, cancellable: cancellable)
        guard writer.released else { return nil }
      }
      if let deadline, Task.isCancelled || .now >= deadline { return nil }
      return try await body()
    }

    func withExclusiveWrite(_ body: @MainActor () async -> Void) async {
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
    pending[id]?.cancel()
  }

  func cancelAll() -> [Task<Void, Never>] {
    let tasks = Array(pending.values)
    for task in tasks { task.cancel() }
    return tasks
  }

  func drain() async {
    for task in Array(pending.values) { await task.value }
  }

  @discardableResult func enqueue(
    id: String, request: RPCRequest, run: @escaping @MainActor () async -> Void
  ) -> Bool {
    guard pending[id] == nil else { return false }
    let isWait = request.method == "wait"
    let tracing = request.method == "focus_next"
    let read = request.isRead
    let exclusive = !read && !isWait && !tracing
    let token = UUID()
    let localWriter = sessionWriter
    // A read queued behind localWriter has no barrier lease yet. Swift can wake
    // the next writer first, so it must also wait for those earlier reads.
    let localReads = exclusive ? Array(sessionReads.values) : []
    let task = Task { @MainActor in
      defer {
        pending[id] = nil
        if !exclusive { sessionReads[token] = nil }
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
    return true
  }
}

/// Serialization and descriptor backpressure stay on this connection's writer,
/// independent of the main actor, request barrier and frame reader.
final class ResponseWriter: Sendable {
  private enum State: Equatable {
    case open, draining(until: ContinuousClock.Instant), stopped
    var expired: Bool {
      switch self {
      case .open: return false
      case .draining(let end): return .now >= end
      case .stopped: return true
      }
    }
  }
  private let state = OSAllocatedUnfairLock(initialState: State.open)
  private let queue = DispatchQueue(
    label: "macuse.rpc.write", qos: .userInitiated, autoreleaseFrequency: .workItem)
  // The session owns this descriptor until close(drain:) has joined the queue.
  private let fd: Int32
  private let onFailure: @Sendable () -> Void

  init(_ fd: Int32, onFailure: @escaping @Sendable () -> Void) {
    self.fd = fd
    self.onFailure = onFailure
  }

  func send(_ response: Object) {
    guard let payload = JSONValue(response) else { return fail() }
    state.withLock { state in
      guard state == .open else { return }
      queue.async { [self] in
        guard !stopped else { return }
        let object = payload.foundation
        guard JSONSerialization.isValidJSONObject(object),
          var data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
        else { return fail() }
        data.append(10)
        if !data.withUnsafeBytes(write) { fail() }
      }
    }
  }

  private var stopped: Bool { state.withLock { $0.expired } }

  private func write(_ raw: UnsafeRawBufferPointer) -> Bool {
    guard let base = raw.baseAddress else { return raw.isEmpty }
    var offset = 0
    while offset < raw.count {
      if stopped { return false }
      let n = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
      if n > 0 { offset += n; continue }
      if n < 0 && errno == EINTR { continue }
      guard n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) else { return false }
      var event = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
      let ready = poll(&event, 1, 100)
      if ready < 0 && errno == EINTR { continue }
      if ready == 0 { continue }
      guard ready > 0, event.revents & Int16(POLLERR | POLLHUP | POLLNVAL) == 0,
        event.revents & Int16(POLLOUT) != 0 else { return false }
    }
    return true
  }

  private func fail() {
    let notify = state.withLock { state in
      guard state != .stopped else { return false }
      state = .stopped
      return true
    }
    if notify { onFailure() }
  }

  func close(drain: Bool) async {
    state.withLock {
      if !drain { $0 = .stopped }
      else if $0 == .open { $0 = .draining(until: .now + .seconds(5)) }
    }
    await withCheckedContinuation { done in
      queue.async { [self] in
        state.withLock { $0 = .stopped }
        done.resume()
      }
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
  let code: ErrorCode, message: String, axError: AXError?
  private let payload: JSONValue?
  var details: Any? { payload?.foundation }
  init(_ code: ErrorCode, _ message: String, _ details: Any? = nil, axError: AXError? = nil) {
    self.code = code
    self.message = message
    payload = details.flatMap(JSONValue.init)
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
