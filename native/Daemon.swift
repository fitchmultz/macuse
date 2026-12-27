import AppKit
import Darwin
import os

private enum DaemonError: LocalizedError {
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
  { return tag }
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

// Matches MAX_RPC_FRAME_BYTES in lib/native-client.mjs (above Node's constants.MAX_STRING_LENGTH
// for Apple Events browser_page payloads in lib/browser-pages.mjs) while bounding untrusted input.
private let maxRPCFrameBytes = 512 * 1024 * 1024

/// Moves a non-copyable `OwnedFD` across concurrency boundaries with single-close ownership.
private final class FDLease: Sendable {
  private let slot: OSAllocatedUnfairLock<Int32?>

  init(_ fd: consuming OwnedFD) {
    slot = OSAllocatedUnfairLock(initialState: fd.take())
  }

  var raw: Int32? {
    slot.withLock { $0 }
  }

  func take() -> OwnedFD? {
    let raw = slot.withLock { current -> Int32? in
      guard let value = current else { return nil }
      current = nil
      return value
    }
    return raw.flatMap { OwnedFD(taking: $0) }
  }

  func close() {
    _ = take()
  }

  deinit {
    close()
  }
}

private func setCloseOnExec(_ fd: Int32) throws {
  let flags = Darwin.fcntl(fd, F_GETFD)
  guard flags >= 0, Darwin.fcntl(fd, F_SETFD, flags | FD_CLOEXEC) == 0 else {
    throw DaemonError.systemCall("fcntl(F_SETFD, FD_CLOEXEC)", errno)
  }
}

private func setNonBlocking(_ fd: Int32) throws {
  let flags = Darwin.fcntl(fd, F_GETFL)
  guard flags >= 0, Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else {
    throw DaemonError.systemCall("fcntl(F_SETFL, O_NONBLOCK)", errno)
  }
}

/// Sets `O_NONBLOCK` only for pipes/sockets that did not already have it and
/// returns the original `F_GETFL` flags so callers can restore them before exit.
private func setNonBlockingIfPipeOrSocket(_ fd: Int32) -> Int32? {
  var entry = stat()
  guard Darwin.fstat(fd, &entry) == 0 else { return nil }
  let kind = entry.st_mode & S_IFMT
  guard kind == S_IFIFO || kind == S_IFSOCK else { return nil }
  let flags = Darwin.fcntl(fd, F_GETFL)
  guard flags >= 0, (flags & O_NONBLOCK) == 0 else { return nil }
  guard Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { return nil }
  return flags
}

private func isNonBlocking(_ fd: Int32) -> Bool {
  let flags = Darwin.fcntl(fd, F_GETFL)
  return flags >= 0 && (flags & O_NONBLOCK) != 0
}

/// Unified bounded writer for both non-blocking sockets/pipes and blocking
/// inherited TTY descriptors. Tracks queued bytes for every session
/// and drives reader pause/resume hysteresis without tearing down healthy peers.
private final class SessionWriter: Sendable {
  private enum Phase: Equatable {
    case open
    case draining(until: ContinuousClock.Instant)
    case stopped
  }

  private struct State: Sendable {
    var phase: Phase = .open
    var queuedBytes = 0
    var backpressured = false
  }

  private let state = OSAllocatedUnfairLock(initialState: State())
  private let queue = DispatchQueue(
    label: "macuse.rpc.write", qos: .userInitiated, autoreleaseFrequency: .workItem)
  private let fdLease: FDLease
  private let nonBlocking: Bool
  private let onFailure: @Sendable () -> Void
  private let onBackpressureChanged: @Sendable (SessionWriter) -> Void

  init(
    _ fdLease: FDLease,
    nonBlocking: Bool,
    onFailure: @escaping @Sendable () -> Void,
    onBackpressureChanged: @escaping @Sendable (SessionWriter) -> Void
  ) {
    self.fdLease = fdLease
    self.nonBlocking = nonBlocking
    self.onFailure = onFailure
    self.onBackpressureChanged = onBackpressureChanged
  }

  var isBackpressured: Bool {
    state.withLock { $0.backpressured }
  }

