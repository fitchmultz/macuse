import AppKit
import Darwin
import os

enum DaemonError: LocalizedError {
  case missingArguments
  case invalidSocketPath(String)
  case notASocket(String)
  case socketInUse(String)
  case lockFailed(String, Int32)
  case systemCall(String, Int32)

  var errorDescription: String? {
    switch self {
    case .missingArguments:
      return "Expected --daemon-socket <path>, --socket <path>, or --stdio."
    case .invalidSocketPath(let path):
      return "Invalid Unix socket path: \(path)."
    case .notASocket(let path):
      return "Existing path is not a Unix socket: \(path)."
    case .socketInUse(let path):
      return "Unix socket is already in use: \(path)."
    case .lockFailed(let op, let code):
      return "\(op) failed: \(String(cString: strerror(code))) (\(code))."
    case .systemCall(let op, let code):
      return "\(op) failed: \(String(cString: strerror(code))) (\(code))."
    }
  }
}

private func helperBuildTag() -> String {
  let bundle = Bundle.main
  if let tag = ProcessInfo.processInfo.environment["MACUSE_BUILD_TAG"]
    ?? bundle.object(forInfoDictionaryKey: "MacuseBuildTag") as? String
  {
    return tag
  }
  let attribute = "com.fitchmultz.macuse.build-hash"
  let length = getxattr(bundle.bundlePath, attribute, nil, 0, 0, XATTR_NOFOLLOW)
  if length > 0 {
    var bytes = [UInt8](repeating: 0, count: length)
    if getxattr(bundle.bundlePath, attribute, &bytes, length, 0, XATTR_NOFOLLOW) == length {
      return String(decoding: bytes, as: UTF8.self)
    }
  }
  return bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "development"
}

private let maxInFlightBytes = maxRPCFrameBytes
private let drainYieldInterval = 16

private enum SessionEndpoint: ~Copyable {
  case socket(OwnedFD)
  case stdio(input: OwnedFD, output: OwnedFD)
}

@MainActor final class RPCSession {
  private enum Lifecycle {
    case open
    case closing
    case closed
  }

  private enum CloseMode {
    case drainEOF
    case oversizedFrame
    case forceClose
  }

  let id = UUID()
  let store = SnapshotStore()
  var focus: FocusTrace?
  let info: Object
  let recording = WorkflowRecorder.Session()
  var barrier: RPCQueue.Barrier { requests.barrier }

  private let requests: RPCQueue
  private let isDaemonSession: Bool
  private let isSocket: Bool
  private let savedStdioFlags: [(fd: Int32, flags: Int32)]
  private let inputLease: FDLease
  private let outputLease: FDLease?
  private let reader: FrameReader
  private var writer: SessionWriter?
  private var teardownTask: Task<Void, Never>?
  private var lifecycle: Lifecycle = .open
  private var forceRequested = false
  private var shutdownRequested = false
  private var isDaemonShutdown = false
  private var started = false
  private var activeRequestIDs = Set<String>()
  private var inFlightBytes = 0
  private let onShutdownRequested: () -> Void
  private let onClosed: (UUID) -> Void

  fileprivate init(
    endpoint: consuming SessionEndpoint,
    info: Object,
    barrier: RPCQueue.Barrier? = nil,
    isDaemonSession: Bool,
    savedStdioFlags: [(fd: Int32, flags: Int32)] = [],
    onShutdownRequested: @escaping () -> Void,
    onClosed: @escaping (UUID) -> Void
  ) {
    self.info = info
    self.isDaemonSession = isDaemonSession
    self.savedStdioFlags = savedStdioFlags
    self.onShutdownRequested = onShutdownRequested
    self.onClosed = onClosed
    requests = RPCQueue(barrier: barrier ?? RPCQueue.Barrier())
    switch consume endpoint {
    case .socket(let fd):
      isSocket = true
      let raw = fd.raw
      inputLease = FDLease(fd)
      outputLease = nil
      reader = FrameReader(fd: raw)
    case .stdio(let input, let output):
      isSocket = false
      let rawInput = input.raw
      inputLease = FDLease(input)
      outputLease = FDLease(output)
      reader = FrameReader(fd: rawInput)
    }
    let outputLeaseToUse = outputLease ?? inputLease
    let outputFD = outputLeaseToUse.raw ?? -1
    let reader = self.reader
    writer = SessionWriter(
      outputLeaseToUse,
      nonBlocking: isSocket || isNonBlocking(outputFD),
      onFailure: { [weak self] in
        Task { @MainActor [weak self] in
          self?.handleWriterFailure()
        }
      },
      onBackpressureChanged: { [weak self] writer in
        if reader.syncOutboundBackpressure(writer) { self?.scheduleDrain() }
      })
  }

