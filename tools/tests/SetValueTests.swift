import AppKit
import Foundation

@MainActor enum SetValueTest {
  static func run() async throws {
    try checkVerifyModeParsing()
    try await checkReadText()
    try checkLiteralReplacement()
    try await checkTextOccurrences()
    try checkAutomaticSelectionText()
    try checkSelectionWrite()
    try checkKeyboardRecipient()
    try checkChildKeyboardRecipient()
    try checkExactAndWebAreaNormalization()
    try checkNormalizedMode()
    try checkChangedMode()
    try checkVerificationErrorFormatting()
    try checkSecureFieldVerificationAndRedaction()
    try await checkPerformSetValuePreDispatchValidation()
    try await checkSetCheckedPreflight()
    try await checkSetValuePreflight()
    try checkAXErrorDescriptions()
    try await checkControlValues()
    try await checkWriteAndVerifyAXAsyncNativeFormatter()
    print("Passed set_value readback, verify modes, AXWebArea normalization, and secure redaction")
  }

  private static func expectError(
    _ code: ErrorCode, _ label: String,
    file: StaticString = #fileID, line: UInt = #line,
    _ block: () async throws -> Void
  ) async throws {
    try await expectRPCError(code, label, file: file, line: line, block)
  }

  private static func checkVerifyModeParsing() throws {
    let mDefault = try SetValueVerifyMode.parse([:])
    let mExact = try SetValueVerifyMode.parse(["verify": "exact"])
    let mNormalized = try SetValueVerifyMode.parse(["verify": "normalized"])
    let mChanged = try SetValueVerifyMode.parse(["verify": "changed"])
    let mNone = try SetValueVerifyMode.parse(["verify": "none"])
    try require(mDefault == .exact)
    try require(mExact == .exact)
    try require(mNormalized == .normalized)
    try require(mChanged == .changed)
    try require(mNone == .none)
    for bad: Any in ["fuzzy", "", 123, true] {
      do {
        _ = try SetValueVerifyMode.parse(["verify": bad])
        throw TestFailure("Expected invalidArgument for \(bad)")
      } catch let error as RPCError {
        try require(error.code == .invalidArgument)
      }
    }
  }

  private static func checkReadText() async throws {
    let action: Object = [
      "type": "read_text", "ref": ["role": kAXTextAreaRole, "childRole": kAXSheetRole],
    ]
    let live = try requireValue(LiveActionRef(action))
    try require(live.childRole == kAXSheetRole)
    let next = ActionDispatch(following: [("read_text", action), ("key", ["key": "return"])])
    try require(next.needsKeyboardRecipient)

    let pid = getpid()
    let el = AXUIElementCreateApplication(pid)
    var births = [pid_t: String?]()
    func field(secure: Bool) -> StoredElement {
      StoredElement(
        el: el, role: kAXTextAreaRole, enabled: false, secure: secure,
        inWebArea: false, hostPid: pid, remoteBirths: &births)
    }
    let ref = field(secure: false)
    var tree = try Tree(
      projection: AXProjection([:], defaultFilteredDepth: true), focused: nil, menu: false,
      renderLines: false, markWindow: nil, hostPid: pid, liveRef: live)
    tree.liveMatches = [ref]
    let disabled = try live.uniqueMatch(in: tree)
    try require(disabled?.enabled == false)

    var attrs = AXBatch(el, [])
    attrs.merge(
      AXBatch.identity + [kAXTitleAttribute],
      [
        kAXTextAreaRole as CFString, kCFNull, "Not the value" as CFString,
      ])
    func read() throws -> String {
      try readTextValue(ref) { _, key in try attrs.checked(key) }
    }
    for expected in ["", String(repeating: "\t🦊 é e\u{301}\r\n", count: 200)] {
      attrs.merge([kAXValueAttribute], [expected as CFString])
      let text = try read()
      try require(text.utf16.elementsEqual(expected.utf16))
    }
    for value: CFTypeRef in [kCFNull, NSNumber(value: 42)] {
      attrs.merge([kAXValueAttribute], [value])
      try await expectError(.unsupportedAction, "no string AXValue") { _ = try read() }
    }
    attrs.merge([kAXValueAttribute], nil, status: .cannotComplete)
    try await expectError(.actionFailed, "unavailable AXValue") { _ = try read() }
    func query(_ kind: String, _ action: Object) throws -> Object {
      try TextRead(kind, action).read(ref) { _, key in try attrs.checked(key) }
    }
    attrs.merge([kAXSelectedTextAttribute], ["only this" as CFString])
    let selected = try query("read_text", ["selectionOnly": true])
    try require(selected["text"] as? String == "only this")
    let value = "a🦊e\u{301}👨‍👧\r\nababa"
    attrs.merge([kAXValueAttribute], [value as CFString])
    let full = try query("read_text", ["selectionOnly": false])
    try require(sameValue(full["text"], value))
    let part = try query(
      "read_text", ["selectionOnly": false, "range": ["location": 1, "length": 4]])
    try require(sameValue(part["text"], "🦊e\u{301}"))
    let empty = try query("read_text", ["range": ["location": 17, "length": 0]])
    try require(empty["text"] as? String == "")
    for (location, length) in [(0, 2), (4, 0), (5, 2), (11, 1), (17, 1)] {
      try await expectError(.invalidArgument, "split or out of bounds") {
        _ = try query("read_text", ["range": ["location": location, "length": length]])
      }
    }
    let found = try query("find_text", ["text": "aba"])
    try require(found["matchCount"] as? Int == 1 && found["hasMore"] as? Bool == false)
    try require(found["ranges"] as? [[String: Int]] == [["location": 12, "length": 3]])
    let repeated = try query("find_text", ["text": "a"])
    try require(repeated["matchCount"] as? Int == 4)
    try require(
      repeated["ranges"] as? [[String: Int]]
        == [0, 12, 14, 16].map {
          ["location": $0, "length": 1]
        })
    for needle in ["A", "e", "👧", "é", "\n"] {
      let missing = try query("find_text", ["text": needle])
      try require(
        missing["matchCount"] as? Int == 0 && (missing["ranges"] as? [Object])?.isEmpty == true)
      try require(missing["hasMore"] as? Bool == false)
    }
    try await checkFindPages(ref, attrs)
    let selection = TextSelection(value: "🦊 🦊", range: NSRange(location: 3, length: 2))
    func verify(_ selected: String?, moveDuringRead: Bool = false) throws {
      var range = CFRange(location: 3, length: 2)
      try selection.verifySelection(ref) { _, key in
        switch key {
        case kAXValueAttribute:
          if moveDuringRead { range.location = 0 }
          return selection.value as CFString
        case kAXSelectedTextAttribute: return selected.map { $0 as CFString }
        case kAXSelectedTextRangeAttribute: return AXValueCreate(.cfRange, &range)
        default: return try attrs.checked(key)
        }
      }
    }
    try verify("🦊")
    try verify(nil)
    try await expectError(
      .targetChanged, "selection moved to an identical occurrence during value read"
    ) {
      try verify("🦊", moveDuringRead: true)
    }
    try await expectError(.verificationFailed, "stale selected text at the requested range") {
      try verify("🦉")
    }
    attrs.merge([kAXSubroleAttribute], ["AXSecureTextArea" as CFString])
    try await expectError(.permissionDenied, "secure selection readback") { try verify("🦊") }
    try await expectError(.permissionDenied, "live secure subrole before value access") {
      _ = try read()
    }
    try await expectError(.permissionDenied, "secure selection") {
      _ = try query("read_text", ["selectionOnly": true])
    }
    try await expectError(.permissionDenied, "secure search") {
      _ = try query("find_text", ["text": "aba"])
    }
    attrs.merge([kAXSubroleAttribute], nil, status: .apiDisabled)
    try await expectError(.permissionDenied, "unavailable security metadata") { _ = try read() }

    let window = NativeWindow(
      app: NativeApp(pid: pid), birth: "fixture", el: el, id: 42, cg: nil,
      role: kAXSheetRole, title: nil, document: nil, frame: nil, minimized: false, focused: false,
      main: false, parentWindowId: 1, parentEl: AXUIElementCreateSystemWide())
    let dispatch = ActionDispatch()
    try await expectError(.permissionDenied, "secure read_text step") {
      _ = try await dispatchAction(
        "read_text", action, window, SnapshotStore(), dispatch,
        liveMatch: .element(field(secure: true)), onElement: { _ in })
    }
    let owner = SurfaceOwner(pid: pid, birth: "fixture", bundleId: nil, appName: nil, root: el)
    let item = SurfaceItem(owner: owner, stored: field(secure: true), subrole: "AXSecureTextArea")
    try await expectError(.permissionDenied, "secure surface read_text step") {
      _ = try await dispatchSurfaceAction("read_text", ["ref": "e1"], item, dispatch)
    }
    try require(!dispatch.sent)
  }

