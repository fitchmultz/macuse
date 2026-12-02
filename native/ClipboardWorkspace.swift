import AppKit
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import os

struct PendingPasteRestore {
  static let shared = Self()

  private struct Pending {
    let board: NSPasteboard, ownedChangeCount: Int, savedItems: [NSPasteboardItem]
  }

  private struct State {
    var pending: Pending?
    var disconnecting = false

    mutating func restoreIfOwned() throws -> Bool {
      let restore = pending
      pending = nil
      guard let restore, restore.board.changeCount == restore.ownedChangeCount else { return false }
      restore.board.clearContents()
      guard restore.savedItems.isEmpty || restore.board.writeObjects(restore.savedItems) else {
        throw RPCError(.unknownOutcome, "Could not restore the saved pasteboard.")
      }
      return true
    }
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())

  func writeTemporaryItem(
    _ incoming: NSPasteboardItem, to board: NSPasteboard, replacing originalChangeCount: Int,
    savedItems: [NSPasteboardItem]
  ) throws {
    try state.withLockUnchecked { state in
      guard !state.disconnecting else { throw CancellationError() }
      guard board.changeCount == originalChangeCount else {
        throw RPCError(.targetChanged, "Pasteboard changed while saving it.")
      }
      let owned = board.clearContents()
      state.pending = Pending(board: board, ownedChangeCount: owned, savedItems: savedItems)
      guard board.writeObjects([incoming]) else {
        _ = try? state.restoreIfOwned()
        throw RPCError(.actionFailed, "Cannot write temporary pasteboard.", ["dispatched": true])
      }
      state.pending = Pending(board: board, ownedChangeCount: board.changeCount, savedItems: savedItems)
    }
  }

  func restoreIfOwned() throws -> Bool {
    try state.withLockUnchecked { try $0.restoreIfOwned() }
  }

  func restoreOnDisconnect() {
    // Hold the lock through the restore so exit cannot interrupt an in-flight normal restore.
    state.withLockUnchecked { state in
      state.disconnecting = true
      _ = try? state.restoreIfOwned()
    }
  }
}

func localPath(_ path: String) throws -> URL {
  let expanded = (path as NSString).expandingTildeInPath
  guard expanded.hasPrefix("/"), !expanded.utf8.contains(0) else {
    throw RPCError(.invalidArgument, "Expected an absolute local path or ~/path.")
  }
  return URL(fileURLWithPath: expanded)
}

func existingPath(_ path: String) throws -> URL {
  let url = try localPath(path)
  guard FileManager.default.fileExists(atPath: url.path) else {
    throw RPCError(.targetNotFound, "Input path does not exist.")
  }
  return url
}

// A private sibling directory lets Shortcuts create its own output file (or none).
// Publication is exclusive, even if another writer creates the destination meanwhile.
struct StagedArtifact {
  let destination: URL, directory: URL, file: URL

  init(_ path: String) throws {
    destination = try localPath(path)
    var info = stat()
    guard lstat(destination.path, &info) != 0, errno == ENOENT else {
      throw RPCError(.invalidArgument, "Output path already exists or is inaccessible.")
    }
    directory = destination.deletingLastPathComponent()
      .appendingPathComponent(".macuse-\(UUID().uuidString)", isDirectory: true)
    file = directory.appendingPathComponent(destination.lastPathComponent)
    guard mkdir(directory.path, 0o700) == 0 else {
      throw RPCError(.actionFailed, "Cannot create private output staging directory.")
    }
  }

  func clean() { try? FileManager.default.removeItem(at: directory) }

