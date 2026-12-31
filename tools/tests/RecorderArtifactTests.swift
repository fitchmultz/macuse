import Darwin
import Foundation
import os

private final class RecordingFileFault: Sendable {
  @TaskLocal static var current: RecordingFileFault?

  enum Effect: Sendable {
    case none
    case failOpen(String)
    case failWrite
  }

  let effect: Effect
  let rootPrefix: String
  let opened = OSAllocatedUnfairLock(initialState: [Int32]())

  init(_ base: URL, effect: Effect) {
    self.effect = effect
    rootPrefix = base.appendingPathComponent("macuse-recordings").path + "/"
  }

  func checkClosed(_ expectedCount: Int) throws {
    let fds = opened.withLock { $0 }
    try check(
      fds.count == expectedCount, "Expected \(expectedCount) recording descriptors, got \(fds)")
    for fd in fds {
      try check(Darwin.fcntl(fd, F_GETFD) == -1 && errno == EBADF, "Recording leaked FD \(fd)")
    }
  }
}

func open(_ path: UnsafePointer<CChar>, _ oflag: Int32, _ mode: mode_t) -> Int32 {
  let pathString = String(cString: path)
  guard let fault = RecordingFileFault.current, pathString.hasPrefix(fault.rootPrefix) else {
    return Darwin.open(path, oflag, mode)
  }
  var flags = oflag
  switch fault.effect {
  case .failOpen(let suffix) where pathString.hasSuffix(suffix):
    errno = ENOSPC
    return -1
  case .failWrite where pathString.hasSuffix("/session.json"):
    flags = (oflag & ~O_ACCMODE) | O_RDONLY
  default: break
  }
  let fd = Darwin.open(path, flags, mode)
  if fd >= 0 { fault.opened.withLock { $0.append(fd) } }
  return fd
}

extension RecorderTests {
  static func checkArtifactLifecycle(in root: URL) throws {
    try checkInsecureRoot(in: root)
    try checkInitCleanup(in: root)
    try checkTeardown(in: root)
    try checkConcurrentFinish(in: root)
    try checkStreamingFlush(in: root)
  }

