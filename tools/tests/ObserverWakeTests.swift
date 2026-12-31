import ApplicationServices
import Darwin
import Foundation
import os

typealias AXObserver = OfflineObserver
typealias Notice = (OfflineObserver, AXUIElement, CFString, UnsafeMutableRawPointer?) -> Void

private final class ObserverFixture: Sendable {
  @TaskLocal static var current: ObserverFixture?
  let observers = OSAllocatedUnfairLock(uncheckedState: [pid_t: OfflineObserver]())
  let failedCreations = TestCounter()
  let failCreate: pid_t?
  let failRegistration: pid_t?
  let unsupportedFirstAdd: Bool

  init(
    failCreate: pid_t? = nil, failRegistration: pid_t? = nil,
    unsupportedFirstAdd: Bool = false
  ) {
    self.failCreate = failCreate
    self.failRegistration = failRegistration
    self.unsupportedFirstAdd = unsupportedFirstAdd
  }

  func observer(for pid: pid_t) throws -> OfflineObserver {
    try requireValue(observers.withLockUnchecked { $0[pid] })
  }
}

final class OfflineObserver {
  let callback: Notice
  let source: CFRunLoopSource
  let pid: pid_t
  var calls = 0
  var removed: [String] = []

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
  guard let fixture = ObserverFixture.current else {
    fatalError("Offline AXObserver created outside its fixture")
  }
  if fixture.failCreate == pid {
    fixture.failedCreations.increment()
    return .failure
  }
  guard let stub = OfflineObserver(pid: pid, callback) else { return .failure }
  fixture.observers.withLockUnchecked { $0[pid] = stub }
  out = stub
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
  if ObserverFixture.current?.failRegistration == observer.pid { return .cannotComplete }
  if observer.calls == 1 && ObserverFixture.current?.unsupportedFirstAdd == true {
    return .notificationUnsupported
  }
  return notification as String == "other" ? .notificationAlreadyRegistered : .success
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
  @MainActor static func main() async throws {
    try await checkRPC()
    try await checkWake()
    try await checkDuplicateWait()
    try await checkAXObserverTeardown()
    try checkObserverFailureModes()
    print("Passed native observer wake and RPC")
  }

  @MainActor private static func checkAXObserverTeardown() async throws {
    let pid = getpid()
    let subject = AXUIElementCreateApplication(pid)
    let first = AXWatch.on(pid, subject, ["one"])
    let both = AXWatch.on(pid, subject, ["one", "other"])

    let fixture = ObserverFixture(unsupportedFirstAdd: true)
    try await ObserverFixture.$current.withValue(fixture) {
      let wake = AXWake()
      defer { wake.invalidate() }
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
      let observer = try fixture.observer(for: pid)
      try check(
        observer.calls == 3, "Expected 3 AXObserverAddNotification calls, got \(observer.calls)")

      observer.callback(observer, subject, "one" as CFString, nil)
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
      try check(
        observer.removed == ["other", "one"], "invalidate() did not remove installed watch")
      try check(!wake.hasInstalledWatches, "Watches remained installed after invalidate()")
      try check(
        !CFRunLoopSourceIsValid(observer.source),
        "Invalidated observer run loop source stayed valid")
      wake.invalidate()
      try check(
        observer.removed == ["other", "one"], "Repeated invalidate() removed watches twice")
      observer.callback(observer, subject, "one" as CFString, nil)
      try check(wake.revision == 1, "Late callback mutated revision after invalidate()")
      try check(notifications == ["one"], "Late callback fired onNotification after invalidate()")
      try check(!wake.setWatches(first), "Invalidated AXWake accepted watches")
      wake.signal()
      try check(wake.revision == 1, "Invalidated AXWake mutated revision on signal")
    }

    let deinitFixture = ObserverFixture()
    try ObserverFixture.$current.withValue(deinitFixture) {
      weak var dead: AXWake?
      do {
        let automatic = AXWake()
        dead = automatic
        try check(automatic.setWatches(first), "Could not install deinit fixture watch")
      }
      let stale = try deinitFixture.observer(for: pid)
      try check(dead == nil, "AXWake leaked via observer context")
      try check(stale.removed == ["one"], "isolated deinit did not remove installed watch")
      try check(!CFRunLoopSourceIsValid(stale.source), "isolated deinit left run loop source valid")
      stale.callback(stale, subject, "one" as CFString, nil)
    }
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
    try await expectRPCError(.invalidArgument, "duplicate wait") {
      try await wake.wait(after: 0, until: .now)
    }
    wake.signal()
    try await requireValue(firstTask).value
  }

  @MainActor private static func checkWake() async throws {
    let clock = ContinuousClock()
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
    defer { longSettle.cancel() }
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
    defer { change.cancel() }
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
    _ = await noise.result
    try check(
      try requireField(capped, "reason", as: String.self, "capped") == "deadline",
      "Expected deadline settle")
    let elapsed = try requireField(capped, "elapsedMs", as: Int64.self, "capped")
    try check(elapsed >= 400 && elapsed < 2500, "Unexpected capped elapsedMs: \(elapsed)")

    for cancel in [true, false] {
      let pending = AXWake()
      defer { pending.invalidate() }
      var waiting: Task<Void, Error>?
      await withCheckedContinuation { (started: CheckedContinuation<Void, Never>) in
        waiting = Task { @MainActor in
          started.resume()
          try await pending.wait(after: pending.revision, until: clock.now + .seconds(10))
        }
      }
      let task = try requireValue(waiting)
      if cancel { task.cancel() } else { pending.invalidate() }
      do {
        try await task.value
        throw TestFailure("Wait was not cancelled")
      } catch is CancellationError {}
    }
  }

  @MainActor private static func checkObserverFailureModes() throws {
    let goodPid = getpid()
    let good = AXWatch.on(goodPid, AXUIElementCreateApplication(goodPid), ["ok"])
    for failCreate in [false, true] {
      let badPid: pid_t = 999_991
      let fixture = ObserverFixture(
        failCreate: failCreate ? badPid : nil, failRegistration: failCreate ? nil : badPid)
      try ObserverFixture.$current.withValue(fixture) {
        let wake = AXWake()
        defer { wake.invalidate() }
        let bad = AXWatch.on(badPid, AXUIElementCreateApplication(badPid), ["miss-1", "miss-2"])
        try check(wake.setWatches(bad + good), "Unavailable PID blocked a healthy PID")
        try check(wake.hasInstalledWatches, "Healthy PID watch did not stay installed")
        let attempts =
          failCreate ? fixture.failedCreations.value : try fixture.observer(for: badPid).calls
        try check(attempts == 1, "Retried an unavailable PID in one pass")
      }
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
    let fixture = ObserverFixture()
    try ObserverFixture.$current.withValue(fixture) {
      let el = AXUIElementCreateApplication(deadPid)
      let wake = AXWake()
      defer { wake.invalidate() }
      try check(wake.setWatches(AXWatch.on(deadPid, el, ["dead-note"])), "Missing dead PID watch")
      let observer = try fixture.observer(for: deadPid)
      wake.invalidate()
      try check(observer.removed.isEmpty, "Dead PID teardown tried to send AX IPC")
      try check(!CFRunLoopSourceIsValid(observer.source), "Dead PID run loop source leaked")
      try check(!wake.hasInstalledWatches, "Dead PID teardown left a watch installed")
    }
  }
}
