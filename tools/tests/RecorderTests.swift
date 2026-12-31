import AppKit
import Foundation

@main struct RecorderTests {
  static func main() throws {
    try checkDurations()
    try checkScrollTargets()
    try checkInvalidPointerButton()
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    try checkWorkflow(in: root)
    try checkArtifactLifecycle(in: root)
    print("Passed native recorder")
  }

  private static func checkDurations() throws {
    let defaultDuration = try Object().recordingDurationSec()
    try check(defaultDuration == 1800, "Unexpected default duration: \(defaultDuration)")
    for seconds in [1, 86_401, 9_223_372_036] {
      let duration = try ["maxDurationSec": seconds].recordingDurationSec()
      try check(
        duration == seconds && .now() + Double(duration) != DispatchTime.distantFuture,
        "Invalid accepted duration \(seconds)")
    }
    for value: Any in [0, 1.5, 9_223_372_037] {
      try expectInvalidArg(
        { _ = try ["maxDurationSec": value].recordingDurationSec() },
        "invalid recording duration \(value)")
    }
  }

  private static func checkWorkflow(in root: URL) throws {
    let artifacts = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let time = artifacts.startedUptime
    let app = RecorderApp(pid: 42, name: "Fixture", bundleId: "com.macuse.fixture")
    guard let synthetic = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) else {
      throw TestFailure("Failed to construct synthetic keyboard CGEvent")
    }
    try check(!isMacuseSyntheticEvent(synthetic), "Untagged CGEvent treated as synthetic")
    synthetic.setIntegerValueField(.eventSourceUserData, value: macuseSyntheticEventTag)
    try check(isMacuseSyntheticEvent(synthetic), "Tagged CGEvent not recognized as synthetic")

    func append(_ kind: String, _ offset: Double, _ fields: Object = [:]) throws {
      try artifacts.append(
        fields.merging(["kind": kind]) { old, _ in old }, app: app, at: time + offset)
    }
    try append("type", 0.1, ["text": "H", "characters": "H", "keyCode": 4])
    try append("type", 0.2, ["text": "i"])
    try append("value_changed", 0.22)
    try append("type", 0.3, ["text": "!"])
    try append("focus_changed", 0.4)
    // First keystroke immediately after a focus change must decode and record when live focus is normal.
    let firstAfterFocus = recordedKey(secureInput: false, focus: .normal) {
      ["kind": "type", "text": "next"]
    }
    try artifacts.append(firstAfterFocus, app: app, at: time + 0.5)
    try append("type", 2.1, ["text": "idle split"])
    try append("key", 2.2, ["key": "enter", "modifiers": [] as [String]])
    let secureRoles: [(String, String?)] = [
      ("AXTextArea", "AXSecureTextArea"),
      ("AXTextField", "AXSecureTextField"),
      ("AXSecureTextField", nil),
    ]
    for (role, subrole) in secureRoles {
      try check(isSecureAXRole(role, subrole), "Secure role missed: \(role), \(subrole ?? "nil")")
    }
    for (offset, secureInput, focus, reason) in [
      (2.3, false, FocusPrivacy.secure, "secure_field"),
      (2.4, true, FocusPrivacy.normal, "secure_event_input"),
    ] {
      let field = recordedKey(secureInput: secureInput, focus: focus) {
        fatalError("Redaction must not read characters")
      }
      try check(field["reason"] as? String == reason, "Unexpected redaction reason: \(field)")
      try artifacts.append(field, app: app, at: time + offset)
    }
    let uncertain = recordedKey(secureInput: false, focus: .unchecked) {
      ["kind": "type", "text": "fixture"]
    }
    try check(
      try requireField(uncertain, "kind", as: String.self, "uncertain") == "type"
        && requireField(uncertain, "text", as: String.self, "uncertain") == "fixture",
      "Unchecked focus key was not preserved")
    let first = ["x": 100.0, "y": 110.0]
    let last = ["x": 108.0, "y": 110.0]
    let gestures: [(button: CGMouseButton, types: [CGEventType])] = [
      (.left, [.leftMouseDown, .leftMouseDragged, .leftMouseUp]),
      (.right, [.rightMouseDown, .rightMouseDragged, .rightMouseUp]),
      (.center, [.otherMouseDown, .otherMouseDragged, .otherMouseUp]),
    ]
    for (i, gesture) in gestures.enumerated() {
      for (j, type) in gesture.types.enumerated() {
        let point = j == 0 ? first : last
        let x = j == 0 ? 100.0 : 108.0
        guard
          let cg = CGEvent(
            mouseEventSource: nil, mouseType: type,
            mouseCursorPosition: CGPoint(x: x, y: 110), mouseButton: gesture.button)
        else {
          throw TestFailure("Failed to construct mouse CGEvent for \(type)")
        }
        guard let event = NSEvent(cgEvent: cg) else {
          throw TestFailure("Failed to bridge mouse CGEvent to NSEvent")
        }
        try check(
          RecorderPointer.mask.contains(.init(type: event.type)),
          "RecorderPointer.mask missing event type")
        guard let pointer = RecorderPointer(event) else {
          throw TestFailure("RecorderPointer rejected valid mouse event")
        }
        var fields = pointer.fields
        fields["location"] = point
        try artifacts.append(fields, app: app, at: time + 2.6 + Double(i) * 0.1 + Double(j) * 0.03)
      }
    }
    try append("scroll", 2.9, ["direction": "down", "amount": 4.0])
    try append("scroll", 3.0, ["direction": "down", "amount": 6.0])
    try append(
      "pointer_down", 3.1,
      ["button": "left", "location": first, "locator": ["role": "AXMenuBarItem"]])
    try append("pointer_up", 3.2, ["button": "left", "location": first])
    try append("select_menu", 3.3, ["path": ["File", "Export…"]])
    let longText = String(repeating: "important ", count: 1000)
    try append("type", 3.4, ["text": longText])

