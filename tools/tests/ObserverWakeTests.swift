import ApplicationServices
import Darwin
import Foundation
import os

typealias AXObserver = OfflineObserver
typealias Notice = (OfflineObserver, AXUIElement, CFString, UnsafeMutableRawPointer?) -> Void

final class OfflineObserver {
  static let latest = OSAllocatedUnfairLock(uncheckedState: Optional<OfflineObserver>.none)
  static let byPid = OSAllocatedUnfairLock(uncheckedState: [pid_t: OfflineObserver]())
  static let createFailurePids = OSAllocatedUnfairLock(initialState: Set<pid_t>())
  static let cannotCompletePids = OSAllocatedUnfairLock(initialState: Set<pid_t>())
  static let createCalls = OSAllocatedUnfairLock(initialState: [pid_t: Int]())
  static let failFirstAdd = OSAllocatedUnfairLock(initialState: false)
  let pid: pid_t
  let callback: Notice
  let source: CFRunLoopSource
  var calls = 0
  var removed: [String] = []
  var contexts: [String: UnsafeMutableRawPointer?] = [:]

  init?(pid: pid_t, _ callback: @escaping Notice) {
    self.pid = pid
    self.callback = callback
    var context = CFRunLoopSourceContext()
    context.perform = { _ in }
    guard let created = CFRunLoopSourceCreate(nil, 0, &context) else { return nil }
    source = created
  }
}

// Shadows ApplicationServices.AXObserverCreate for offline testing of native/Observer.swift.
// swift-format-ignore: AlwaysUseLowerCamelCase
func AXObserverCreate(
  _ pid: pid_t, _ callback: @escaping Notice, _ out: inout OfflineObserver?
) -> AXError {
  OfflineObserver.createCalls.withLock { $0[pid, default: 0] += 1 }
  if OfflineObserver.createFailurePids.withLock({ $0.contains(pid) }) {
    return .failure
  }
  guard let stub = OfflineObserver(pid: pid, callback) else { return .failure }
  out = stub
  OfflineObserver.latest.withLockUnchecked { $0 = stub }
  OfflineObserver.byPid.withLockUnchecked { $0[pid] = stub }
  return .success
}

// Shadows ApplicationServices.AXObserverGetRunLoopSource for offline testing of native/Observer.swift.
// swift-format-ignore: AlwaysUseLowerCamelCase
func AXObserverGetRunLoopSource(_ observer: OfflineObserver) -> CFRunLoopSource {
  observer.source
}

// Shadows ApplicationServices.AXObserverAddNotification for offline testing of native/Observer.swift.
// swift-format-ignore: AlwaysUseLowerCamelCase
func AXObserverAddNotification(
  _ observer: OfflineObserver, _ el: AXUIElement, _ notification: CFString,
  _ context: UnsafeMutableRawPointer?
) -> AXError {
  observer.calls += 1
  let pid = observer.pid
  if OfflineObserver.cannotCompletePids.withLock({ $0.contains(pid) }) {
    return .cannotComplete
  }
  if observer.calls == 1 && OfflineObserver.failFirstAdd.withLock({ $0 }) {
    return .notificationUnsupported
  }
  observer.contexts[notification as String] = context
  if notification as String == "other" { return .notificationAlreadyRegistered }
  return .success
}

// Shadows ApplicationServices.AXObserverRemoveNotification for offline testing of native/Observer.swift.
// swift-format-ignore: AlwaysUseLowerCamelCase
@discardableResult func AXObserverRemoveNotification(
  _ observer: OfflineObserver, _ el: AXUIElement, _ notification: CFString
) -> AXError {
  observer.removed.append(notification as String)
  return .success
}

@main struct ObserverWakeTests {
  @TaskLocal private static var request: String?

