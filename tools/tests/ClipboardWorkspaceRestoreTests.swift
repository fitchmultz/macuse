import AppKit

private final class EmptyPasteboardProvider: NSObject, NSPasteboardItemDataProvider {
  func pasteboard(
    _ pasteboard: NSPasteboard?, item: NSPasteboardItem,
    provideDataForType type: NSPasteboard.PasteboardType
  ) {}
}

extension ClipboardWorkspaceTests {
  @MainActor static func checkRestoration() async throws {
    for changed in [false, true] {
      try await checkInterruptedPaste(changed: changed)
    }
    try checkStaleWrite()
    try checkFailedWrite()
    try checkOverlappingBoards()
    for newerCopy in [false, true] {
      try checkRetryAfterFailedRestore(newerCopy: newerCopy)
    }
    try checkUnpreservablePasteboardBackup()
  }

  private static func makeBoard() -> NSPasteboard {
    NSPasteboard(name: .init("macuse-test-\(UUID().uuidString)"))
  }

  @MainActor private static func checkStaleWrite() throws {
    let board = makeBoard()
    defer { board.releaseGlobally() }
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
  }

  @MainActor private static func checkFailedWrite() throws {
    let board = makeBoard()
    defer { board.releaseGlobally() }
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
  }

  @MainActor private static func checkOverlappingBoards() throws {
    let board = makeBoard()
    let otherBoard = makeBoard()
    defer {
      board.releaseGlobally()
      otherBoard.releaseGlobally()
    }
    try check(board.setString("first-orig", forType: .string), "Couldn't write first board text")
    let firstBackup = try pasteboardBackup(board)
    let firstCount = board.changeCount
    let restoreConcurrent = PendingPasteRestore()
    try restoreConcurrent.writeTemporaryItem(
      try makeItem("first-temp"), to: board, replacing: firstCount, savedItems: firstBackup)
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
  }

  @MainActor private static func makeItem(_ value: String) throws -> NSPasteboardItem {
    let item = NSPasteboardItem()
    try check(item.setString(value, forType: .string), "Couldn't prepare pasteboard item")
    return item
  }

  @MainActor private static func checkRetryAfterFailedRestore(newerCopy: Bool) throws {
    let board = makeBoard()
    defer { board.releaseGlobally() }
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let backup = try pasteboardBackup(board)
    let original = board.changeCount
    var failOriginalRestore = true
    let restore = PendingPasteRestore { target, items in
      if failOriginalRestore, items.first?.string(forType: .string) == "original" {
        failOriginalRestore = false
        return false
      }
      return target.writeObjects(items)
    }
    try restore.writeTemporaryItem(
      try makeItem("temporary"), to: board, replacing: original, savedItems: backup)
    let temporaryCount = board.changeCount
    try expectRPCError(.unknownOutcome) { _ = try restore.restoreIfOwned() }
    try check(board.changeCount != temporaryCount, "Failed restore didn't advance changeCount")

    if newerCopy {
      board.clearContents()
      try check(board.setString("user-copy", forType: .string), "Couldn't write new user copy")
    }
    let currentCount = board.changeCount
    let currentBackup = try pasteboardBackup(board)
    try restore.writeTemporaryItem(
      try makeItem("retry"), to: board, replacing: currentCount, savedItems: currentBackup)
    try check(board.string(forType: .string) == "retry", "Retry didn't write temporary text")
    try check(try restore.restoreIfOwned(), "Retry didn't restore its saved clipboard")
    try check(
      board.string(forType: .string) == (newerCopy ? "user-copy" : "original"),
      "Retry lost the user's clipboard (newer copy: \(newerCopy))")
    try check(try !restore.restoreIfOwned(), "Pending state survived successful restoration")
  }

  @MainActor private static func checkUnpreservablePasteboardBackup() throws {
    let board = makeBoard()
    defer { board.releaseGlobally() }
    let promised = NSPasteboardItem()
    let provider = EmptyPasteboardProvider()
    try check(
      promised.setDataProvider(provider, forTypes: [.string]),
      "Couldn't prepare promised pasteboard item")
    try check(
      board.writeObjects([try makeItem("ordinary"), promised]), "Couldn't write mixed items")
    let count = board.changeCount
    try expectRPCError(.actionFailed) { _ = try pasteboardBackup(board) }
    try check(board.changeCount == count, "Failed backup mutated clipboard")
  }

  @MainActor private static func checkInterruptedPaste(changed: Bool) async throws {
    let board = makeBoard()
    defer { board.releaseGlobally() }
    try check(board.setString("original", forType: .string), "Couldn't write original text")
    let backup = try pasteboardBackup(board)
    let original = board.changeCount
    let incoming = try makeItem("temporary")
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
