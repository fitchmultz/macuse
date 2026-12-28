import AppKit
import CryptoKit

private struct TestFailure: Error { let message: String }

private final class EmptyPasteboardProvider: NSObject, NSPasteboardItemDataProvider {
  func pasteboard(
    _ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType
  ) {}
}

private func check(_ truth: @autoclosure () throws -> Bool, _ message: String) throws {
  if try !truth() { throw TestFailure(message: message) }
}

private func requireString(_ object: Object, _ key: String, _ context: String = "") throws -> String {
  guard let value = object[key] as? String else {
    throw TestFailure(message: "Expected String for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func requireInt(_ object: Object, _ key: String, _ context: String = "") throws -> Int {
  guard let value = object[key] as? Int else {
    throw TestFailure(message: "Expected Int for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func requireObject(_ object: Object, _ key: String, _ context: String = "") throws -> Object {
  guard let value = object[key] as? Object else {
    throw TestFailure(message: "Expected Object for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func expectFailure(_ code: ErrorCode, _ action: () throws -> Void) throws {
  do { try action() } catch let error as RPCError {
    try check(error.code == code, "Expected \(code), got \(error.json)")
    return
  }
  throw TestFailure(message: "Expected failure: \(code)")
}

@main enum ClipboardWorkspaceTest {
  @MainActor static func main() async throws {
    guard CommandLine.arguments.count >= 2 else {
      throw TestFailure(message: "Expected temporary directory path argument")
    }
    let board = NSPasteboard(name: .init("macuse-test-\(UUID().uuidString)"))
    defer { board.releaseGlobally() }
    let dir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let rtf = Data(#"{\rtf1\ansi exact bytes}"#.utf8)
    guard
      let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 1,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)
    else { throw TestFailure(message: "Failed to allocate test bitmap") }
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
      throw TestFailure(message: "Failed to encode test PNG")
    }
    let rtfFile = dir.appendingPathComponent("source.rtf")
    let pngFile = dir.appendingPathComponent("source.png")
    try rtf.write(to: rtfFile)
    try png.write(to: pngFile)
    let text = "雪だるま ☃️\nمرحبا"
    let html = "<b>inert &amp; Unicode 雪</b>"
    _ = try writeClipboard(
      [
        "items": [
          [
            "text": text, "html": html,
            "rtfPath": rtfFile.path, "pngPath": pngFile.path,
          ]
        ]
      ], to: board)
    try check(board.pasteboardItems?.count == 1, "Alternate representations split into items")
    for (format, expected) in [("text", text), ("html", html)] {
      let result = try readClipboard(["format": format], from: board)
      try check(try requireString(result, "clipboardData", format) == expected, "Incorrect \(format)")
      try check(result["accessBehavior"] is String, "Missing access behavior")
    }
    let types = try readClipboard(["format": "types"], from: board)["clipboardData"] as? [[String]]
    guard let item = board.pasteboardItems?.first else {
      throw TestFailure(message: "Expected written pasteboard item")
    }
    try check(types == [item.types.map(\.rawValue)], "Unexpected representation list")
    guard let first = item.types.first else {
      throw TestFailure(message: "Expected at least one pasteboard representation type")
    }
    let automatic = try readClipboard(["format": "base64"], from: board)
    try check(try requireString(automatic, "uti", "automatic") == first.rawValue, "Wrong default UTI")
    try check(
      try requireString(automatic, "clipboardData", "automatic")
        == item.data(forType: first)?.base64EncodedString(),
      "Default representation changed bytes")
    let explicit = try readClipboard(
      ["format": "base64", "uti": NSPasteboard.PasteboardType.html.rawValue], from: board)
    try check(
      try requireString(explicit, "encoding", "explicit") == "base64",
      "Explicit UTI ignored format")
    try check(
      try requireString(explicit, "clipboardData", "explicit")
        == item.data(forType: .html)?.base64EncodedString(),
      "Explicit representation changed bytes")
    let inline = try requireObject(
      try readClipboard(["format": "png"], from: board), "screenshot", "inline png")
    try check(
      try requireString(inline, "base64", "inline png") == png.base64EncodedString(),
      "Inline PNG changed bytes")
    try check(
      try requireString(inline, "mimeType", "inline png") == "image/png",
      "Missing inline PNG MIME type")
    try check(
      try requireInt(inline, "width", "inline png") == 2
        && requireInt(inline, "height", "inline png") == 1,
      "Wrong inline dimensions")
    for (format, expected) in [("rtf", rtf), ("png", png)] {
      let output = dir.appendingPathComponent("export.\(format)")
      var request: Object = ["format": format, "cwd": dir.path, "outputPath": output.lastPathComponent]
      let result = try readClipboard(request, from: board)
      let receipt = try requireObject(result, "artifact", format)
      try check(result["clipboardData"] == nil, "Export returned inline bytes")
      try check(try Data(contentsOf: output) == expected, "Export changed bytes")
      try check(try requireInt(receipt, "bytes", format) == expected.count, "Wrong byte count")
      let digest = SHA256.hash(data: expected).map { String(format: "%02x", $0) }.joined()
      try check(try requireString(receipt, "sha256", format) == digest, "Wrong digest")
      let attributes = try FileManager.default.attributesOfItem(atPath: output.path)
      try check(attributes[.posixPermissions] as? Int == 0o600, "Export is not private")
      if format == "png" {
        try check(
          try requireInt(receipt, "width", format) == 2
            && requireInt(receipt, "height", format) == 1,
          "Wrong dimensions")
      }
      let sentinel = Data("already here".utf8)
      try sentinel.write(to: output)
      request["overwrite"] = false
      try expectFailure(.invalidArgument) { _ = try readClipboard(request, from: board) }
      try check(try Data(contentsOf: output) == sentinel, "Export overwrote existing file")
      request["overwrite"] = nil
      _ = try readClipboard(request, from: board)
      try check(try Data(contentsOf: output) == expected, "Default export didn't replace the file")
    }
    let before = board.changeCount
    try expectFailure(.invalidArgument) {
      _ = try writeClipboard(["items": [["text": "new"], ["pngPath": rtfFile.path]]], to: board)
    }
    try check(board.changeCount == before, "Failed preparation cleared clipboard")
    try check(board.string(forType: .string) == text, "Failed preparation replaced text")
    _ = try writeClipboard(
      [
        "items": [
          ["fileURL": pngFile.absoluteString],
          ["text": "not a file"], ["fileURL": rtfFile.path],
        ]
      ], to: board)
    let paths =
      try readClipboard(["format": "fileURLs"], from: board)["clipboardData"] as? [[String: String]]
    try check(
      paths?.map { $0["path"] } == [pngFile.path, rtfFile.path], "Unordered file references")
    let last = try readClipboard(["format": "fileURLs", "itemIndex": 2], from: board)
    try check(
      (last["clipboardData"] as? [[String: String]])?.first?["url"] == rtfFile.absoluteString,
      "Wrong itemIndex")
    try expectFailure(.targetNotFound) { _ = try readClipboard(["format": "html"], from: board) }
    print("Passed named pasteboard formats, item ordering, atomic preparation and private exports")
    try await checkInterruptedPaste(on: board, changed: false)
    try await checkInterruptedPaste(on: board, changed: true)
    try checkFailedRestoreAfterNewCopy(on: board)
    try checkFailedRestoreWhileStillOwned(on: board)
    try checkUnpreservablePasteboardBackup(on: board)
    print("Passed interrupted paste restoration on a background queue and preservation of a newer copy")
  }

  @MainActor private static func makeItem(_ value: String) throws -> NSPasteboardItem {
    let item = NSPasteboardItem()
    try check(item.setString(value, forType: .string), "Couldn't prepare pasteboard item")
    return item
  }

  @MainActor private static func checkFailedRestoreAfterNewCopy(on board: NSPasteboard) throws {
    board.clearContents()
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let backup = try pasteboardBackup(board)
    let original = board.changeCount
    let incoming1 = try makeItem("temporary-1")
    let restore = PendingPasteRestore { target, items in
      if items.first?.string(forType: .string) == "original" { return false }
      return target.writeObjects(items)
    }
    try restore.writeTemporaryItem(
      incoming1, to: board, replacing: original, savedItems: backup)
    let tempCount = board.changeCount
    try expectFailure(.unknownOutcome) { _ = try restore.restoreIfOwned() }
    try check(board.changeCount != tempCount, "Failed restore should have taken ownership via clearContents")

    // A new user copy advances changeCount past Macuse's failed restore generation.
    board.clearContents()
    try check(board.setString("user-copy", forType: .string), "Couldn't write new user copy")
    let userBackup = try pasteboardBackup(board)
    let userCount = board.changeCount
    let incoming2 = try makeItem("temporary-2")
    try restore.writeTemporaryItem(
      incoming2, to: board, replacing: userCount, savedItems: userBackup)
    try check(board.string(forType: .string) == "temporary-2", "Retry after new copy didn't write temporary item")
    try check(try restore.restoreIfOwned(), "Retry after new copy didn't restore")
    try check(board.string(forType: .string) == "user-copy", "Retry overwrote or lost the new user copy")
    try check(try !restore.restoreIfOwned(), "Pending paste stayed active after restoring new user copy")
  }

  @MainActor private static func checkFailedRestoreWhileStillOwned(on board: NSPasteboard) throws {
    board.clearContents()
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let backup = try pasteboardBackup(board)
    let original = board.changeCount
    let incoming1 = try makeItem("temporary-1")
    var failOriginalRestore = true
    let restore = PendingPasteRestore { target, items in
      if failOriginalRestore, items.first?.string(forType: .string) == "original" {
        failOriginalRestore = false
        return false
      }
      return target.writeObjects(items)
    }
    try restore.writeTemporaryItem(
      incoming1, to: board, replacing: original, savedItems: backup)
    try expectFailure(.unknownOutcome) { _ = try restore.restoreIfOwned() }
    let ownedAfterFailure = board.changeCount

    // Another paste arrives while Macuse still owns the clipboard; its backup reflects
    // Macuse's cleared/temporary state, which must not replace the user's original saved items.
    let currentBackup = try pasteboardBackup(board)
    let incoming2 = try makeItem("temporary-2")
    try restore.writeTemporaryItem(
      incoming2, to: board, replacing: ownedAfterFailure, savedItems: currentBackup)
    try check(board.string(forType: .string) == "temporary-2", "Retry while owned didn't write temporary item")
    try check(try restore.restoreIfOwned(), "Retry while owned didn't restore original items")
    try check(board.string(forType: .string) == "original", "Retry while owned lost the original saved items")
    try check(try !restore.restoreIfOwned(), "Pending paste stayed active after restoring original items")
  }

  @MainActor private static func checkUnpreservablePasteboardBackup(on board: NSPasteboard) throws {
    board.clearContents()
    let promised = NSPasteboardItem()
    let provider = EmptyPasteboardProvider()
    try check(
      promised.setDataProvider(provider, forTypes: [.string]),
      "Couldn't prepare promised pasteboard item")
    try check(board.writeObjects([promised]), "Couldn't write promised pasteboard item")
    let promisedCount = board.changeCount
    try check(board.pasteboardItems?.first?.types == [.string], "Promised item types missing")
    try check(
      board.pasteboardItems?.first?.data(forType: .string) == nil,
      "Promised item unexpectedly materialized")
    try expectFailure(.actionFailed) { _ = try pasteboardBackup(board) }
    try check(
      board.changeCount == promisedCount && board.pasteboardItems?.count == 1,
      "Failed backup changed promised pasteboard content")

    // Any unpreservable item refuses the whole backup, even alongside materialized items.
    board.clearContents()
    let ordinary = try makeItem("ordinary")
    let mixedPromised = NSPasteboardItem()
    let mixedProvider = EmptyPasteboardProvider()
    try check(
      mixedPromised.setDataProvider(mixedProvider, forTypes: [.string]),
      "Couldn't prepare mixed promised item")
    try check(board.writeObjects([ordinary, mixedPromised]), "Couldn't write mixed pasteboard items")
    let mixedCount = board.changeCount
    try expectFailure(.actionFailed) { _ = try pasteboardBackup(board) }
    try check(board.changeCount == mixedCount, "Failed mixed backup changed the pasteboard")
  }

  @MainActor private static func checkInterruptedPaste(on board: NSPasteboard, changed: Bool)
    async throws
  {
    board.clearContents()
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let backup = try pasteboardBackup(board)
    let original = board.changeCount
    let incoming = NSPasteboardItem()
    try check(incoming.setString("temporary", forType: .string), "Couldn't prepare temporary text")
    let restore = PendingPasteRestore()
    try restore.writeTemporaryItem(
      incoming, to: board, replacing: original, savedItems: backup)
    let owned = board.changeCount
    try check(owned != original, "Temporary write didn't take ownership")
    try check(board.string(forType: .string) == "temporary", "Temporary write failed")
    if changed {
      board.clearContents()
      try check(board.setString("new copy", forType: .string), "Couldn't write new copy")
      try check(board.changeCount != owned, "New copy didn't take ownership")
    }
    let before = board.changeCount
    await withCheckedContinuation { continuation in
      DispatchQueue.global().async {
        restore.restoreOnDisconnect()
        continuation.resume()
      }
    }
    try check(
      board.string(forType: .string) == (changed ? "new copy" : "original"),
      changed ? "Interrupted restore replaced a newer copy" : "Interrupted restore lost original text")
    try check((board.changeCount == before) == changed, "Unexpected restore write")
    try check(try !restore.restoreIfOwned(), "Pending paste was restored more than once")
  }
}
