import Darwin
import Foundation
import os

// Store the hash on the bundle so publishing the directory also publishes its stamp.
let hashAttribute = "com.fitchmultz.macuse.build-hash"
let commandTimeoutSeconds = 60
let terminationGraceSeconds = 2

func reportStderr(_ message: String) {
    message.withCString { pointer in
        _ = fputs(pointer, stderr)
    }
}

func posixMessage(_ code: Int32) -> String {
    var buffer = [CChar](repeating: 0, count: 256)
    guard strerror_r(code, &buffer, buffer.count) == 0 else {
        return "POSIX error \(code)"
    }
    let length = buffer.firstIndex(of: 0) ?? buffer.count
    let bytes = buffer[..<length].map { UInt8(bitPattern: $0) }
    return String(decoding: bytes, as: UTF8.self)
}

enum InstallError: Error, LocalizedError {
    case file(path: String, code: Int32)
    case fileOperation(path: String, message: String)
    case commandFailed(path: String, status: Int32)
    case commandSignaled(path: String, signal: Int32)
    case commandTimedOut(path: String, seconds: Int)
    case commandLaunchFailed(path: String, message: String)
    case interrupted(signal: Int32)

    var errorDescription: String? {
        switch self {
        case .file(let path, let code):
            return "\(path): \(posixMessage(code)) (errno \(code))"
        case .fileOperation(let path, let message):
            return "\(path): \(message)"
        case .commandFailed(let path, let status):
            return "\(path) failed with status \(status)."
        case .commandSignaled(let path, let signal):
            return "\(path) terminated with signal \(signal)."
        case .commandTimedOut(let path, let seconds):
            return "\(path) timed out after \(seconds)s."
        case .commandLaunchFailed(let path, let message):
            return "\(path) failed to start: \(message)"
        case .interrupted(let signal):
            return "Interrupted by signal \(signal)."
        }
    }
}

func fileError(_ path: String, _ code: Int32) -> InstallError {
    .file(path: path, code: code)
}

func normalizedSHA256Hex(_ value: String) -> String? {
    let bytes = value.utf8
    guard bytes.count == 64 else { return nil }
    var normalized = [UInt8]()
    normalized.reserveCapacity(64)
    for byte in bytes {
        if (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66) {
            normalized.append(byte)
        } else if byte >= 0x41 && byte <= 0x46 {
            normalized.append(byte + 0x20)
        } else {
            return nil
        }
    }
    return String(decoding: normalized, as: UTF8.self)
}

struct OwnedLockFD: ~Copyable {
    let fd: Int32

    init(path: String) throws(InstallError) {
        while true {
            let opened = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
            if opened >= 0 {
                self.fd = opened
                return
            }
            let code = errno
            if code == EINTR {
                continue
            }
            throw fileError(path, code)
        }
    }

    func lockExclusive(path: String, shutdown: ShutdownState) throws(InstallError) {
        while true {
            try shutdown.checkInterrupted()
            if flock(fd, LOCK_EX | LOCK_NB) == 0 {
                return
            }
            let code = errno
            if code == EINTR {
                continue
            }
            if code == EWOULDBLOCK || code == EAGAIN {
                Thread.sleep(forTimeInterval: 0.025)
                continue
            }
            throw fileError(path, code)
        }
    }

    deinit {
        if close(fd) != 0 {
            let code = errno
            reportStderr(
                "Warning: could not close installer lock descriptor: \(posixMessage(code)) (errno \(code))\n"
            )
        }
    }
}

final class ShutdownState: Sendable {
    private let signalNumber = OSAllocatedUnfairLock(initialState: Int32(0))

    var signal: Int32? {
        let value = signalNumber.withLock { $0 }
        return value == 0 ? nil : value
    }

    func record(_ sig: Int32) {
        signalNumber.withLock { current in
            if current == 0 {
                current = sig
            }
        }
    }

    func checkInterrupted() throws(InstallError) {
        if let sig = signal {
            throw .interrupted(signal: sig)
        }
    }
}