  func send(_ response: Object) {
    guard let payload = JSONValue(response) else { return fail() }
    let object = payload.foundation
    guard JSONSerialization.isValidJSONObject(object),
      var data = try? JSONSerialization.data(
        withJSONObject: object, options: [.withoutEscapingSlashes])
    else { return fail() }
    data.append(10)
    let payloadData = data
    let byteCount = payloadData.count
    let (accepted, notifyChanged) = state.withLock { current -> (Bool, Bool) in
      guard current.phase == .open else { return (false, false) }
      current.queuedBytes =
        byteCount <= Int.max - current.queuedBytes ? current.queuedBytes + byteCount : Int.max
      if !current.backpressured && current.queuedBytes >= maxOutboundQueuedBytes {
        current.backpressured = true
        return (true, true)
      }
      return (true, false)
    }
    guard accepted else { return }
    if notifyChanged { onBackpressureChanged(self) }
    queue.async { [self] in
      defer {
        let notifyResume = state.withLock { current -> Bool in
          current.queuedBytes = max(0, current.queuedBytes - byteCount)
          if current.backpressured && current.queuedBytes < maxOutboundResumeBytes {
            current.backpressured = false
            return true
          }
          return false
        }
        if notifyResume { onBackpressureChanged(self) }
      }
      guard !isExpired() else { return }
      if !payloadData.withUnsafeBytes(write) { fail() }
    }
  }

  private func pollTimeoutMs() -> Int32? {
    state.withLock { current in
      switch current.phase {
      case .open:
        return 100
      case .draining(let end):
        let remaining = ContinuousClock.now.duration(to: end)
        guard remaining > .zero else { return nil }
        let components = remaining.components
        let ms = max(
          1,
          Int(components.seconds) * 1000
            + Int(components.attoseconds / 1_000_000_000_000_000))
        return Int32(min(ms, 100))
      case .stopped:
        return nil
      }
    }
  }

  private func isExpired() -> Bool {
    pollTimeoutMs() == nil
  }

  private func write(_ raw: UnsafeRawBufferPointer) -> Bool {
    guard let fd = fdLease.raw, let base = raw.baseAddress else { return raw.isEmpty }
    var offset = 0
    while offset < raw.count {
      guard let timeoutMs = pollTimeoutMs() else { return false }
      if !nonBlocking {
        var event = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        let ready = Darwin.poll(&event, 1, timeoutMs)
        if ready < 0 && errno == EINTR { continue }
        if ready == 0 { continue }
        guard ready > 0,
          event.revents & Int16(POLLERR | POLLHUP | POLLNVAL) == 0,
          event.revents & Int16(POLLOUT) != 0
        else { return false }
        let chunk = min(raw.count - offset, 512)
        let n = Darwin.write(fd, base.advanced(by: offset), chunk)
        if n > 0 { offset += n; continue }
        if n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) { continue }
        return false
      }
      let n = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
      if n > 0 { offset += n; continue }
      if n < 0 && errno == EINTR { continue }
      guard n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) else { return false }
      var event = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
      let ready = Darwin.poll(&event, 1, timeoutMs)
      if ready < 0 && errno == EINTR { continue }
      if ready == 0 { continue }
      guard ready > 0,
        event.revents & Int16(POLLERR | POLLHUP | POLLNVAL) == 0,
        event.revents & Int16(POLLOUT) != 0
      else { return false }
    }
    return true
  }

  private func fail() {
    let notify = state.withLock { current in
      guard current.phase != .stopped else { return false }
      current.phase = .stopped
      return true
    }
    if notify { onFailure() }
  }

  func close(drain: Bool) async -> Bool {
    state.withLock { current in
      if !drain { current.phase = .stopped }
      else if current.phase == .open { current.phase = .draining(until: .now + .seconds(5)) }
    }
    return await withCheckedContinuation { continuation in
      let completed = OSAllocatedUnfairLock(initialState: false)
      let timeout = Task {
        try? await Task.sleep(for: .seconds(5))
        guard !Task.isCancelled else { return }
        let shouldResume = completed.withLock { flag in
          if flag { return false }
          flag = true
          return true
        }
        if shouldResume {
          state.withLock { $0.phase = .stopped }
          continuation.resume(returning: false)
        }
      }
      queue.async { [self] in
        state.withLock { $0.phase = .stopped }
        timeout.cancel()
        let shouldResume = completed.withLock { flag in
          if flag { return false }
          flag = true
          return true
        }
        if shouldResume {
          continuation.resume(returning: true)
        }
      }
    }
  }
}

private func setNoSigPipe(_ fd: Int32) throws {
  var enabled: Int32 = 1
  guard Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0 else {
    throw DaemonError.systemCall("setsockopt(SO_NOSIGPIPE)", errno)
  }
}

