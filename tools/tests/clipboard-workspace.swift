import AppKit
import CryptoKit

private struct TestFailure: Error { let message: String }

private func check(_ truth: @autoclosure () throws -> Bool, _ message: String) throws {
  if try !truth() { throw TestFailure(message: message) }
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
    let board = NSPasteboard(name: .init("macuse-test-\(UUID().uuidString)"))
    defer { board.releaseGlobally() }
    let dir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let rtf = Data(#"{\rtf1\ansi exact bytes}"#.utf8)
    let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 1,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0)!
    let png = bitmap.representation(using: .png, properties: [:])!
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
      try check(result["clipboardData"] as? String == expected, "Incorrect \(format)")
      try check(result["accessBehavior"] is String, "Missing access behavior")
    }
    let types = try readClipboard(["format": "types"], from: board)["clipboardData"] as? [[String]]
    let item = board.pasteboardItems!.first!
    try check(types == [item.types.map(\.rawValue)], "Unexpected representation list")
    let first = item.types.first!
    let automatic = try readClipboard(["format": "base64"], from: board)
    try check(automatic["uti"] as? String == first.rawValue, "Wrong default UTI")
    try check(
      automatic["clipboardData"] as? String == item.data(forType: first)?.base64EncodedString(),
      "Default representation changed bytes")
    let explicit = try readClipboard(
      ["format": "base64", "uti": NSPasteboard.PasteboardType.html.rawValue], from: board)
    try check(explicit["encoding"] as? String == "base64", "Explicit UTI ignored format")
    try check(
      explicit["clipboardData"] as? String == item.data(forType: .html)?.base64EncodedString(),
      "Explicit representation changed bytes")
    let inline = try readClipboard(["format": "png"], from: board)["screenshot"] as? Object
    try check(inline?["base64"] as? String == png.base64EncodedString(), "Inline PNG changed bytes")
    try check(inline?["mimeType"] as? String == "image/png", "Missing inline PNG MIME type")
    try check(inline?["width"] as? Int == 2 && inline?["height"] as? Int == 1, "Wrong inline dimensions")
    for (format, expected) in [("rtf", rtf), ("png", png)] {
      let output = dir.appendingPathComponent("export.\(format)")
      var request: Object = ["format": format, "cwd": dir.path, "outputPath": output.lastPathComponent]
      let result = try readClipboard(request, from: board)
      let receipt = result["artifact"] as? Object
      try check(result["clipboardData"] == nil, "Export returned inline bytes")
      try check(try Data(contentsOf: output) == expected, "Export changed bytes")
      try check(receipt?["bytes"] as? Int == expected.count, "Wrong byte count")
      let digest = SHA256.hash(data: expected).map { String(format: "%02x", $0) }.joined()
      try check(receipt?["sha256"] as? String == digest, "Wrong digest")
      let attributes = try FileManager.default.attributesOfItem(atPath: output.path)
      try check(attributes[.posixPermissions] as? Int == 0o600, "Export is not private")
      if format == "png" {
        try check(
          receipt?["width"] as? Int == 2 && receipt?["height"] as? Int == 1, "Wrong dimensions")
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
    print("Passed interrupted paste restoration on a background queue and preservation of a newer copy")
  }

  @MainActor private static func checkInterruptedPaste(on board: NSPasteboard, changed: Bool)
    async throws
  {
    board.clearContents()
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let original = board.changeCount
    let saved = NSPasteboardItem()
    try check(saved.setString("original", forType: .string), "Couldn't prepare original text")
    let incoming = NSPasteboardItem()
    try check(incoming.setString("temporary", forType: .string), "Couldn't prepare temporary text")
    let restore = PendingPasteRestore()
    try restore.writeTemporaryItem(incoming, to: board, replacing: original, savedItems: [saved])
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
