import Foundation

@main struct ObserverWakeTests {
  @MainActor static func main() async throws {
    let clock = ContinuousClock()
    let barrier = RPCQueue.Barrier()
    let queue = RPCQueue(barrier: barrier)
    let other = RPCQueue(barrier: barrier)
    let blocked = AXWake()
    defer { blocked.invalidate() }
    var order = [String]()
    await withCheckedContinuation { started in
      queue.enqueue(id: "1", method: "wait") {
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
    // A second wait must run concurrently, even with the same ID on another connection.
    // Same-session mutations wait for local waits before entering the shared barrier,
    // while same-session reads follow that mutation.
    await withCheckedContinuation { done in
      other.enqueue(id: "1", method: "wait") {
        order.append("other")
        queue.cancel("1")
        precondition(!Task.isCancelled)
      }
      queue.enqueue(id: "2", method: "act") {
        precondition(order == ["wait", "other", "cancelled"])
        await Task.yield()
        order.append("act")
      }
      queue.enqueue(id: "3", method: "ping") {
        order.append("ping")
        done.resume()
      }
    }
    precondition(order == ["wait", "other", "cancelled", "act", "ping"])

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
