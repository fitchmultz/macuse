import Darwin
import Foundation
import os

enum Shortcut {
  private static let postExitDrainGraceMs = 250
  private static let active = OSAllocatedUnfairLock(initialState: [UUID: ActiveRun]())

  private struct ActiveRun: Sendable {
    let child: Process, exited: DispatchGroup, directory: URL?

    func signal(_ signal: Int32) {
      guard child.isRunning else { return }
      let pid = child.processIdentifier
      if kill(pid, signal) != 0 && errno != ESRCH {
        let code = errno
        Logger().error("Cannot signal shortcut process \(pid) with \(signal): errno \(code)")
      }
    }
  }

  static func terminateAndExit() -> Never {
    // Exclude launches through exit. Termination handlers only leave their groups.
    active.withLock { runs in
      for run in runs.values { run.signal(SIGKILL) }
      let deadline = DispatchTime.now() + .seconds(2)
      for run in runs.values {
        if run.exited.wait(timeout: deadline) == .timedOut {
          Logger().error("Timed out reaping shortcut process \(run.child.processIdentifier)")
        }
        if let directory = run.directory { StagedArtifact.clean(directory) }
      }
      exit(0)
    }
  }

  private static func setNonBlocking(_ handle: FileHandle) throws {
    let fd = handle.fileDescriptor
    let flags = fcntl(fd, F_GETFL)
    guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
  }

  // Keep draining both pipes even after the preview fills so a verbose shortcut cannot block.
  private final class PipeCapture: Sendable {
    typealias Output = (text: String, truncated: Bool)

    private struct State: Sendable {
      var buffer = [UInt8](repeating: 0, count: 64 * 1024)
      var data = Data()
      var truncated = false
      var eof = false
      var finished = false
      var continuation: CheckedContinuation<Output, Never>?
    }

    private let state = OSAllocatedUnfairLock(initialState: State())
    private let source: DispatchSourceRead
    private let handle: FileHandle
    private let limit = 256 * 1024

    init(_ handle: FileHandle) {
      self.handle = handle
      let queue = DispatchQueue(label: "com.fitchmultz.macuse.shortcut.pipe", qos: .utility)
      source = DispatchSource.makeReadSource(fileDescriptor: handle.fileDescriptor, queue: queue)
      source.setEventHandler { [self] in drain() }
      source.setCancelHandler { [self] in finish() }
    }

    private func drain() {
      state.withLock { state in
        var count: Int
        repeat {
          count = Darwin.read(handle.fileDescriptor, &state.buffer, state.buffer.count)
        } while count < 0 && errno == EINTR
        if count > 0 {
          let remaining = limit - state.data.count
          if count > remaining { state.truncated = true }
          state.data.append(contentsOf: state.buffer[..<min(count, remaining)])
          return
        }
        if count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) { return }
        state.eof = count == 0
        source.cancel()
      }
    }

    private func finish() {
      let result = state.withLock { state -> (CheckedContinuation<Output, Never>, Data, Bool)? in
        guard !state.finished, let continuation = state.continuation else { return nil }
        state.finished = true
        state.continuation = nil
        return (continuation, state.data, state.truncated || !state.eof)
      }
      guard let (continuation, data, truncated) = result else { return }
      close(handle)
      continuation.resume(returning: (String(decoding: data, as: UTF8.self), truncated))
    }

    func read() async -> Output {
      await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          state.withLock { $0.continuation = continuation }
          source.activate()
        }
      } onCancel: {
        // A descendant can inherit a writer and keep the pipe open after shortcuts exits.
        cancel()
      }
    }

    func cancel() { source.cancel() }
  }

  private static func close(_ handle: FileHandle) {
    do {
      try handle.close()
    } catch {
      Logger().error("Failed to close a shortcut pipe: \(error)")
    }
  }

  @MainActor static func run(_ p: Object) async throws -> Object {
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
    let stage: StagedArtifact?
    if p["outputPath"] != nil {
      let artifact = try StagedArtifact(
        p.string("outputPath"), cwd: cwd, overwrite: p.flag("overwrite", true))
      options += ["--output-path", artifact.file.path]
      stage = consume artifact
    } else {
      stage = nil
    }
    child.arguments =
      name.hasPrefix("-")
      ? ["run"] + options + ["--", name] : ["run", name] + options
    return try await execute(child, stage: stage)
  }

  @MainActor static func execute(_ child: Process, stage: consuming StagedArtifact?) async throws
    -> [String: any Sendable]
  {
    child.standardInput = FileHandle.nullDevice
    let stdout = Pipe()
    let stderr = Pipe()
    child.standardOutput = stdout
    child.standardError = stderr
    let id = UUID()
    let directory: URL?
    switch stage {
    case .some(let artifact): directory = artifact.directory
    case .none: directory = nil
    }
    let exited = DispatchGroup()
    try active.withLock { runs in
      defer {
        close(stdout.fileHandleForWriting)
        close(stderr.fileHandleForWriting)
        // Process retains both pipes even when launch fails before capture takes over.
        if runs[id] == nil {
          close(stdout.fileHandleForReading)
          close(stderr.fileHandleForReading)
        }
      }
      try Task.checkCancellation()
      try setNonBlocking(stdout.fileHandleForReading)
      try setNonBlocking(stderr.fileHandleForReading)
      // Process.waitUntilExit() pumps RunLoop.current and can hang after isRunning becomes false.
      child.terminationHandler = { _ in exited.leave() }
      exited.enter()
      do {
        try child.run()
      } catch {
        child.terminationHandler = nil
        exited.leave()
        throw error
      }
      runs[id] = ActiveRun(child: child, exited: exited, directory: directory)
    }
    defer { active.withLock { $0[id] = nil } }
    return try await collect(
      child, id: id, exited: exited, stdout: stdout, stderr: stderr, stage: stage)
  }

  private static func collect(
    _ child: Process, id: UUID, exited: DispatchGroup, stdout: Pipe, stderr: Pipe,
    stage: consuming StagedArtifact?
  ) async throws -> [String: any Sendable] {
    let outCapture = PipeCapture(stdout.fileHandleForReading)
    let errCapture = PipeCapture(stderr.fileHandleForReading)
    var result: [String: any Sendable] = await withTaskCancellationHandler {
      async let output = outCapture.read()
      async let errors = errCapture.read()
      await withCheckedContinuation { continuation in
        exited.notify(queue: .global()) { continuation.resume() }
      }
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
      var step: [String: any Sendable] = [
        "dispatched": true, "verified": false, "exitStatus": child.terminationStatus,
        "stdout": out.text, "stderr": err.text,
      ]
      if out.truncated { step["stdoutTruncated"] = true }
      if err.truncated { step["stderrTruncated"] = true }
      return step
    } onCancel: {
      active.withLock { $0[id]?.signal(SIGTERM) }
      DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(200)) {
        active.withLock { $0[id]?.signal(SIGKILL) }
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