  func start() {
    guard !started, lifecycle == .open else { return }
    started = true
    if isSocket {
      writer?.send(info.merging(["hello": true]) { a, _ in a })
    }
    reader.start { [weak self] in self?.scheduleDrain() }
  }

  private nonisolated func scheduleDrain() {
    Task { @MainActor [weak self] in
      await self?.drainReaderEvents()
    }
  }

  private func drainReaderEvents() async {
    var processed = 0
    while lifecycle == .open, !Task.isCancelled, let event = reader.popEvent() {
      switch event {
      case .frame(let line):
        receive(line)
        processed += 1
        if processed >= drainYieldInterval {
          processed = 0
          await Task.yield()
        }
      case .oversized:
        startClose(mode: .oversizedFrame)
        return
      case .eof:
        startClose(mode: isDaemonSession ? .forceClose : .drainEOF)
        return
      }
    }
  }

  private func handleWriterFailure() {
    startClose(mode: .forceClose)
  }

  private func escalateToForceClose() {
    forceRequested = true
    _ = requests.cancelAll()
    reader.cancel(discardPending: true)
    if !shutdownRequested, let writer {
      Task { _ = await writer.close(drain: false) }
    }
  }

  private func startClose(mode: CloseMode) {
    guard lifecycle != .closed else { return }
    if teardownTask != nil {
      if mode == .forceClose {
        escalateToForceClose()
      }
      return
    }
    lifecycle = .closing
    if mode == .forceClose {
      forceRequested = true
    }
    teardownTask = Task { @MainActor [self] in
      let initialTasks: [Task<Void, Never>]
      var writerAlreadyClosed = false
      var writerDrainedCleanly = true
      let readerCancelledCleanly: Bool
      switch mode {
      case .oversizedFrame:
        initialTasks = requests.cancelAll()
        let error = RPCError(
          .invalidArgument,
          "RPC frame exceeds maximum size of \(maxRPCFrameBytes) bytes.")
        writer?.send(["id": "", "ok": false, "error": error.json])
        readerCancelledCleanly = await reader.cancelAndWait(discardPending: true)
        // Flip the writer to draining right after queueing the rejection so a
        // stalled peer cannot wait indefinitely across 100 ms polls, and so
        // cancelled in-flight requests cannot append extra replies.
        if let writer {
          writerDrainedCleanly = await writer.close(drain: true)
        }
        writer = nil
        writerAlreadyClosed = true
      case .drainEOF:
        initialTasks = []
        readerCancelledCleanly = await reader.cancelAndWait(discardPending: false)
      case .forceClose:
        initialTasks = requests.cancelAll()
        readerCancelledCleanly = await reader.cancelAndWait(discardPending: true)
      }
      for task in initialTasks { await task.value }
      await requests.drain()
      await focus?.invalidate()
      focus = nil
      _ = store.clear()
      let drainWriter = ((mode != .forceClose) && !forceRequested) || shutdownRequested
      if !writerAlreadyClosed, let writer {
        writerDrainedCleanly = await writer.close(drain: drainWriter)
      }
      writer = nil
      let inputSafeToClose = readerCancelledCleanly && (!isSocket || writerDrainedCleanly)
      if isSocket, inputSafeToClose, let fd = inputLease.raw {
        _ = Darwin.shutdown(fd, drainWriter ? SHUT_WR : SHUT_RDWR)
      }
      for saved in savedStdioFlags
      where (inputSafeToClose || saved.fd != inputLease.raw)
        && (writerDrainedCleanly || saved.fd != outputLease?.raw)
      {
        _ = Darwin.fcntl(saved.fd, F_SETFL, saved.flags)
      }
      if inputSafeToClose {
        inputLease.close()
      }
      if writerDrainedCleanly {
        outputLease?.close()
      }
      lifecycle = .closed
      if isDaemonSession && !isDaemonShutdown {
        WorkflowRecorder.shared.disconnect(recording)
      }
      onClosed(id)
    }
  }

  func beginShutdown(daemonShutdown: Bool) {
    if daemonShutdown {
      isDaemonShutdown = true
    }
    guard lifecycle != .closed else { return }
    if lifecycle == .open {
      lifecycle = .closing
    }
    _ = requests.cancelAll()
    reader.cancel(discardPending: true)
    if !shutdownRequested, let writer {
      Task { _ = await writer.close(drain: false) }
    }
  }

  func markDaemonShutdown() {
    beginShutdown(daemonShutdown: true)
  }

  func shutdownAndWait(daemonShutdown: Bool = false) async {
    if daemonShutdown {
      markDaemonShutdown()
    }
    guard lifecycle != .closed else { return }
    startClose(mode: .forceClose)
    await teardownTask?.value
  }

