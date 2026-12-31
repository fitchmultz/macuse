import AppKit
import os

func rowSlice(_ rows: [AXReference], _ range: Range<Int>) -> [AXUIElement] {
  guard range.lowerBound >= 0, range.upperBound <= rows.count else {
    fatalError("Invalid slice \(range) for \(rows.count) fixture rows")
  }
  return rows[range].map(\.wrappedValue)
}

func requireRows(_ page: Object, file: StaticString = #fileID, line: UInt = #line) throws
  -> [Object]
{
  try requireValue(page["rows"] as? [Object], file: file, line: line)
}

func axErrorValue(_ error: AXError) throws -> AXValue {
  var code = error
  return try requireValue(AXValueCreate(.axError, &code))
}

func makeWindow(
  pid: pid_t = getpid(),
  birth: String = "fixture",
  el: AXUIElement? = nil,
  id: CGWindowID? = 7,
  cg: CGEntry? = nil,
  role: String = kAXWindowRole,
  title: String? = nil,
  document: String? = nil,
  frame: CGRect? = nil,
  minimized: Bool = false,
  focused: Bool = false,
  main: Bool = false,
  parentWindowId: CGWindowID? = nil,
  parentEl: AXUIElement? = nil,
  isOnDisplay: Bool = true
) -> NativeWindow {
  NativeWindow(
    app: NativeApp(pid: pid), birth: birth, el: el ?? AXUIElementCreateApplication(pid), id: id,
    cg: cg, role: role, title: title, document: document, frame: frame, minimized: minimized,
    focused: focused, main: main, parentWindowId: parentWindowId, parentEl: parentEl,
    isOnDisplay: isOnDisplay)
}

func makeStoredElement(
  el: AXUIElement,
  role: String = kAXButtonRole,
  enabled: Bool? = true,
  secure: Bool = false,
  inWebArea: Bool = false,
  hostPid: pid_t = getpid(),
  remoteBirths: inout [pid_t: String?]
) -> StoredElement {
  StoredElement(
    el: el, role: role, enabled: enabled, secure: secure, inWebArea: inWebArea,
    hostPid: hostPid, remoteBirths: &remoteBirths)
}

@MainActor final class ManagedTestProcess {
  let process = Process()
  private let exited = DispatchGroup()
  private var started = false

  func run(executablePath: String, arguments: [String]) throws {
    process.executableURL = URL(fileURLWithPath: executablePath)
    process.arguments = arguments
    // Process.waitUntilExit() pumps RunLoop.current and can hang after isRunning becomes false.
    let exited = self.exited
    process.terminationHandler = { _ in exited.leave() }
    exited.enter()
    do {
      try process.run()
      started = true
    } catch {
      process.terminationHandler = nil
      exited.leave()
      throw error
    }
  }

  static func spawnSleeper() throws -> ManagedTestProcess {
    let helper = ManagedTestProcess()
    try helper.run(executablePath: "/bin/sleep", arguments: ["30"])
    return helper
  }

  func terminateAndWait() {
    guard started else { return }
    started = false
    if process.isRunning {
      process.terminate()
    }
    if exited.wait(timeout: .now() + .seconds(2)) != .success {
      let pid = process.processIdentifier
      if pid > 1 {
        kill(pid, SIGKILL)
      }
      _ = exited.wait(timeout: .now() + .seconds(2))
    }
  }
}

@main @MainActor enum NativeObservationTest {
  static func main() async {
    do {
      try await run()
    } catch {
      FileHandle.standardError.write(Data("\(error)\n".utf8))
      exit(EXIT_FAILURE)
    }
  }

  private static func printObserveOptionKeys() throws {
    let payload = try JSONSerialization.data(withJSONObject: [
      "allowed": allowedObserveOptionKeys.sorted(),
      "ax": axObserveOptionKeys.sorted(),
    ])
    print("OBSERVE_OPTION_KEYS=" + String(decoding: payload, as: UTF8.self))
  }

  private static func run() async throws {
    try await SetValueTest.run()
    try await WaitConditionsTest.run()
    try await checkPermissionPrompts()
    try checkApplicationURLs()
    try checkAppFiltersAndLaunches()
    try checkLaunchBundles()
    try await checkInputRouting()
    try await checkBackgroundDrags()
    try await checkShortcutCancellation()
    try await checkShortcutPostExitPipeDrain()
    try checkDisplayRects()
    try checkWindowTiles()
    try checkWindowVisibility()
    try checkNestedSurfaces()
    try checkListQuery()
    try checkInactiveWindowHandles()
    try checkFocusSampling()
    try checkFocusTrace()
    try checkAXLines()
    try await checkTableRows()
    try checkElementProcessPins()
    try checkPreDispatchActValidation()
    try checkSurfaceSettleWatchArming()
    try await checkBrowserMetadata()
    try checkRemoteViewDiagnostics()
    try checkCloseSheetConfirmation()
    try checkTextMatchingAndFilters()
    try checkWaitPredicates()
    try await checkLiveActionRefs()
    try checkLiveCrops()
    try await checkRecycledRows()
    try await checkVisualDrags()
    try checkVisualPointers()
    try await checkOCRPresentationRetry()
    try await checkLiveLookupTransitions()
    try checkOuterTableLookup()
    try printObserveOptionKeys()
    try await checkWalkBudgetsAndTruncation()
    try await checkTimedOutDiff()
    try checkSurfaceFixes()
    print(
      "Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs"
    )
    print("NATIVE_OBSERVATION_SUITE_COMPLETE")
  }
}