  private static func checkInsecureRoot(in root: URL) throws {
    let base = root.appendingPathComponent("insecure")
    let insecure = base.appendingPathComponent("macuse-recordings")
    try FileManager.default.createDirectory(at: insecure, withIntermediateDirectories: true)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: insecure.path)
    try expectRPCError(.actionFailed, "non-private recording root") {
      _ = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: base)
    }
    try check(
      try FileManager.default.contentsOfDirectory(atPath: insecure.path).isEmpty,
      "Rejected recording left files in non-private directory")
  }

  private static func checkInitCleanup(in root: URL) throws {
    let cases: [(String, RecordingFileFault.Effect, Int)] = [
      ("first-open", .failOpen("/events.jsonl"), 0),
      ("last-open", .failOpen("/session.json"), 2),
      ("initial-write", .failWrite, 3),
    ]
    for (label, effect, expectedCount) in cases {
      let base = root.appendingPathComponent(label)
      try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
      let fault = RecordingFileFault(base, effect: effect)
      do {
        _ = try RecordingFileFault.$current.withValue(fault) {
          try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: base)
        }
        throw TestFailure("Recorder accepted fixture failure: \(label)")
      } catch let failure as TestFailure {
        throw failure
      } catch {
        if case .failOpen = effect {
          try check((error as? POSIXError)?.code == .ENOSPC, "Expected ENOSPC, got \(error)")
        }
      }
      try fault.checkClosed(expectedCount)
      let recordings = base.appendingPathComponent("macuse-recordings")
      try check(
        try FileManager.default.contentsOfDirectory(atPath: recordings.path).isEmpty,
        "Partial initialization left recording files: \(label)")
    }
  }

  private static func checkTeardown(in root: URL) throws {
    let app = RecorderApp(pid: 99, name: "Teardown", bundleId: "com.macuse.teardown")
    for discard in [true, false] {
      let fault = RecordingFileFault(root, effect: .none)
      let recording = try RecordingFileFault.$current.withValue(fault) {
        try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
      }
      let time = recording.startedUptime
      try recording.append(["kind": "key", "key": "before"], app: app, at: time)
      if discard {
        try recording.discard(after: RPCError(.actionFailed, "Fixture attach failure"))
      } else {
        _ = try recording.finish(at: Date(), uptime: time + 1, reason: "requested")
      }
      try fault.checkClosed(3)
      if discard {
        try recording.append(["kind": "key", "key": "late"], app: app, at: time + 2)
        try check(
          !FileManager.default.fileExists(atPath: recording.directory.path),
          "A discarded recording left its directory or accepted a late event")
      }
    }
  }

  private static func checkConcurrentFinish(in root: URL) throws {
    let app = RecorderApp(pid: 99, name: "Concurrent", bundleId: "com.macuse.concurrent")
    let concurrent = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let failure = OSAllocatedUnfairLock<String?>(initialState: nil)
    let finishedResult = OSAllocatedUnfairLock<JSONPayload?>(initialState: nil)
    let firstWrite = DispatchSemaphore(value: 0)
    let group = DispatchGroup()
    let workers = 2
    let perWorker = 40
    for worker in 0..<workers {
      group.enter()
      DispatchQueue.global().async {
        defer { group.leave() }
        for index in 0..<perWorker {
          do {
            try concurrent.append(
              ["kind": "key", "key": "a", "worker": worker, "index": index],
              app: app, at: concurrent.startedUptime + Double(index) * 0.001)
            if worker == 0 && index == 0 { firstWrite.signal() }
          } catch {
            failure.withLock { if $0 == nil { $0 = "Concurrent append failed: \(error)" } }
            firstWrite.signal()
            return
          }
        }
      }
    }
    group.enter()
    DispatchQueue.global().async {
      defer { group.leave() }
      if firstWrite.wait(timeout: .now() + 5) != .success {
        failure.withLock { if $0 == nil { $0 = "Timed out waiting for first concurrent append" } }
        return
      }
      if failure.withLock({ $0 != nil }) { return }
      do {
        let done = try concurrent.finish(
          at: Date(), uptime: concurrent.startedUptime + 1, reason: "concurrent_test")
        let payload = JSONPayload(done)
        finishedResult.withLock { $0 = payload }
      } catch {
        failure.withLock { if $0 == nil { $0 = "Concurrent finish failed: \(error)" } }
      }
    }
    try check(group.wait(timeout: .now() + 10) == .success, "Concurrent append/finish deadlocked")
    if let message = failure.withLock({ $0 }) { throw TestFailure(message) }
    guard let result = finishedResult.withLock({ $0 })?.object else {
      throw TestFailure("Missing concurrent finish result")
    }
    try concurrent.append(
      ["kind": "key", "key": "late"], app: app, at: concurrent.startedUptime + 2)
    let events = try readEvents(result)
    try check(!events.contains { $0["key"] as? String == "late" }, "Late append was recorded")
    try check((1...(workers * perWorker)).contains(events.count), "Wrong concurrent event count")
    let metadata = try object(result, path: "sessionPath")
    try check(metadata["eventCount"] as? Int == events.count, "Concurrent event count mismatch")
  }

  private static func checkStreamingFlush(in root: URL) throws {
    let app = RecorderApp(pid: 77, name: "Flush", bundleId: "com.macuse.flush")
    let artifacts = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let t0 = artifacts.startedUptime
    let receipt = artifacts.summary(active: true)
    let payload = String(repeating: "x", count: 70_000)
    try artifacts.append(["kind": "key", "key": "begin"], app: app, at: t0)
    try artifacts.append(["kind": "type", "text": payload], app: app, at: t0 + 0.01)
    let events = try readEvents(receipt)
    try check(events.last?["text"] as? String == payload, "Large buffer was not streamed")
    let finished = try artifacts.finish(at: Date(), uptime: t0 + 0.5, reason: "requested")
    try check(
      try readEvents(finished).count == 2 && finished["eventCount"] as? Int == 2,
      "Finish duplicated or lost streamed events")
  }
}