  private func receive(_ line: Data) {
    guard lifecycle == .open, let writer else { return }
    var id = ""
    do {
      guard let request = (try? JSONSerialization.jsonObject(with: line)) as? Object else {
        throw RPCError(.invalidArgument, "Expected RPC object.")
      }
      if let cancel = request["cancel"] as? String {
        requests.cancel(cancel)
        return
      }
      id = try request.string("id")
      let method = try request.string("method")
      guard let params = request["params"] as? Object else {
        throw RPCError(.invalidArgument, "Expected params object.")
      }
      if method == "shutdown" {
        if activeRequestIDs.contains(id) {
          let error = RPCError(.invalidArgument, "Duplicate in-flight request id \(id).")
          writer.send(["id": id, "ok": false, "error": error.json])
          return
        }
        guard !shutdownRequested else { return }
        shutdownRequested = true
        _ = requests.cancelAll()
        writer.send(["id": id, "ok": true, "result": ["shutdown": true]])
        // Start the bounded 5s drain clock immediately while triggering
        // coordinated shutdown so sibling sessions cancel without waiting.
        Task { _ = await writer.close(drain: true) }
        onShutdownRequested()
        return
      }
      guard !shutdownRequested else { return }
      let accountedBytes = max(line.count, max(Int(getpagesize()), 1))
      if inFlightBytes > 0,
        inFlightBytes >= maxInFlightBytes || accountedBytes > maxInFlightBytes - inFlightBytes
      {
        throw RPCError(
          .actionFailed,
          "Session in-flight RPC byte budget exceeded; cancel or await pending requests before retrying."
        )
      }
      let rpc = RPCRequest(method, params)
      let accepted = requests.enqueue(id: id, request: rpc) { [self, id, accountedBytes] in
        defer {
          activeRequestIDs.remove(id)
          inFlightBytes = max(0, inFlightBytes - accountedBytes)
        }
        do {
          try Task.checkCancellation()
          let result = try await PermissionPrompt.$request.withValue(
            PermissionPrompt.override(params)
          ) {
            try await dispatch(rpc, self)
          }
          writer.send(["id": id, "ok": true, "result": result])
        } catch {
          writer.send(["id": id, "ok": false, "error": errorFor(error).json])
        }
      }
      if accepted {
        activeRequestIDs.insert(id)
        inFlightBytes += accountedBytes
      } else {
        let error = RPCError(.invalidArgument, "Duplicate in-flight request id \(id).")
        writer.send(["id": id, "ok": false, "error": error.json])
      }
    } catch {
      writer.send(["id": id, "ok": false, "error": errorFor(error).json])
    }
  }
}

@MainActor final class Daemon {
  let barrier = RPCQueue.Barrier()
  private let info: JSONPayload
  private let shutdown: ShutdownController
  private let idleMs =
    Int(ProcessInfo.processInfo.environment["MACUSE_DAEMON_IDLE_MS"] ?? "") ?? 300_000
  private var listener: UnixListener?
  private var sessions = [UUID: RPCSession]()
  private var idle: DispatchWorkItem?
  private var stopping = false
  private var stopTask: Task<Void, Never>?

  fileprivate init(path: String, info: Object, shutdown: ShutdownController) throws {
    self.info = JSONPayload(info)
    self.shutdown = shutdown
    let bound = try bindUnixSocket(path)
    listener = UnixListener(bound: bound, path: path) { [weak self] fd in
      self?.accept(fd)
    }
  }

  func start() {
    guard !stopping else { return }
    listener?.start()
    scheduleIdleExit()
  }

  private func accept(_ fd: consuming OwnedFD) {
    guard !stopping else { return }
    idle?.cancel()
    idle = nil
    let session = RPCSession(
      endpoint: .socket(fd),
      info: info.object,
      barrier: barrier,
      isDaemonSession: true,
      onShutdownRequested: { [weak self] in
        self?.shutdown.trigger()
      },
      onClosed: { [weak self] id in
        self?.sessionClosed(id: id)
      })
    sessions[session.id] = session
    session.start()
  }

  private func sessionClosed(id: UUID) {
    sessions[id] = nil
    guard !stopping, sessions.isEmpty else { return }
    scheduleIdleExit()
  }

  private func scheduleIdleExit() {
    idle?.cancel()
    idle = nil
    guard !stopping, idleMs > 0, !WorkflowRecorder.shared.isRecording else { return }
    let work = DispatchWorkItem { [weak self] in
      MainActor.assumeIsolated {
        guard let self, !self.stopping,
          self.sessions.isEmpty,
          !WorkflowRecorder.shared.isRecording
        else { return }
        self.shutdown.trigger()
      }
    }
    idle = work
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(idleMs), execute: work)
  }

  func beginShutdown() {
    stopping = true
    idle?.cancel()
    idle = nil
    listener?.cancelAndUnlinkNow()
    for session in sessions.values {
      session.markDaemonShutdown()
    }
  }

  func stop() async {
    if let stopTask {
      await stopTask.value
      return
    }
    beginShutdown()
    let task = Task { @MainActor [self] in
      let activeListener = listener
      let activeSessions = Array(sessions.values)
      let shutdownTasks = activeSessions.map { session in
        Task { @MainActor in
          await session.shutdownAndWait(daemonShutdown: true)
        }
      }
      if let activeListener {
        await activeListener.cancelAndUnlink()
        listener = nil
      }
      for shutdownTask in shutdownTasks {
        await shutdownTask.value
      }
      sessions.removeAll()
    }
    stopTask = task
    await task.value
  }
}

