import AppKit
import CryptoKit

@main enum ClipboardWorkspaceTests {
  @MainActor static func main() async throws {
    let dir = URL(fileURLWithPath: try requireValue(CommandLine.arguments.dropFirst().first))
    try await checkRestoration()
    let board = NSPasteboard(name: .init("macuse-test-\(UUID().uuidString)"))
    defer { board.releaseGlobally() }
    let rtf = Data(#"{\rtf1\ansi exact bytes}"#.utf8)
    guard
      let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 1,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)
    else { throw TestFailure("Failed to allocate test bitmap") }
    for x in 0..<2 { bitmap.setColor(.black, atX: x, y: 0) }
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
      throw TestFailure("Failed to encode test PNG")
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
      try check(
        try requireField(result, "clipboardData", as: String.self, format) == expected,
        "Incorrect \(format)")
      try check(result["accessBehavior"] is String, "Missing clipboard access behavior")
    }
    let types = try readClipboard(["format": "types"], from: board)["clipboardData"] as? [[String]]
    guard let item = board.pasteboardItems?.first else {
      throw TestFailure("Expected written pasteboard item")
    }
    let actualTypes = item.types.map(\.rawValue)
    let requiredTypes = Set(
      [NSPasteboard.PasteboardType.string, .html, .rtf, .png].map(\.rawValue))
    try check(types == [actualTypes], "Unexpected representation list")
    try check(
      requiredTypes.isSubset(of: Set(actualTypes)),
      "Missing required pasteboard representations")
    guard let first = item.types.first else {
      throw TestFailure("Expected at least one pasteboard representation type")
    }
    let automatic = try readClipboard(["format": "base64"], from: board)
    try check(
      try requireField(automatic, "uti", as: String.self, "automatic") == first.rawValue,
      "Wrong default UTI")
    try check(
      try requireField(automatic, "clipboardData", as: String.self, "automatic")
        == item.data(forType: first)?.base64EncodedString(),
      "Default representation changed bytes")
    let explicit = try readClipboard(
      ["format": "base64", "uti": NSPasteboard.PasteboardType.html.rawValue], from: board)
    try check(
      try requireField(explicit, "encoding", as: String.self, "explicit") == "base64",
      "Explicit UTI ignored format")
    try check(
      try requireField(explicit, "clipboardData", as: String.self, "explicit")
        == item.data(forType: .html)?.base64EncodedString(),
      "Explicit representation changed bytes")
    let inline = try requireField(
      try readClipboard(["format": "png"], from: board), "screenshot", as: Object.self, "inline png"
    )
    try check(
      try requireField(inline, "base64", as: String.self, "inline png")
        == png.base64EncodedString(),
      "Inline PNG changed bytes")
    try check(
      try requireField(inline, "mimeType", as: String.self, "inline png") == "image/png",
      "Missing inline PNG MIME type")
    try check(
      try requireField(inline, "width", as: Int.self, "inline png") == 2
        && requireField(inline, "height", as: Int.self, "inline png") == 1,
      "Wrong inline dimensions")
    for (format, expected) in [("rtf", rtf), ("png", png)] {
      let output = dir.appendingPathComponent("export.\(format)")
      var request: Object = [
        "format": format, "cwd": dir.path, "outputPath": output.lastPathComponent,
      ]
      let result = try readClipboard(request, from: board)
      let receipt = try requireField(result, "artifact", as: Object.self, format)
      try check(result["clipboardData"] == nil, "Export returned inline bytes")
      try check(try Data(contentsOf: output) == expected, "Export changed bytes")
      try check(
        try requireField(receipt, "bytes", as: Int.self, format) == expected.count,
        "Wrong byte count")
      let digest = SHA256.hash(data: expected).map { String(format: "%02x", $0) }.joined()
      try check(
        try requireField(receipt, "sha256", as: String.self, format) == digest, "Wrong digest")
      let attributes = try FileManager.default.attributesOfItem(atPath: output.path)
      try check(attributes[.posixPermissions] as? Int == 0o600, "Export is not private")
      if format == "png" {
        try check(
          try requireField(receipt, "width", as: Int.self, format) == 2
            && requireField(receipt, "height", as: Int.self, format) == 1,
          "Wrong dimensions")
      }
      if format != "png" { continue }
      let sentinel = Data("already here".utf8)
      try sentinel.write(to: output)
      request["overwrite"] = false
      try expectRPCError(.invalidArgument) { _ = try readClipboard(request, from: board) }
      try check(try Data(contentsOf: output) == sentinel, "Export overwrote existing file")
      request["overwrite"] = nil
      _ = try readClipboard(request, from: board)
      try check(try Data(contentsOf: output) == expected, "Default export didn't replace the file")
    }
    let before = board.changeCount
    try expectRPCError(.invalidArgument) {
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
    try expectRPCError(.targetNotFound) { _ = try readClipboard(["format": "html"], from: board) }
    try checkValidation(on: board, in: dir, rtfFile: rtfFile, pngFile: pngFile)
    try checkSymlinks(in: dir)
    print("Passed clipboard workspace")
  }