private func openUnixStreamSocket() throws -> OwnedFD {
  guard let fd = OwnedFD(taking: Darwin.socket(AF_UNIX, SOCK_STREAM, 0)) else {
    throw DaemonError.systemCall("socket(AF_UNIX)", errno)
  }
  try setCloseOnExec(fd.raw)
  try setNoSigPipe(fd.raw)
  return fd
}

private func acceptUnixClient(_ listenerFD: Int32) -> OwnedFD? {
  while true {
    let raw = Darwin.accept(listenerFD, nil, nil)
    if raw >= 0 {
      guard let fd = OwnedFD(taking: raw) else { return nil }
      guard (try? setCloseOnExec(fd.raw)) != nil,
        (try? setNoSigPipe(fd.raw)) != nil,
        (try? setNonBlocking(fd.raw)) != nil
      else { continue }
      return fd
    }
    if errno == EINTR || errno == ECONNABORTED { continue }
    return nil
  }
}

private struct BoundSocket: ~Copyable, Sendable {
  let fd: OwnedFD
  let dev: dev_t
  let ino: ino_t
}

private func withUnixAddress<T>(
  _ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) throws -> T
) throws -> T {
  guard !path.isEmpty, !path.utf8.contains(0) else {
    throw DaemonError.invalidSocketPath(path)
  }
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(path.utf8) + [UInt8(0)]
  guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
    throw DaemonError.invalidSocketPath(path)
  }
  withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
  let length = socklen_t(MemoryLayout<sockaddr_un>.size)
  address.sun_len = UInt8(length)
  return try withUnsafePointer(to: &address) { pointer in
    try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      try body($0, length)
    }
  }
}

private func withParentDirectoryLock<T>(_ path: String, _ body: () throws -> T) throws -> T {
  let parent = URL(fileURLWithPath: path).deletingLastPathComponent()
  guard let directory = OwnedFD(taking: Darwin.open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)) else {
    throw DaemonError.lockFailed("open(\(parent.path))", errno)
  }
  var result: Int32
  repeat {
    result = flock(directory.raw, LOCK_EX)
  } while result < 0 && errno == EINTR
  guard result == 0 else {
    throw DaemonError.lockFailed("flock(\(parent.path))", errno)
  }
  return try body()
}

private func tryAcquireDirectoryLock(_ fd: Int32, timeoutMs: Int) -> Bool {
  let deadline = ContinuousClock.now + .milliseconds(timeoutMs)
  while true {
    if flock(fd, LOCK_EX | LOCK_NB) == 0 {
      return true
    }
    let err = errno
    if err == EINTR { continue }
    if err != EWOULDBLOCK { return false }
    guard ContinuousClock.now < deadline else { return false }
    Thread.sleep(forTimeInterval: 0.01)
  }
}

private func unlinkSocketIfMatching(_ path: String, dev: dev_t, ino: ino_t) {
  let parent = URL(fileURLWithPath: path).deletingLastPathComponent()
  guard let directory = OwnedFD(taking: Darwin.open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC))
  else { return }
  guard tryAcquireDirectoryLock(directory.raw, timeoutMs: 500) else { return }
  var entry = stat()
  guard Darwin.lstat(path, &entry) == 0,
    entry.st_mode & S_IFMT == S_IFSOCK,
    entry.st_dev == dev,
    entry.st_ino == ino
  else { return }
  _ = Darwin.unlink(path)
}

private func connectBlocking(
  _ fd: Int32, _ addr: UnsafePointer<sockaddr>, _ length: socklen_t, _ path: String
) throws {
  var retriedAfterEINTR = false
  while true {
    let rc = Darwin.connect(fd, addr, length)
    if rc == 0 { return }
    let err = errno
    if err == EINTR {
      retriedAfterEINTR = true
      continue
    }
    if err == EISCONN && retriedAfterEINTR { return }
    if err == EALREADY || err == EINPROGRESS {
      let deadline = ContinuousClock.now + .milliseconds(5_000)
      while true {
        let remaining = ContinuousClock.now.duration(to: deadline)
        guard remaining > .zero else {
          throw DaemonError.systemCall("connect(\(path))", ETIMEDOUT)
        }
        let components = remaining.components
        let ms = max(
          1,
          Int(components.seconds) * 1000
            + Int(components.attoseconds / 1_000_000_000_000_000))
        var event = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        let ready = Darwin.poll(&event, 1, Int32(min(ms, Int(Int32.max))))
        if ready < 0 && errno == EINTR { continue }
        if ready == 0 {
          throw DaemonError.systemCall("connect(\(path))", ETIMEDOUT)
        }
        guard ready > 0 else {
          throw DaemonError.systemCall("poll(\(path))", errno)
        }
        var soError: Int32 = 0
        var soLen = socklen_t(MemoryLayout<Int32>.size)
        guard Darwin.getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &soLen) == 0 else {
          throw DaemonError.systemCall("getsockopt(SO_ERROR)", errno)
        }
        if soError == 0 { return }
        throw DaemonError.systemCall("connect(\(path))", soError)
      }
    }
    throw DaemonError.systemCall("connect(\(path))", err)
  }
}

