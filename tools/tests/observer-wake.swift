import Foundation

@main struct ObserverWakeTests {
  @TaskLocal private static var request: String?

  private static func checkActions() throws {
    let reads = ["read_rows", "read_text", "read_value", "find_text"].map { ["type": $0] }
    for step in reads {
      precondition(RPCRequest("act", ["action": step]).isRead)
      let flat = RPCRequest("act", ["action": step["type"]!, "type": "click", "ref": "e1"])
      let parsed = try flat.actions.get()
      precondition(flat.isRead && parsed.count == 1 && parsed[0].0 == step["type"])
      precondition(parsed[0].1["type"] as? String == parsed[0].0 && parsed[0].1["ref"] as? String == "e1")
    }
    precondition(RPCRequest("act", ["actions": reads]).isRead)
    let many = Array(repeating: reads[0], count: 201)
    precondition(RPCRequest("act", ["actions": many]).isRead)
    let delayed = RPCRequest("act", ["actions": (many as [Object]) + [["type": "sleep", "ms": 60_001]]])
    let parsedDelay = try delayed.actions.get()
    precondition(!delayed.isRead && parsedDelay.last?.1["ms"] as? Int == 60_001)
    for kind in ["wait", "click", "select_text", "set_checked", "unknown"] {
      let params: Object = ["actions": reads + [["type": kind]], "readOnly": true]
      let mixed = RPCRequest("act", params)
      let steps = try mixed.actions.get()
      precondition(!mixed.isRead && steps.last?.0 == kind)
    }
    let invalidBatches: [Object] = [
      [:], ["actions": []], ["actions": [[:]]], ["actions": [NSNull()]],
      ["actions": [NSNull()], "action": ["type": "press"]],
      ["actions": NSNull(), "action": "read_text"],
      ["actions": reads, "action": NSNull()], ["actions": reads, "action": reads[0]],
      ["action": ["type": "sleep", "ms": -1]],
      ["action": ["type": "sleep"]],
    ]
    for invalid in invalidBatches {
      let rpc = RPCRequest("act", invalid)
      precondition(!rpc.isRead)
      do {
        _ = try rpc.actions.get()
        preconditionFailure("Invalid action batch accepted")
      } catch let error as RPCError { precondition(error.code == .invalidArgument) }
    }
    let flat = RPCRequest("act", ["action": "open_url", "windowId": 7])
    let parsed = try flat.actions.get()
    precondition(flat.params["windowId"] as? Int == 7 && parsed[0].1["windowId"] == nil)
    precondition(!RPCRequest("reset_snapshots", ["action": reads[0]]).isRead)
  }

  private static func checkStepFailures() {
    let partial = RPCError(.targetChanged, "Text changed.", ["replacedCount": 1, "matchCount": 2])
    precondition(partial.stepFailure(sent: true) == ("failed", true))
    let invalid = RPCError(.invalidArgument, "Range is not a whole character.")
    precondition(invalid.stepFailure(sent: false) == ("refused", false))
    precondition(invalid.stepFailure(sent: true) == ("failed", true))
    let reported = RPCError(.permissionDenied, "Script failed.", ["dispatched": true])
    precondition(reported.stepFailure(sent: false) == ("failed", true))
    let unknown = RPCError(.unknownOutcome, "Timed out.")
    precondition(unknown.stepFailure(sent: true) == ("unknown", true))
  }

  @MainActor private static func checkParallelReads() async {
    let barrier = RPCQueue.Barrier()
    let queue = RPCQueue(barrier: barrier)
    let batch = RPCRequest("act", ["actions": [["type": "read_rows"], ["type": "find_text"]]])
    let gates = [DispatchSemaphore(value: 0), DispatchSemaphore(value: 0)]
    var finished = [String]()
    for i in gates.indices {
      let id = "read-\(i)"
      // Neither reader can leave until both have entered their blocking AX work.
      await withCheckedContinuation { started in
        queue.enqueue(id: id, request: i == 0 ? batch : RPCRequest("observe")) {
          do {
            try await $request.withValue(id) {
              try await AXWorker.run {
                precondition(request == id)
                let cancelled = AXWorker.cancellationCheck
                started.resume()
                precondition(gates[i].wait(timeout: .now() + 5) == .success)
                precondition(Task.isCancelled == (i == 0))
                // concurrentPerform may run entirely on its caller. Force the fan-out
                // off the Swift task so a task-only cancellation check cannot pass.
                let checked = DispatchSemaphore(value: 0)
                DispatchQueue.global().async {
                  DispatchQueue.concurrentPerform(iterations: 2) { _ in
                    precondition(cancelled() == (i == 0), "Lost cancellation in AX fan-out")
                  }
                  checked.signal()
                }
                precondition(checked.wait(timeout: .now() + 5) == .success)
                try Task.checkCancellation()
              }
            }
            precondition(i == 1)
            finished.append(id)
          } catch is CancellationError {
            precondition(i == 0)
            let skipped: Bool? = await AXWorker.run { preconditionFailure("Cancelled job ran") }
            precondition(skipped == nil)
            finished.append("cancelled")
            gates[1].signal()
          } catch { preconditionFailure("Unexpected AX worker error: \(error)") }
        }
      }
    }
    // The main actor runs this task only after the writer has registered and suspended.
    Task { @MainActor in
      queue.cancel("read-0")
      gates[0].signal()
    }
    await barrier.withExclusiveWrite {
      precondition(finished == ["cancelled", "read-1"], "Writer overtook a shared read")
    }
  }

