import Darwin
import Foundation
import os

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

private func setNoSigPipe(_ fd: Int32) throws {
  var enabled: Int32 = 1
  guard
    Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size))
      == 0
  else {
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

struct BoundSocket: ~Copyable, Sendable {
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
  guard
    let directory = OwnedFD(taking: Darwin.open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC))
  else {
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
  guard
    let directory = OwnedFD(taking: Darwin.open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC))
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

func connectUnixSocket(_ path: String) throws -> OwnedFD {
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

func bindUnixSocket(_ path: String) throws -> BoundSocket {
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

private let maxAcceptsPerWake = 32

@MainActor final class UnixListener {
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

  func cancelAndUnlinkNow() {
    switch phase {
    case .active, .suspended:
      cancelSourceLocked(&phase, source)
    case .cancelled:
      break
    }
    guard !unlinked else { return }
    unlinked = true
    unlinkSocketIfMatching(path, dev: dev, ino: ino)
  }

  func cancelAndUnlink() async {
    cancelAndUnlinkNow()
    if !cancelled {
      await withCheckedContinuation { continuation in
        cancelWaiters.append(continuation)
      }
    }
  }
}