private func connectUnixSocket(_ path: String) throws -> OwnedFD {
  let fd = try openUnixStreamSocket()
  try setNonBlocking(fd.raw)
  try withUnixAddress(path) { addr, length in
    try connectBlocking(fd.raw, addr, length, path)
  }
  return fd
}

private func probeExistingSocket(
  _ path: String, _ addr: UnsafePointer<sockaddr>, _ length: socklen_t
) throws {
  let probe = try openUnixStreamSocket()
  try setNonBlocking(probe.raw)
  while true {
    let rc = Darwin.connect(probe.raw, addr, length)
    if rc == 0 {
      throw DaemonError.socketInUse(path)
    }
    let err = errno
    if err == EINTR { continue }
    if err == ECONNREFUSED { return }
    if err == EINPROGRESS || err == EALREADY {
      let deadline = ContinuousClock.now + .milliseconds(250)
      while true {
        let remaining = ContinuousClock.now.duration(to: deadline)
        guard remaining > .zero else {
          throw DaemonError.socketInUse(path)
        }
        let components = remaining.components
        let ms = max(
          1,
          Int(components.seconds) * 1000
            + Int(components.attoseconds / 1_000_000_000_000_000))
        var event = pollfd(fd: probe.raw, events: Int16(POLLOUT), revents: 0)
        let ready = Darwin.poll(&event, 1, Int32(min(ms, Int(Int32.max))))
        if ready < 0 && errno == EINTR { continue }
        if ready == 0 {
          throw DaemonError.socketInUse(path)
        }
        guard ready > 0 else {
          throw DaemonError.systemCall("poll(\(path))", errno)
        }
        var soError: Int32 = 0
        var soLen = socklen_t(MemoryLayout<Int32>.size)
        guard Darwin.getsockopt(probe.raw, SOL_SOCKET, SO_ERROR, &soError, &soLen) == 0 else {
          throw DaemonError.systemCall("getsockopt(SO_ERROR)", errno)
        }
        if soError == ECONNREFUSED { return }
        throw DaemonError.socketInUse(path)
      }
    }
    throw DaemonError.systemCall("connect(probe \(path))", err)
  }
}

private func bindUnixSocket(_ path: String) throws -> BoundSocket {
  let fd = try openUnixStreamSocket()
  let identity: (dev_t, ino_t) = try withUnixAddress(path) { addr, length in
    // Serialize simultaneous launches through bind/listen, including stale
    // socket recovery. Never replace a regular file or a live endpoint.
    try withParentDirectoryLock(path) {
      var entry = stat()
      if Darwin.lstat(path, &entry) == 0 {
        guard entry.st_mode & S_IFMT == S_IFSOCK else {
          throw DaemonError.notASocket(path)
        }
        try probeExistingSocket(path, addr, length)
        guard Darwin.unlink(path) == 0 else {
          throw DaemonError.systemCall("unlink(\(path))", errno)
        }
      }
      let previousMask = Darwin.umask(0o177)
      let bound: Int32
      let bindErrno: Int32
      do {
        defer { Darwin.umask(previousMask) }
        bound = Darwin.bind(fd.raw, addr, length)
        bindErrno = errno
      }
      guard bound == 0 else {
        throw DaemonError.systemCall("bind(\(path))", bindErrno)
      }
      var committed = false
      defer {
        if !committed {
          _ = Darwin.unlink(path)
        }
      }
      guard Darwin.chmod(path, 0o600) == 0 else {
        throw DaemonError.systemCall("chmod(\(path))", errno)
      }
      guard Darwin.listen(fd.raw, SOMAXCONN) == 0 else {
        throw DaemonError.systemCall("listen(\(path))", errno)
      }
      try setNonBlocking(fd.raw)
      var boundStat = stat()
      guard Darwin.lstat(path, &boundStat) == 0, boundStat.st_mode & S_IFMT == S_IFSOCK else {
        throw DaemonError.notASocket(path)
      }
      committed = true
      return (boundStat.st_dev, boundStat.st_ino)
    }
  }
  return BoundSocket(fd: fd, dev: identity.0, ino: identity.1)
}

