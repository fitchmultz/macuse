import AppKit
import Darwin
import Foundation
import os

private struct OpenFaultState: Sendable {
  var failSuffix: String?
  var openedFDs: [Int32] = []
}

private let openFault = OSAllocatedUnfairLock(initialState: OpenFaultState())

func open(_ path: UnsafePointer<CChar>, _ oflag: Int32, _ mode: mode_t) -> Int32 {
  let pathString = String(cString: path)
  let shouldFail = openFault.withLock { state -> Bool in
    guard let suffix = state.failSuffix, pathString.hasSuffix(suffix) else { return false }
    return true
  }
  if shouldFail {
    errno = ENOSPC
    return -1
  }
  let fd = Darwin.open(path, oflag, mode)
  if fd >= 0 {
    openFault.withLock { state in
      if state.failSuffix != nil { state.openedFDs.append(fd) }
    }
  }
  return fd
}

private struct TestFailure: Error { let message: String }

private func check(_ truth: @autoclosure () throws -> Bool, _ message: String) throws {
  if try !truth() { throw TestFailure(message: message) }
}

private func requireString(_ object: Object, _ key: String, _ context: String = "") throws -> String {
  guard let value = object[key] as? String else {
    throw TestFailure(message: "Expected String for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func requireInt(_ object: Object, _ key: String, _ context: String = "") throws -> Int {
  guard let value = object[key] as? Int else {
    throw TestFailure(message: "Expected Int for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func requireDouble(_ object: Object, _ key: String, _ context: String = "") throws -> Double {
  guard let value = object[key] as? Double else {
    throw TestFailure(message: "Expected Double for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func requireBool(_ object: Object, _ key: String, _ context: String = "") throws -> Bool {
  guard let value = object[key] as? Bool else {
    throw TestFailure(message: "Expected Bool for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

private func requireObjectArray(
  _ object: Object, _ key: String, _ context: String = ""
) throws -> [Object] {
  guard let value = object[key] as? [Object] else {
    throw TestFailure(
      message: "Expected [Object] for \(key)\(context.isEmpty ? "" : " in \(context)")")
  }
  return value
}

@main struct RecorderTests {
  static func main() throws {
    let defaultDuration = try Object().recordingDurationSec()
    try check(defaultDuration == 1800, "Unexpected default duration: \(defaultDuration)")
    for seconds in [1, 86_401, 9_223_372_036] {
      let duration = try ["maxDurationSec": seconds].recordingDurationSec()
      try check(
        duration == seconds && .now() + Double(duration) != DispatchTime.distantFuture,
        "Invalid accepted duration \(seconds)")
    }
    for value: Any in [0, 1.5, 9_223_372_037] {
      do {
        _ = try ["maxDurationSec": value].recordingDurationSec()
        throw TestFailure(message: "Accepted an invalid recording duration: \(value)")
      } catch let error as RPCError {
        try check(error.code == .invalidArgument, "Expected invalidArgument, got \(error.code)")
      }
    }
    try checkScrollTargets()
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    try checkArtifactsPartialInitAndConcurrency(in: root)

    let artifacts = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let time = artifacts.startedUptime
    let app = RecorderApp(pid: 42, name: "Fixture", bundleId: "com.macuse.fixture")
    guard let synthetic = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) else {
      throw TestFailure(message: "Failed to construct synthetic keyboard CGEvent")
    }
    try check(!isMacuseSyntheticEvent(synthetic), "Untagged CGEvent treated as synthetic")
    synthetic.setIntegerValueField(.eventSourceUserData, value: macuseSyntheticEventTag)
    try check(isMacuseSyntheticEvent(synthetic), "Tagged CGEvent not recognized as synthetic")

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
      var redactedError: String?
      let field = recordedKey(secureInput: secureInput, focus: focusState) {
        redactedError = "redaction must not read characters"
        return [:]
      }
      if let redactedError { throw TestFailure(message: redactedError) }
      try check(
        try requireString(field, "reason", "redaction") == reason,
        "Unexpected redaction reason")
      try artifacts.append(field, app: app, at: time + offset)
    }
    let uncertain = recordedKey(secureInput: false, focus: .unchecked) {
      ["kind": "type", "text": "fixture"]
    }
    try check(
      try requireString(uncertain, "kind", "uncertain") == "type"
        && requireString(uncertain, "text", "uncertain") == "fixture",
      "Unchecked focus key was not preserved")
    let first = ["x": 100.0, "y": 110.0], last = ["x": 108.0, "y": 110.0]
    let gestures: [(button: CGMouseButton, types: [CGEventType])] = [
      (.left, [.leftMouseDown, .leftMouseDragged, .leftMouseUp]),
      (.right, [.rightMouseDown, .rightMouseDragged, .rightMouseUp]),
      (.center, [.otherMouseDown, .otherMouseDragged, .otherMouseUp]),
    ]
    for (i, gesture) in gestures.enumerated() {
      for (j, type) in gesture.types.enumerated() {
        let point = j == 0 ? first : last
        let x = try requireDouble(point, "x", "gesture")
        let y = try requireDouble(point, "y", "gesture")
        guard
          let cg = CGEvent(
            mouseEventSource: nil, mouseType: type,
            mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: gesture.button)
        else {
          throw TestFailure(message: "Failed to construct mouse CGEvent for \(type)")
        }
        guard let event = NSEvent(cgEvent: cg) else {
          throw TestFailure(message: "Failed to bridge mouse CGEvent to NSEvent")
        }
        try check(
          RecorderPointer.mask.contains(.init(type: event.type)),
          "RecorderPointer.mask missing event type")
        guard let pointer = RecorderPointer(event) else {
          throw TestFailure(message: "RecorderPointer rejected valid mouse event")
        }
        var fields = pointer.fields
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
    let eventsPath = try requireString(result, "eventsPath", "result")
    let events = try String(contentsOfFile: eventsPath, encoding: .utf8)
    let steps = try requireObjectArray(workflow, "steps", "workflow")
    try check(try requireInt(workflow, "version", "workflow") == 1, "Unexpected workflow version")
    let expectedKinds = [
      "type", "type", "type", "key", "redacted_input", "redacted_input", "redacted_input",
      "drag", "drag", "drag", "scroll", "select_menu", "type",
    ]
    try check(
      steps.count == expectedKinds.count && steps.compactMap { $0["kind"] as? String } == expectedKinds,
      "Unexpected step kinds")
    try check(
      try requireString(steps[0], "text", "steps[0]") == "Hi!" && steps[0]["characters"] == nil,
      "Typed text did not coalesce or strip characters")
    let buttons = ["left", "right", "middle"]
    let rawDrags = try events.split(separator: "\n").compactMap { line -> String? in
      guard let event = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object else {
        throw TestFailure(message: "Expected JSON object line in events.jsonl")
      }
      return event["kind"] as? String == "pointer_dragged" ? event["button"] as? String : nil
    }
    try check(rawDrags == buttons, "Unexpected drag button events")
    let drags = steps.filter { $0["kind"] as? String == "drag" }
    try check(drags.compactMap { $0["button"] as? String } == buttons, "Unexpected drag step buttons")
    try check(
      drags.allSatisfy { $0["toLocation"] as? [String: Double] == last },
      "Drag steps did not record end location")
    try check(try requireDouble(steps[10], "amount", "scroll") == 10, "Scroll did not coalesce")
    try check(
      steps[11]["path"] as? [String] == ["File", "Export…"],
      "Menu selection path mismatch")
    try check(
      try requireString(metadata, "state", "metadata") == "stopped"
        && requireInt(metadata, "redactedCount", "metadata") == 3,
      "Metadata state or redactedCount mismatch")
    try check(
      try requireInt(metadata, "stepCount", "metadata") == steps.count,
      "Metadata stepCount mismatch")
    try check(
      try requireInt(metadata, "eventCount", "metadata") == events.split(separator: "\n").count,
      "Metadata eventCount mismatch")
    try check(
      try requireBool(result, "previewTruncated", "result") == true,
      "Expected truncated steps preview")
    try check(
      try requireObjectArray(result, "stepsPreview", "result").count == steps.count - 1,
      "Unexpected stepsPreview length")
    try check(
      !events.contains("safetyNote") && !events.contains("AXValue"),
      "Sensitive metadata leaked into events.jsonl")
    for key in ["directory", "eventsPath", "stepsPath", "sessionPath"] {
      let path = try requireString(result, key, "permissions")
      let info = try FileManager.default.attributesOfItem(atPath: path)
      try check(
        info[.posixPermissions] as? Int == (key == "directory" ? 0o700 : 0o600),
        "Unexpected permissions for \(key)")
    }
    print("Passed recorder coalescing, secure redaction, synthetic filtering, and private export")
  }

  private static func checkArtifactsPartialInitAndConcurrency(in root: URL) throws {
    // 1. Non-private recording root must fail initialization without leaving a child directory.
    let insecureBase = root.appendingPathComponent("insecure-base", isDirectory: true)
    let insecureRoot = insecureBase.appendingPathComponent("macuse-recordings", isDirectory: true)
    try FileManager.default.createDirectory(
      at: insecureRoot, withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o755])
    try FileManager.default.setAttributes(
      [.posixPermissions: 0o755], ofItemAtPath: insecureRoot.path)
    do {
      _ = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: insecureBase)
      throw TestFailure(message: "RecorderArtifacts accepted a non-private recordings root")
    } catch let error as RPCError {
      try check(error.code == .actionFailed, "Expected actionFailed for insecure root, got \(error.code)")
    }
    let leftovers = try FileManager.default.contentsOfDirectory(atPath: insecureRoot.path)
    try check(leftovers.isEmpty, "Failed RecorderArtifacts init left directory entries: \(leftovers)")

    // 1b. Genuine partial-init failures after mkdir and earlier file opens must close opened FDs
    //     and remove the partially created session directory.
    for (suffix, expectedOpenedCount) in [("/steps.json", 1), ("/session.json", 2)] {
      let partialBase = root.appendingPathComponent(
        "partial-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: partialBase, withIntermediateDirectories: false)
      let partialRoot = partialBase.appendingPathComponent("macuse-recordings", isDirectory: true)
      openFault.withLock {
        $0.failSuffix = suffix
        $0.openedFDs.removeAll()
      }
      defer {
        openFault.withLock {
          $0.failSuffix = nil
          $0.openedFDs.removeAll()
        }
      }
      do {
        _ = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: partialBase)
        throw TestFailure(message: "RecorderArtifacts succeeded despite injected failure on \(suffix)")
      } catch let error as POSIXError {
        try check(error.code == .ENOSPC, "Expected ENOSPC for \(suffix), got \(error.code)")
      }
      let openedFDs = openFault.withLock { $0.openedFDs }
      try check(
        openedFDs.count == expectedOpenedCount,
        "Expected \(expectedOpenedCount) opened FD(s) before \(suffix) failed, got \(openedFDs.count)")
      for fd in openedFDs {
        let rc = Darwin.fcntl(fd, F_GETFD)
        try check(
          rc == -1 && errno == EBADF,
          "Partial-init failure on \(suffix) leaked open FD \(fd)")
      }
      let partialLeftovers = try FileManager.default.contentsOfDirectory(atPath: partialRoot.path)
      try check(
        partialLeftovers.isEmpty,
        "Partial-init failure on \(suffix) left session directories: \(partialLeftovers)")
    }

    // 2. discard(after:) removes the directory and suppresses subsequent appends.
    let app = RecorderApp(pid: 99, name: "Teardown", bundleId: "com.macuse.teardown")
    let discarded = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let discardedDir = discarded.directory
    try discarded.append(["kind": "type", "text": "gone"], app: app, at: discarded.startedUptime + 0.1)
    try discarded.discard(after: RPCError(.actionFailed, "simulated attach failure"))
    try check(
      !FileManager.default.fileExists(atPath: discardedDir.path),
      "discard(after:) did not remove the recording directory")
    try discarded.append(["kind": "type", "text": "ignored"], app: app, at: discarded.startedUptime + 0.2)
    try check(
      !FileManager.default.fileExists(atPath: discardedDir.path),
      "append after discard recreated recording directory")

    // 3. Concurrent appends racing with finish must not deadlock, race, or drop counted events.
    let concurrent = try RecorderArtifacts(maxDurationSec: 30, temporaryDirectory: root)
    let failure = OSAllocatedUnfairLock<String?>(initialState: nil)
    let finishedResult = OSAllocatedUnfairLock<JSONPayload?>(initialState: nil)
    let group = DispatchGroup()
    let workers = 8
    let perWorker = 50
    for worker in 0..<workers {
      group.enter()
      DispatchQueue.global().async {
        defer { group.leave() }
        for index in 0..<perWorker {
          do {
            try concurrent.append(
              ["kind": "key", "key": "a", "worker": worker, "index": index],
              app: app, at: concurrent.startedUptime + Double(index) * 0.001)
          } catch {
            failure.withLock { if $0 == nil { $0 = "Concurrent append failed: \(error)" } }
            return
          }
        }
      }
    }
    group.enter()
    DispatchQueue.global().async {
      defer { group.leave() }
      usleep(1_000)
      do {
        let done = try concurrent.finish(
          at: Date(), uptime: concurrent.startedUptime + 1, reason: "concurrent_test")
        let payload = JSONPayload(done)
        finishedResult.withLock { $0 = payload }
      } catch {
        failure.withLock { if $0 == nil { $0 = "Concurrent finish failed: \(error)" } }
      }
    }
    try check(group.wait(timeout: .now() + 10) == .success, "Concurrent append/finish deadlocked")
    if let message = failure.withLock({ $0 }) { throw TestFailure(message: message) }
    guard let result = finishedResult.withLock({ $0 })?.object else {
      throw TestFailure(message: "Missing concurrent finish result")
    }
    try concurrent.append(["kind": "key", "key": "late"], app: app, at: concurrent.startedUptime + 2)
    let eventsPath = try requireString(result, "eventsPath", "concurrent result")
    let rawEvents = try String(contentsOfFile: eventsPath, encoding: .utf8)
    let lines = rawEvents.split(separator: "\n")
    for line in lines {
      let decoded = try JSONSerialization.jsonObject(with: Data(line.utf8))
      try check(decoded is Object, "Corrupt JSON line in concurrent events.jsonl")
    }
    let metadata = try object(result, path: "sessionPath")
    try check(
      try requireInt(metadata, "eventCount", "concurrent metadata") == lines.count,
      "Concurrent eventCount mismatch: metadata vs lines")
    print("Passed RecorderArtifacts partial-init cleanup, discard, and concurrent append/finish checks")
  }

  private static func checkScrollTargets() throws {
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
    try check(result.compactMap { $0["amount"] as? Double } == [10, 20, 7, 5], "Scroll target split mismatch")
    let targets = result.compactMap { $0["locator"] as? Object }
    try check(targets.compactMap { $0["windowId"] as? CGWindowID } == [11, 22, 22], "Scroll windowId mismatch")
    try check(
      targets.compactMap { $0["identifier"] as? String } == ["list", "list", "detail"],
      "Scroll identifier mismatch")

    // Without an AX hit, the pointer location is the only target evidence.
    var unlocated = RecorderSteps()
    for x in [20.0, 20.0, 300.0] {
      unlocated.accept([
        "kind": "scroll", "pid": pid_t(42), "direction": "down", "amount": 1.0,
        "location": ["x": x, "y": 75.0],
      ], at: 0)
    }
    try check(unlocated.finish().compactMap { $0["amount"] as? Double } == [2, 1], "Unlocated scroll mismatch")
  }

  private static func object(_ result: Object, path: String) throws -> Object {
    let filePath = try requireString(result, path, "result")
    let data = try Data(contentsOf: URL(fileURLWithPath: filePath))
    guard let decoded = try JSONSerialization.jsonObject(with: data) as? Object else {
      throw TestFailure(message: "Expected JSON object at \(filePath)")
    }
    return decoded
  }
}
