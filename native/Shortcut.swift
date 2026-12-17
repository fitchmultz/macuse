import Foundation

enum Shortcut {
  private static let lifecycle = DispatchQueue(label: "com.fitchmultz.macuse.shortcut")
  private static var active: (Process, StagedArtifact?)?

  static func terminateAndExit() -> Never {
    lifecycle.sync {
      if let (child, stage) = active {
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
        child.waitUntilExit()
        stage?.clean()
      }
      exit(0)
    }
  }

  // Keep draining both pipes even after the preview fills so a verbose shortcut cannot block.
  private static func capture(_ handle: FileHandle) async -> (text: String, truncated: Bool) {
    let queue = DispatchQueue(label: "com.fitchmultz.macuse.shortcut.pipe", qos: .utility)
    let source = DispatchSource.makeReadSource(fileDescriptor: handle.fileDescriptor, queue: queue)
    let limit = 256 * 1024
    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        var data = Data()
        var truncated = false
        source.setEventHandler {
          guard let chunk = try? handle.read(upToCount: 64 * 1024), !chunk.isEmpty else {
            source.cancel()
            return
          }
          let remaining = limit - data.count
          if chunk.count > remaining { truncated = true }
          if remaining > 0 { data.append(chunk.prefix(remaining)) }
        }
        source.setCancelHandler {
          try? handle.close()
          continuation.resume(returning: (String(decoding: data, as: UTF8.self), truncated))
        }
        source.activate()
      }
    } onCancel: {
      // A descendant can inherit a writer and keep the pipe open after shortcuts exits.
      source.cancel()
    }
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
        active = nil
      }
    }
    try lifecycle.sync {
      defer {
        try? stdout.fileHandleForWriting.close()
        try? stderr.fileHandleForWriting.close()
      }
      try Task.checkCancellation()
      try child.run()
      active = (child, stage)
    }
    var result: Object = await withTaskCancellationHandler {
      async let output = capture(stdout.fileHandleForReading)
      async let errors = capture(stderr.fileHandleForReading)
      await withCheckedContinuation { continuation in
        DispatchQueue.global(qos: .utility).async {
          child.waitUntilExit()
          continuation.resume()
        }
      }
      let out = await output
      let err = await errors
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