private let maxInFlightFrames = 128
private let maxInFlightBytes = maxRPCFrameBytes
private let maxOutboundQueuedBytes = maxRPCFrameBytes
private let maxOutboundResumeBytes = maxRPCFrameBytes / 2
private let maxPendingReaderFrames = 128
private let maxPendingReaderBytes = maxRPCFrameBytes
private let drainYieldInterval = 16

private enum SourcePhase: Sendable {
  case suspended
  case active
  case cancelled
}

private func cancelSourceLocked(_ phase: inout SourcePhase, _ source: DispatchSourceRead?) {
  guard let source else {
    phase = .cancelled
    return
  }
  switch phase {
  case .active:
    phase = .cancelled
    source.cancel()
  case .suspended:
    phase = .cancelled
    source.cancel()
    source.resume()
  case .cancelled:
    break
  }
}

private enum ReadEvent: Sendable {
  case frame(Data)
  case oversized
  case eof
}

private struct CancelWaiter: Sendable {
  private let resumed = OSAllocatedUnfairLock(initialState: false)
  private let continuation: CheckedContinuation<Bool, Never>

  init(_ continuation: CheckedContinuation<Bool, Never>) {
    self.continuation = continuation
  }

  func resume(returning value: Bool) {
    let shouldResume = resumed.withLock { flag in
      if flag { return false }
      flag = true
      return true
    }
    if shouldResume {
      continuation.resume(returning: value)
    }
  }
}

/// Owns the serial frame buffer and `DispatchSourceRead` for one connection.
/// Delivers frames and termination events in strict FIFO order. Tracks pending
/// and outbound backpressure orthogonally so `suspend()` and `resume()` always
/// stay balanced and cancellation never stalls indefinitely on a blocking TTY.
private final class FrameReader: Sendable {
  private struct State: Sendable {
    var phase: SourcePhase = .suspended
    var sourceSuspended = true
    var pendingPaused = false
    var outboundPaused = false
    var cancelled = false
    var streamFinished = false
    var consumerScheduled = false
    var source: DispatchSourceRead?
    var frame = Data()
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    var pending = [ReadEvent?]()
    var pendingHead = 0
    var pendingBytes = 0
    var cancelWaiters = [CancelWaiter]()
  }

  private static func syncSuspensionLocked(_ s: inout State) {
    guard s.phase != .cancelled, let source = s.source else { return }
    let wantSuspended = (s.phase != .active) || s.pendingPaused || s.outboundPaused
    if wantSuspended && !s.sourceSuspended {
      s.sourceSuspended = true
      source.suspend()
    } else if !wantSuspended && s.sourceSuspended {
      s.sourceSuspended = false
      source.resume()
    }
  }

  private static func cancelLocked(_ s: inout State) {
    guard s.phase != .cancelled else { return }
    s.phase = .cancelled
    guard let source = s.source else { return }
    source.cancel()
    if s.sourceSuspended {
      s.sourceSuspended = false
      source.resume()
    }
  }

  private enum DrainOutcome: Sendable {
    case keepReading([Data])
    case oversized([Data])
    case eof([Data])
  }

  private let queue = DispatchQueue(label: "macuse.rpc.read", qos: .userInitiated)
  private let state = OSAllocatedUnfairLock(initialState: State())
  private let fd: Int32
  private let inputIsNonBlocking: Bool

  init(fd: Int32) {
    self.fd = fd
    inputIsNonBlocking = isNonBlocking(fd)
  }