  private static func checkActions() throws {
    let reads = ["read_rows", "read_text", "read_value", "find_text"].map { ["type": $0] }
    for step in reads {
      guard let stepType = step["type"] else {
        throw TestFailure("Missing read action type in fixture")
      }
      try check(RPCRequest("act", ["action": step]).isRead, "Expected read step \(stepType)")
      let flat = RPCRequest("act", ["action": stepType, "type": "click", "ref": "e1"])
      let parsed = try flat.actions.get()
      try check(parsed.count == 1, "Expected exactly one action for flat \(stepType)")
      try check(
        flat.isRead && parsed[0].0 == stepType,
        "Flat read action parsed unexpectedly for \(stepType)")
      try check(
        try requireField(parsed[0].1, "type", as: String.self, "flat") == parsed[0].0
          && requireField(parsed[0].1, "ref", as: String.self, "flat") == "e1",
        "Flat read action lost fields for \(stepType)")
    }
    try check(RPCRequest("act", ["actions": reads]).isRead, "Read batch was not marked read-only")
    let many = Array(repeating: reads[0], count: 201)
    try check(
      RPCRequest("act", ["actions": many]).isRead, "Large read batch was not marked read-only")
    let delayed = RPCRequest(
      "act", ["actions": (many as [Object]) + [["type": "sleep", "ms": 60_001]]])
    let parsedDelay = try delayed.actions.get()
    guard let lastDelay = parsedDelay.last else {
      throw TestFailure("Expected delayed action in batch")
    }
    let lastDelayMs = try requireField(lastDelay.1, "ms", as: Int.self, "delay")
    try check(
      !delayed.isRead && lastDelayMs == 60_001,
      "Delayed batch did not preserve sleep step or exclusivity")
    for kind in ["wait", "click", "select_text", "set_checked", "unknown"] {
      let params: Object = ["actions": reads + [["type": kind]], "readOnly": true]
      let mixed = RPCRequest("act", params)
      let steps = try mixed.actions.get()
      try check(!mixed.isRead && steps.last?.0 == kind, "Mixed batch treated \(kind) as read-only")
    }
    let invalidBatches: [Object] = [
      [:], ["actions": []], ["actions": [[:]]], ["actions": [NSNull()]],
      ["actions": [NSNull()], "action": ["type": "press"]],
      ["actions": NSNull(), "action": "read_text"],
      ["actions": reads, "action": NSNull()], ["actions": reads, "action": reads[0]],
      ["action": 123],
      ["actions": "click"],
      ["action": ["type": 42]],
      ["action": ["type": "sleep", "ms": -1]],
      ["action": ["type": "sleep"]],
      ["action": ["type": "sleep", "ms": 1.5]],
      ["action": ["type": "sleep", "ms": true]],
      ["action": ["type": "sleep", "ms": "10"]],
      ["action": ["type": "sleep", "ms": Double.infinity]],
      ["action": ["type": "sleep", "ms": Double.nan]],
      ["action": ["type": "sleep", "ms": 1 << 53]],
      ["action": "sleep", "ms": -1],
    ]
    for invalid in invalidBatches {
      let rpc = RPCRequest("act", invalid)
      try check(!rpc.isRead, "Invalid batch was marked read-only")
      try expectInvalidArg({ _ = try rpc.actions.get() }, "invalid act batch \(invalid)")
    }
    let flat = RPCRequest("act", ["action": "open_url", "windowId": 7])
    let parsed = try flat.actions.get()
    try check(parsed.count == 1, "Expected exactly one action for flat open_url")
    try check(
      try requireField(flat.params, "windowId", as: Int.self, "open_url") == 7
        && parsed[0].1["windowId"] == nil,
      "Flat open_url leaked windowId into action payload")
    try check(
      !RPCRequest("reset_snapshots", ["action": reads[0]]).isRead,
      "reset_snapshots was marked read-only")
  }

  private static func checkStepFailures() throws {
    let partial = RPCError(.targetChanged, "Text changed.", ["replacedCount": 1, "matchCount": 2])
    try check(
      partial.stepFailure(sent: true) == ("failed", true), "Unexpected partial failure mapping")
    let invalid = RPCError(.invalidArgument, "Range is not a whole character.")
    try check(
      invalid.stepFailure(sent: false) == ("refused", false), "Unexpected unsent invalid mapping")
    try check(
      invalid.stepFailure(sent: true) == ("failed", true), "Unexpected sent invalid mapping")
    let reported = RPCError(.permissionDenied, "Script failed.", ["dispatched": true])
    try check(
      reported.stepFailure(sent: false) == ("failed", true), "Unexpected dispatched mapping")
    let unknown = RPCError(.unknownOutcome, "Timed out.")
    try check(
      unknown.stepFailure(sent: true) == ("unknown", true), "Unexpected unknown outcome mapping")
  }