  private static func checkFindPages(_ ref: StoredElement, _ attrs: AXBatch) async throws {
    func find(_ value: String, _ action: Object) throws -> Object {
      try TextRead("find_text", action).read(ref) { _, key in
        if key == kAXValueAttribute { return value as CFString }
        return try attrs.checked(key)
      }
    }
    // Page offsets count non-overlapping matches, but reported ranges count UTF-16 units.
    func page(_ options: Object, _ locations: [Int], more: Bool) throws {
      var action = options
      action["text"] = "aa"
      let result = try find("🦊aaaaa🦊aa🦊aa", action)
      try require(result["matchCount"] as? Int == 4 && result["hasMore"] as? Bool == more)
      try require(
        result["ranges"] as? [[String: Int]] == locations.map { ["location": $0, "length": 2] })
    }
    try page(["count": 1], [2], more: true)
    try page(["start": 1, "count": 2], [4, 9], more: true)
    try page(["start": 2], [9, 13], more: false)
    try page(["start": 3, "count": 2], [13], more: false)
    try page(["start": 4, "count": 0], [], more: false)
    try page(["start": 1 << 62, "count": 1 << 62], [], more: false)
    let total = try find(String(repeating: " ", count: 100_000), ["text": " ", "count": 0])
    try require(total["matchCount"] as? Int == 100_000 && total["hasMore"] as? Bool == true)
    try require((total["ranges"] as? [Object])?.isEmpty == true)
    try await expectError(.actionFailed, "expired find_text scan") {
      _ = try TextRead("find_text", ["text": "a"]).read(ref, deadline: .now()) { _, key in
        try attrs.checked(key)
      }
    }

    for key in ["start", "count"] {
      for invalid: Any in [-1, 1.5, true, "1", NSNull()] {
        try await expectError(.invalidArgument, "invalid find_text \(key)") {
          _ = try TextRead("find_text", ["text": "x", key: invalid])
        }
      }
    }
  }

  private static func checkLiteralReplacement() throws {
    func uniqueLiteralRange(of needle: String, in text: String) throws -> NSRange {
      try LiteralTextEdit("replace_text", ["oldText": needle, "newText": ""]).ranges(in: text)[0]
    }
    let text = "🦊 é e\u{301}\r\nΩ🎉\tEND"
    let match = try uniqueLiteralRange(of: "e\u{301}\r\nΩ🎉", in: text)
    try require(match == NSRange(location: 5, length: 7))
    let composed = try uniqueLiteralRange(of: "é", in: text)
    try require(composed == NSRange(location: 3, length: 1))
    let literal = try uniqueLiteralRange(of: "A.*", in: "a.* A.*")
    try require(literal == NSRange(location: 4, length: 3))

    for (source, needle, code) in [
      ("abc", "", ErrorCode.invalidArgument),
      ("abc", "ABC", .targetNotFound),
      ("é", "e\u{301}", .targetNotFound),
      ("e\u{301}", "e", .targetNotFound),
      ("secret secret", "secret", .ambiguousTarget),
      ("ababa", "aba", .ambiguousTarget),
      ("🦊🦊🦊", "🦊🦊", .ambiguousTarget),
    ] {
      do {
        _ = try uniqueLiteralRange(of: needle, in: source)
        throw TestFailure("Expected \(code.rawValue) for literal match")
      } catch let error as RPCError {
        try require(error.code == code)
        try require(!error.message.contains("secret") && error.details == nil)
      }
    }
  }

