import AppKit

@MainActor func observe(
  _ p: Object, _ store: SnapshotStore, pinned: NativeWindow? = nil
) async throws -> PendingObservation {
  PendingObservation(fields: [:], snapshot: nil)
}

#if MACUSE_OFFLINE_TESTS
  @MainActor enum WaitConditionsTest {
    static func waitElement(_ el: AXUIElement, _ role: String) -> WaitElement {
      var births = [pid_t: String?]()
      return .window(
        StoredElement(
          el: el, role: role, enabled: true, secure: false, inWebArea: false,
          hostPid: axPid(el) ?? 0, remoteBirths: &births))
    }

    static func run() async throws {
      try checkWindowTitleAndURLPredicates()
      try checkInternationalURLs()
      try checkBrowserActiveURL()
      try checkAnyOfParsingAndValidation()
      try checkOCRConditions()
      try await checkOCRWindowRecheck()
      try await checkOCRWaits()
      try await checkMixedOCRWaits()
      try checkScopedElements()
      try await checkWaitWinnerRefs()
      try await checkUIChanged()
      try await checkWindowReadiness()
      try await checkRefAbsence()
      try checkScopedMenuRefs()
      try await checkWindowTitleSelection()
      try await checkPredicateAndStandaloneWaitValidation()
      try await checkWaitSteps()
      try await checkClipboardWaits()
      try await checkQueuedWait()
      try await checkWindowAbsent()
      try checkMultiPredicateSurfaceEvaluation()
      try checkSurfaceMixedRefAndReflessProbe()
      try checkWaitProbeDeadlineSettlement()
      try await checkCaptureCancellation()
      try checkScreenshotWindowPin()
      try checkImageOnlyWindow()
      try await checkShareableContentCancellation()
      try await checkMultiPredicateTreeAndDeadlines()
      try checkFallbackPollBackoff()
      print(
        "Passed window_title, window_url, anyOf validation, and single-pass multi-predicate waits")
    }

    private static func checkFallbackPollBackoff() throws {
      let parsed = try ParsedWaitCondition([
        "kind": "anyOf",
        "conditions": [
          ["kind": "element_present", "role": "AXButton", "text": "Press", "matchMode": "exact"],
          ["kind": "element_enabled", "role": "AXButton"],
        ],
      ])
      let branches = parsed.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      let normal = [try requireValue(branches.first)]
      let start = ContinuousClock.now
      let interval = Duration.milliseconds(150)
      func poll(
        idle: Duration = .seconds(1), remaining: Duration = .seconds(10),
        explicit: Duration? = nil, watched: Bool = true, enabled: Bool = false
      ) throws -> Duration {
        let now = start + idle
        let next = nextWaitPoll(
          after: now, idleSince: start, deadline: now + remaining, interval: explicit ?? interval,
          explicitInterval: explicit != nil, hasAXWatches: watched,
          branches: enabled ? branches : normal)
        try require(next > now && next <= now + remaining)
        return now.duration(to: next)
      }

      // A silent title or enabled-state change still gets a probe before timeout.
      try require(poll(idle: .zero) == interval)
      try require(poll(idle: .milliseconds(999)) == interval)
      try require(poll(remaining: .milliseconds(1_001)) == interval)
      try require(poll(remaining: .milliseconds(40)) == .milliseconds(40))
      try require(poll(remaining: .seconds(1) + interval) == .seconds(1))
      try require(poll(watched: false) == interval)
      try require(poll(explicit: .milliseconds(2_500)) == .milliseconds(2_500))
      try require(poll(remaining: .milliseconds(700), explicit: .seconds(1)) == .milliseconds(700))
      try require(poll(explicit: interval, enabled: true) == interval)
      try require(poll(enabled: true) == .milliseconds(300))
      try require(poll(remaining: .milliseconds(300), enabled: true) == interval)
    }

    private static func checkWindowTitleAndURLPredicates() throws {
      let cases: [(kind: String, query: Object, match: String, miss: String)] = [
        ("window_title", ["text": "Dashboard"], "My Dashboard", "My dashboard"),
        (
          "window_title", ["text": "Settings", "matchMode": "exact"], "Settings",
          "Settings — General"
        ),
        ("window_title", ["text": "Inbox", "matchMode": "prefix"], "Inbox (3)", "My Inbox"),
        (
          "window_url", ["text": "/oauth/callback"],
          "https://app.example.com/oauth/callback?code=1", "https://app.example.com/OAUTH/callback"
        ),
        (
          "window_url", ["text": "https://example.com/done", "matchMode": "exact"],
          "https://example.com/done", "https://example.com/done?next=1"
        ),
        (
          "window_url", ["text": "https://docs.example.com/", "matchMode": "prefix"],
          "https://docs.example.com/guide", "https://other.example.com/https://docs.example.com/"
        ),
      ]
      for (kind, query, match, miss) in cases {
        let predicate = try WaitPredicate(query, kind: kind)
        try require(predicate.matchesWindowText(match), "\(kind) \(query) must match \(match)")
        for candidate: String? in [miss, "", nil] {
          try require(
            !predicate.matchesWindowText(candidate),
            "\(kind) \(query) matched \(candidate ?? "nil")")
        }
      }

      let invalid: [Object] = [
        [:], ["text": ""], ["text": "ok", "matchMode": "regex"], ["matchMode": "exact"],
      ]
      for kind in ["window_title", "window_url"] {
        for query in invalid {
          try expectInvalidArg({ _ = try WaitPredicate(query, kind: kind) }, "\(kind): \(query)")
        }
      }
      for kind in ["title_contains", "document_contains"] {
        try expectInvalidArg({ _ = try WaitPredicate([:], kind: kind) }, "\(kind) missing text")
      }
    }

    static func checkInternationalURLs() throws {
      let scan = BrowserScan(maxDepth: 1)
      for (raw, expected) in [
        ("https://bücher.example/", "https://xn--bcher-kva.example/"),
        ("https://example.org/café?q=東京", "https://example.org/caf%C3%A9?q=%E6%9D%B1%E4%BA%AC"),
        (
          "https://bücher.example/é%2F?q=%20ñ#é",
          "https://xn--bcher-kva.example/%C3%A9%2F?q=%20%C3%B1#%C3%A9"
        ),
        ("file:///tmp/résumé.html", "file:///tmp/r%C3%A9sum%C3%A9.html"),
        ("custom:already%20encoded", "custom:already%20encoded"),
      ] {
        let action = try actionURL(["url": raw])
        try require(action.absoluteString == expected, "Unexpected action URL for \(raw)")
        let metadata = scan.resolveURL(document: raw)
        try require(
          metadata.url == expected && metadata.source == "AXDocument",
          "Unexpected AX URL for \(raw)")
      }
      for raw in [
        "/café", "https:///café", "https://bücher.example/a b", "https://example.org/é\u{a0}",
        "https://example.org/é\n", "https://example.org/é\u{80}", "https://example.org/é%xx",
        "https://example.org/é]", "https://example.org/bad%", "https://exa\u{200b}mple.org/",
        "https://bücher.example:bad/",
      ] {
        try expectInvalidArg(
          { _ = try actionURL(["url": raw]) }, "Invalid action URL \(raw.debugDescription)")
        try require(
          scan.resolveURL(document: raw).url == nil, "Invalid AX URL \(raw.debugDescription)")
      }
    }

    private static func checkBrowserActiveURL() throws {
      let dummyEl = AXUIElementCreateApplication(0)
      let birth = try processBirthToken(pid: getpid())
      func makeWindow(document: String?) -> NativeWindow {
        NativeWindow(
          app: NativeApp(pid: getpid()), birth: birth, el: dummyEl, id: 1, cg: nil,
          role: kAXWindowRole, title: "Browser", document: document, frame: nil,
          minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
      }

      let absolute = try browserActiveURL(
        [:], makeWindow(document: "https://app.example.com/home?tab=1"))
      try require(
        absolute.url == "https://app.example.com/home?tab=1" && absolute.source == "AXDocument")
      try require(!absolute.truncated)

      // Invalid AXDocument triggers a scan; unavailable AX is reported as partial evidence.
      let unreadable = try browserActiveURL([:], makeWindow(document: "/local/path"))
      try require(
        unreadable.url == nil && unreadable.source == nil
          && unreadable.truncatedReasons == [.axError])

      let expired = try browserActiveURL(
        [:], makeWindow(document: nil), deadline: ContinuousClock.now - .milliseconds(1))
      try require(expired.url == nil && expired.timedOut && expired.truncatedReasons == [.timeout])

      // Depth-truncated BrowserScan reports max_depth (NOT max_elements).
      var depthScan = BrowserScan(maxDepth: 0, maxElements: 10)
      depthScan.walk(dummyEl, depth: 1)
      let depthRes = depthScan.resolveURL(document: nil)
      try require(depthRes.url == nil && depthRes.truncated && !depthRes.timedOut)
      try require(
        depthRes.truncatedReasons == [.maxDepth],
        "Expected max_depth for depth-truncated URL scan, got \(depthRes.truncatedReasons)")

      // Visit-limit-truncated BrowserScan reports visit_limit (NOT max_elements).
      var visitScan = BrowserScan(maxDepth: 5, maxElements: 1)
      try require(visitScan.admit(AXUIElementCreateApplication(10_001), depth: 0))
      try require(!visitScan.admit(AXUIElementCreateApplication(10_002), depth: 1))
      let visitRes = visitScan.resolveURL(document: nil)
      try require(visitRes.url == nil && visitRes.truncated && !visitRes.timedOut)
      try require(
        visitRes.truncatedReasons == [.visitLimit],
        "Expected visit_limit for visit-truncated URL scan, got \(visitRes.truncatedReasons)")
    }

    private static func checkAnyOfParsingAndValidation() throws {
      let element: Object = ["kind": "element_present", "title": "Copy"]
      let window: Object = ["kind": "window_present"]
      let absent: Object = ["kind": "window_absent"]
      let entries: Object = ["scope": "menus", "pid": pid_t(42)]
      let mixed: Object = ["kind": "anyOf", "conditions": [element, window]]
      let parsed = try ParsedWaitCondition(mixed)
      try expectInvalidArg(
        { try parsed.validateSurfaceScope(.menus, target: entries) },
        "surface scope with window leaf")

      let leaves: [Object] = (0..<11).map { ["kind": "element_present", "title": "Button \($0)"] }
      let many = try ParsedWaitCondition(["kind": "anyOf", "conditions": leaves])
      try require(many.branches.count == leaves.count, "Do not silently truncate anyOf leaves")
      try many.validateSurfaceScope(.menus, target: entries)

      let invalid: [(String, Object)] = [
        ("missing conditions", ["kind": "anyOf"]),
        ("empty conditions", ["kind": "anyOf", "conditions": [Object]()]),
        ("one condition", ["kind": "anyOf", "conditions": [window]]),
        ("nested anyOf", ["kind": "anyOf", "conditions": [window, mixed]]),
        ("conditions on leaf", ["kind": "element_present", "conditions": [element, window]]),
      ]
      for (label, condition) in invalid {
        try expectInvalidArg({ _ = try ParsedWaitCondition(condition) }, label)
      }
      for field in ["text", "matchMode", "role", "title", "value", "ref", "snapshotId"] {
        var invalid = mixed
        invalid[field] = "unexpected"
        try expectInvalidArg({ _ = try ParsedWaitCondition(invalid) }, "outer anyOf with \(field)")
      }
      let invalidLeaves: [Object] = [
        ["kind": "window_title", "text": ""],
        ["kind": "element_value", "title": "Status"],
        ["kind": "window_present", "matchMode": "exact"],
      ]
      for invalid in invalidLeaves {
        try expectInvalidArg(
          { _ = try ParsedWaitCondition(["kind": "anyOf", "conditions": [element, invalid]]) },
          "invalid leaf \(invalid)")
      }

      let mixedAbsence = try ParsedWaitCondition([
        "kind": "anyOf", "conditions": [element, absent],
      ])
      let allAbsent = try ParsedWaitCondition([
        "kind": "anyOf", "conditions": [absent, ["kind": "window_absent", "role": "AXSheet"]],
      ])
      let standalone = try ParsedWaitCondition(absent)
      for capture: Object in [
        ["screenshot": true], ["ocr": true], ["ocr": "text"], ["saveImagePath": "out.png"],
      ] {
        _ = try mixedAbsence.validateCaptureArgs(capture)
        for condition in [standalone, allAbsent] {
          try expectInvalidArg(
            { _ = try condition.validateCaptureArgs(capture) }, "No branch can supply a window")
        }
      }
      _ = try allAbsent.validateCaptureArgs(["screenshot": false, "ocr": false])
    }

  }
#endif
