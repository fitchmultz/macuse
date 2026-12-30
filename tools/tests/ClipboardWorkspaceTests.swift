import AppKit
import CryptoKit

private final class EmptyPasteboardProvider: NSObject, NSPasteboardItemDataProvider {
  func pasteboard(
    _ pasteboard: NSPasteboard?, item: NSPasteboardItem,
    provideDataForType type: NSPasteboard.PasteboardType
  ) {}
}

@main enum ClipboardWorkspaceTest {
  @MainActor static func main() async throws {
    guard CommandLine.arguments.count >= 2 else {
      throw TestFailure("Expected temporary directory path argument")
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
    else { throw TestFailure("Failed to allocate test bitmap") }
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
      try check(result["accessBehavior"] is String, "Missing access behavior")
    }
    let types = try readClipboard(["format": "types"], from: board)["clipboardData"] as? [[String]]
    guard let item = board.pasteboardItems?.first else {
      throw TestFailure("Expected written pasteboard item")
    }
    try check(types == [item.types.map(\.rawValue)], "Unexpected representation list")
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
    print("Passed named pasteboard formats, item ordering, atomic preparation and private exports")
    try await checkInterruptedPaste(on: board, changed: false)
    try await checkInterruptedPaste(on: board, changed: true)
    try checkFailedRestoreAfterNewCopy(on: board)
    try checkFailedRestoreWhileStillOwned(on: board)
    try checkUnpreservablePasteboardBackup(on: board)
    print(
      "Passed interrupted paste restoration on a background queue and preservation of a newer copy")
    try checkFailureModes(on: board, in: dir, rtfFile: rtfFile, pngFile: pngFile)
    print("Passed clipboard workspace failure-mode and StagedArtifact symlink checks")
  }