  @MainActor private static func checkParallelReads() async throws {
    let barrier = RPCQueue.Barrier()
    let queue = RPCQueue(barrier: barrier)
    let batch = RPCRequest("act", ["actions": [["type": "read_rows"], ["type": "find_text"]]])
    let gates = [DispatchSemaphore(value: 0), DispatchSemaphore(value: 0)]
    let failure = OSAllocatedUnfairLock<String?>(initialState: nil)
    let finishedLock = OSAllocatedUnfairLock(initialState: [String]())
    let recordFailure: @Sendable (String) -> Void = { message in
      failure.withLock { if $0 == nil { $0 = message } }
    }
    for i in gates.indices {
      let id = "read-\(i)"
      // Neither reader can leave until both have entered their blocking AX work.
      await withCheckedContinuation { started in
        queue.enqueue(id: id, request: i == 0 ? batch : RPCRequest("observe")) {
          let resumedStart = OSAllocatedUnfairLock(initialState: false)
          defer {
            if !resumedStart.withLock({ $0 }) { started.resume() }
            if i == 0 { gates[1].signal() }
          }
          do {
            try await $request.withValue(id) {
              try await AXWorker.run {
                if request != id { recordFailure("Lost task-local request id in AXWorker") }
                let cancelled = AXWorker.cancellationCheck
                resumedStart.withLock { $0 = true }
                started.resume()
                if gates[i].wait(timeout: .now() + 5) != .success {
                  recordFailure("Timed out waiting on gate \(i)")
                  return
                }
                if Task.isCancelled != (i == 0) {
                  recordFailure("Unexpected Task.isCancelled for reader \(i)")
                }
                // concurrentPerform may run entirely on its caller. Force the fan-out
                // off the Swift task so a task-only cancellation check cannot pass.
                let checked = DispatchSemaphore(value: 0)
                DispatchQueue.global().async {
                  DispatchQueue.concurrentPerform(iterations: 2) { _ in
                    if cancelled() != (i == 0) {
                      recordFailure("Lost cancellation in AX fan-out for reader \(i)")
                    }
                  }
                  checked.signal()
                }
                if checked.wait(timeout: .now() + 5) != .success {
                  recordFailure("Timed out waiting on AX fan-out for reader \(i)")
                }
                try Task.checkCancellation()
              }
            }
            if i != 1 { recordFailure("Expected reader 0 to be cancelled") }
            finishedLock.withLock { $0.append(id) }
          } catch is CancellationError {
            if i != 0 { recordFailure("Expected only reader 0 to cancel") }
            let skipped: Bool? = await AXWorker.run {
              recordFailure("Cancelled job ran")
              return true
            }
            if skipped != nil { recordFailure("Expected cancelled AXWorker job to return nil") }
            finishedLock.withLock { $0.append("cancelled") }
          } catch {
            recordFailure("Unexpected AX worker error: \(error)")
          }
        }
      }
    }
    // The main actor runs this task only after the writer has registered and suspended.
    Task { @MainActor in
      queue.cancel("read-0")
      gates[0].signal()
    }
    await barrier.withExclusiveWrite {
      let finished = finishedLock.withLock { $0 }
      if finished != ["cancelled", "read-1"] {
        recordFailure("Writer overtook a shared read: \(finished)")
      }
    }
    if let message = failure.withLock({ $0 }) {
      throw TestFailure(message)
    }
  }

  @MainActor private static func checkQueuedReadOrder() async throws {
    let queue = RPCQueue()
    var order = [String]()
    await withCheckedContinuation { done in
      queue.enqueue(id: "first", request: RPCRequest("act", ["action": "press"])) {
        order.append("first")
        await Task.yield()
      }
      queue.enqueue(id: "read", request: RPCRequest("act", ["action": "read_text"])) {
        order.append("read")
      }
      queue.enqueue(id: "clear", request: RPCRequest("reset_snapshots")) {
        order.append("clear")
        done.resume()
      }
    }
    try check(order == ["first", "read", "clear"], "Reset overtook a queued read: \(order)")
  }

  @MainActor private static func checkFocusQueue() async throws {
    let queue = RPCQueue()
    let wake = AXWake()
    defer { wake.invalidate() }
    var cancelled = false
    var focusError: String?
    var writeError: String?
    await withCheckedContinuation { started in
      queue.enqueue(id: "focus", request: RPCRequest("focus_next")) {
        started.resume()
        do {
          try await wake.wait(after: wake.revision, until: .now + .seconds(3))
          focusError = "Focus monitoring blocked a mutation"
        } catch is CancellationError { cancelled = true } catch {
          focusError = "Unexpected focus failure: \(error)"
        }
      }
    }
    await withCheckedContinuation { done in
      queue.enqueue(id: "write", request: RPCRequest("act", ["action": "press"])) {
        if cancelled { writeError = "Focus monitoring cancelled before write" }
        done.resume()
      }
    }
    for task in queue.cancelAll() { await task.value }
    if let focusError { throw TestFailure(focusError) }
    if let writeError { throw TestFailure(writeError) }
    try check(cancelled, "Disconnected focus read was left running")
  }