  func start(onEventAvailable: @escaping @Sendable () -> Void) {
    let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
    source.setEventHandler { [self] in
      let outcome = readChunk()
      switch outcome {
      case .keepReading(let frames):
        let shouldSchedule = state.withLock { s -> Bool in
          guard !s.streamFinished, !frames.isEmpty else { return false }
          for frame in frames {
            s.pending.append(.frame(frame))
            s.pendingBytes += frame.count
          }
          let remaining = s.pending.count - s.pendingHead
          if remaining >= maxPendingReaderFrames || s.pendingBytes >= maxPendingReaderBytes {
            s.pendingPaused = true
            Self.syncSuspensionLocked(&s)
          }
          guard !frames.isEmpty, !s.consumerScheduled else { return false }
          s.consumerScheduled = true
          return true
        }
        if shouldSchedule { onEventAvailable() }
      case .oversized(let frames):
        let shouldSchedule = state.withLock { s -> Bool in
          if s.phase == .active {
            s.phase = .suspended
            Self.syncSuspensionLocked(&s)
          }
          guard !s.streamFinished else { return false }
          for frame in frames {
            s.pending.append(.frame(frame))
            s.pendingBytes += frame.count
          }
          s.pending.append(.oversized)
          s.streamFinished = true
          guard !s.consumerScheduled else { return false }
          s.consumerScheduled = true
          return true
        }
        if shouldSchedule { onEventAvailable() }
      case .eof(let frames):
        let shouldSchedule = state.withLock { s -> Bool in
          guard !s.streamFinished, !frames.isEmpty else { return false }
          for frame in frames {
            s.pending.append(.frame(frame))
            s.pendingBytes += frame.count
          }
          guard !s.consumerScheduled else { return false }
          s.consumerScheduled = true
          return true
        }
        if shouldSchedule { onEventAvailable() }
        cancel(discardPending: false)
      }
    }
    source.setCancelHandler { [self] in
      let (shouldSchedule, waiters) = state.withLock {
        s -> (Bool, [CancelWaiter]) in
        s.phase = .cancelled
        s.sourceSuspended = false
        s.cancelled = true
        s.source = nil
        s.frame.removeAll(keepingCapacity: false)
        s.buffer.removeAll(keepingCapacity: false)
        var schedule = false
        if !s.streamFinished {
          s.pending.append(.eof)
          s.streamFinished = true
          if !s.consumerScheduled {
            s.consumerScheduled = true
            schedule = true
          }
        }
        let pendingWaiters = s.cancelWaiters
        s.cancelWaiters.removeAll()
        return (schedule, pendingWaiters)
      }
      if shouldSchedule { onEventAvailable() }
      for waiter in waiters { waiter.resume(returning: true) }
    }
    state.withLock { s in
      s.source = source
      s.phase = .active
      s.sourceSuspended = true
      Self.syncSuspensionLocked(&s)
    }
  }

  func syncOutboundBackpressure(_ writer: SessionWriter) -> Bool {
    state.withLock { s in
      s.outboundPaused = writer.isBackpressured
      Self.syncSuspensionLocked(&s)
      // A suspended source may have already delivered the entire burst, including EOF.
      guard !s.outboundPaused, !s.consumerScheduled, s.pendingHead < s.pending.count else {
        return false
      }
      s.consumerScheduled = true
      return true
    }
  }

  func popEvent() -> ReadEvent? {
    state.withLock { s in
      guard s.pendingHead < s.pending.count, let event = s.pending[s.pendingHead] else {
        s.pending.removeAll(keepingCapacity: false)
        s.pendingHead = 0
        s.pendingBytes = 0
        s.consumerScheduled = false
        return nil
      }
      // Leave buffered requests in FIFO order. Even rejecting them would queue more bytes.
      if s.outboundPaused, case .frame = event {
        s.consumerScheduled = false
        return nil
      }
      s.pending[s.pendingHead] = nil
      s.pendingHead += 1
      if case .frame(let data) = event {
        s.pendingBytes = max(0, s.pendingBytes - data.count)
      }
      let remaining = s.pending.count - s.pendingHead
      if remaining == 0 {
        s.pending.removeAll(keepingCapacity: false)
        s.pendingHead = 0
        s.pendingBytes = 0
      } else if s.pendingHead >= 64 && s.pendingHead * 2 >= s.pending.count {
        s.pending.removeFirst(s.pendingHead)
        s.pendingHead = 0
      }
      if s.pendingPaused
        && remaining < maxPendingReaderFrames
        && s.pendingBytes < maxPendingReaderBytes
      {
        s.pendingPaused = false
        Self.syncSuspensionLocked(&s)
      }
      return event
    }
  }

