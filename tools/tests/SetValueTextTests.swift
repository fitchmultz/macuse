import AppKit
import Foundation

extension SetValueTest {
  static func checkReadText() async throws {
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
      try await expectRPCError(.unsupportedAction, "no string AXValue") { _ = try read() }
    }
    attrs.merge([kAXValueAttribute], nil, status: .cannotComplete)
    try await expectRPCError(.actionFailed, "unavailable AXValue") { _ = try read() }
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
      try await expectRPCError(.invalidArgument, "split or out of bounds") {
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
    try await expectRPCError(
      .targetChanged, "selection moved to an identical occurrence during value read"
    ) {
      try verify("🦊", moveDuringRead: true)
    }
    try await expectRPCError(.verificationFailed, "stale selected text at the requested range") {
      try verify("🦉")
    }
    attrs.merge([kAXSubroleAttribute], ["AXSecureTextArea" as CFString])
    try await expectRPCError(.permissionDenied, "secure selection readback") { try verify("🦊") }
    try await expectRPCError(.permissionDenied, "live secure subrole before value access") {
      _ = try read()
    }
    try await expectRPCError(.permissionDenied, "secure selection") {
      _ = try query("read_text", ["selectionOnly": true])
    }
    try await expectRPCError(.permissionDenied, "secure search") {
      _ = try query("find_text", ["text": "aba"])
    }
    attrs.merge([kAXSubroleAttribute], nil, status: .apiDisabled)
    try await expectRPCError(.permissionDenied, "unavailable security metadata") { _ = try read() }

    let window = NativeWindow(
      app: NativeApp(pid: pid), birth: "fixture", el: el, id: 42, cg: nil,
      role: kAXSheetRole, title: nil, document: nil, frame: nil, minimized: false, focused: false,
      main: false, parentWindowId: 1, parentEl: AXUIElementCreateSystemWide())
    let dispatch = ActionDispatch()
    try await expectRPCError(.permissionDenied, "secure read_text step") {
      _ = try await dispatchAction(
        "read_text", action, window, SnapshotStore(), dispatch,
        liveMatch: .element(field(secure: true)), onElement: { _ in })
    }
    let owner = SurfaceOwner(pid: pid, birth: "fixture", bundleId: nil, appName: nil, root: el)
    let item = SurfaceItem(owner: owner, stored: field(secure: true), subrole: "AXSecureTextArea")
    try await expectRPCError(.permissionDenied, "secure surface read_text step") {
      _ = try await dispatchSurfaceAction("read_text", ["ref": "e1"], item, dispatch)
    }
    try require(!dispatch.sent)
  }

  static func checkFindPages(_ ref: StoredElement, _ attrs: AXBatch) async throws {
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
    try await expectRPCError(.actionFailed, "expired find_text scan") {
      _ = try TextRead("find_text", ["text": "a"]).read(ref, deadline: .now()) { _, key in
        try attrs.checked(key)
      }
    }

    for key in ["start", "count"] {
      for invalid: Any in [-1, 1.5, true, "1", NSNull()] {
        try await expectRPCError(.invalidArgument, "invalid find_text \(key)") {
          _ = try TextRead("find_text", ["text": "x", key: invalid])
        }
      }
    }
  }

  static func checkLiteralReplacement() throws {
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

  static func checkTextOccurrences() async throws {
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
      try await expectRPCError(.invalidArgument, "preflight \(kind)") {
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
    try await expectRPCError(.targetNotFound, "missing occurrence") {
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
    try await expectRPCError(.actionFailed, "expired before first selection") {
      _ = try await select.apply(to: text, requestDeadline: .now()) { _ in
        throw TestFailure("Expired select_text must not move the selection")
      }
    }
    try await expectRPCError(.targetChanged, "a replacement joined the previous grapheme") {
      _ = try await replace("all", with: "\u{301}").apply(to: "aaaa") { selection in
        (selection.value as NSString).replacingCharacters(in: selection.range, with: "\u{301}")
      }
    }
  }

  static func checkAutomaticSelectionText() throws {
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

  static func checkSelectionWrite() throws {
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
}
