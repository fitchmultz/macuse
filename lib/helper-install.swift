import Darwin
import Foundation

// Store the hash on the bundle so publishing the directory also publishes its stamp.
let hashAttribute = "com.fitchmultz.macuse.build-hash"

func fileError(_ path: String) -> NSError {
    NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [NSFilePathErrorKey: path])
}

func run(_ path: String, _ arguments: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = arguments
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw CocoaError(.fileWriteUnknown, userInfo: [
            NSFilePathErrorKey: path,
            NSLocalizedDescriptionKey: "\(path) failed with status \(process.terminationStatus).",
        ])
    }
}

func install(cached: String, app: URL, hash: String, replace: Bool) throws {
    let base = app.deletingLastPathComponent()
    let lockPath = base.appendingPathComponent(".helper-install.lock").path
    // Keep the lock file in place so every process locks the same inode.
    let lock = open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard lock >= 0 else { throw fileError(lockPath) }
    defer { close(lock) }
    guard flock(lock, LOCK_EX) == 0 else { throw fileError(lockPath) }

    var info = stat()
    let exists = lstat(app.path, &info) == 0
    guard exists || errno == ENOENT else { throw fileError(app.path) }
    let files = FileManager.default
    // A release install has already failed signature verification or version
    // matching. A leftover stamp on a damaged app must not prevent repair.
    if !replace && exists && (info.st_mode & S_IFMT) == S_IFDIR {
        var stamp = [UInt8](repeating: 0, count: hash.utf8.count)
        let count = getxattr(app.path, hashAttribute, &stamp, stamp.count, 0, XATTR_NOFOLLOW)
        if count == stamp.count && stamp.elementsEqual(hash.utf8)
            && files.isExecutableFile(atPath: app.appendingPathComponent("Contents/MacOS/MacuseHelper").path) {
            return
        }
    }

    let stage = base.appendingPathComponent(".install-\(UUID().uuidString)", isDirectory: true)
    try files.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? files.removeItem(at: stage) }
    let stagedApp = stage.appendingPathComponent(app.lastPathComponent).path
    try run("/usr/bin/ditto", [cached, stagedApp])
    let stamped = hash.withCString {
        setxattr(stagedApp, hashAttribute, $0, hash.utf8.count, 0, XATTR_NOFOLLOW)
    }
    guard stamped == 0 else { throw fileError(stagedApp) }
    try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp])

    // A normal rename cannot replace a nonempty directory. RENAME_SWAP keeps the
    // launch path present throughout an update and moves the old bundle into stage.
    let result = exists ? renamex_np(stagedApp, app.path, UInt32(RENAME_SWAP)) : rename(stagedApp, app.path)
    guard result == 0 else { throw fileError(app.path) }
}

let args = CommandLine.arguments
if !(args.count == 4 || (args.count == 5 && args[4] == "--replace"))
    || URL(fileURLWithPath: args[2]).lastPathComponent != "MacuseHelper.app" {
    fputs("Usage: helper-install <cached-app> <installed-app> <build-hash> [--replace]\n", stderr)
    exit(2)
}
do {
    try install(cached: args[1], app: URL(fileURLWithPath: args[2]), hash: args[3], replace: args.count == 5)
} catch {
    fputs("Could not install Macuse Helper: \(error.localizedDescription)\n", stderr)
    exit(1)
}