  private static func checkTextOccurrences() async throws {
    let invalid: [(String, Object)] = [
      ("read_text", ["selectionOnly": true, "range": ["location": 0, "length": 1]]),
      ("read_text", ["selectionOnly": "false"]),
      ("read_text", ["range": ["location": -1, "length": 1]]),
      ("read_text", ["range": ["location": 1, "length": Int.max]]),
      ("find_text", ["text": ""]),
      ("select_text", ["text": "x", "occurrence": "all"]),
      ("select_text", ["text": "x", "occurrence": true]),
      ("select_text", ["text": "x", "occurrence": 1.5]),
      ("replace_text", ["oldText": "x", "newText": "", "occurrence": 0]),
    ]
    for (kind, args) in invalid {
      try await expectError(.invalidArgument, "preflight \(kind)") {
        var action = args
        action["ref"] = ["role": kAXTextAreaRole]
        _ = try GlobalAction.preflightTarget(
          for: [("press", [:]), (kind, action)], baseTarget: ["pid": getpid()],
          store: SnapshotStore())
      }
    }
    let text = "🦊aaaaa"
    let select = try LiteralTextEdit("select_text", ["text": "aa", "occurrence": 2])
    let result = try await select.apply(to: text) { $0.value }
    try require(result["selectedRange"] as? [String: Int] == ["location": 4, "length": 2])
    try require(result["verified"] as? Bool == true)
    func replace(_ occurrence: Any, with newText: String = "") throws -> LiteralTextEdit {
      try LiteralTextEdit(
        "replace_text", ["oldText": "aa", "newText": newText, "occurrence": occurrence])
    }
    let last = try replace("last").ranges(in: text)
    try require(last == [NSRange(location: 4, length: 2)])
    try await expectError(.targetNotFound, "missing occurrence") {
      _ = try replace(3).ranges(in: text)
    }
    let edit = try replace("all", with: "aa🦊")
    var value = text
    var locations = [Int]()
    let all = try await edit.apply(to: text) { selection in
      try require(sameValue(value, selection.value))
      locations.append(selection.range.location)
      value = (value as NSString).replacingCharacters(
        in: selection.range, with: try requireValue(edit.replacement))
      return value
    }
    try require(locations == [4, 2] && value == "🦊aa🦊aa🦊a")
    try require(all["replacedCount"] as? Int == 2 && all["newLength"] as? Int == 4)
    locations.removeAll()
    do {
      _ = try await replace("all").apply(to: "aaaaaa") { selection in
        locations.append(selection.range.location)
        if locations.count == 2 { throw RPCError(.unknownOutcome, "AX timeout") }
        return (selection.value as NSString).replacingCharacters(in: selection.range, with: "")
      }
      throw TestFailure("Expected the second replacement to stop the edit")
    } catch let error as RPCError {
      try require(error.code == .unknownOutcome && locations == [4, 2])
      try require(error.details as? [String: Int] == ["replacedCount": 1, "matchCount": 3])
    }
    locations.removeAll()
    var instant = DispatchTime.now()
    let deadline = instant + .milliseconds(1)
    value = "aaaaaa"
    do {
      _ = try await replace("all").apply(
        to: value, requestDeadline: deadline, now: { instant },
        edit: { selection in
          locations.append(selection.range.location)
          value = (selection.value as NSString).replacingCharacters(in: selection.range, with: "")
          instant = deadline
          return value
        })
      throw TestFailure("A new selection must not start after the request budget expires")
    } catch let error as RPCError {
      try require(error.code == .actionFailed && locations == [4] && value == "aaaa")
      try require(error.details as? [String: Int] == ["replacedCount": 1, "matchCount": 3])
    }
    try await expectError(.actionFailed, "expired before first selection") {
      _ = try await select.apply(to: text, requestDeadline: .now()) { _ in
        throw TestFailure("Expired select_text must not move the selection")
      }
    }
    try await expectError(.targetChanged, "a replacement joined the previous grapheme") {
      _ = try await replace("all", with: "\u{301}").apply(to: "aaaa") { selection in
        (selection.value as NSString).replacingCharacters(in: selection.range, with: "\u{301}")
      }
    }
  }

  private static func checkAutomaticSelectionText() throws {
    let cases: [(String, Object, String?)] = [
      ("type", ["text": "⚡️🦊"], "⚡️🦊"),
      ("type", ["text": ""], nil),
      ("type", ["text": "a\nb"], nil),
      ("type", ["text": "a\rb"], nil),
      ("type", ["text": "a\r\nb"], nil),
      ("type", ["text": "a\tb"], nil),
      ("type", ["text": "a", "delivery": "background"], nil),
      ("type", ["text": "a", "delivery": "session"], nil),
      ("key", ["key": "a"], nil),
      ("paste", ["text": "a\r\nb\t"], "a\r\nb\t"),
      ("paste", ["text": "a", "format": "text", "preserveClipboard": true], "a"),
      ("paste", ["text": "a", "format": "md"], nil),
      ("paste", ["text": "a", "format": "html"], nil),
      ("paste", ["text": "a", "preserveClipboard": false], nil),
      ("paste", ["text": "a", "delivery": "session"], nil),
      ("paste", ["text": "a", "delivery": "background"], nil),
    ]
    for (kind, params, expected) in cases {
      let literal = try InputDelivery(params).selectionText(kind, params)
      try require(literal == expected, "Unexpected AX route for \(kind) \(params)")
    }
  }

  private static func checkSelectionWrite() throws {
    let value = "A🦊B"
    let entire = TextSelection(value: value, range: NSRange(location: 0, length: 4))
    let empty = TextSelection(value: "", range: NSRange(location: 0, length: 0))
    let part = TextSelection(value: value, range: NSRange(location: 1, length: 2))
    func method(
      _ selection: TextSelection, role: String = kAXTextFieldRole, web: Bool = false,
      writable: Bool = true, focused: Bool = false
    ) -> String? {
      selection.inputAttribute(
        role: role, inWebArea: web, writableValue: writable, allowFieldSelection: focused)
    }
    try require(method(empty) == kAXValueAttribute)
    try require(method(entire) == kAXValueAttribute)
    try require(method(entire, role: kAXTextAreaRole) == kAXSelectedTextAttribute)
    try require(method(entire, web: true) == kAXSelectedTextAttribute)
    try require(method(entire, writable: false) == nil)
    try require(method(entire, writable: false, focused: true) == kAXSelectedTextAttribute)
    try require(method(part) == nil)
    try require(method(part, focused: true) == kAXSelectedTextAttribute)
    try require(method(part, role: kAXTextAreaRole) == kAXSelectedTextAttribute)
    let caret = TextSelection(value: value, range: empty.range)
    try require(method(caret) == nil)
    try require(method(caret, focused: true) == kAXSelectedTextAttribute)

    let same = CFRange(location: 1, length: 2)
    try part.checkUnchanged(value: value, range: same)
    for (text, range) in [
      ("A🦉B", same), (value, CFRange(location: 0, length: 2)),
      (value, CFRange(location: 1, length: 0)),
    ] {
      do {
        try part.checkUnchanged(value: text, range: range)
        throw TestFailure("A changed value or selection must not use keyboard fallback")
      } catch let error as RPCError {
        try require(error.code == .targetChanged)
      }
    }
  }

  private static func checkKeyboardRecipient() throws {
    let enter: (String, Object) = ("key", ["key": "return"])
    let delay: (String, Object) = ("sleep", ["ms": 20])
    let wait: (String, Object) = ("wait", ["condition": ["kind": "window_present"]])
    let media: (String, Object) = ("key", ["key": "volume_up"])
    for (kind, params) in [enter, ("type", ["text": "x"]), ("paste", ["text": "y"])] {
      try require(ActionDispatch(following: [(kind, params)]).needsKeyboardRecipient)
      let delayed = ActionDispatch(following: [delay, delay, (kind, params)])
      try require(delayed.needsKeyboardRecipient)
      try require(ActionDispatch(following: [wait, (kind, params)]).needsKeyboardRecipient)
      var targeted = params
      targeted["ref"] = "e2"
      try require(!ActionDispatch(following: [(kind, targeted)]).needsKeyboardRecipient)
    }
    try require(!ActionDispatch().needsKeyboardRecipient)
    try require(!ActionDispatch(following: [delay]).needsKeyboardRecipient)
    try require(!ActionDispatch(following: [media]).needsKeyboardRecipient)
    try require(ActionDispatch(following: [media, enter]).needsKeyboardRecipient)
    try require(
      !ActionDispatch(following: [("click", ["ref": "e2"]), enter]).needsKeyboardRecipient)
  }