  @MainActor private static func latestObserver() throws -> OfflineObserver {
    guard let observer = OfflineObserver.latest.withLockUnchecked({ $0 }) else {
      throw TestFailure("Expected OfflineObserver to be created")
    }
    return observer
  }

  @MainActor private static func checkAXObserverTeardown() async throws {
    OfflineObserver.latest.withLockUnchecked { $0 = nil }
    OfflineObserver.failFirstAdd.withLock { $0 = true }
    defer { OfflineObserver.failFirstAdd.withLock { $0 = false } }
    let subject = AXUIElementCreateApplication(getpid())
    let first = AXWatch.on(getpid(), subject, ["one"])
    let both = AXWatch.on(getpid(), subject, ["one", "other"])

    let wake = AXWake()
    var notifications: [String] = []
    wake.onNotification = { _, name in notifications.append(name) }
    // First add returns .notificationUnsupported; retry must succeed and install watch.
    try check(!wake.setWatches(first), "Unsupported notification must not report added")
    try check(!wake.hasInstalledWatches, "Unsupported notification must not stay installed")
    try check(wake.setWatches(first), "Retry after unsupported notification should succeed")
    try check(wake.hasInstalledWatches, "Expected installed watch after retry")
    // "other" returns .notificationAlreadyRegistered and must be tracked without reporting newly added.
    try check(!wake.setWatches(both), "Already-registered notification reported added")
    try check(!wake.setWatches(both), "Duplicate setWatches reported added")
    let observer = try latestObserver()
    try check(
      observer.calls == 3, "Expected 3 AXObserverAddNotification calls, got \(observer.calls)")

    let recordedContext = observer.contexts["one"] ?? nil
    observer.callback(observer, subject, "one" as CFString, recordedContext)
    try check(wake.revision == 1, "Observer callback did not bump revision")
    try check(notifications == ["one"], "Observer callback did not fire onNotification")

    await Task { @MainActor in
      withUnsafeCurrentTask { $0?.cancel() }
      _ = wake.setWatches(first)
    }.value
    try check(observer.removed == ["other"], "Cancelled setWatches did not remove dropped watch")
    try check(wake.hasInstalledWatches, "Retained watch was unexpectedly removed")

    // Keep "one" installed so invalidate() itself must remove it and neutralize the callback.
    wake.invalidate()
    try check(observer.removed == ["other", "one"], "invalidate() did not remove installed watch")
    try check(!wake.hasInstalledWatches, "Watches remained installed after invalidate()")
    try check(
      !CFRunLoopSourceIsValid(observer.source), "Invalidated observer run loop source stayed valid")
    wake.invalidate()
    try check(observer.removed == ["other", "one"], "Repeated invalidate() removed watches twice")
    observer.callback(observer, subject, "one" as CFString, recordedContext)
    try check(wake.revision == 1, "Late callback mutated revision after invalidate()")
    try check(notifications == ["one"], "Late callback fired onNotification after invalidate()")
    try check(wake.invalidated, "AXWake did not remain invalidated")
    try check(!wake.setWatches(first), "Invalidated AXWake accepted watches")
    wake.signal()
    try check(wake.revision == 1, "Invalidated AXWake mutated revision on signal")

    weak var dead: AXWake?
    do {
      let automatic = AXWake()
      dead = automatic
      _ = automatic.setWatches(first)
      _ = automatic.setWatches(first)
    }
    let stale = try latestObserver()
    try check(stale !== observer, "Expected fresh observer for second AXWake")
    try check(dead == nil, "AXWake leaked via observer context")
    try check(stale.removed == ["one"], "isolated deinit did not remove installed watch")
    try check(!CFRunLoopSourceIsValid(stale.source), "isolated deinit left run loop source valid")
    let staleContext = stale.contexts["one"] ?? nil
    stale.callback(stale, subject, "one" as CFString, staleContext)
    print("Passed AXObserver teardown, repeated invalidate, and weak context regression checks")
  }

