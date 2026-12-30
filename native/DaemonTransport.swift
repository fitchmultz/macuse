import Darwin
import Foundation
import os

// Matches MAX_RPC_FRAME_BYTES in lib/native-client.mjs (above Node's constants.MAX_STRING_LENGTH
// for Apple Events browser_page payloads in lib/browser-pages.mjs) while bounding untrusted input.
let maxRPCFrameBytes = 512 * 1024 * 1024

/// Moves a non-copyable `OwnedFD` across concurrency boundaries with single-close ownership.
final class FDLease: Sendable {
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

/// Sets `O_NONBLOCK` only for pipes/sockets that did not already have it and
/// returns the original `F_GETFL` flags so callers can restore them before exit.
func setNonBlockingIfPipeOrSocket(_ fd: Int32) -> Int32? {
  var entry = stat()
  guard Darwin.fstat(fd, &entry) == 0 else { return nil }
  let kind = entry.st_mode & S_IFMT
  guard kind == S_IFIFO || kind == S_IFSOCK else { return nil }
  let flags = Darwin.fcntl(fd, F_GETFL)
  guard flags >= 0, (flags & O_NONBLOCK) == 0 else { return nil }
  guard Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { return nil }
  return flags
}

func isNonBlocking(_ fd: Int32) -> Bool {
  let flags = Darwin.fcntl(fd, F_GETFL)
  return flags >= 0 && (flags & O_NONBLOCK) != 0
}

/// Unified bounded writer for both non-blocking sockets/pipes and blocking
/// inherited TTY descriptors. Tracks queued bytes for every session
/// and drives reader pause/resume hysteresis without tearing down healthy peers.
final class SessionWriter: Sendable {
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
        if n > 0 {
          offset += n
          continue
        }
        if n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) { continue }
        return false
      }
      let n = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
      if n > 0 {
        offset += n
        continue
      }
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
      if !drain {
        current.phase = .stopped
      } else if current.phase == .open {
        current.phase = .draining(until: .now + .seconds(5))
      }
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

private let maxOutboundQueuedBytes = maxRPCFrameBytes
private let maxOutboundResumeBytes = maxRPCFrameBytes / 2
private let maxPendingReaderBytes = maxRPCFrameBytes

enum SourcePhase: Sendable {
  case suspended
  case active
  case cancelled
}

func cancelSourceLocked(_ phase: inout SourcePhase, _ source: DispatchSourceRead?) {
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

enum ReadEvent: Sendable {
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
final class FrameReader: Sendable {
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
          if s.pendingBytes >= maxPendingReaderBytes {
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
      if s.pendingPaused && s.pendingBytes < maxPendingReaderBytes {
        s.pendingPaused = false
        Self.syncSuspensionLocked(&s)
      }
      return event
    }
  }

  private func readChunk() -> DrainOutcome {
    // Move the scratch buffer out of the lock so `poll()` and `read()` never
    // block shutdown or cancellation paths waiting on `state`.
    guard
      var buffer = state.withLock({ s -> [UInt8]? in
        guard s.phase == .active else { return nil }
        if s.buffer.isEmpty {
          return [UInt8](repeating: 0, count: 64 * 1024)
        }
        var taken = [UInt8]()
        swap(&taken, &s.buffer)
        return taken
      })
    else {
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
