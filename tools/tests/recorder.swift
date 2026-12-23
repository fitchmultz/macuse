import AppKit
import Foundation

@main struct RecorderTests {
  static func main() throws {
    let defaultDuration = try Object().recordingDurationSec()
    precondition(defaultDuration == 1800)
    for seconds in [1, 86_401, 9_223_372_036] {
      let duration = try ["maxDurationSec": seconds].recordingDurationSec()
      precondition(duration == seconds && .now() + Double(duration) != DispatchTime.distantFuture)
    }
    for value: Any in [0, 1.5, 9_223_372_037] {
      do {
        _ = try ["maxDurationSec": value].recordingDurationSec()
        preconditionFailure("Accepted an invalid recording duration.")
      } catch let error as RPCError {
        precondition(error.code == .invalidArgument)
      }
    }
    checkScrollTargets()
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let artifacts = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let time = artifacts.startedUptime
    let app = RecorderApp(pid: 42, name: "Fixture", bundleId: "com.macuse.fixture")
    let synthetic = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)!
    precondition(!isMacuseSyntheticEvent(synthetic))
    synthetic.setIntegerValueField(.eventSourceUserData, value: macuseSyntheticEventTag)
    precondition(isMacuseSyntheticEvent(synthetic))

    func append(_ kind: String, _ offset: Double, _ fields: Object = [:]) throws {
      try artifacts.append(fields.merging(["kind": kind]) { old, _ in old }, app: app, at: time + offset)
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
    // Typing into AXSecureTextField with secureInput off must redact at event time even if focus
    // immediately returns to a normal field before any background worker drains.
    for (offset, secureInput, focusState, reason) in [
      (2.3, false, isSecureAXRole("AXTextArea", "AXSecureTextArea") ? FocusPrivacy.secure : .normal, "secure_field"),
      (2.4, false, isSecureAXRole("AXTextField", "AXSecureTextField") || isSecureAXRole("AXSecureTextField", nil) ? FocusPrivacy.secure : .normal, "secure_field"),
      (2.5, true, FocusPrivacy.normal, "secure_event_input"),
    ] {
      let field = recordedKey(secureInput: secureInput, focus: focusState) {
        preconditionFailure("redaction must not read characters")
      }
      precondition(field["reason"] as? String == reason)
      try artifacts.append(field, app: app, at: time + offset)
    }
    let uncertain = recordedKey(secureInput: false, focus: .unchecked) {
      ["kind": "type", "text": "fixture"]
    }
    precondition(uncertain["kind"] as? String == "type" && uncertain["text"] as? String == "fixture")
    let first = ["x": 100.0, "y": 110.0], last = ["x": 108.0, "y": 110.0]
    let gestures: [(button: CGMouseButton, types: [CGEventType])] = [
      (.left, [.leftMouseDown, .leftMouseDragged, .leftMouseUp]),
      (.right, [.rightMouseDown, .rightMouseDragged, .rightMouseUp]),
      (.center, [.otherMouseDown, .otherMouseDragged, .otherMouseUp]),
    ]
    for (i, gesture) in gestures.enumerated() {
      for (j, type) in gesture.types.enumerated() {
        let point = j == 0 ? first : last
        let cg = CGEvent(mouseEventSource: nil, mouseType: type,
          mouseCursorPosition: CGPoint(x: point["x"]!, y: point["y"]!), mouseButton: gesture.button)!
        let event = NSEvent(cgEvent: cg)!
        precondition(RecorderPointer.mask.contains(.init(type: event.type)))
        var fields = RecorderPointer(event)!.fields
        fields["location"] = point
        try artifacts.append(fields, app: app, at: time + 2.6 + Double(i) * 0.1 + Double(j) * 0.03)
      }
    }
    try append("scroll", 2.9, ["direction": "down", "amount": 4.0])
    try append("scroll", 3.0, ["direction": "down", "amount": 6.0])
    try append("pointer_down", 3.1, ["button": "left", "location": first, "locator": ["role": "AXMenuBarItem"]])
    try append("pointer_up", 3.2, ["button": "left", "location": first])
    try append("select_menu", 3.3, ["path": ["File", "Export…"]])
    try append("type", 3.4, ["text": String(repeating: "important ", count: 1000)])

    let result = try artifacts.finish(at: Date(), uptime: time + 4, reason: "requested")
    let workflow = try object(result, path: "stepsPath")
    let metadata = try object(result, path: "sessionPath")
    let events = try String(contentsOfFile: result["eventsPath"] as! String, encoding: .utf8)
    let steps = workflow["steps"] as! [Object]
    precondition(workflow["version"] as? Int == 1)
    precondition(steps.compactMap { $0["kind"] as? String } == [
      "type", "type", "type", "key", "redacted_input", "redacted_input", "redacted_input",
      "drag", "drag", "drag", "scroll", "select_menu", "type",
    ])
    precondition(steps[0]["text"] as? String == "Hi!" && steps[0]["characters"] == nil)
    let buttons = ["left", "right", "middle"]
    let rawDrags = try events.split(separator: "\n").compactMap { line -> String? in
      let event = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! Object
      return event["kind"] as? String == "pointer_dragged" ? event["button"] as? String : nil
    }
    precondition(rawDrags == buttons)
    let drags = steps.filter { $0["kind"] as? String == "drag" }
    precondition(drags.compactMap { $0["button"] as? String } == buttons)
    precondition(drags.allSatisfy { $0["toLocation"] as? [String: Double] == last })
    precondition(steps[10]["amount"] as? Double == 10)
    precondition(steps[11]["path"] as? [String] == ["File", "Export…"])
    precondition(metadata["state"] as? String == "stopped" && metadata["redactedCount"] as? Int == 3)
    precondition(metadata["stepCount"] as? Int == steps.count)
    precondition(metadata["eventCount"] as? Int == events.split(separator: "\n").count)
    precondition(result["previewTruncated"] as? Bool == true)
    precondition((result["stepsPreview"] as? [Object])?.count == steps.count - 1)
    precondition(!events.contains("safetyNote") && !events.contains("AXValue"))
    for key in ["directory", "eventsPath", "stepsPath", "sessionPath"] {
      let info = try FileManager.default.attributesOfItem(atPath: result[key] as! String)
      precondition(info[.posixPermissions] as? Int == (key == "directory" ? 0o700 : 0o600))
    }
    print("Passed recorder coalescing, secure redaction, synthetic filtering, and private export")
  }

