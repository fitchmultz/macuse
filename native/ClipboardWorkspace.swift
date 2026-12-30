import AppKit
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import os

@MainActor final class PendingPasteRestore {
  static let shared = PendingPasteRestore()

  private struct Pending {
    let board: NSPasteboard, ownedChangeCount: Int, savedItems: [NSPasteboardItem]
  }

  private var pending: Pending?
  private var disconnecting = false
  private let writeObjects: @MainActor (NSPasteboard, [NSPasteboardItem]) -> Bool

  init(
    writeObjects: @escaping @MainActor (NSPasteboard, [NSPasteboardItem]) -> Bool = {
      $0.writeObjects($1)
    }
  ) {
    self.writeObjects = writeObjects
  }

  func writeTemporaryItem(
    _ incoming: NSPasteboardItem, to board: NSPasteboard, replacing originalChangeCount: Int,
    savedItems: [NSPasteboardItem]
  ) throws {
    guard !disconnecting else { throw CancellationError() }
    var preservedItems = savedItems
    if let existing = pending {
      if existing.board.changeCount != existing.ownedChangeCount {
        // A newer copy superseded the failed restore.
        pending = nil
      } else if existing.board === board {
        // Macuse still owns the clipboard; keep the original saved items instead of
        // overwriting them with the temporary paste.
        preservedItems = existing.savedItems
      } else {
        throw RPCError(.actionFailed, "A temporary pasteboard restore is still pending.")
      }
    }
    guard board.changeCount == originalChangeCount else {
      throw RPCError(.targetChanged, "Pasteboard changed while saving it.")
    }
    let owned = board.clearContents()
    pending = Pending(board: board, ownedChangeCount: owned, savedItems: preservedItems)
    guard writeObjects(board, [incoming]) else {
      _ = try restoreIfOwned()
      throw RPCError(.actionFailed, "Cannot write temporary pasteboard.", ["dispatched": true])
    }
    pending = Pending(board: board, ownedChangeCount: board.changeCount, savedItems: preservedItems)
  }

  func restoreIfOwned() throws -> Bool {
    guard let restore = pending else { return false }
    let board = restore.board
    guard board.changeCount == restore.ownedChangeCount else {
      // A newer copy supersedes this restore and must never be overwritten.
      pending = nil
      return false
    }
    // Clearing takes ownership again. Keep the new count so a failed write can be retried.
    let owned = board.clearContents()
    pending = Pending(board: board, ownedChangeCount: owned, savedItems: restore.savedItems)
    guard restore.savedItems.isEmpty || writeObjects(board, restore.savedItems) else {
      throw RPCError(
        .unknownOutcome, "Could not restore the saved pasteboard.", ["dispatched": true])
    }
    pending = nil
    return true
  }

  nonisolated func restoreOnDisconnect() {
    // A synchronous disconnect must finish restoration before the process exits.
    if Thread.isMainThread {
      MainActor.assumeIsolated { disconnect() }
    } else {
      DispatchQueue.main.sync { disconnect() }
    }
  }

  private func disconnect() {
    disconnecting = true
    do {
      _ = try restoreIfOwned()
    } catch {
      Logger().error("Failed to restore the pasteboard on disconnect: \(error)")
    }
  }
}

func pasteboardBackup(_ pb: NSPasteboard) throws -> [NSPasteboardItem] {
  guard let existingItems = pb.pasteboardItems else {
    throw RPCError(.actionFailed, "Cannot retrieve existing clipboard items for restoration.")
  }
  return try existingItems.compactMap { item in
    guard !item.types.isEmpty else { return nil }
    let copy = NSPasteboardItem()
    for type in item.types {
      // Promised representations may have no materialized data (Finder, Photos).
      guard let data = item.data(forType: type) else { continue }
      guard copy.setData(data, forType: type) else {
        throw RPCError(.actionFailed, "Cannot preserve pasteboard type \(type.rawValue).")
      }
    }
    guard !copy.types.isEmpty else {
      throw RPCError(
        .actionFailed,
        "Cannot preserve the clipboard because an item only offers promised data (for example from Finder or Photos). Copy the content again or set preserveClipboard: false."
      )
    }
    return copy
  }
}

