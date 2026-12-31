import AppKit
import os

extension NativeObservationTest {
  static func checkBrowserPageEvents() throws {
    try require(RPCRequest("browser_page", ["mutating": false]).isRead)
    for invalidOrMutating: Object in [
      [:], ["mutating": true], ["mutating": 0], ["mutating": "false"],
    ] {
      try require(!RPCRequest("browser_page", invalidOrMutating).isRead)
    }
    // Inspect the actual Apple Event descriptors without sending them.
    let target = NSAppleEventDescriptor(processIdentifier: getpid())
    let tab = NSAppleEventDescriptor(int32: 17)
    let script = "JSON.stringify({title:'🧭'})"
    let direct = NSHFSTypeCodeFromFileType("'----'")
    let chromium = BrowserFamily.chromium.pageEvent(target: target, tab: tab, script: script)
    try require(
      chromium.eventClass == NSHFSTypeCodeFromFileType("'CrSu'")
        && chromium.eventID == NSHFSTypeCodeFromFileType("'ExJa'"))
    try require(chromium.paramDescriptor(forKeyword: direct)?.int32Value == 17)
    try require(
      chromium.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'JvSc'"))?.stringValue
        == script)
    let safari = BrowserFamily.safari.pageEvent(target: target, tab: tab, script: script)
    try require(
      safari.eventClass == NSHFSTypeCodeFromFileType("'sfri'")
        && safari.eventID == NSHFSTypeCodeFromFileType("'dojs'"))
    try require(safari.paramDescriptor(forKeyword: direct)?.stringValue == script)
    try require(
      safari.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'dcnm'"))?.int32Value == 17)

    try require(
      BrowserFamily.safari.pagePermissionHint(8)?.contains("Show features for web developers")
        == true)
    try require(BrowserFamily.chromium.pagePermissionHint(8) == nil)
    try require(BrowserFamily.chromium.pagePermissionHint(12)?.contains("macuse_list") == true)
    try require(BrowserFamily.chromium.pagePermissionHint(13) != nil)
    for status in [-1728, -1719, -600] {
      try require(browserTargetError(status)?.code == .targetNotFound)
    }
    try require(browserTargetError(-1712) == nil, "Timeout does not prove target disappeared")
    try expectRPCError(.unknownOutcome, "missing page mutation reply") {
      _ = try browserPageReply(.null(), mutating: true)
    }
    try expectRPCError(.actionFailed, "missing page read reply") {
      _ = try browserPageReply(.null(), mutating: false)
    }
  }

  static func checkBrowserMetadata() async throws {
    try checkBrowserPageEvents()
    for (pid, expected): (pid_t, ErrorCode) in [
      (getpid(), .targetChanged), (Int32.max, .targetNotFound),
    ] {
      let (result, sent) = await browserWork { op in
        try op.checkTarget(pid: pid, birth: "stale", mutating: true)
      }
      try require(!sent)
      try expectRPCError(expected, "Browser identity changed before sending event") {
        try result.get()
      }
    }

    // BrowserScan admission, deduplication, truncation, URL source fallback, and deadline expiry.
    let tinySnapshot = try axWalkLimits(["maxDepth": 1, "maxElements": 1])
    var scan = BrowserScan(maxDepth: tinySnapshot.maxDepth)
    for pid in 1...4000 {
      try require(scan.admit(AXUIElementCreateApplication(pid_t(pid)), depth: 24))
    }
    try require(scan.admit(AXUIElementCreateApplication(2), depth: 24))
    try require(!scan.truncated && scan.walked.isEmpty)
    scan.webAreaUrls = ["https://example.com/"]
    try require(scan.result(document: nil)["urlSource"] as? String == "AXURL")
    try require(!scan.admit(AXUIElementCreateApplication(4001), depth: 1))
    try require(scan.truncated && scan.result(document: nil)["url"] is NSNull)
    try require(
      scan.result(document: "https://example.com/")["urlSource"] as? String == "AXDocument")
    var expiredTabs = BrowserScan(maxDepth: 1, maxElements: 1, deadline: .now)
    expiredTabs.roleTabs = [AXUIElementCreateApplication(getpid())]
    let partial = expiredTabs.result(document: nil)
    try require(
      partial["truncated"] as? Bool == true && (partial["tabs"] as? [Object])?.isEmpty == true)

    // Window correlation across rounding, Spaces indices, native vs suffixed Chromium titles,
    // audio decorations, RTL titles, and ambiguity rejection.
    let frame = CGRect(x: -1210, y: 88, width: 1024, height: 768)
    let url = "https://example.com/"
    func sig(
      index: Int = 2, bounds: CGRect = frame, url: String = url, title: String = "Example",
      nativeTitle: String? = nil, activeTabTitle: String? = nil
    ) -> BrowserWindowSignature {
      BrowserWindowSignature(
        index: index, bounds: bounds, url: url, title: title, nativeTitle: nativeTitle,
        activeTabTitle: activeTabTitle)
    }
    let target = sig()
    let firstOnScreen = sig(index: 1)
    let moved = sig(bounds: frame.offsetBy(dx: 8, dy: 0))
    let otherTab = sig(url: "https://other.example/")
    let renamed = sig(title: "Other")
    let rounded = sig(bounds: frame.offsetBy(dx: 1, dy: -1))
    let chromiumWithNative = sig(
      title: "Example - Google Chrome - Personal", nativeTitle: "Example")
    let chromiumWithoutNative = sig(title: "Example - Google Chrome - Personal")
    let chromiumAudioAX = sig(title: "Example - Audio playing - Google Chrome")
    let chromiumRtlAX = sig(title: "Google Chrome - Example")
    let audioCandidate = sig(title: "Example \u{1F50A}", activeTabTitle: "Example")

    for (query, candidates, expectedIndex) in [
      (target, [otherTab, rounded], 1),
      (target, [firstOnScreen, moved, otherTab, renamed], 0),
      (chromiumWithNative, [otherTab, target], 1),
      (chromiumWithoutNative, [otherTab, target], 1),
      (chromiumAudioAX, [otherTab, audioCandidate], 1),
      (chromiumRtlAX, [otherTab, target], 1),
    ] {
      try require(try correlatedBrowserWindow(query, candidates) == expectedIndex)
    }
    let rejectedCorrelations:
      [(String, BrowserWindowSignature, [BrowserWindowSignature], ErrorCode)] =
        [
          ("changed bounds/url/title", target, [moved, otherTab, renamed], .targetChanged),
          ("ambiguous rounded duplicate", target, [target, rounded], .ambiguousTarget),
          (
            "different index across Spaces", firstOnScreen, [firstOnScreen, target],
            .ambiguousTarget
          ),
          (
            "native title requires exact equality", chromiumWithNative,
            [sig(title: "Example - Google Chrome - Personal")], .targetChanged
          ),
          (
            "empty or mismatched native title", chromiumWithoutNative, [sig(title: ""), renamed],
            .targetChanged
          ),
          (
            "suffixed title still ambiguous across Spaces", chromiumWithoutNative,
            [firstOnScreen, target], .ambiguousTarget
          ),
        ]
    for (label, query, candidates, expected) in rejectedCorrelations {
      try expectRPCError(expected, label) { _ = try correlatedBrowserWindow(query, candidates) }
    }

    // Browser scripting budgets, request-wide deadline sharing, and Apple Event timeout ticks.
    let t0 = DispatchTime(uptimeNanoseconds: 10_000_000_000)
    let d2000 = requestWorkDeadline(2_000, now: t0)
    let budgetCases: [(Bool, DispatchTime?, DispatchTime, Int?)] = [
      (false, nil, t0, 4_000),
      (true, nil, t0, 30_000),
      (false, d2000, t0, 1_500),
      (false, d2000, t0 + .milliseconds(1_200), 300),
      (false, d2000, t0 + .milliseconds(1_500), nil),
      (false, requestWorkDeadline(400, now: t0), t0, 300),
      (false, requestWorkDeadline(10_000, now: t0), t0, 9_500),
    ]
    for (prompt, deadline, now, expected) in budgetCases {
      try require(
        browserWorkBudgetMs(prompt: prompt, requestDeadline: deadline, now: now) == expected)
    }
    // AESendMessage takes 60 ticks/s; zero would disable its timeout.
    let distant = try requireValue(requestWorkDeadline((1 << 53) - 1, now: t0))
    for (until, expected): (DispatchTime, Int) in [
      (t0 - .milliseconds(1), 1),
      (t0 + .milliseconds(1), 1),
      (t0 + .milliseconds(999), 59),
      (t0 + .milliseconds(1_250), 75),
      (distant, 1_106_804_643_822),
    ] {
      try require(browserTimeoutTicks(until: until, now: t0) == expected)
    }
    let (expiredResult, expiredSent) = await browserWork(
      requestDeadline: DispatchTime.now() - .milliseconds(10)
    ) { _ in
      throw TestFailure("Expired request deadline must refuse before running browser work")
    }
    try require(!expiredSent)
    try expectRPCError(.actionFailed, "expired browser request deadline") {
      try expiredResult.get()
    }
    try await checkBrowserCancellation()
    print("Passed offline browser scan and window correlation")
  }

  static func checkBrowserCancellation() async throws {
    for mutating in [false, true] {
      let release = DispatchSemaphore(value: 0)
      let (started, signal) = AsyncStream<BrowserOperation>.makeStream()
      let task = Task {
        await browserWork(prompt: !mutating) { operation in
          try operation.check(mutating: mutating)
          signal.yield(operation)
          signal.finish()
          guard release.wait(timeout: .now() + 3) == .success else {
            throw TestFailure("Browser cancellation did not release the caller")
          }
          try operation.check()
        }
      }
      defer {
        task.cancel()
        release.signal()
      }
      for await operation in started {
        if mutating {
          task.cancel()
          release.signal()
        } else {
          var position = CGPoint.zero
          var reads = [String]()
          do {
            _ = try axFrame(
              check: { try operation.check() },
              read: { key in
                reads.append(key)
                task.cancel()
                return AXValueCreate(.cgPoint, &position)
              })
            throw TestFailure("Cancelled browser scan continued")
          } catch is CancellationError {}
          try require(reads == [kAXPositionAttribute])
        }
        let (result, sent) = await task.value
        try require(sent == mutating)
        if mutating {
          try result.get()
        } else {
          release.signal()
          guard case .failure(is CancellationError) = result else {
            throw TestFailure("Expected the pending browser read to cancel")
          }
        }
      }
    }
  }
}