  @MainActor private static func checkFailureModes(
    on board: NSPasteboard, in dir: URL, rtfFile: URL, pngFile: URL
  ) throws {
    // 1. Stale originalChangeCount refuses writeTemporaryItem without mutating clipboard.
    board.clearContents()
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let backup = try pasteboardBackup(board)
    let staleCount = board.changeCount
    board.clearContents()
    try check(board.setString("newer", forType: .string), "Couldn't write newer text")
    let restoreStale = PendingPasteRestore()
    let incomingStale = try makeItem("temporary-stale")
    try expectRPCError(.targetChanged, "stale originalChangeCount") {
      try restoreStale.writeTemporaryItem(
        incomingStale, to: board, replacing: staleCount, savedItems: backup)
    }
    try check(board.string(forType: .string) == "newer", "Stale changeCount overwrote newer copy")
    try check(try !restoreStale.restoreIfOwned(), "Stale write left a pending paste restore")

    // 2. Failed writeObjects rolls back to saved items and reports actionFailed.
    board.clearContents()
    try check(board.setString("rollback-orig", forType: .string), "Couldn't write rollback text")
    let rollbackBackup = try pasteboardBackup(board)
    let rollbackOriginal = board.changeCount
    let failingIncoming = try makeItem("temporary-fail")
    let restoreRollback = PendingPasteRestore { target, items in
      if items.first?.string(forType: .string) == "temporary-fail" { return false }
      return target.writeObjects(items)
    }
    do {
      try restoreRollback.writeTemporaryItem(
        failingIncoming, to: board, replacing: rollbackOriginal, savedItems: rollbackBackup)
      throw TestFailure("Expected writeObjects failure to throw")
    } catch let error as RPCError {
      try check(
        error.code == .actionFailed,
        "Expected actionFailed on writeObjects failure, got \(error.code)")
      try check(
        (error.details as? Object)?["dispatched"] as? Bool == true, "Expected dispatched detail")
    }
    try check(
      board.string(forType: .string) == "rollback-orig",
      "Failed writeObjects did not roll back saved pasteboard contents")
    try check(
      try !restoreRollback.restoreIfOwned(), "Rolled-back write left pending restore active")

    // 3. Concurrent second uniquely named pasteboard refusal while first restore is owned.
    let otherBoard = NSPasteboard(name: .init("macuse-test-other-\(UUID().uuidString)"))
    defer { otherBoard.releaseGlobally() }
    board.clearContents()
    try check(board.setString("first-orig", forType: .string), "Couldn't write first board text")
    let firstBackup = try pasteboardBackup(board)
    let firstCount = board.changeCount
    let restoreConcurrent = PendingPasteRestore()
    try restoreConcurrent.writeTemporaryItem(
      try makeItem("first-temp"), to: board, replacing: firstCount, savedItems: firstBackup)
    otherBoard.clearContents()
    try check(
      otherBoard.setString("second-orig", forType: .string), "Couldn't write second board text")
    let secondBackup = try pasteboardBackup(otherBoard)
    let secondCount = otherBoard.changeCount
    try expectRPCError(.actionFailed, "concurrent second pasteboard") {
      try restoreConcurrent.writeTemporaryItem(
        try makeItem("second-temp"), to: otherBoard, replacing: secondCount,
        savedItems: secondBackup)
    }
    try check(
      otherBoard.string(forType: .string) == "second-orig",
      "Refused second pasteboard was mutated")
    try check(try restoreConcurrent.restoreIfOwned(), "First board did not restore after refusal")
    try check(board.string(forType: .string) == "first-orig", "First board lost original text")

    // 4. Invalid readClipboard arguments.
    _ = try writeClipboard(
      ["items": [["text": "hello", "html": "<p>hello</p>", "fileURL": rtfFile.path]]], to: board)
    for format in ["text", "html", "fileURLs"] {
      try expectInvalidArg(
        {
          _ = try readClipboard(
            ["format": format, "outputPath": dir.appendingPathComponent("bad.out").path],
            from: board)
        },
        "outputPath on \(format)")
    }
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

    // 5. Invalid writeClipboard arguments must not mutate the pasteboard.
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

    // 6. StagedArtifact dangling symlink rejection (both destination overwrite:false and staged file).
    let danglingDest = dir.appendingPathComponent("dangling-dest-\(UUID().uuidString)")
    let missingTarget = dir.appendingPathComponent("missing-target-\(UUID().uuidString)")
    try FileManager.default.createSymbolicLink(
      atPath: danglingDest.path, withDestinationPath: missingTarget.path)
    try expectInvalidArg(
      { _ = try StagedArtifact(danglingDest.path, overwrite: false) },
      "dangling symlink destination with overwrite:false")

    let stagedDest = dir.appendingPathComponent("staged-symlink-out-\(UUID().uuidString)")
    try expectRPCError(.actionFailed, "publish dangling symlink in staging dir") {
      let stage = try StagedArtifact(stagedDest.path, overwrite: true)
      try FileManager.default.createSymbolicLink(
        atPath: stage.file.path, withDestinationPath: missingTarget.path)
      _ = try stage.publish()
    }
    try check(
      !FileManager.default.fileExists(atPath: stagedDest.path),
      "Rejected symlink publish created destination")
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
    try expectRPCError(.unknownOutcome) { _ = try restore.restoreIfOwned() }
    try check(
      board.changeCount != tempCount, "Failed restore should have taken ownership via clearContents"
    )

    // A new user copy advances changeCount past Macuse's failed restore generation.
    board.clearContents()
    try check(board.setString("user-copy", forType: .string), "Couldn't write new user copy")
    let userBackup = try pasteboardBackup(board)
    let userCount = board.changeCount
    let incoming2 = try makeItem("temporary-2")
    try restore.writeTemporaryItem(
      incoming2, to: board, replacing: userCount, savedItems: userBackup)
    try check(
      board.string(forType: .string) == "temporary-2",
      "Retry after new copy didn't write temporary item")
    try check(try restore.restoreIfOwned(), "Retry after new copy didn't restore")
    try check(
      board.string(forType: .string) == "user-copy", "Retry overwrote or lost the new user copy")
    try check(
      try !restore.restoreIfOwned(), "Pending paste stayed active after restoring new user copy")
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
    try expectRPCError(.unknownOutcome) { _ = try restore.restoreIfOwned() }
    let ownedAfterFailure = board.changeCount

    // Another paste arrives while Macuse still owns the clipboard; its backup reflects
    // Macuse's cleared/temporary state, which must not replace the user's original saved items.
    let currentBackup = try pasteboardBackup(board)
    let incoming2 = try makeItem("temporary-2")
    try restore.writeTemporaryItem(
      incoming2, to: board, replacing: ownedAfterFailure, savedItems: currentBackup)
    try check(
      board.string(forType: .string) == "temporary-2",
      "Retry while owned didn't write temporary item")
    try check(try restore.restoreIfOwned(), "Retry while owned didn't restore original items")
    try check(
      board.string(forType: .string) == "original",
      "Retry while owned lost the original saved items")
    try check(
      try !restore.restoreIfOwned(), "Pending paste stayed active after restoring original items")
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
    try expectRPCError(.actionFailed) { _ = try pasteboardBackup(board) }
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
    try check(
      board.writeObjects([ordinary, mixedPromised]), "Couldn't write mixed pasteboard items")
    let mixedCount = board.changeCount
    try expectRPCError(.actionFailed) { _ = try pasteboardBackup(board) }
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
      changed
        ? "Interrupted restore replaced a newer copy" : "Interrupted restore lost original text")
    try check((board.changeCount == before) == changed, "Unexpected restore write")
    try check(try !restore.restoreIfOwned(), "Pending paste was restored more than once")
  }
}