  @MainActor private static func checkDuplicateWait() async throws {
    let wake = AXWake()
    defer { wake.invalidate() }
    var firstTask: Task<Void, Error>?
    await withCheckedContinuation { (started: CheckedContinuation<Void, Never>) in
      firstTask = Task { @MainActor in
        started.resume()
        try await wake.wait(after: 0, until: .now + .seconds(5))
      }
    }
    do {
      try await wake.wait(after: 0, until: .now)
      throw TestFailure("Second concurrent wait was accepted")
    } catch let error as RPCError {
      try check(error.code == .invalidArgument, "Expected invalidArgument for duplicate wait")
    }
    wake.signal()
    try await firstTask?.value
  }

  @MainActor static func main() async throws {
    try checkActions()
    try checkStepFailures()
    try await checkParallelReads()
    try await checkQueuedReadOrder()
    try await checkFocusQueue()
    let clock = ContinuousClock()
    let barrier = RPCQueue.Barrier()
    let queue = RPCQueue(barrier: barrier)
    let other = RPCQueue(barrier: barrier)
    let blocked = AXWake()
    defer { blocked.invalidate() }
    var order = [String]()
    var waitError: String?
    var actError: String?
    var session1Completed = false
    var session1CancelledContinuation: CheckedContinuation<Void, Never>?
    let session1Cancelled = {
      session1Completed = true
      session1CancelledContinuation?.resume()
      session1CancelledContinuation = nil
    }
    await withCheckedContinuation { started in
      queue.enqueue(id: "1", request: RPCRequest("wait")) {
        order.append("wait")
        started.resume()
        do {
          try await blocked.wait(after: blocked.revision, until: clock.now + .seconds(3))
          waitError = "An inspection could not interrupt a suspended wait"
          session1Cancelled()
        } catch is CancellationError {
          order.append("cancelled")
          session1Cancelled()
        } catch {
          waitError = "Unexpected wait error: \(error)"
          session1Cancelled()
        }
      }
    }
    await withCheckedContinuation { read in
      queue.enqueue(id: "read", request: RPCRequest("act", ["action": ["type": "read_value"]])) {
        order.append("read")
        read.resume()
      }
    }
    // A second wait must run concurrently, even with the same ID on another connection.
    // Same-session mutations wait for local waits before entering the shared barrier,
    // while same-session reads follow that mutation.
    await withCheckedContinuation { done in
      other.enqueue(id: "1", request: RPCRequest("wait")) {
        order.append("other")
        await withCheckedContinuation { (cancelled: CheckedContinuation<Void, Never>) in
          if session1Completed {
            cancelled.resume()
            return
          }
          session1CancelledContinuation = cancelled
          queue.cancel("1")
        }
        if Task.isCancelled { actError = "Cancelling session 1 cancelled session 2 wait" }
      }
      let mixed = RPCRequest("act", ["actions": [["type": "read_value"], ["type": "press"]]])
      queue.enqueue(id: "2", request: mixed) {
        if order != ["wait", "read", "other", "cancelled"] {
          actError = "Unexpected ordering before act: \(order)"
        }
        await Task.yield()
        order.append("act")
      }
      queue.enqueue(id: "3", request: RPCRequest("act", ["action": "read_text"])) {
        order.append("read_text")
        done.resume()
      }
    }
    await other.drain()
    if let waitError { throw TestFailure(waitError) }
    if let actError { throw TestFailure(actError) }
    try check(
      order == ["wait", "read", "other", "cancelled", "act", "read_text"],
      "Unexpected final queue order: \(order)")

    let wake = AXWake()
    defer { wake.invalidate() }

    let before = wake.revision
    wake.signal(axChange: false)
    try check(
      wake.revision != before && wake.lastAXChange == nil,
      "Non-AX signal modified lastAXChange or skipped revision")
    let fallback = clock.now + .seconds(2)
    try await wake.wait(after: before, until: fallback)
    try check(clock.now < fallback, "Lost the pre-suspension signal")

    let seen = wake.revision
    for _ in 0..<100 { wake.signal() }
    let floor = clock.now + .milliseconds(30)
    try await wake.wait(after: seen, notBefore: floor, until: fallback)
    try check(
      clock.now >= floor && clock.now < fallback, "Coalesced signal missed floor or hit fallback")
    let poll = clock.now + .milliseconds(30)
    try await wake.wait(after: wake.revision, until: poll)
    try check(clock.now >= poll, "A stale burst triggered another check")

    let isolated = AXWake()
    defer { isolated.invalidate() }
    let unsupported = try await isolated.settle(milliseconds: 25)
    try check(
      try requireField(unsupported, "reason", as: String.self, "isolated") == "timer_only",
      "Expected timer_only")
    try check(
      try requireField(unsupported, "elapsedMs", as: Int64.self, "isolated") >= 25,
      "timer_only settle finished too early")

    let longSettle = Task { @MainActor in
      _ = try await isolated.settle(milliseconds: 9_007_199_254_740_991)
    }
    try await clock.sleep(for: .milliseconds(10))
    longSettle.cancel()
    do {
      try await longSettle.value
      throw TestFailure("A long settle must stay pending until cancelled")
    } catch is CancellationError {}

    // Leave room for the main actor to deliver the signal on a busy CI runner.
    let quietMs = 500
    let change = Task { @MainActor in
      try await clock.sleep(for: .milliseconds(30))
      wake.signal()
    }
    let extended = try await wake.settle(milliseconds: quietMs)
    try await change.value
    try check(
      try requireField(extended, "reason", as: String.self, "extended") == "quiet",
      "Expected quiet settle")
    guard let delivered = wake.lastAXChange else {
      throw TestFailure("Missing AX change timestamp")
    }
    try check(clock.now >= delivered + .milliseconds(quietMs), "Quiet window returned too early")
    try check(
      try requireField(extended, "elapsedMs", as: Int64.self, "extended") > quietMs,
      "Elapsed quiet time did not exceed quiet window")

    let noise = Task { @MainActor in
      while !Task.isCancelled {
        try await clock.sleep(for: .milliseconds(5))
        wake.signal()
      }
    }
    defer { noise.cancel() }
    let capped = try await wake.settle(milliseconds: 200)
    noise.cancel()
    try check(
      try requireField(capped, "reason", as: String.self, "capped") == "deadline",
      "Expected deadline settle")
    let elapsed = try requireField(capped, "elapsedMs", as: Int64.self, "capped")
    try check(elapsed >= 400 && elapsed < 2500, "Unexpected capped elapsedMs: \(elapsed)")

    for cancel in [true, false] {
      let pending = AXWake()
      let waiting = Task { @MainActor in
        try await pending.wait(after: pending.revision, until: clock.now + .seconds(10))
      }
      await Task.yield()
      if cancel { waiting.cancel() } else { pending.invalidate() }
      do {
        try await waiting.value
        throw TestFailure("Wait was not cancelled")
      } catch is CancellationError {}
      pending.invalidate()
      pending.invalidate()
      pending.signal()
      try check(pending.revision == 0, "Invalidated AXWake bumped revision")
    }
    try await checkAXObserverTeardown()
    try await checkObserverFailureModes()
    try await checkDuplicateWait()
    try await checkDuplicateQueueId()
    print("Passed AX wake, coalescing, fallback, quiet window, deadline, cancellation and teardown")
  }