  private static func checkChildKeyboardRecipient() throws {
    let parent = AXUIElementCreateApplication(getpid())
    let field = AXUIElementCreateSystemWide()
    let parentRef = AXReference(wrappedValue: parent)
    let fieldRef = AXReference(wrappedValue: field)
    func sheet(
      id: CGWindowID = 42, element: AXUIElement = fieldRef.wrappedValue,
      owner: AXUIElement = parentRef.wrappedValue
    ) -> NativeWindow {
      NativeWindow(
        app: NativeApp(pid: getpid()), birth: "fixture", el: element, id: id, cg: nil,
        role: kAXSheetRole, title: nil, document: nil, frame: nil, minimized: false, focused: false,
        main: false, parentWindowId: 1, parentEl: owner)
    }
    var recipient = KeyboardRecipient()
    let original = sheet()
    let target: Object = ["ref": ["childRole": kAXSheetRole, "role": kAXTextFieldRole]]
    func step(_ kind: String, _ action: Object, child: NativeWindow? = nil) throws -> NativeWindow?
    {
      try recipient.followUp(kind, action, liveChild: child) { role in
        try require(role == kAXSheetRole)
        return sheet()
      }
    }
    let first = try step("type", target, child: original)
    let sleep = try step("sleep", ["ms": 70])
    let wait = try step("wait", ["condition": ["kind": "window_present"]])
    let media = try step("key", ["key": "volume_up"])
    try require(first == nil && sleep == nil && wait == nil && media == nil)
    for kind in ["type", "key", "paste"] {
      let next = try step(kind, [:])
      try require(next.map { sameWindow($0, original) } == true)
    }
    for replacement in [sheet(id: 43), sheet(element: parent), sheet(owner: field)] {
      do {
        _ = try recipient.followUp("key", ["key": "return"], liveChild: nil) { _ in replacement }
        throw TestFailure("A changed or detached sheet must not receive dependent input")
      } catch let error as RPCError {
        try require(error.code == .targetChanged)
      }
    }
    for (kind, action) in [("click", target), ("type", ["ref": "e2"])] {
      _ = try step("paste", target, child: original)
      _ = try step(kind, action)
      let next = try step("key", ["key": "return"])
      try require(next == nil)
    }
  }

  private static func checkExactAndWebAreaNormalization() throws {
    // Exact native string (including surrogate pair) and CFType-strict numbers.
    try require(
      evaluateSetValueReadback(
        mode: .exact, expected: "Verified Ω🦊", inWebArea: false, before: nil,
        sample: .scalar("Verified Ω🦊")) == .exact)
    try require(
      evaluateSetValueReadback(
        mode: .exact, expected: NSNumber(value: 42), inWebArea: false, before: nil,
        sample: .scalar(NSNumber(value: 42))) == .exact)
    try require(
      evaluateSetValueReadback(
        mode: .exact, expected: kCFBooleanTrue as NSNumber, inWebArea: false, before: nil,
        sample: .scalar(NSNumber(value: 1))) == nil)

    // Native exact refuses invisible markers and CRLF normalization.
    try require(
      evaluateSetValueReadback(
        mode: .exact, expected: "@Gemini hello", inWebArea: false, before: nil,
        sample: .scalar("\u{FEFF}@Gemini\u{200B} hello")) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .exact, expected: "a\r\nb", inWebArea: false, before: nil,
        sample: .scalar("a\nb")) == nil)

    // AXWebArea exact succeeds with normalized match when only FEFF/200B or CRLF differ.
    let webActual = "\u{FEFF}@Gemini\u{200B} hello\nworld"
    let webMatch = evaluateSetValueReadback(
      mode: .exact, expected: "@Gemini hello\r\nworld", inWebArea: true, before: nil,
      sample: .scalar(webActual))
    try require(webMatch == .normalized)
    let webResult = setValueSuccessResult(matched: .normalized, sample: .scalar(webActual))
    try require(webResult["verified"] as? Bool == true)
    try require(webResult["readbackMatched"] as? String == "normalized")
    try require(webResult["actualValue"] as? String == webActual)
    try require(webResult["actualValueTruncated"] == nil)

    // Exact match result omits actualValue.
    let exactResult = setValueSuccessResult(matched: .exact, sample: .scalar("ok"))
    try require(exactResult["verified"] as? Bool == true)
    try require(exactResult["readbackMatched"] as? String == "exact")
    try require(exactResult["actualValue"] == nil)