  private static func checkValidation(
    on board: NSPasteboard, in dir: URL, rtfFile: URL, pngFile: URL
  ) throws {
    _ = try writeClipboard(
      ["items": [["text": "hello", "html": "<p>hello</p>", "fileURL": rtfFile.path]]], to: board)
    try expectInvalidArg(
      {
        _ = try readClipboard(
          ["format": "html", "outputPath": dir.appendingPathComponent("bad.out").path],
          from: board)
      },
      "outputPath on text representation")
    for badIndex: Any in [-1, 1.5, "0", true] {
      try expectInvalidArg(
        { _ = try readClipboard(["format": "text", "itemIndex": badIndex], from: board) },
        "bad itemIndex \(badIndex)")
    }
    try expectRPCError(.targetNotFound, "out-of-bounds itemIndex") {
      _ = try readClipboard(["format": "text", "itemIndex": 99], from: board)
    }
    try expectInvalidArg(
      { _ = try readClipboard(["uti": ""], from: board) },
      "empty uti")
    try expectInvalidArg(
      { _ = try readClipboard(["format": "unknown_format"], from: board) },
      "unknown format")

    let changeBeforeInvalidWrites = board.changeCount
    let invalidWrites: [Object] = [
      [:],
      ["items": [] as [Object]],
      ["items": [[:] as Object]],
      ["items": [["unknownKey": "value"]]],
      ["items": [["text": 42]]],
      ["items": [["fileURL": "https://example.com/file.txt"]]],
      ["items": [["rtfPath": pngFile.path]]],
    ]
    for invalid in invalidWrites {
      try expectInvalidArg(
        { _ = try writeClipboard(invalid, to: board) }, "invalid writeClipboard \(invalid)")
    }
    try expectRPCError(.targetNotFound, "missing pngPath") {
      _ = try writeClipboard(
        ["items": [["pngPath": dir.appendingPathComponent("does-not-exist.png").path]]], to: board)
    }
    try check(
      board.changeCount == changeBeforeInvalidWrites,
      "Invalid writeClipboard call mutated pasteboard")
  }

  private static func checkSymlinks(in dir: URL) throws {
    let danglingDest = dir.appendingPathComponent("dangling-dest")
    let missingTarget = dir.appendingPathComponent("missing-target")
    try FileManager.default.createSymbolicLink(
      atPath: danglingDest.path, withDestinationPath: missingTarget.path)
    try expectInvalidArg(
      { _ = try StagedArtifact(danglingDest.path, overwrite: false) },
      "dangling symlink destination with overwrite:false")

    let stagedDest = dir.appendingPathComponent("staged-symlink-out")
    try expectRPCError(.actionFailed, "publish dangling symlink in staging dir") {
      let stage = try StagedArtifact(stagedDest.path, overwrite: true)
      try FileManager.default.createSymbolicLink(
        atPath: stage.file.path, withDestinationPath: missingTarget.path)
      _ = try stage.publish()
    }
    try check(
      try !FileManager.default.contentsOfDirectory(atPath: dir.path).contains(
        stagedDest.lastPathComponent),
      "Rejected symlink publish created destination")
  }
}