    let result = try artifacts.finish(at: Date(), uptime: time + 4, reason: "requested")
    let workflow = try object(result, path: "stepsPath")
    let metadata = try object(result, path: "sessionPath")
    let events = try readEvents(result)
    let steps = try requireField(workflow, "steps", as: [Object].self, "workflow")
    try check(
      try requireField(workflow, "version", as: Int.self, "workflow") == 1,
      "Unexpected workflow version")
    let expectedKinds = [
      "type", "type", "type", "key", "redacted_input", "redacted_input",
      "drag", "drag", "drag", "scroll", "select_menu", "type",
    ]
    try check(
      steps.count == expectedKinds.count
        && steps.compactMap { $0["kind"] as? String } == expectedKinds,
      "Unexpected step kinds")
    try check(
      try requireField(steps[0], "text", as: String.self, "steps[0]") == "Hi!"
        && steps[0]["characters"] == nil,
      "Typed text did not coalesce or strip characters")
    let buttons = ["left", "right", "middle"]
    let rawDrags = events.compactMap { event in
      event["kind"] as? String == "pointer_dragged" ? event["button"] as? String : nil
    }
    try check(rawDrags == buttons, "Unexpected drag button events")
    let drags = steps.filter { $0["kind"] as? String == "drag" }
    try check(
      drags.compactMap { $0["button"] as? String } == buttons, "Unexpected drag step buttons")
    try check(
      drags.allSatisfy { $0["toLocation"] as? [String: Double] == last },
      "Drag steps did not record end location")
    try check(
      steps.first { $0["kind"] as? String == "scroll" }?["amount"] as? Double == 10,
      "Scroll did not coalesce")
    try check(
      steps.first { $0["kind"] as? String == "select_menu" }?["path"] as? [String]
        == ["File", "Export…"],
      "Menu selection path mismatch")
    try check(
      try requireField(metadata, "state", as: String.self, "metadata") == "stopped"
        && requireField(metadata, "redactedCount", as: Int.self, "metadata") == 2,
      "Metadata state or redactedCount mismatch")
    try check(
      try requireField(metadata, "stepCount", as: Int.self, "metadata") == steps.count,
      "Metadata stepCount mismatch")
    try check(
      metadata["eventCount"] as? Int == events.count,
      "Metadata eventCount mismatch")
    try check(
      try requireField(result, "previewTruncated", as: Bool.self, "result") == true,
      "Expected truncated steps preview")
    let preview = try requireField(result, "stepsPreview", as: [Object].self)
    try check(
      preview.count < steps.count && steps.last?["text"] as? String == longText,
      "Large text was not bounded in the preview and retained in the workflow")
    try check(
      steps.prefix(3).compactMap { $0["text"] as? String } == ["Hi!", "next", "idle split"],
      "Text did not split on focus change and inactivity")
    for key in ["directory", "eventsPath", "stepsPath", "sessionPath"] {
      let path = try requireField(result, key, as: String.self, "permissions")
      let info = try FileManager.default.attributesOfItem(atPath: path)
      try check(
        info[.posixPermissions] as? Int == (key == "directory" ? 0o700 : 0o600),
        "Unexpected permissions for \(key)")
    }
  }

  private static func checkInvalidPointerButton() throws {
    let button = try requireValue(CGMouseButton(rawValue: 3))
    let cg = try requireValue(
      CGEvent(
        mouseEventSource: nil, mouseType: .otherMouseDown,
        mouseCursorPosition: CGPoint(x: 10, y: 20), mouseButton: button))
    let event = try requireValue(NSEvent(cgEvent: cg))
    try check(event.buttonNumber == 3, "Quartz did not bridge the extra mouse button")
    try check(RecorderPointer(event) == nil, "Recorder accepted an unsupported mouse button")
  }

  private static func checkScrollTargets() throws {
    var steps = RecorderSteps()
    func scroll(_ time: Double, _ amount: Double, _ window: CGWindowID, _ pane: String, x: Double) {
      let locator: Object = [
        "windowId": window, "identifier": pane, "fallbackWindowPoint": ["x": x - 10, "y": 50.0],
      ]
      steps.accept(
        [
          "kind": "scroll", "pid": pid_t(42), "timestamp": time, "direction": "down",
          "amount": amount, "locator": locator, "location": ["x": x, "y": 75.0],
        ], at: time)
    }
    scroll(0, 10, 11, "list", x: 20)
    scroll(0.75, 20, 22, "list", x: 20)
    scroll(1, 3, 22, "detail", x: 20)
    scroll(1.1, 4, 22, "detail", x: 35)
    steps.accept(
      [
        "kind": "scroll", "pid": pid_t(42), "direction": "down", "amount": 5.0,
        "location": ["x": 20.0, "y": 75.0],
      ], at: 1.2)
    let result = steps.finish()
    try check(
      result.compactMap { $0["amount"] as? Double } == [10, 20, 7, 5],
      "Scroll target split mismatch")
    let targets = result.compactMap { $0["locator"] as? Object }
    try check(
      targets.compactMap { $0["windowId"] as? CGWindowID } == [11, 22, 22],
      "Scroll windowId mismatch")
    try check(
      targets.compactMap { $0["identifier"] as? String } == ["list", "list", "detail"],
      "Scroll identifier mismatch")

    // Without an AX hit, the pointer location is the only target evidence.
    var unlocated = RecorderSteps()
    for x in [20.0, 20.0, 300.0] {
      unlocated.accept(
        [
          "kind": "scroll", "pid": pid_t(42), "direction": "down", "amount": 1.0,
          "location": ["x": x, "y": 75.0],
        ], at: 0)
    }
    try check(
      unlocated.finish().compactMap { $0["amount"] as? Double } == [2, 1],
      "Unlocated scroll mismatch")
  }

  static func readEvents(_ result: Object) throws -> [Object] {
    let path = try requireField(result, "eventsPath", as: String.self)
    let raw = try String(contentsOfFile: path, encoding: .utf8)
    return try raw.split(separator: "\n").map {
      try requireValue(JSONSerialization.jsonObject(with: Data($0.utf8)) as? Object)
    }
  }

  static func object(_ result: Object, path: String) throws -> Object {
    let filePath = try requireField(result, path, as: String.self, "result")
    let data = try Data(contentsOf: URL(fileURLWithPath: filePath))
    guard let decoded = try JSONSerialization.jsonObject(with: data) as? Object else {
      throw TestFailure("Expected JSON object at \(filePath)")
    }
    return decoded
  }
}