    // Visible diffs still fail closed in AXWebArea under exact.
    for (expected, actual) in [
      ("100", "$100"),
      ("5551234567", "(555) 123-4567"),
      ("hello", "hello "),
      ("abcdef", "abc"),
    ] {
      try require(
        evaluateSetValueReadback(
          mode: .exact, expected: expected, inWebArea: true, before: nil,
          sample: .scalar(actual)) == nil,
        "Expected visible diff \(expected) vs \(actual) to fail under exact")
    }
  }

  private static func checkNormalizedMode() throws {
    // Strips FEFF/200B before trimming whitespace, normalizes CRLF -> LF.
    let actual = "\u{FEFF}  hello\nworld \u{200B}\n"
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: "hello\r\nworld", inWebArea: false, before: nil,
        sample: .scalar(actual)) == .normalized)
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: "100", inWebArea: false, before: nil,
        sample: .scalar("$100")) == nil)

    // CFBoolean <-> NSNumber 1/0 normalization.
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: kCFBooleanTrue as NSNumber, inWebArea: false, before: nil,
        sample: .scalar(NSNumber(value: 1))) == .normalized)
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: kCFBooleanFalse as NSNumber, inWebArea: false, before: nil,
        sample: .scalar(NSNumber(value: 0))) == .normalized)
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: NSNumber(value: 1), inWebArea: false, before: nil,
        sample: .scalar(kCFBooleanTrue as NSNumber)) == .normalized)
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: kCFBooleanTrue as NSNumber, inWebArea: false, before: nil,
        sample: .scalar(NSNumber(value: 2))) == nil)

    // Long actualValue in success result is bounded at 500 UTF-16 code units without splitting surrogates.
    let longValue = String(repeating: "a", count: 499) + "🦊tail"
    let result = setValueSuccessResult(matched: .normalized, sample: .scalar(longValue))
    let bounded = result["actualValue"] as? String
    try require(bounded == String(repeating: "a", count: 499))
    try require(result["actualValueTruncated"] as? Bool == true)
  }

  private static func checkChangedMode() throws {
    // classifyAXValueResult distinguishes .success, .noValue, and other AXErrors.
    if case .scalar(let s as String) = classifyAXValueResult(.success, "hello" as CFString) {
      try require(s == "hello")
    } else {
      throw TestFailure("Expected .scalar string for .success")
    }
    if case .scalar(let n as NSNumber) = classifyAXValueResult(.success, NSNumber(value: 7)) {
      try require(n == 7)
    } else {
      throw TestFailure("Expected .scalar number for .success")
    }
    if case .absent = classifyAXValueResult(.noValue, nil) {
    } else {
      throw TestFailure("Expected .absent for .noValue")
    }
    if case .unreadable(let rc) = classifyAXValueResult(.cannotComplete, nil) {
      try require(rc == .cannotComplete)
    } else {
      throw TestFailure("Expected .unreadable(.cannotComplete)")
    }
    if case .unreadable(let rc) = classifyAXValueResult(.attributeUnsupported, nil) {
      try require(rc == .attributeUnsupported)
    } else {
      throw TestFailure("Expected .unreadable(.attributeUnsupported)")
    }
    if case .unreadable(let rc) = classifyAXValueResult(.invalidUIElement, nil) {
      try require(rc == .invalidUIElement)
    } else {
      throw TestFailure("Expected .unreadable(.invalidUIElement)")
    }
    var pt = CGPoint(x: 1, y: 2)
    if let axVal = AXValueCreate(.cgPoint, &pt),
      case .nonScalar(let desc) = classifyAXValueResult(.success, axVal)
    {
      try require(!desc.isEmpty)
    } else {
      throw TestFailure("Expected .nonScalar for AXValue")
    }

    // Reformatted value changed from before -> pass.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false, before: .scalar(""),
        sample: .scalar("$100")) == .changed)
    // Unchanged value that already equals requested -> pass.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false, before: .scalar("100"),
        sample: .scalar("100")) == .changed)
    // Ignored write (unchanged AND != requested) -> fail.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "200", inWebArea: false, before: .scalar("$100"),
        sample: .scalar("$100")) == nil)
    // Absent before and absent after -> fail.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false, before: .absent,
        sample: .absent) == nil)
    // Absent before -> scalar after -> pass.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false, before: .absent,
        sample: .scalar("$100")) == .changed)
    // Scalar before -> absent after -> pass with null actualValue.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "", inWebArea: false, before: .scalar("old"),
        sample: .absent) == .changed)
    let absentSuccess = setValueSuccessResult(matched: .changed, sample: .absent)
    try require(absentSuccess["actualValue"] is NSNull)
    // Redacted live readback NEVER matches.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "abc", inWebArea: false, before: .scalar("old"),
        sample: .redacted) == nil)
    // Unreadable post-write readback NEVER satisfies changed (nor exact/normalized).
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "new", inWebArea: false, before: .scalar("old"),
        sample: .unreadable(.cannotComplete)) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "", inWebArea: false, before: .scalar("old"),
        sample: .unreadable(.attributeUnsupported)) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false, before: .absent,
        sample: .unreadable(.cannotComplete)) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .exact, expected: "100", inWebArea: false, before: nil,
        sample: .unreadable(.cannotComplete)) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .normalized, expected: "100", inWebArea: false, before: nil,
        sample: .unreadable(.cannotComplete)) == nil)
    // Unreadable pre-write baseline fails closed even when post-write read succeeds.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false,
        before: .unreadable(.cannotComplete), sample: .scalar("$100")) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false,
        before: .unreadable(.cannotComplete), sample: .scalar("100")) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false,
        before: .unreadable(.cannotComplete), sample: .absent) == nil)
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false,
        before: .unreadable(.cannotComplete), sample: .unreadable(.cannotComplete)) == nil)
    // Missing baseline in changed mode also fails closed.
    try require(
      evaluateSetValueReadback(
        mode: .changed, expected: "100", inWebArea: false, before: nil,
        sample: .scalar("$100")) == nil)
  }

  private static func checkVerificationErrorFormatting() throws {
    // Short string actual.
    let shortErr = setValueVerificationError(
      mode: .exact, sample: .scalar("$100"), dispatched: true)
    try require(shortErr.code == .verificationFailed)
    try require(shortErr.message.contains("$100"))
    let shortDetails = shortErr.details as? Object
    try require(shortDetails?["dispatched"] as? Bool == true)
    try require(shortDetails?["verify"] as? String == "exact")
    try require(shortDetails?["actual"] as? String == "$100")
    try require(shortDetails?["actualTruncated"] == nil)

    // Long string (>500 UTF-16 units) with surrogate pairs at boundaries 120 and 500.
    let longActual =
      String(repeating: "x", count: 119) + "🦊"
      + String(repeating: "y", count: 378) + "🦊tail"
    let longErr = setValueVerificationError(
      mode: .exact, sample: .scalar(longActual), dispatched: true)
    try require(longErr.message.hasSuffix("..."))
    try require(!longErr.message.contains("tail"))
    try require(!longErr.message.contains("🦊"))
    let longDetails = longErr.details as? Object
    try require(longDetails?["dispatched"] as? Bool == true)
    try require(longDetails?["actualTruncated"] as? Bool == true)
    let boundedActual = try requireValue(longDetails?["actual"] as? String)
    try require(boundedActual.utf16.count <= 500)
    try require(
      boundedActual == String(repeating: "x", count: 119) + "🦊" + String(repeating: "y", count: 378)
    )

    // Numeric & boolean actual.
    let boolErr = setValueVerificationError(
      mode: .exact, sample: .scalar(kCFBooleanFalse as NSNumber), dispatched: true)
    try require(boolErr.message.contains("false"))
    let boolDetails = boolErr.details as? Object
    try require(
      (boolDetails?["actual"] as? NSNumber).map {
        CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue == false
      } == true)

    // Non-finite numeric readbacks (NaN, +Infinity, -Infinity) must serialize safely to JSON.
    for (raw, expectedType) in [
      (Double.nan, "nan"),
      (Double.infinity, "infinity"),
      (-Double.infinity, "-infinity"),
    ] {
      let num = NSNumber(value: raw)
      let err = setValueVerificationError(mode: .exact, sample: .scalar(num), dispatched: true)
      try require(err.code == .verificationFailed)
      try require(err.message.contains("actual \(expectedType)"))
      let errDetails = err.details as? Object
      try require(errDetails?["actual"] is NSNull)
      try require(errDetails?["actualType"] as? String == expectedType)
      try require(JSONSerialization.isValidJSONObject(err.json))
      try require((try? JSONSerialization.data(withJSONObject: err.json)) != nil)

      let ok = setValueSuccessResult(matched: .changed, sample: .scalar(num))
      try require(ok["actualValue"] is NSNull)
      try require(ok["actualValueType"] as? String == expectedType)
      try require(JSONSerialization.isValidJSONObject(ok))
      try require((try? JSONSerialization.data(withJSONObject: ok)) != nil)
    }

    // Absent (nil) actual.
    let nilErr = setValueVerificationError(mode: .changed, sample: .absent, dispatched: true)
    try require(nilErr.message.contains("actual nil"))
    let nilDetails = nilErr.details as? Object
    try require(nilDetails?["actual"] is NSNull)
    try require(nilDetails?["actualType"] as? String == "nil")
    try require(nilDetails?["dispatched"] as? Bool == true)

    // Non-scalar actual.
    let nonScalarErr = setValueVerificationError(
      mode: .exact, sample: .nonScalar("AXValue"), dispatched: true)
    try require(nonScalarErr.message.contains("AXValue"))
    let nonScalarDetails = nonScalarErr.details as? Object
    try require(nonScalarDetails?["actual"] is NSNull)
    try require(nonScalarDetails?["actualType"] as? String == "AXValue")

    // Unreadable post-write AX error.
    let unreadableErr = setValueVerificationError(
      mode: .changed, sample: .unreadable(.cannotComplete), dispatched: true)
    try require(unreadableErr.code == .verificationFailed)
    try require(unreadableErr.message.contains("\(AXError.cannotComplete.rawValue)"))
    let unreadableDetails = unreadableErr.details as? Object
    try require(unreadableDetails?["dispatched"] as? Bool == true)
    try require(unreadableDetails?["actual"] is NSNull)
    try require(unreadableDetails?["actualType"] as? String == "unreadable")
    try require(unreadableDetails?["axError"] as? Int == Int(AXError.cannotComplete.rawValue))

    // Unreadable pre-write baseline error.
    let baselineErr = setValueVerificationError(
      mode: .changed, sample: .unreadable(.attributeUnsupported), dispatched: false,
      baselineUnreadable: true)
    try require(baselineErr.code == .verificationFailed)
    try require(baselineErr.message.contains("baseline"))
    let baselineDetails = baselineErr.details as? Object
    try require(baselineDetails?["dispatched"] as? Bool == false)
    try require(baselineDetails?["baselineUnreadable"] as? Bool == true)
    try require(baselineDetails?["actualType"] as? String == "unreadable")
    try require(
      baselineDetails?["axError"] as? Int == Int(AXError.attributeUnsupported.rawValue))

    // Live-redacted secure field.
    let redactedErr = setValueVerificationError(mode: .exact, sample: .redacted, dispatched: true)
    try require(redactedErr.message.contains("redacted"))
    let redactedDetails = redactedErr.details as? Object
    try require(redactedDetails?["actualRedacted"] as? Bool == true)
    try require(redactedDetails?["secure"] as? Bool == true)
    try require(redactedDetails?["actual"] == nil)
    try require(redactedDetails?["dispatched"] as? Bool == true)
  }

  private static func checkSecureFieldVerificationAndRedaction() throws {
    let appEl = AXUIElementCreateApplication(getpid())

    // sampleSecureAXLength ONLY reads AXNumberOfCharacters, accepts 0, and NEVER reads AXValue.
    var queriedAttrs = [String]()
    let zeroCount = sampleSecureAXLength(appEl) { _, attr in
      queriedAttrs.append(attr)
      expect(attr == kAXNumberOfCharactersAttribute, "Unexpected secure attr read: \(attr)")
      return (.success, NSNumber(value: 0))
    }
    try require(zeroCount == 0)
    try require(queriedAttrs == [kAXNumberOfCharactersAttribute])
    try require(
      evaluateSecureSetValueLength(
        mode: .exact, expectedLength: 0, beforeLength: nil, actualLength: zeroCount) == .length)

    queriedAttrs.removeAll()
    let positiveCount = sampleSecureAXLength(appEl) { _, attr in
      queriedAttrs.append(attr)
      expect(attr == kAXNumberOfCharactersAttribute, "Unexpected secure attr read: \(attr)")
      return (.success, NSNumber(value: 14))
    }
    try require(positiveCount == 14)
    try require(queriedAttrs == [kAXNumberOfCharactersAttribute])

    // When AXNumberOfCharacters is unavailable, return nil without touching AXValue.
    for rc: AXError in [.attributeUnsupported, .noValue, .cannotComplete] {
      queriedAttrs.removeAll()
      let missing = sampleSecureAXLength(appEl) { _, attr in
        queriedAttrs.append(attr)
        expect(attr != kAXValueAttribute, "Secure verification must never read AXValue")
        return (rc, nil)
      }
      try require(missing == nil)
      try require(queriedAttrs == [kAXNumberOfCharactersAttribute])
      try require(
        evaluateSecureSetValueLength(
          mode: .exact, expectedLength: 8, beforeLength: nil, actualLength: missing) == nil)
    }

    // Reject negative counts and booleans.
    try require(
      sampleSecureAXLength(appEl) { _, _ in (.success, NSNumber(value: -1)) } == nil)
    try require(
      sampleSecureAXLength(appEl) { _, _ in (.success, kCFBooleanFalse) } == nil)

    // Exact / normalized verify length only.
    try require(
      evaluateSecureSetValueLength(
        mode: .exact, expectedLength: 10, beforeLength: nil, actualLength: 10) == .length)
    try require(
      evaluateSecureSetValueLength(
        mode: .exact, expectedLength: 10, beforeLength: nil, actualLength: 8) == nil)
    try require(
      evaluateSecureSetValueLength(
        mode: .exact, expectedLength: 10, beforeLength: nil, actualLength: nil) == nil)
    try require(
      evaluateSecureSetValueLength(
        mode: .normalized, expectedLength: 5, beforeLength: nil, actualLength: 5) == .length)

    // Changed mode on secure field: requires a readable baseline and a different post-write count.
    try require(
      evaluateSecureSetValueLength(
        mode: .changed, expectedLength: 10, beforeLength: 0, actualLength: 8) == .changed)
    try require(
      evaluateSecureSetValueLength(
        mode: .changed, expectedLength: 8, beforeLength: 8, actualLength: 8) == nil)
    try require(
      evaluateSecureSetValueLength(
        mode: .changed, expectedLength: 10, beforeLength: 8, actualLength: 8) == nil)
    try require(
      evaluateSecureSetValueLength(
        mode: .changed, expectedLength: 10, beforeLength: 0, actualLength: nil) == nil)
    try require(
      evaluateSecureSetValueLength(
        mode: .changed, expectedLength: 10, beforeLength: nil, actualLength: 8) == nil)
    try require(
      evaluateSecureSetValueLength(
        mode: .changed, expectedLength: 0, beforeLength: 5, actualLength: 0) == .changed)

    let errBaseline = secureSetValueVerificationError(
      mode: .changed, expectedLength: 8, actualLength: nil, dispatched: false,
      baselineUnreadable: true)
    try require(errBaseline.code == .verificationFailed)
    let baselineDetails = errBaseline.details as? Object
    try require(baselineDetails?["dispatched"] as? Bool == false)
    try require(baselineDetails?["baselineUnreadable"] as? Bool == true)
    try require(baselineDetails?["secure"] as? Bool == true)
    try require(baselineDetails?["actualRedacted"] as? Bool == true)

    // Error details never contain secret text or actual value.
    let errWithLen = secureSetValueVerificationError(
      mode: .exact, expectedLength: 12, actualLength: 4, dispatched: true)
    try require(errWithLen.code == .verificationFailed)
    try require(errWithLen.message.contains("expected length 12, actual length 4"))
    try require(errWithLen.message.contains("redacted"))
    let detailsWithLen = errWithLen.details as? Object
    try require(detailsWithLen?["dispatched"] as? Bool == true)
    try require(detailsWithLen?["secure"] as? Bool == true)
    try require(detailsWithLen?["actualRedacted"] as? Bool == true)
    try require(detailsWithLen?["expectedLength"] as? Int == 12)
    try require(detailsWithLen?["actualLength"] as? Int == 4)
    try require(detailsWithLen?["actual"] == nil)

    let errNoLen = secureSetValueVerificationError(
      mode: .exact, expectedLength: 12, actualLength: nil, dispatched: true)
    let detailsNoLen = errNoLen.details as? Object
    try require(detailsNoLen?["secure"] as? Bool == true)
    try require(detailsNoLen?["actualRedacted"] as? Bool == true)
    try require(detailsNoLen?["actualType"] as? String == "nil")
    try require(detailsNoLen?["actual"] == nil)

    // Secure field line in AX observation renders settable + secure without any value.
    let line = AXText.treeLine(
      ref: "e3", role: "AXSecureTextField",
      fields: ["title": "Password", "settable": true, "secure": true, "actions": [String]()],
      notificationContainer: false, frame: nil, indent: 0)
    try require(line == #"[e3] AXSecureTextField "Password" (settable, secure)"#, "Got: \(line)")
  }

  private static func checkPerformSetValuePreDispatchValidation() async throws {
    var remoteBirths = [pid_t: String?]()
    let pid = getpid()
    let appEl = AXUIElementCreateApplication(pid)
    let secureRef = StoredElement(
      el: appEl, role: "AXSecureTextField", enabled: true, secure: true, inWebArea: false,
      hostPid: pid, remoteBirths: &remoteBirths)
    let normalRef = StoredElement(
      el: appEl, role: "AXTextField", enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &remoteBirths)

    let d1 = ActionDispatch()
    try await expectError(.invalidArgument, "invalid verify mode") {
      _ = try await performSetValue(
        ["value": "abc", "verify": "bogus"], pid: pid, ref: normalRef, dispatch: d1)
    }
    try require(!d1.sent)

    let d2 = ActionDispatch()
    try await expectError(.invalidArgument, "non-scalar value") {
      _ = try await performSetValue(
        ["value": ["nested"]], pid: pid, ref: normalRef, dispatch: d2)
    }
    try require(!d2.sent)

    let d3 = ActionDispatch()
    try await expectError(.invalidArgument, "non-string secure value") {
      _ = try await performSetValue(
        ["value": NSNumber(value: 1234)], pid: pid, ref: secureRef, dispatch: d3)
    }
    try require(!d3.sent)

    let d4 = ActionDispatch()
    do {
      _ = try await performTextEdit(
        "replace_text", ["oldText": "secret", "newText": ""], pid: pid, ref: secureRef, dispatch: d4
      )
      throw TestFailure("Expected secure literal replacement to be rejected")
    } catch let error as RPCError {
      try require(
        error.code == .permissionDenied && !error.message.contains("secret") && error.details == nil
      )
    }
    try require(!d4.sent)
  }

  private static func checkSetCheckedPreflight() async throws {
    func preflight(_ checked: Any?) throws {
      let press: Object = ["type": "press", "ref": ["role": kAXButtonRole]]
      var toggle: Object = ["type": "set_checked", "ref": ["role": kAXCheckBoxRole]]
      toggle["checked"] = checked
      let request = RPCRequest("act", ["pid": getpid(), "actions": [press, toggle]])
      _ = try GlobalAction.preflightTarget(
        for: request.actions.get(), baseTarget: request.params, store: SnapshotStore())
    }
    for invalid: Any? in [nil, NSNull(), 0, 1, "false"] {
      try await expectError(
        .invalidArgument, "invalid set_checked must reject the batch before press"
      ) {
        try preflight(invalid)
      }
    }
    try preflight(false)
  }

  private static func checkSetValuePreflight() async throws {
    func preflight(_ value: Any?, verify: Any? = nil) throws {
      let press: Object = ["type": "press", "ref": ["role": kAXButtonRole]]
      var setValue: Object = ["type": "set_value", "ref": ["role": kAXTextFieldRole]]
      if let value { setValue["value"] = value }
      if let verify { setValue["verify"] = verify }
      let request = RPCRequest("act", ["pid": getpid(), "actions": [press, setValue]])
      _ = try GlobalAction.preflightTarget(
        for: request.actions.get(), baseTarget: request.params, store: SnapshotStore())
    }
    for invalid: Any? in [nil, NSNull(), ["nested"], ["key": "value"]] {
      try await expectError(
        .invalidArgument, "invalid set_value scalar must reject the batch before press"
      ) {
        try preflight(invalid)
      }
    }
    for invalidVerify: Any in ["bogus", "", 123, true, ["exact"]] {
      try await expectError(
        .invalidArgument, "invalid set_value verify must reject the batch before press"
      ) {
        try preflight("text", verify: invalidVerify)
      }
    }
    for valid: Any in ["text", NSNumber(value: 42), NSNumber(value: true), NSNumber(value: false)] {
      try preflight(valid)
      try preflight(valid, verify: "none")
    }
  }

  private static func checkAXErrorDescriptions() throws {
    let cases: [(AXError, String)] = [
      (.cannotComplete, "Observe fresh state"),
      (.apiDisabled, "Accessibility"),
      (.actionUnsupported, "action"),
      (.attributeUnsupported, "attribute"),
      (.invalidUIElement, "Observe again"),
      (.failure, "failed"),
      (.notImplemented, "implement"),
    ]
    for (code, expected) in cases {
      let message = describeAXError(code)
      try require(message.contains("\(code.rawValue)"), "Missing AX code for \(code): \(message)")
      try require(
        message.contains(expected), "Missing plain-English guidance for \(code): \(message)")
    }
    let cannotComplete = describeAXError(.cannotComplete)
    try require(
      !cannotComplete.contains("Wait and try again"),
      "cannotComplete must not suggest retrying an unknown outcome")
    try require(
      cannotComplete.contains("action may already have applied"),
      "cannotComplete must warn that the action may already have applied")
    let failureGuidance = describeAXError(.failure)
    try require(
      failureGuidance.contains("Observe fresh state")
        && !failureGuidance.lowercased().contains("retry"),
      "AX failure guidance must direct the caller to observe fresh state")
    let readbackErr = setValueVerificationError(
      mode: .changed, sample: .unreadable(.failure), dispatched: true)
    try require(
      readbackErr.message.contains(
        "The write was already dispatched; observe fresh state")
        && !readbackErr.message.contains("try again"),
      "Post-write readback error must not recommend retrying")
    let deterministicReadback = setValueVerificationError(
      mode: .changed, sample: .unreadable(.illegalArgument), dispatched: true)
    try require(
      deterministicReadback.message.contains(
        "The write was already dispatched; observe fresh state")
        && !deterministicReadback.message.lowercased().contains("retry"),
      "Post-write readback must omit recovery hints that suggest retrying")
    try require(
      describeAXError(.apiDisabled).contains("System Settings"),
      "Missing Accessibility recovery hint")
  }

  static func checkRetainedReadState() throws {
    let pid = Int32.max
    let el = AXUIElementCreateApplication(pid)
    var births = [pid_t: String?]()
    let ref = StoredElement(
      el: el, role: kAXCheckBoxRole, enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &births)
    var disabled = AXBatch(el, [])
    disabled.merge(
      AXBatch.identity + [kAXEnabledAttribute, kAXValueAttribute],
      [
        kAXCheckBoxRole as CFString, NSNull(), kCFBooleanFalse, NSNumber(value: 1),
      ])
    for kind in ["read_value", "read_text", "find_text", "read_rows"] {
      try ref.validateState(disabled, hostPid: pid, access: ElementAccess(kind))
    }
    let value = try readScalarValue(ref) { _, key in disabled[key] }
    try require(value as? Int == 1)

    func reject(_ attrs: AXBatch, _ kind: String, owner: pid_t = Int32.max) throws {
      do {
        try ref.validateState(attrs, hostPid: owner, access: ElementAccess(kind))
        throw TestFailure("Unexpectedly accepted changed \(kind) target")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
    }
    try reject(disabled, "set_checked")
    try reject(disabled, "hover")
    try reject(disabled, "read_value", owner: pid - 1)
    var changed = disabled
    changed.merge([kAXRoleAttribute], [kAXButtonRole as CFString])
    try reject(changed, "read_value")
    changed = disabled
    changed.merge([kAXSubroleAttribute], [kAXSecureTextFieldSubrole as CFString])
    try reject(changed, "read_value")
  }

  private static func checkControlValues() async throws {
    try checkRetainedReadState()
    let pid = getpid()
    let el = AXUIElementCreateApplication(pid)
    var births = [pid_t: String?]()
    let ref = StoredElement(
      el: el, role: kAXCheckBoxRole, enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &births)
    let read = try requireValue(
      LiveActionRef(["type": "read_value", "ref": ["role": kAXCheckBoxRole]]))
    try require(!read.enabledRequired && isPassiveStep("read_value"))
    try require(ElementAccess("set_checked") == .requireEnabled && !isPassiveStep("set_checked"))

    var role = kAXCheckBoxRole
    var subrole: String?
    var value: CFTypeRef?
    var reads = 0
    func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
      expect(element == el, "Unexpected control element")
      switch key {
      case kAXRoleAttribute: return role as CFString
      case kAXSubroleAttribute: return subrole as CFString?
      case kAXValueAttribute:
        reads += 1
        return value
      default:
        TestFailure.record(TestFailure("Unexpected control read: \(key)"))
        return nil
      }
    }
    for scalar: CFTypeRef in [
      "" as CFString, String(repeating: "🦊\r\n", count: 300) as CFString,
      kCFBooleanFalse, kCFBooleanTrue, NSNumber(value: 0), NSNumber(value: 1),
      NSNumber(value: 2), NSNumber(value: 0.25),
    ] {
      value = scalar
      let actual = try readScalarValue(ref, readAttribute: attribute)
      try require(sameValue(actual, scalar), "Must preserve AX scalar types and complete strings")
    }
    for invalid: CFTypeRef? in [
      nil, el, NSNumber(value: Double.infinity), NSNumber(value: Double.nan),
    ] {
      value = invalid
      try await expectError(.unsupportedAction, "missing, composite or nonfinite AXValue") {
        _ = try readScalarValue(ref, readAttribute: attribute)
      }
    }
    var writes = [Bool]()
    func set(_ p: Object) async throws -> Object {
      try await performSetChecked(p, pid: pid, ref: ref, readAttribute: attribute) {
        target, checked in
        try require(target == el)
        writes.append(checked)
      }
    }
    for invalid: Object in [[:], ["checked": 0], ["checked": "false"]] {
      try await expectError(.invalidArgument, "explicit checked boolean required") {
        _ = try await set(invalid)
      }
    }
    reads = 0
    subrole = "AXSecureTextField"
    try await expectError(.permissionDenied, "live secure subrole") {
      _ = try readScalarValue(ref, readAttribute: attribute)
    }
    try await expectError(.permissionDenied, "secure control") {
      _ = try await set(["checked": true])
    }
    try require(reads == 0)
    subrole = nil
    for invalid: CFTypeRef? in [nil, NSNumber(value: 2), NSNumber(value: -1), "mixed" as CFString] {
      value = invalid
      try await expectError(.unsupportedAction, "unknown or mixed state") {
        _ = try await set(["checked": false])
      }
    }
    role = kAXButtonRole
    value = NSNumber(value: 0)
    try await expectError(.unsupportedAction, "ordinary button") {
      _ = try await set(["checked": true])
    }
    subrole = kAXSwitchSubrole
    value = "Off" as CFString
    let off = try await set(["checked": false])
    try require(
      off["checked"] as? Bool == false && off["verified"] as? Bool == true && writes.isEmpty)

    // An independent change between the initial read and dispatch must not be toggled back.
    _ = try await performSetChecked(
      ["checked": true], pid: pid, ref: ref,
      readAttribute: { element, key in
        let result = attribute(element, key)
        if key == kAXValueAttribute { value = "On" as CFString }
        return result
      }, write: { _, _ in throw TestFailure("Pressed a switch that was already on") })

    // First readback is still stale. Only verification, never the press, should repeat.
    role = kAXCheckBoxRole
    subrole = nil
    value = NSNumber(value: 0)
    let on = try await performSetChecked(
      ["checked": true], pid: pid, ref: ref,
      readAttribute: { element, key in
        let result = attribute(element, key)
        if key == kAXValueAttribute && !writes.isEmpty { value = kCFBooleanTrue }
        return result
      }, write: { _, checked in writes.append(checked) })
    try require(on["checked"] as? Bool == true && on["verified"] as? Bool == true)
    _ = try await set(["checked": true])
    try require(writes == [true])
    try await expectError(.verificationFailed, "unchanged state after dispatch") {
      _ = try await set(["checked": false])
    }
    try require(writes == [true, false])
    try TestFailure.checkCallbacks()
  }

  private static func checkWriteAndVerifyAXAsyncNativeFormatter() async throws {
    let pid = getpid()
    let appEl = AXUIElementCreateApplication(pid)

    // Simulate a native field whose formatter updates AXValue asynchronously after dispatch.
    var value = "old"
    var checks = 0
    var updater: Task<Void, Never>?
    defer { updater?.cancel() }
    let verified = try await writeAndVerifyAX(
      pid: pid, element: appEl, waitForReadback: true,
      notifications: [kAXValueChangedNotification],
      write: {
        updater = Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(10))
          value = "$100.00"
        }
      },
      matches: {
        checks += 1
        return evaluateSetValueReadback(
          mode: .changed, expected: "100", inWebArea: false, before: .scalar("old"),
          sample: .scalar(value)) == .changed
      })
    try require(verified, "Expected async native formatter update to verify under changed mode")
    try require(checks >= 2, "Expected at least one retry after initial stale read")
  }
}