  private func readChunk() -> DrainOutcome {
    // Move the scratch buffer out of the lock so `poll()` and `read()` never
    // block shutdown or cancellation paths waiting on `state`.
    guard var buffer = state.withLock({ s -> [UInt8]? in
      guard s.phase == .active else { return nil }
      if s.buffer.isEmpty {
        return [UInt8](repeating: 0, count: 64 * 1024)
      }
      var taken = [UInt8]()
      swap(&taken, &s.buffer)
      return taken
    }) else {
      return .keepReading([])
    }
    if !inputIsNonBlocking {
      var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
      var ready: Int32
      repeat {
        ready = Darwin.poll(&event, 1, 0)
      } while ready < 0 && errno == EINTR
      if ready == 0 {
        let returnedBuffer = buffer
        state.withLock { s in
          if s.phase == .active { s.buffer = returnedBuffer }
        }
        return .keepReading([])
      }
      if ready < 0 || (event.revents & Int16(POLLNVAL)) != 0 {
        state.withLock { s in
          s.frame.removeAll(keepingCapacity: false)
          s.buffer.removeAll(keepingCapacity: false)
        }
        return .eof([])
      }
    }
    var count: Int
    repeat {
      count = Darwin.read(fd, &buffer, buffer.count)
    } while count < 0 && errno == EINTR
    let readBuffer = buffer
    let readCount = count
    let readErrno = errno
    return state.withLock { s in
      guard s.phase == .active else {
        s.frame.removeAll(keepingCapacity: false)
        s.buffer.removeAll(keepingCapacity: false)
        return .keepReading([])
      }
      if readCount < 0 && (readErrno == EAGAIN || readErrno == EWOULDBLOCK) {
        s.buffer = readBuffer
        return .keepReading([])
      }
      guard readCount > 0 else {
        s.frame.removeAll(keepingCapacity: false)
        s.buffer.removeAll(keepingCapacity: false)
        return .eof([])
      }
      var frames = [Data]()
      var start = 0
      while let newline = readBuffer[start..<readCount].firstIndex(of: 10) {
        if newline - start > maxRPCFrameBytes - s.frame.count {
          s.frame.removeAll(keepingCapacity: false)
          s.buffer.removeAll(keepingCapacity: false)
          return .oversized(frames)
        }
        s.frame.append(contentsOf: readBuffer[start..<newline])
        frames.append(s.frame)
        s.frame.removeAll(keepingCapacity: true)
        start = newline + 1
      }
      if readCount - start > maxRPCFrameBytes - s.frame.count {
        s.frame.removeAll(keepingCapacity: false)
        s.buffer.removeAll(keepingCapacity: false)
        return .oversized(frames)
      }
      s.frame.append(contentsOf: readBuffer[start..<readCount])
      s.buffer = readBuffer
      return .keepReading(frames)
    }
  }

  func cancel(discardPending: Bool) {
    state.withLock { s in
      if discardPending {
        s.pending.removeAll(keepingCapacity: false)
        s.pendingHead = 0
        s.pendingBytes = 0
        s.consumerScheduled = false
        s.streamFinished = true
      }
      Self.cancelLocked(&s)
    }
  }

  func cancelAndWait(discardPending: Bool) async -> Bool {
    let done = state.withLock { s -> Bool in
      if discardPending {
        s.pending.removeAll(keepingCapacity: false)
        s.pendingHead = 0
        s.pendingBytes = 0
        s.consumerScheduled = false
        s.streamFinished = true
      }
      return s.cancelled
    }
    if done { return true }
    return await withCheckedContinuation { continuation in
      let waiter = CancelWaiter(continuation)
      let resumeImmediately = state.withLock { s -> Bool in
        if s.cancelled { return true }
        s.cancelWaiters.append(waiter)
        Self.cancelLocked(&s)
        return false
      }
      if resumeImmediately {
        waiter.resume(returning: true)
        return
      }
      if !inputIsNonBlocking {
        Task {
          try? await Task.sleep(for: .seconds(5))
          guard !Task.isCancelled else { return }
          waiter.resume(returning: false)
        }
      }
    }
  }
}