func localPath(_ path: String, cwd: String? = nil) throws -> URL {
  let expanded = (path as NSString).expandingTildeInPath
  guard !expanded.isEmpty, !expanded.utf8.contains(0) else {
    throw RPCError(.invalidArgument, "Expected a nonempty local path.")
  }
  if expanded.hasPrefix("/") { return URL(fileURLWithPath: expanded) }
  let base = ((cwd ?? FileManager.default.currentDirectoryPath) as NSString).expandingTildeInPath
  guard !base.isEmpty, !base.utf8.contains(0) else {
    throw RPCError(.invalidArgument, "Expected a local working directory.")
  }
  return URL(fileURLWithPath: expanded, relativeTo: URL(fileURLWithPath: base, isDirectory: true))
    .absoluteURL
}

func existingPath(_ path: String, cwd: String? = nil) throws -> URL {
  let url = try localPath(path, cwd: cwd)
  guard FileManager.default.fileExists(atPath: url.path) else {
    throw RPCError(.targetNotFound, "Input path does not exist.")
  }
  return url
}

// A private sibling directory lets Shortcuts create its own output file (or none).
// Publishing from the same volume keeps both replacement and exclusive creation atomic.
struct StagedArtifact: ~Copyable, Sendable {
  let destination: URL, directory: URL, file: URL
  let overwrite: Bool

  init(_ path: String, cwd: String? = nil, overwrite: Bool = true) throws {
    let destination = try localPath(path, cwd: cwd)
    if !overwrite {
      var info = stat()
      guard lstat(destination.path, &info) != 0, errno == ENOENT else {
        throw RPCError(.invalidArgument, "Output path already exists or is inaccessible.")
      }
    }
    let staging = destination.deletingLastPathComponent()
      .appendingPathComponent(".macuse-\(UUID().uuidString)", isDirectory: true)
    guard mkdir(staging.path, 0o700) == 0 else {
      throw RPCError(.actionFailed, "Cannot create private output staging directory.")
    }
    self.destination = destination
    self.overwrite = overwrite
    directory = staging
    file = staging.appendingPathComponent(destination.lastPathComponent)
  }

  deinit { Self.clean(directory) }

  // Process exit bypasses deinit, so shutdown also cleans the registered directories.
  static func clean(_ directory: URL) {
    do {
      try FileManager.default.removeItem(at: directory)
    } catch CocoaError.fileNoSuchFile {
      return
    } catch {
      Logger().error("Failed to remove an output staging directory: \(error)")
    }
  }