func installSignalHandlers(_ shutdown: ShutdownState) -> [DispatchSourceSignal] {
    let queue = DispatchQueue(label: "com.fitchmultz.macuse.helper-install.signals")
    return [SIGINT, SIGTERM].map { sig in
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: queue)
        source.setEventHandler {
            shutdown.record(sig)
        }
        source.resume()
        return source
    }
}

func removeIfPresent(_ path: URL, files: FileManager, label: String) {
    var info = stat()
    if lstat(path.path, &info) != 0 {
        let code = errno
        if code != ENOENT {
            reportStderr(
                "Warning: could not stat \(label) \(path.path): \(posixMessage(code)) (errno \(code))\n"
            )
        }
        return
    }
    do {
        try files.removeItem(at: path)
    } catch {
        reportStderr(
            "Warning: could not remove \(label) \(path.path): \(error.localizedDescription)\n"
        )
    }
}

func sweepStaleStages(in base: URL, files: FileManager) {
    let entries: [URL]
    do {
        entries = try files.contentsOfDirectory(
            at: base,
            includingPropertiesForKeys: nil,
            options: []
        )
    } catch {
        reportStderr(
            "Warning: could not list \(base.path) to sweep stale stages: \(error.localizedDescription)\n"
        )
        return
    }
    for entry in entries {
        let name = entry.lastPathComponent
        let prefix = ".install-"
        guard name.hasPrefix(prefix),
            UUID(uuidString: String(name.dropFirst(prefix.count))) != nil
        else { continue }
        var info = stat()
        guard lstat(entry.path, &info) == 0 else {
            let code = errno
            if code != ENOENT {
                reportStderr(
                    "Warning: could not stat stale stage \(entry.path): \(posixMessage(code)) (errno \(code))\n"
                )
            }
            continue
        }
        guard (info.st_mode & S_IFMT) == S_IFDIR else { continue }
        do {
            try files.removeItem(at: entry)
        } catch {
            reportStderr(
                "Warning: could not remove stale stage \(entry.path): \(error.localizedDescription)\n"
            )
        }
    }
}

func stopAndWait(_ process: Process, exited: OSAllocatedUnfairLock<Bool>) {
    if !exited.withLock({ $0 }) && process.isRunning {
        process.terminate()
    }
    let graceDeadline = ContinuousClock.now + .seconds(terminationGraceSeconds)
    while !exited.withLock({ $0 }) && ContinuousClock.now < graceDeadline {
        Thread.sleep(forTimeInterval: 0.025)
    }
    if !exited.withLock({ $0 }) && process.isRunning {
        let pid = process.processIdentifier
        if kill(pid, SIGKILL) != 0 {
            let code = errno
            if code != ESRCH {
                reportStderr(
                    "Warning: failed to send SIGKILL to \(pid): \(posixMessage(code)) (errno \(code))\n"
                )
            }
        }
    }
    process.waitUntilExit()
}

func run(_ path: String, _ arguments: [String], shutdown: ShutdownState) throws(InstallError) {
    try shutdown.checkInterrupted()
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = arguments
    let exited = OSAllocatedUnfairLock(initialState: false)
    process.terminationHandler = { _ in
        exited.withLock { $0 = true }
    }
    do {
        try process.run()
    } catch {
        process.terminationHandler = nil
        throw .commandLaunchFailed(path: path, message: error.localizedDescription)
    }

    let deadline = ContinuousClock.now + .seconds(commandTimeoutSeconds)
    while !exited.withLock({ $0 }) {
        if let sig = shutdown.signal {
            stopAndWait(process, exited: exited)
            throw .interrupted(signal: sig)
        }
        if ContinuousClock.now >= deadline {
            stopAndWait(process, exited: exited)
            throw .commandTimedOut(path: path, seconds: commandTimeoutSeconds)
        }
        Thread.sleep(forTimeInterval: 0.025)
    }

    process.waitUntilExit()
    if let sig = shutdown.signal {
        throw .interrupted(signal: sig)
    }
    switch process.terminationReason {
    case .exit:
        guard process.terminationStatus == 0 else {
            throw .commandFailed(path: path, status: process.terminationStatus)
        }
    case .uncaughtSignal:
        throw .commandSignaled(path: path, signal: process.terminationStatus)
    @unknown default:
        throw .commandFailed(path: path, status: process.terminationStatus)
    }
}