  func publish(expected: Data? = nil) throws -> Object {
    var info = stat()
    guard lstat(file.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
      info.st_nlink == 1, chmod(file.path, 0o600) == 0
    else { throw RPCError(.actionFailed, "Expected a private, regular output file.") }
    let bytes = try Data(contentsOf: file)
    guard expected == nil || expected == bytes else {
      throw RPCError(.verificationFailed, "Exported bytes differ from the clipboard data.")
    }
    let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    guard renamex_np(file.path, destination.path, UInt32(RENAME_EXCL)) == 0 else {
      throw RPCError(.actionFailed, "Cannot publish output without overwriting.")
    }
    return ["path": destination.path, "bytes": bytes.count, "sha256": hash]
  }
}

private func pngDimensions(_ data: Data) throws -> Object {
  guard let source = CGImageSourceCreateWithData(data as CFData, nil),
    CGImageSourceGetType(source) as String? == UTType.png.identifier,
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
    CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete
  else { throw RPCError(.invalidArgument, "Invalid PNG representation.") }
  return ["width": image.width, "height": image.height]
}

private func accessBehavior(_ board: NSPasteboard) -> String {
  guard #available(macOS 15.4, *) else { return "unavailable" }
  switch board.accessBehavior {
  case .default: return "default"
  case .ask: return "ask"
  case .alwaysAllow: return "always_allow"
  case .alwaysDeny: return "always_deny"
  @unknown default: return "unavailable"
  }
}

private func fileReference(_ value: String) throws -> URL {
  if value.hasPrefix("/") || value.hasPrefix("~") { return try localPath(value) }
  guard let url = URL(string: value, encodingInvalidCharacters: false), url.isFileURL,
    url.host == nil || url.host == "" || url.host?.lowercased() == "localhost",
    url.path.hasPrefix("/"), !url.path.utf8.contains(0)
  else { throw RPCError(.invalidArgument, "Expected a local file URL or path.") }
  return url
}

private func clipboardItem(_ fields: Object) throws -> NSPasteboardItem {
  guard !fields.isEmpty else { throw RPCError(.invalidArgument, "Empty clipboard item.") }
  let item = NSPasteboardItem()
  for key in fields.keys {
    let value = try fields.string(key)
    let prepared: Bool
    switch key {
    case "text", "html":
      prepared = item.setString(value, forType: key == "text" ? .string : .html)
    case "fileURL":
      prepared = try item.setString(fileReference(value).absoluteString, forType: .fileURL)
    case "rtfPath", "pngPath":
      let data = try Data(contentsOf: existingPath(value))
      if key == "pngPath" {
        _ = try pngDimensions(data)
      } else if NSAttributedString(rtf: data, documentAttributes: nil) == nil {
        throw RPCError(.invalidArgument, "Invalid RTF representation.")
      }
      prepared = item.setData(data, forType: key == "pngPath" ? .png : .rtf)
    default: throw RPCError(.invalidArgument, "Unknown clipboard item representation.")
    }
    guard prepared else { throw RPCError(.actionFailed, "Cannot prepare clipboard item.") }
  }
  return item
}

func writeClipboard(_ p: Object, to board: NSPasteboard) throws -> Object {
  guard let entries = p["items"] as? [Object], !entries.isEmpty else {
    throw RPCError(.invalidArgument, "Expected at least one clipboard item.")
  }
  let items = try entries.map(clipboardItem)
  board.clearContents()
  guard board.writeObjects(items) else {
    throw RPCError(
      .actionFailed, "Clipboard was cleared but the write failed.", ["dispatched": true])
  }
  return ["dispatched": true, "itemCount": items.count, "changeCount": board.changeCount]
}

private let clipboardTypes: [String: NSPasteboard.PasteboardType] = [
  "text": .string, "html": .html, "rtf": .rtf, "png": .png, "fileURLs": .fileURL,
]

func readClipboard(_ request: Object, from board: NSPasteboard) throws -> Object {
  let format = try request.string("format")
  guard let type = clipboardTypes[format] else {
    throw RPCError(.invalidArgument, "Unknown clipboard format.")
  }
  let index = try request.int("itemIndex", 0)
  guard index >= 0 else { throw RPCError(.invalidArgument, "Negative clipboard itemIndex.") }
  let binary = type == .rtf || type == .png
  guard binary == (request["outputPath"] != nil) else {
    throw RPCError(.invalidArgument, "Only PNG and RTF require an outputPath.")
  }
  let path = try binary ? request.string("outputPath") : nil
  let behavior = accessBehavior(board)
  let metadata = ["accessBehavior": behavior]
  guard behavior != "always_deny" else {
    throw RPCError(.permissionDenied, "Clipboard access is denied.", metadata)
  }
  let count = board.changeCount
  func checkChange() throws {
    guard board.changeCount == count else {
      throw RPCError(.targetChanged, "Clipboard changed during read.", metadata)
    }
  }
  var result: Object = [
    "scope": "clipboard", "format": format, "changeCount": count, "accessBehavior": behavior,
  ]
  var bytes: Data?
  do {
    guard let items = board.pasteboardItems else {
      throw RPCError(.actionFailed, "Cannot retrieve clipboard items.", metadata)
    }
    result["itemCount"] = items.count
    let selected =
      type == .fileURL && request["itemIndex"] == nil
      ? items.filter { $0.types.contains(type) }
      : (items.indices.contains(index) ? [items[index]] : [])
    guard let first = selected.first, first.types.contains(type) else {
      throw RPCError(.targetNotFound, "Requested clipboard representation is absent.", metadata)
    }
    if binary {
      guard let data = first.data(forType: type) else {
        throw RPCError(.actionFailed, "Cannot retrieve clipboard bytes.", metadata)
      }
      bytes = data
    } else {
      let values = try selected.map { item in
        guard let value = item.string(forType: type) else {
          throw RPCError(.actionFailed, "Cannot retrieve clipboard string.", metadata)
        }
        return value
      }
      if type == .fileURL {
        result["clipboardData"] = try values.map {
          let url = try fileReference($0)
          return ["url": url.absoluteString, "path": url.path]
        }
      } else {
        result["clipboardData"] = values[0]
      }
    }
  } catch {
    try checkChange()
    throw error
  }
  try checkChange()
  if let bytes, let path {
    let dimensions = try type == .png ? pngDimensions(bytes) : [:]
    let stage = try StagedArtifact(path)
    defer { stage.clean() }
    try bytes.write(to: stage.file, options: .withoutOverwriting)
    result["artifact"] = try stage.publish(expected: bytes).merging(dimensions) { a, _ in a }
  }
  return result
}