fileprivate enum SessionEndpoint: ~Copyable {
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
  private var inFlightFrames = 0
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
    let frameBytes = line.count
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
      if method != "cancel",
        inFlightFrames >= maxInFlightFrames
          || (inFlightFrames > 0
            && (inFlightBytes >= maxInFlightBytes
              || frameBytes > maxInFlightBytes - inFlightBytes))
      {
        throw RPCError(
          .actionFailed,
          "Session in-flight RPC limit exceeded; cancel or await pending requests before retrying.")
      }
      let rpc = RPCRequest(method, params)
      let accepted = requests.enqueue(id: id, request: rpc) { [self, id, frameBytes] in
        defer {
          activeRequestIDs.remove(id)
          inFlightFrames = max(0, inFlightFrames - 1)
          inFlightBytes = max(0, inFlightBytes - frameBytes)
        }
        do {
          try Task.checkCancellation()
          let result = try await PermissionPrompt.$request.withValue(PermissionPrompt.override(params)) {
            try await dispatch(rpc, self)
          }
          writer.send(["id": id, "ok": true, "result": result])
        } catch {
          writer.send(["id": id, "ok": false, "error": errorFor(error).json])
        }
      }
      if accepted {
        activeRequestIDs.insert(id)
        inFlightFrames += 1
        inFlightBytes += frameBytes
      } else {
        let error = RPCError(.invalidArgument, "Duplicate in-flight request id \(id).")
        writer.send(["id": id, "ok": false, "error": error.json])
      }
    } catch {
      writer.send(["id": id, "ok": false, "error": errorFor(error).json])
    }
  }
}

private let maxAcceptsPerWake = 32

@MainActor private final class UnixListener {
  private let fdLease: FDLease
  private let path: String
  private let dev: dev_t
  private let ino: ino_t
  private let onAccept: (consuming OwnedFD) -> Void
  private var phase: SourcePhase = .suspended
  private var cancelled = false
  private var unlinked = false
  private var source: DispatchSourceRead?
  private var cancelWaiters = [CheckedContinuation<Void, Never>]()

  init(
    bound: consuming BoundSocket,
    path: String,
    onAccept: @escaping (consuming OwnedFD) -> Void
  ) {
    self.path = path
    dev = bound.dev
    ino = bound.ino
    self.onAccept = onAccept
    let rawFD = bound.fd.raw
    fdLease = FDLease(bound.fd)
    let readSource = DispatchSource.makeReadSource(fileDescriptor: rawFD, queue: .main)
    readSource.setEventHandler { [weak self] in
      MainActor.assumeIsolated {
        self?.acceptPending()
      }
    }
    readSource.setCancelHandler { [weak self, fdLease] in
      fdLease.close()
      MainActor.assumeIsolated {
        self?.finishCancel()
      }
    }
    source = readSource
  }

  func start() {
    guard phase == .suspended, !cancelled else { return }
    phase = .active
    source?.resume()
  }

  private func acceptPending() {
    guard phase == .active, let listenerFD = fdLease.raw else { return }
    for _ in 0..<maxAcceptsPerWake {
      guard phase == .active, let peer = acceptUnixClient(listenerFD) else { break }
      guard phase == .active else { break }
      var uid: uid_t = 0
      var gid: gid_t = 0
      guard Darwin.getpeereid(peer.raw, &uid, &gid) == 0, uid == Darwin.getuid() else {
        continue
      }
      onAccept(peer)
    }
  }

  private func finishCancel() {
    phase = .cancelled
    cancelled = true
    source = nil
    let waiters = cancelWaiters
    cancelWaiters.removeAll()
    for waiter in waiters { waiter.resume() }
  }

  func pause() {
    guard phase == .active else { return }
    phase = .suspended
    source?.suspend()
  }

  func cancelAndUnlink() async {
    if !cancelled {
      await withCheckedContinuation { continuation in
        cancelWaiters.append(continuation)
        cancelSourceLocked(&phase, source)
      }
    }
    guard !unlinked else { return }
    unlinked = true
    let socketPath = path
    let socketDev = dev
    let socketIno = ino
    await withCheckedContinuation { done in
      DispatchQueue(label: "macuse.daemon.unlink", qos: .utility).async {
        unlinkSocketIfMatching(socketPath, dev: socketDev, ino: socketIno)
        done.resume()
      }
    }
  }
}

@MainActor final class Daemon {
  let barrier = RPCQueue.Barrier()
  private let info: JSONPayload
  private let shutdown: ShutdownController
  private let idleMs = Int(ProcessInfo.processInfo.environment["MACUSE_DAEMON_IDLE_MS"] ?? "") ?? 300_000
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
    listener?.pause()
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
      for shutdownTask in shutdownTasks {
        await shutdownTask.value
      }
      sessions.removeAll()
      if let activeListener {
        await activeListener.cancelAndUnlink()
      }
      listener = nil
    }
    stopTask = task
    await task.value
  }
}

@MainActor fileprivate final class ShutdownController {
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