func install(
    cached: String,
    app: URL,
    hash: String,
    replace: Bool,
    shutdown: ShutdownState
) throws(InstallError) {
    let base = app.deletingLastPathComponent()
    let lockPath = base.appendingPathComponent(".helper-install.lock").path
    // Keep the lock file in place so every process locks the same inode.
    let lock = try OwnedLockFD(path: lockPath)
    try lock.lockExclusive(path: lockPath, shutdown: shutdown)

    let files = FileManager.default
    sweepStaleStages(in: base, files: files)
    try shutdown.checkInterrupted()

    var info = stat()
    let lstatStatus = lstat(app.path, &info)
    let lstatCode: Int32 = lstatStatus == 0 ? 0 : errno
    let exists = lstatStatus == 0
    if !exists && lstatCode != ENOENT {
        throw fileError(app.path, lstatCode)
    }
    // A release install has already failed signature verification or version
    // matching. A leftover stamp on a damaged app must not prevent repair.
    if !replace && exists && (info.st_mode & S_IFMT) == S_IFDIR {
        var stamp = [UInt8](repeating: 0, count: hash.utf8.count)
        let count = getxattr(app.path, hashAttribute, &stamp, stamp.count, 0, XATTR_NOFOLLOW)
        if count == stamp.count && stamp.elementsEqual(hash.utf8)
            && files.isExecutableFile(
                atPath: app.appendingPathComponent("Contents/MacOS/MacuseHelper").path
            )
        {
            return
        }
    }

    try shutdown.checkInterrupted()
    let stage = base.appendingPathComponent(".install-\(UUID().uuidString)", isDirectory: true)
    do {
        try files.createDirectory(
            at: stage,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
    } catch {
        let nsError = error as NSError
        if nsError.domain == NSPOSIXErrorDomain {
            throw fileError(stage.path, Int32(nsError.code))
        }
        throw .fileOperation(path: stage.path, message: error.localizedDescription)
    }
    defer { removeIfPresent(stage, files: files, label: "staging directory") }

    let stagedApp = stage.appendingPathComponent(app.lastPathComponent).path
    try run("/usr/bin/ditto", [cached, stagedApp], shutdown: shutdown)
    let stampError: Int32? = hash.withCString { pointer in
        setxattr(stagedApp, hashAttribute, pointer, hash.utf8.count, 0, XATTR_NOFOLLOW) == 0
            ? nil
            : errno
    }
    if let code = stampError {
        throw fileError(stagedApp, code)
    }
    try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp], shutdown: shutdown)
    try shutdown.checkInterrupted()

    // A normal rename cannot replace a nonempty directory. RENAME_SWAP keeps the
    // launch path present throughout an update and moves the old bundle into stage.
    let swapResult = exists
        ? renamex_np(stagedApp, app.path, UInt32(RENAME_SWAP))
        : rename(stagedApp, app.path)
    if swapResult != 0 {
        let code = errno
        throw fileError(app.path, code)
    }
}

let args = CommandLine.arguments
guard (args.count == 4 || (args.count == 5 && args[4] == "--replace")),
    !args[1].isEmpty,
    !args[2].isEmpty,
    URL(fileURLWithPath: args[2]).lastPathComponent == "MacuseHelper.app",
    let normalizedHash = normalizedSHA256Hex(args[3])
else {
    reportStderr("Usage: helper-install <cached-app> <installed-app> <64-char-sha256-hex> [--replace]\n")
    exit(2)
}

let shutdown = ShutdownState()
let signalSources = installSignalHandlers(shutdown)
do {
    try withExtendedLifetime(signalSources) { () throws(InstallError) in
        try install(
            cached: args[1],
            app: URL(fileURLWithPath: args[2]),
            hash: normalizedHash,
            replace: args.count == 5,
            shutdown: shutdown
        )
    }
} catch {
    reportStderr("Could not install Macuse Helper: \(error.localizedDescription)\n")
    if case .interrupted(let sig) = error {
        exit(128 + sig)
    }
    exit(1)
}
