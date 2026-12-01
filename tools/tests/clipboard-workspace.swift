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
  @MainActor static func main() throws {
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
    for (format, expected) in [("rtf", rtf), ("png", png)] {
      let output = dir.appendingPathComponent("export.\(format)")
      let request: Object = ["format": format, "outputPath": output.path]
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
      try expectFailure(.invalidArgument) { _ = try readClipboard(request, from: board) }
      try check(try Data(contentsOf: output) == sentinel, "Export overwrote existing file")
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
  }
}