  @MainActor private static func checkDuplicateQueueId() async throws {
    let queue = RPCQueue()
    let gate = AXWake()
    defer { gate.invalidate() }
    var firstStarted = false
    var duplicateRan = false
    var reuseRan = false

    await withCheckedContinuation { (started: CheckedContinuation<Void, Never>) in
      let accepted = queue.enqueue(id: "dup-1", request: RPCRequest("observe")) {
        firstStarted = true
        started.resume()
        try? await gate.wait(after: gate.revision, until: .now + .seconds(5))
      }
      if !accepted { started.resume() }
    }
    try check(firstStarted, "Initial enqueue did not start")
    let duplicateAccepted = queue.enqueue(id: "dup-1", request: RPCRequest("observe")) {
      duplicateRan = true
    }
    try check(!duplicateAccepted, "RPCQueue.enqueue accepted a duplicate pending id")
    gate.signal()
    await queue.drain()
    try check(!duplicateRan, "Rejected duplicate enqueue closure ran")

    let reused = queue.enqueue(id: "dup-1", request: RPCRequest("observe")) {
      reuseRan = true
    }
    try check(reused, "RPCQueue.enqueue rejected id after previous task finished")
    await queue.drain()
    try check(reuseRan, "Reused id closure did not run")
  }

  @MainActor private static func checkObserverFailureModes() async throws {
    let goodPid = getpid()
    let goodEl = AXUIElementCreateApplication(goodPid)

    // 1. AXObserverAddNotification .cannotComplete marks only that PID unavailable for the pass.
    let badPid: pid_t = 999_991
    let badEl = AXUIElementCreateApplication(badPid)
    OfflineObserver.byPid.withLockUnchecked { $0.removeAll() }
    OfflineObserver.cannotCompletePids.withLock { $0 = [badPid] }
    defer {
      OfflineObserver.cannotCompletePids.withLock { $0.removeAll() }
      OfflineObserver.byPid.withLockUnchecked { $0.removeAll() }
    }
    do {
      let wake = AXWake()
      defer { wake.invalidate() }
      let watches =
        AXWatch.on(badPid, badEl, ["cc-1", "cc-2"]) + AXWatch.on(goodPid, goodEl, ["ok-1"])
      let added = wake.setWatches(watches)
      try check(
        added, "Expected good PID watch to succeed despite another PID returning .cannotComplete")
      try check(wake.hasInstalledWatches, "Expected good PID watch to remain installed")
      let badObserver = OfflineObserver.byPid.withLockUnchecked { $0[badPid] }
      let goodObserver = OfflineObserver.byPid.withLockUnchecked { $0[goodPid] }
      try check(
        badObserver?.calls == 1,
        "Expected .cannotComplete to stop further registrations for badPid, got \(badObserver?.calls ?? 0)"
      )
      try check(
        goodObserver?.calls == 1,
        "Expected goodPid to register once, got \(goodObserver?.calls ?? 0)")
    }

    // 2. AXObserverCreate failure marks only that PID unavailable and does not retry it in the same pass.
    let failPid: pid_t = 999_992
    let failEl = AXUIElementCreateApplication(failPid)
    OfflineObserver.createFailurePids.withLock { $0 = [failPid] }
    OfflineObserver.createCalls.withLock { $0.removeAll() }
    defer {
      OfflineObserver.createFailurePids.withLock { $0.removeAll() }
      OfflineObserver.createCalls.withLock { $0.removeAll() }
    }
    do {
      let wake = AXWake()
      defer { wake.invalidate() }
      let onlyBad = wake.setWatches(AXWatch.on(failPid, failEl, ["f1", "f2"]))
      try check(
        !onlyBad && !wake.hasInstalledWatches, "Failed AXObserverCreate must not install watches")
      let attempts = OfflineObserver.createCalls.withLock { $0[failPid] ?? 0 }
      try check(
        attempts == 1,
        "Expected single AXObserverCreate attempt per unavailable PID in pass, got \(attempts)")
      let mixed = wake.setWatches(
        AXWatch.on(failPid, failEl, ["f1", "f2"]) + AXWatch.on(goodPid, goodEl, ["ok-2"]))
      try check(mixed && wake.hasInstalledWatches, "AXObserverCreate failure blocked unrelated PID")
    }

    // 3. Dead-PID teardown must skip AXObserverRemoveNotification while still invalidating the run loop source.
    let shortLived = Process()
    shortLived.executableURL = URL(fileURLWithPath: "/usr/bin/true")
    let exited = DispatchGroup()
    shortLived.terminationHandler = { _ in exited.leave() }
    exited.enter()
    try shortLived.run()
    try check(
      exited.wait(timeout: .now() + .seconds(5)) == .success,
      "Short-lived /usr/bin/true did not exit")
    let deadPid = shortLived.processIdentifier
    try check(
      kill(deadPid, 0) == -1 && errno == ESRCH,
      "Expected dead PID \(deadPid) to report ESRCH")
    OfflineObserver.byPid.withLockUnchecked { $0.removeAll() }
    let deadEl = AXUIElementCreateApplication(deadPid)
    let deadWake = AXWake()
    try check(
      deadWake.setWatches(AXWatch.on(deadPid, deadEl, ["dead-note"])),
      "Expected stub observer to accept dead PID watch")
    guard let deadObserver = OfflineObserver.byPid.withLockUnchecked({ $0[deadPid] }) else {
      throw TestFailure("Missing observer for dead PID")
    }
    deadWake.invalidate()
    try check(
      deadObserver.removed.isEmpty,
      "Dead-PID teardown called AXObserverRemoveNotification: \(deadObserver.removed)")
    try check(
      !CFRunLoopSourceIsValid(deadObserver.source),
      "Dead-PID teardown left run loop source valid")
    try check(!deadWake.hasInstalledWatches, "Dead-PID teardown left watches installed")
  }
}