  private static func checkScrollTargets() {
    var steps = RecorderSteps()
    func scroll(_ time: Double, _ amount: Double, _ window: CGWindowID, _ pane: String, x: Double) {
      let locator: Object = [
        "windowId": window, "identifier": pane, "fallbackWindowPoint": ["x": x - 10, "y": 50.0],
      ]
      steps.accept([
        "kind": "scroll", "pid": pid_t(42), "timestamp": time, "direction": "down",
        "amount": amount, "locator": locator, "location": ["x": x, "y": 75.0],
      ], at: time)
    }
    scroll(0, 10, 11, "list", x: 20)
    scroll(0.75, 20, 22, "list", x: 20)
    scroll(1, 3, 22, "detail", x: 20)
    scroll(1.1, 4, 22, "detail", x: 35)
    steps.accept([
      "kind": "scroll", "pid": pid_t(42), "direction": "down", "amount": 5.0,
      "location": ["x": 20.0, "y": 75.0],
    ], at: 1.2)
    let result = steps.finish()
    precondition(result.compactMap { $0["amount"] as? Double } == [10, 20, 7, 5])
    let targets = result.compactMap { $0["locator"] as? Object }
    precondition(targets.compactMap { $0["windowId"] as? CGWindowID } == [11, 22, 22])
    precondition(targets.compactMap { $0["identifier"] as? String } == ["list", "list", "detail"])

    // Without an AX hit, the pointer location is the only target evidence.
    var unlocated = RecorderSteps()
    for x in [20.0, 20.0, 300.0] {
      unlocated.accept([
        "kind": "scroll", "pid": pid_t(42), "direction": "down", "amount": 1.0,
        "location": ["x": x, "y": 75.0],
      ], at: 0)
    }
    precondition(unlocated.finish().compactMap { $0["amount"] as? Double } == [2, 1])
  }

  private static func object(_ result: Object, path: String) throws -> Object {
    let data = try Data(contentsOf: URL(fileURLWithPath: result[path] as! String))
    return try JSONSerialization.jsonObject(with: data) as! Object
  }
}