  consuming func publish(expected: Data? = nil) throws -> [String: any Sendable] {
    var info = stat()
    guard lstat(file.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
      info.st_nlink == 1, chmod(file.path, 0o600) == 0
    else { throw RPCError(.actionFailed, "Expected a private, regular output file.") }
    let bytes = try Data(contentsOf: file)
    guard expected == nil || expected == bytes else {
      throw RPCError(.verificationFailed, "Exported bytes differ from the clipboard data.")
    }
    let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    let rc =
      overwrite
      ? rename(file.path, destination.path)
      : renamex_np(file.path, destination.path, UInt32(RENAME_EXCL))
    guard rc == 0 else {
      throw RPCError(.actionFailed, "Cannot publish output: \(String(cString: strerror(errno))).")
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

private func fileReference(_ value: String, cwd: String? = nil) throws -> URL {
  if URL(string: value)?.scheme == nil { return try localPath(value, cwd: cwd) }
  guard let url = URL(string: value, encodingInvalidCharacters: false), url.isFileURL,
    url.host == nil || url.host == "" || url.host?.lowercased() == "localhost",
    url.path.hasPrefix("/"), !url.path.utf8.contains(0)
  else { throw RPCError(.invalidArgument, "Expected a local file URL or path.") }
  return url
}

private func clipboardItem(_ fields: Object, cwd: String?) throws -> NSPasteboardItem {
  guard !fields.isEmpty else { throw RPCError(.invalidArgument, "Empty clipboard item.") }
  let item = NSPasteboardItem()
  for key in fields.keys {
    let value = try fields.string(key)
    let prepared: Bool
    switch key {
    case "text", "html":
      prepared = item.setString(value, forType: key == "text" ? .string : .html)
    case "fileURL":
      prepared = try item.setString(
        fileReference(value, cwd: cwd).absoluteString, forType: .fileURL)
    case "rtfPath", "pngPath":
      let data = try Data(contentsOf: existingPath(value, cwd: cwd))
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
  let items = try entries.map { try clipboardItem($0, cwd: p["cwd"] as? String) }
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
  let uti = try request["uti"].map { _ in try request.string("uti") }
  let format = try request["format"].map { _ in try request.string("format") } ?? "uti"
  let requestedType = uti.map { NSPasteboard.PasteboardType($0) } ?? clipboardTypes[format]
  guard uti != "", requestedType != nil || format == "types" || format == "base64" else {
    throw RPCError(.invalidArgument, "Unknown clipboard format.")
  }
  let index = try request.int("itemIndex", 0)
  guard index >= 0 else { throw RPCError(.invalidArgument, "Negative clipboard itemIndex.") }
  let path = try request["outputPath"].map { _ in try request.string("outputPath") }
  if path != nil && uti == nil && format != "rtf" && format != "png" {
    throw RPCError(.invalidArgument, "Only PNG, RTF and custom UTIs support outputPath.")
  }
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
  result["uti"] = uti
  var bytes: Data?
  do {
    guard let items = board.pasteboardItems else {
      throw RPCError(.actionFailed, "Cannot retrieve clipboard items.", metadata)
    }
    result["itemCount"] = items.count
    if format == "types" {
      let selected =
        request["itemIndex"] == nil ? items : (items.indices.contains(index) ? [items[index]] : [])
      guard request["itemIndex"] == nil || !selected.isEmpty else {
        throw RPCError(.targetNotFound, "Requested clipboard item is absent.", metadata)
      }
      result["clipboardData"] = selected.map { $0.types.map(\.rawValue) }
      try checkChange()
      return result
    }
    let type: NSPasteboard.PasteboardType
    if let requestedType {
      type = requestedType
    } else {
      guard items.indices.contains(index) else {
        throw RPCError(.targetNotFound, "Requested clipboard item is absent.", metadata)
      }
      guard let first = items[index].types.first else {
        throw RPCError(
          ErrorCode(rawValue: "clipboard_unavailable") ?? .actionFailed,
          "Clipboard item has no available types.", metadata)
      }
      type = first
      result["uti"] = first.rawValue
    }
    let selected =
      format == "fileURLs" && request["itemIndex"] == nil
      ? items.filter { $0.types.contains(type) }
      : (items.indices.contains(index) ? [items[index]] : [])
    guard let first = selected.first, first.types.contains(type) else {
      throw RPCError(.targetNotFound, "Requested clipboard representation is absent.", metadata)
    }
    if format == "base64" || uti != nil || type == .rtf || type == .png {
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
  guard let bytes else { return result }
  let dimensions = try format == "png" ? pngDimensions(bytes) : [:]
  if let path {
    let stage = try StagedArtifact(
      path, cwd: request["cwd"] as? String, overwrite: request.flag("overwrite", true))
    try bytes.write(to: stage.file, options: .withoutOverwriting)
    let artifact: Object = try stage.publish(expected: bytes)
    result["artifact"] = artifact.merging(dimensions) { a, _ in a }
  } else if format == "png" {
    var image = dimensions
    image["base64"] = bytes.base64EncodedString()
    image["mimeType"] = "image/png"
    image["bytes"] = bytes.count
    image["sha256"] = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    image["logicalWidth"] = image["width"]
    image["logicalHeight"] = image["height"]
    image["pixelScale"] = 1
    result["screenshot"] = image
  } else if format != "base64", format != "rtf", let text = String(data: bytes, encoding: .utf8) {
    result["clipboardData"] = text
    result["encoding"] = "utf8"
  } else {
    result["clipboardData"] = bytes.base64EncodedString()
    result["encoding"] = "base64"
  }
  return result
}
