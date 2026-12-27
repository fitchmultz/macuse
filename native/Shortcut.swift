import Darwin
import Foundation
import os

enum Shortcut {
  private static let lifecycle = DispatchQueue(label: "com.fitchmultz.macuse.shortcut")
  private static let postExitDrainGraceMs = 250
  private static var active: (Process, StagedArtifact?, ExitWaiter)?
  private static var shuttingDown = false

  // Process.waitUntilExit() pumps RunLoop.current and can hang after isRunning becomes false.
  private final class ExitWaiter: @unchecked Sendable {
    private let state = OSAllocatedUnfairLock<
      (exited: Bool, continuation: CheckedContinuation<Void, Never>?)
    >(initialState: (false, nil))
    private let semaphore = DispatchSemaphore(value: 0)

    func markExited() {
      let (first, continuation) = state.withLock {
        state -> (Bool, CheckedContinuation<Void, Never>?) in
        guard !state.exited else { return (false, nil) }
        state.exited = true
        let pending = state.continuation
        state.continuation = nil
        return (true, pending)
      }
      guard first else { return }
      continuation?.resume()
      semaphore.signal()
    }

    func wait() async {
      await withCheckedContinuation { continuation in
        let alreadyExited = state.withLock { state -> Bool in
          if state.exited { return true }
          state.continuation = continuation
          return false
        }
        if alreadyExited { continuation.resume() }
      }
    }

    func waitSync() {
      semaphore.wait()
      semaphore.signal()
    }
  }

  static func terminateAndExit() -> Never {
    let current = lifecycle.sync { () -> (Process, StagedArtifact?, ExitWaiter)? in
      shuttingDown = true
      guard let taken = active else { return nil }
      active = nil
      if taken.0.isRunning { kill(taken.0.processIdentifier, SIGKILL) }
      return taken
    }
    if let (_, stage, exitWaiter) = current {
      exitWaiter.waitSync()
      lifecycle.sync { stage?.clean() }
    }
    exit(0)
  }

  private static func setNonBlocking(_ handle: FileHandle) throws {
    let fd = handle.fileDescriptor
    let flags = fcntl(fd, F_GETFL)
    guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
  }

  // Keep draining both pipes even after the preview fills so a verbose shortcut cannot block.
  private final class PipeCapture: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.fitchmultz.macuse.shortcut.pipe", qos: .utility)
    private let source: DispatchSourceRead
    private let handle: FileHandle
    private let limit = 256 * 1024
    private var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    private var data = Data()
    private var truncated = false
    private var eof = false

    init(_ handle: FileHandle) {
      self.handle = handle
      source = DispatchSource.makeReadSource(fileDescriptor: handle.fileDescriptor, queue: queue)
    }

    func read() async -> (text: String, truncated: Bool) {
      await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          source.setEventHandler { [self] in
            let fd = handle.fileDescriptor
            var count: Int
            repeat {
              count = Darwin.read(fd, &buffer, buffer.count)
            } while count < 0 && errno == EINTR
            if count > 0 {
              let remaining = limit - data.count
              if count > remaining { truncated = true }
              if remaining > 0 { data.append(contentsOf: buffer[..<min(count, remaining)]) }
              return
            }
            if count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) { return }
            if count == 0 { eof = true }
            source.cancel()
          }
          source.setCancelHandler { [self] in
            try? handle.close()
            continuation.resume(returning: (String(decoding: data, as: UTF8.self), truncated || !eof))
          }
          source.activate()
        }
      } onCancel: {
        // A descendant can inherit a writer and keep the pipe open after shortcuts exits.
        cancel()
      }
    }

    func cancel() { source.cancel() }
  }

  static func run(_ p: Object) async throws -> Object {
    let name = try p.string("shortcut")
    guard !name.isEmpty, !name.utf8.contains(0) else {
      throw RPCError(.invalidArgument, "Expected a shortcut name or identifier.")
    }
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/shortcuts")
    let cwd = p["cwd"] as? String
    var options: [String] = []
    if p["inputPaths"] != nil {
      guard let paths = p["inputPaths"] as? [String] else {
        throw RPCError(.invalidArgument, "Expected an array of shortcut input paths.")
      }
      if !paths.isEmpty {
        options += try ["--input-path"] + paths.map { try existingPath($0, cwd: cwd).path }
      }
    }
    if p["outputType"] != nil {
      let type = try p.string("outputType")
      guard !type.isEmpty, !type.utf8.contains(0) else {
        throw RPCError(.invalidArgument, "Expected a shortcut output type.")
      }
      options += ["--output-type", type]
    }
    let stage = try p["outputPath"].map { _ in
      try StagedArtifact(p.string("outputPath"), cwd: cwd, overwrite: p.flag("overwrite", true))
    }
    if let stage { options += ["--output-path", stage.file.path] }
    child.arguments =
      name.hasPrefix("-")
      ? ["run"] + options + ["--", name] : ["run", name] + options
    return try await execute(child, stage: stage)
  }

  static func execute(_ child: Process, stage: StagedArtifact?) async throws -> Object {
    child.standardInput = FileHandle.nullDevice
    let stdout = Pipe(), stderr = Pipe()
    child.standardOutput = stdout
    child.standardError = stderr
    defer {
      lifecycle.sync {
        stage?.clean()
        if active?.0 === child { active = nil }
      }
    }
    let exitWaiter = ExitWaiter()
    try lifecycle.sync {
      defer {
        try? stdout.fileHandleForWriting.close()
        try? stderr.fileHandleForWriting.close()
      }
      guard !shuttingDown else {
        throw RPCError(.actionFailed, "Helper is shutting down.")
      }
      try Task.checkCancellation()
      try setNonBlocking(stdout.fileHandleForReading)
      try setNonBlocking(stderr.fileHandleForReading)
      child.terminationHandler = { _ in exitWaiter.markExited() }
      try child.run()
      active = (child, stage, exitWaiter)
    }
    let outCapture = PipeCapture(stdout.fileHandleForReading)
    let errCapture = PipeCapture(stderr.fileHandleForReading)
    var result: Object = await withTaskCancellationHandler {
      async let output = outCapture.read()
      async let errors = errCapture.read()
      await exitWaiter.wait()
      // Stop waiting for EOF if a background descendant inherited stdout or stderr.
      let drainTimer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
      drainTimer.schedule(deadline: .now() + .milliseconds(postExitDrainGraceMs))
      drainTimer.setEventHandler {
        outCapture.cancel()
        errCapture.cancel()
      }
      drainTimer.resume()
      let out = await output
      let err = await errors
      drainTimer.cancel()
      var step: Object = [
        "dispatched": true, "verified": false, "exitStatus": child.terminationStatus,
        "stdout": out.text, "stderr": err.text,
      ]
      if out.truncated { step["stdoutTruncated"] = true }
      if err.truncated { step["stderrTruncated"] = true }
      return step
    } onCancel: {
      lifecycle.async {
        guard active?.0 === child, child.isRunning else { return }
        child.terminate()
        lifecycle.asyncAfter(deadline: .now() + .milliseconds(200)) {
          if active?.0 === child, child.isRunning { kill(child.processIdentifier, SIGKILL) }
        }
      }
    }
    if Task.isCancelled {
      throw RPCError(.unknownOutcome, "Shortcut cancelled after dispatch.", result)
    }
    let status = child.terminationStatus
    guard status == 0 else {
      throw RPCError(.actionFailed, "Shortcut exited with status \(status).", result)
    }
    do { result["artifact"] = try stage?.publish() } catch {
      throw RPCError(
        .actionFailed, "Shortcut ran but output publication failed.", result)
    }
    return result
  }
}
