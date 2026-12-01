import Foundation

enum Shortcut {
  // EOF and SIGTERM must still interrupt the helper when the main thread is busy.
  private static let lifecycle = DispatchQueue(label: "com.fitchmultz.macuse.shortcut")
  private static var active: (Process, StagedArtifact?)?

  static func disconnect() -> Never {
    lifecycle.sync {
      if let (child, stage) = active {
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
        child.waitUntilExit()
        stage?.clean()
      }
      exit(0)
    }
  }

  @MainActor static func run(_ p: Object) async throws -> Object {
    let name = try p.string("shortcut")
    guard !name.isEmpty, !name.utf8.contains(0) else {
      throw RPCError(.invalidArgument, "Expected a shortcut name or identifier.")
    }
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/shortcuts")
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    var options: [String] = []
    if p["inputPaths"] != nil {
      guard let paths = p["inputPaths"] as? [String] else {
        throw RPCError(.invalidArgument, "Expected an array of shortcut input paths.")
      }
      if !paths.isEmpty {
        options += try ["--input-path"] + paths.map { try existingPath($0).path }
      }
    }
    if p["outputType"] != nil {
      let type = try p.string("outputType")
      guard !type.isEmpty, !type.utf8.contains(0) else {
        throw RPCError(.invalidArgument, "Expected a shortcut output type.")
      }
      options += ["--output-type", type]
    }
    let stage = try p["outputPath"].map { _ in try StagedArtifact(p.string("outputPath")) }
    defer {
      lifecycle.sync {
        stage?.clean()
        active = nil
      }
    }
    if let stage { options += ["--output-path", stage.file.path] }
    child.arguments =
      name.hasPrefix("-")
      ? ["run"] + options + ["--", name] : ["run", name] + options
    let status: Int32 = try await withCheckedThrowingContinuation { continuation in
      child.terminationHandler = { continuation.resume(returning: $0.terminationStatus) }
      do {
        try lifecycle.sync {
          try child.run()
          active = (child, stage)
        }
      } catch { continuation.resume(throwing: error) }
    }
    guard status == 0 else {
      throw RPCError(.actionFailed, "Shortcut exited with status \(status).", ["dispatched": true])
    }
    var result: Object = ["dispatched": true, "verified": false, "exitStatus": status]
    do { result["artifact"] = try stage?.publish() } catch {
      throw RPCError(
        .actionFailed, "Shortcut ran but output publication failed.", ["dispatched": true])
    }
    return result
  }
}