@MainActor private final class ShutdownController {
  private var started = false
  private var signals: [DispatchSourceSignal] = []
  private weak var daemon: Daemon?
  private weak var standaloneSession: RPCSession?

  init() {
    Darwin.signal(SIGPIPE, SIG_IGN)
  }

  func installSignals() {
    guard signals.isEmpty else { return }
    Darwin.signal(SIGINT, SIG_IGN)
    Darwin.signal(SIGTERM, SIG_IGN)
    for sig in [SIGINT, SIGTERM] {
      let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
      source.setEventHandler { [weak self] in
        MainActor.assumeIsolated {
          self?.trigger()
        }
      }
      source.resume()
      signals.append(source)
    }
  }

  func attach(daemon: Daemon) { self.daemon = daemon }
  func attach(standaloneSession: RPCSession) { self.standaloneSession = standaloneSession }

  func trigger() {
    guard !started else { return }
    started = true
    cancelSignals()
    daemon?.beginShutdown()
    standaloneSession?.beginShutdown(daemonShutdown: false)
    Task { @MainActor [self] in
      if let daemon {
        await daemon.stop()
      } else if let standaloneSession {
        await standaloneSession.shutdownAndWait()
      }
      PendingPasteRestore.shared.restoreOnDisconnect()
      WorkflowRecorder.shared.disconnect()
      RetainedWindows.shared.invalidate()
      Shortcut.terminateAndExit()
    }
  }

  func cancelSignals() {
    for source in signals {
      source.cancel()
    }
    signals.removeAll()
  }
}

@main enum MacuseHelper {
  @MainActor static func main() {
    let shutdown = ShutdownController()
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    _ = NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: nil
    ) { _ in Screenshot.invalidateCache() }
    let args = CommandLine.arguments
    let daemonMode = args.contains("--daemon-socket")
    let info: Object = [
      "pid": getpid(), "buildTag": helperBuildTag(), "daemon": daemonMode,
      "transport": args.contains("--stdio") ? "stdio" : "socket",
      "appPath": Bundle.main.bundlePath,
    ]
    do {
      let daemon: Daemon?
      let standaloneSession: RPCSession?
      if let i = args.firstIndex(of: "--daemon-socket"), args.indices.contains(i + 1) {
        daemon = try Daemon(path: args[i + 1], info: info, shutdown: shutdown)
        standaloneSession = nil
      } else if let i = args.firstIndex(of: "--socket"), args.indices.contains(i + 1) {
        daemon = nil
        let socket = try connectUnixSocket(args[i + 1])
        standaloneSession = RPCSession(
          endpoint: .socket(socket),
          info: info,
          isDaemonSession: false,
          onShutdownRequested: { shutdown.trigger() },
          onClosed: { _ in shutdown.trigger() })
      } else if args.contains("--stdio") {
        daemon = nil
        guard let input = OwnedFD(taking: STDIN_FILENO),
          let output = OwnedFD(taking: STDOUT_FILENO)
        else { throw DaemonError.systemCall("stdio", EBADF) }
        var savedFlags = [(fd: Int32, flags: Int32)]()
        if let flags = setNonBlockingIfPipeOrSocket(input.raw) {
          savedFlags.append((input.raw, flags))
        }
        if let flags = setNonBlockingIfPipeOrSocket(output.raw) {
          savedFlags.append((output.raw, flags))
        }
        standaloneSession = RPCSession(
          endpoint: .stdio(input: input, output: output),
          info: info,
          isDaemonSession: false,
          savedStdioFlags: savedFlags,
          onShutdownRequested: { shutdown.trigger() },
          onClosed: { _ in shutdown.trigger() })
      } else {
        throw DaemonError.missingArguments
      }
      if let daemon {
        shutdown.attach(daemon: daemon)
        shutdown.installSignals()
        daemon.start()
      }
      if let standaloneSession {
        shutdown.attach(standaloneSession: standaloneSession)
        shutdown.installSignals()
        standaloneSession.start()
      }
      withExtendedLifetime((shutdown, daemon, standaloneSession)) {
        app.run()
      }
    } catch {
      shutdown.cancelSignals()
      FileHandle.standardError.write(Data("macuse-helper: \(error.localizedDescription)\n".utf8))
      exit(1)
    }
  }
}
