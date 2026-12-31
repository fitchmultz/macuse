import Foundation
import os

extension ObserverWakeTests {
  @TaskLocal private static var request: String?

  @MainActor static func checkRPC() async throws {
    try checkActions()
    try checkStepFailures()
    try await checkParallelReads()
    try await checkQueuedReadOrder()
    try await checkFocusQueue()
    try await checkSessionOrdering()
    try await checkDuplicateQueueId()
  }

  private static func checkActions() throws {
    for method in ["ping", "list", "observe", "snapshot", "screenshot", "record_status"] {
      try check(RPCRequest(method).isRead, "\(method) was not marked read-only")
    }
    let readActions = ["read_rows", "read_text", "read_value", "find_text"]
    for type in readActions {
      try check(
        RPCRequest("act", ["action": ["type": type]]).isRead,
        "Nested \(type) was not marked read-only")
      let action = RPCRequest("act", ["action": type, "type": "click", "ref": "e1"])
      let parsed = try action.actions.get()
      try check(
        action.isRead && parsed.count == 1 && parsed.first?.0 == type
          && parsed.first?.1["ref"] as? String == "e1",
        "Flat read action lost its type or target: \(type)")
    }
    let reads = readActions.map { ["type": $0] }
    try check(RPCRequest("act", ["actions": reads]).isRead, "Read batch was not marked read-only")

    let delayed = RPCRequest(
      "act", ["actions": (reads as [Object]) + [["type": "sleep", "ms": 60_001]]])
    let delay = try delayed.actions.get().last
    try check(
      !delayed.isRead && delay?.0 == "sleep" && delay?.1["ms"] as? Int == 60_001,
      "Delayed batch did not preserve sleep step or exclusivity")
    for kind in ["wait", "click", "unknown"] {
      let request = RPCRequest("act", ["actions": reads + [["type": kind]], "readOnly": true])
      try check(!request.isRead, "Mixed batch treated \(kind) as read-only")
    }
    var invalidBatches: [Object] = [
      [:], ["actions": []], ["actions": [[:]]], ["actions": [NSNull()]],
      ["actions": [NSNull()], "action": ["type": "press"]],
      ["actions": NSNull(), "action": "read_text"],
      ["actions": reads, "action": reads[0]], ["action": 123], ["actions": "click"],
      ["action": ["type": 42]], ["action": ["type": "sleep"]],
      ["action": "sleep", "ms": -1],
    ]
    for value: Any in [-1, 1.5, true, "10", 1 << 53] {
      invalidBatches.append(["action": ["type": "sleep", "ms": value]])
    }
    for invalid in invalidBatches {
      let rpc = RPCRequest("act", invalid)
      try check(!rpc.isRead, "Invalid batch was marked read-only")
      try expectInvalidArg({ _ = try rpc.actions.get() }, "invalid act batch \(invalid)")
    }
    let flat = RPCRequest("act", ["action": "open_url", "windowId": 7])
    let step = try requireValue(flat.actions.get().first)
    try check(
      flat.params["windowId"] as? Int == 7 && step.1["windowId"] == nil,
      "Flat open_url leaked windowId into action payload")
    try check(
      !RPCRequest("reset_snapshots", ["action": reads[0]]).isRead,
      "reset_snapshots was marked read-only")
  }

  private static func checkStepFailures() throws {
    let invalid = RPCError(.invalidArgument, "Invalid text range.")
    let cases: [(RPCError, Bool, (String, Bool))] = [
      (invalid, false, ("refused", false)),
      (invalid, true, ("failed", true)),
      (RPCError(.targetChanged, "Text changed.", ["replacedCount": 1]), true, ("failed", true)),
      (
        RPCError(.permissionDenied, "Script failed.", ["dispatched": true]), false, ("failed", true)
      ),
      (RPCError(.unknownOutcome, "Timed out."), true, ("unknown", true)),
    ]
    for (error, sent, expected) in cases {
      try check(error.stepFailure(sent: sent) == expected, "Unexpected mapping for \(error.code)")
    }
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

  @MainActor private static func checkSessionOrdering() async throws {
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
}