  @MainActor private static func checkQueuedReadOrder() async {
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
    precondition(order == ["first", "read", "clear"], "Reset overtook a queued read")
  }

  @MainActor private static func checkFocusQueue() async {
    let queue = RPCQueue(), wake = AXWake()
    defer { wake.invalidate() }
    var cancelled = false
    await withCheckedContinuation { started in
      queue.enqueue(id: "focus", request: RPCRequest("focus_next")) {
        started.resume()
        do {
          try await wake.wait(after: wake.revision, until: .now + .seconds(3))
          preconditionFailure("Focus monitoring blocked a mutation")
        } catch is CancellationError { cancelled = true }
        catch { preconditionFailure("Unexpected focus failure") }
      }
    }
    await withCheckedContinuation { done in
      queue.enqueue(id: "write", request: RPCRequest("act", ["action": "press"])) {
        precondition(!cancelled)
        done.resume()
      }
    }
    for task in queue.cancelAll() { await task.value }
    precondition(cancelled, "Disconnected focus read was left running")
  }

  @MainActor static func main() async throws {
    try checkActions()
    checkStepFailures()
    await checkParallelReads()
    await checkQueuedReadOrder()
    await checkFocusQueue()
    let clock = ContinuousClock()
    let barrier = RPCQueue.Barrier()
    let queue = RPCQueue(barrier: barrier)
    let other = RPCQueue(barrier: barrier)
    let blocked = AXWake()
    defer { blocked.invalidate() }
    var order = [String]()
    await withCheckedContinuation { started in
      queue.enqueue(id: "1", request: RPCRequest("wait")) {
        order.append("wait")
        started.resume()
        do {
          try await blocked.wait(after: blocked.revision, until: clock.now + .seconds(3))
          preconditionFailure("An inspection could not interrupt a suspended wait")
        } catch is CancellationError {
          order.append("cancelled")
        } catch { preconditionFailure("Unexpected wait error") }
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
        queue.cancel("1")
        precondition(!Task.isCancelled)
      }
      let mixed = RPCRequest("act", ["actions": [["type": "read_value"], ["type": "press"]]])
      queue.enqueue(id: "2", request: mixed) {
        precondition(order == ["wait", "read", "other", "cancelled"])
        await Task.yield()
        order.append("act")
      }
      queue.enqueue(id: "3", request: RPCRequest("act", ["action": "read_text"])) {
        order.append("read_text")
        done.resume()
      }
    }
    precondition(order == ["wait", "read", "other", "cancelled", "act", "read_text"])

    let wake = AXWake()
    defer { wake.invalidate() }

    let before = wake.revision
    wake.signal(axChange: false)
    precondition(wake.revision != before && wake.lastAXChange == nil)
    let fallback = clock.now + .seconds(2)
    try await wake.wait(after: before, until: fallback)
    precondition(clock.now < fallback, "Lost the pre-suspension signal")

    let seen = wake.revision
    for _ in 0..<100 { wake.signal() }
    let floor = clock.now + .milliseconds(30)
    try await wake.wait(after: seen, notBefore: floor, until: fallback)
    precondition(clock.now >= floor && clock.now < fallback)
    let poll = clock.now + .milliseconds(30)
    try await wake.wait(after: wake.revision, until: poll)
    precondition(clock.now >= poll, "A stale burst triggered another check")

    let isolated = AXWake()
    defer { isolated.invalidate() }
    let unsupported = try await isolated.settle(milliseconds: 25)
    precondition(unsupported["reason"] as? String == "timer_only")
    precondition((unsupported["elapsedMs"] as? Int64 ?? 0) >= 25)

    let longSettle = Task { @MainActor in
      _ = try await isolated.settle(milliseconds: 9_007_199_254_740_991)
    }
    try await clock.sleep(for: .milliseconds(10))
    longSettle.cancel()
    do {
      try await longSettle.value
      preconditionFailure("A long settle must stay pending until cancelled")
    } catch is CancellationError {}

    // Leave room for the main actor to deliver the signal on a busy CI runner.
    let quietMs = 500
    let change = Task { @MainActor in
      try await clock.sleep(for: .milliseconds(30))
      wake.signal()
    }
    let extended = try await wake.settle(milliseconds: quietMs)
    try await change.value
    precondition(extended["reason"] as? String == "quiet")
    guard let delivered = wake.lastAXChange else { preconditionFailure("Missing AX change") }
    precondition(clock.now >= delivered + .milliseconds(quietMs))
    precondition((extended["elapsedMs"] as? Int64 ?? 0) > quietMs)

    let noise = Task { @MainActor in
      while !Task.isCancelled {
        try await clock.sleep(for: .milliseconds(5))
        wake.signal()
      }
    }
    defer { noise.cancel() }
    let capped = try await wake.settle(milliseconds: 80)
    noise.cancel()
    precondition(capped["reason"] as? String == "deadline")
    let elapsed = capped["elapsedMs"] as? Int64 ?? 0
    precondition(elapsed >= 160 && elapsed < 1000)

    for cancel in [true, false] {
      let pending = AXWake()
      let waiting = Task { @MainActor in
        try await pending.wait(after: pending.revision, until: clock.now + .seconds(10))
      }
      await Task.yield()
      if cancel { waiting.cancel() } else { pending.invalidate() }
      do {
        try await waiting.value
        preconditionFailure("Wait was not cancelled")
      } catch is CancellationError {}
      pending.invalidate()
      pending.invalidate()
      pending.signal()
      precondition(pending.revision == 0)
    }
    print("Passed AX wake, coalescing, fallback, quiet window, deadline, cancellation and teardown")
  }
}
