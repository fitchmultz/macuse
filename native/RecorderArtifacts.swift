import AppKit
import Darwin
import Foundation
import os

struct RecorderApp: Equatable, Sendable {
  let pid: pid_t, name: String?, bundleId: String?
  var json: Object { ["pid": pid, "app": nullable(name), "bundleId": nullable(bundleId)] }
}

struct RecorderPointer: Sendable {
  enum Phase: String, Sendable {
    case down = "pointer_down"
    case dragged = "pointer_dragged"
    case up = "pointer_up"
  }

  private static let phases: [NSEvent.EventType: Phase] = [
    .leftMouseDown: .down, .leftMouseDragged: .dragged, .leftMouseUp: .up,
    .rightMouseDown: .down, .rightMouseDragged: .dragged, .rightMouseUp: .up,
    .otherMouseDown: .down, .otherMouseDragged: .dragged, .otherMouseUp: .up,
  ]
  static let mask = phases.keys.reduce(into: NSEvent.EventTypeMask()) {
    $0.insert(.init(type: $1))
  }

  let phase: Phase, button: String, clickCount: Int

  init?(_ event: NSEvent) {
    guard let phase = Self.phases[event.type] else { return nil }
    self.phase = phase
    switch event.buttonNumber {
    case 0: button = "left"
    case 1: button = "right"
    case 2: button = "middle"
    default: return nil
    }
    clickCount = event.clickCount
  }

  var fields: Object { ["kind": phase.rawValue, "button": button, "clickCount": clickCount] }
}

enum FocusPrivacy: Equatable { case unchecked, normal, secure }

func recordedKey(
  secureInput: Bool, focus: FocusPrivacy, read: () -> Object
) -> Object {
  if secureInput {
    return ["kind": "redacted_input", "reason": "secure_event_input"]
  }
  switch focus {
  case .secure: return ["kind": "redacted_input", "reason": "secure_field"]
  case .unchecked, .normal: return read()
  }
}

struct RecorderSteps: Sendable {
  private var steps = [JSONPayload]()
  private var pending: JSONPayload?
  private var pendingText = ""
  private var buttons = [String: JSONPayload]()
  private var menuClicks = [JSONPayload]()
  var count: Int { steps.count + menuClicks.count + (pending == nil ? 0 : 1) }

  mutating func flushIdle(at time: Double) {
    if let last = pending?.object["timestamp"] as? Double, time - last > 1.5 { flushPending() }
  }

  private mutating func flushPending() {
    if var step = pending?.object {
      if step["kind"] as? String == "type" { step["text"] = pendingText }
      steps.append(JSONPayload(step))
    }
    pending = nil
    pendingText = ""
  }

  private mutating func flushMenuClicks() {
    steps.append(contentsOf: menuClicks)
    menuClicks.removeAll()
  }

  mutating func finish() -> [Object] {
    flushMenuClicks()
    flushPending()
    return steps.map(\.object)
  }

  private func isMenuClick(_ event: Object) -> Bool {
    let role = (event["locator"] as? Object)?["role"] as? String
    return ["AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem"].contains(role ?? "")
  }

  private mutating func pointerUp(_ event: Object, button: String) {
    guard var down = buttons.removeValue(forKey: button)?.object,
      let from = down["location"] as? [String: Double],
      let to = event["location"] as? [String: Double]
    else { return }
    let distance = hypot((to["x"] ?? 0) - (from["x"] ?? 0), (to["y"] ?? 0) - (from["y"] ?? 0))
    if down.removeValue(forKey: "dragged") != nil, distance >= 6 {
      down["kind"] = "drag"
      down["toLocation"] = to
      down["toLocator"] = event["locator"]
      down.removeValue(forKey: "clickCount")
    } else {
      down["kind"] = "click"
      if isMenuClick(down) {
        menuClicks.append(JSONPayload(down))
        return
      }
    }
    flushMenuClicks()
    steps.append(JSONPayload(down))
  }

  private func sameScrollTarget(_ a: Object, _ b: Object) -> Bool {
    if a["locator"] == nil && b["locator"] == nil {
      return a["location"] as? [String: Double] == b["location"] as? [String: Double]
    }
    guard var first = a["locator"] as? Object, var next = b["locator"] as? Object else {
      return false
    }
    // The fallback point follows the cursor, not the identity of the AX control.
    first.removeValue(forKey: "fallbackWindowPoint")
    next.removeValue(forKey: "fallbackWindowPoint")
    return (first as NSDictionary).isEqual(to: next)
  }

  mutating func accept(_ event: Object, at time: Double) {
    flushIdle(at: time)
    let kind = event["kind"] as? String
    if kind == "type" || kind == "scroll" {
      flushMenuClicks()
      if var current = pending?.object, current["kind"] as? String == kind,
        current["pid"] as? pid_t == event["pid"] as? pid_t,
        kind != "scroll"
          || (current["direction"] as? String == event["direction"] as? String
            && sameScrollTarget(current, event))
      {
        current["timestamp"] = time
        if let text = event["text"] as? String { pendingText.append(contentsOf: text) }
        if let amount = event["amount"] as? Double {
          current["amount"] = (current["amount"] as? Double ?? 0) + amount
        }
        pending = JSONPayload(current)
      } else {
        flushPending()
        var step = event
        pendingText = step.removeValue(forKey: "text") as? String ?? ""
        step.removeValue(forKey: "keyCode")
        step.removeValue(forKey: "characters")
        step.removeValue(forKey: "charactersIgnoringModifiers")
        step.removeValue(forKey: "modifiers")
        step.removeValue(forKey: "deltaX")
        step.removeValue(forKey: "deltaY")
        step["startedTimestamp"] = time
        pending = JSONPayload(step)
      }
      return
    }
    if kind == "value_changed" { return }  // Never read or retain AXValue.
    flushPending()
    switch kind {
    case RecorderPointer.Phase.down.rawValue:
      if let button = event["button"] as? String { buttons[button] = JSONPayload(event) }
    case RecorderPointer.Phase.dragged.rawValue:
      if let button = event["button"] as? String { buttons[button]?.wrappedValue["dragged"] = true }
    case RecorderPointer.Phase.up.rawValue:
      if let button = event["button"] as? String { pointerUp(event, button: button) }
    case "select_menu":
      menuClicks.removeAll()
      buttons = buttons.filter { !isMenuClick($0.value.object) }
      steps.append(JSONPayload(event))
    case "focus_changed": break
    default:
      flushMenuClicks()
      var step = event
      step.removeValue(forKey: "characters")
      step.removeValue(forKey: "charactersIgnoringModifiers")
      steps.append(JSONPayload(step))
    }
  }
}

final class RecorderArtifacts: Sendable {
  let id = UUID().uuidString
  let startedAt = Date(), startedUptime = ProcessInfo.processInfo.systemUptime
  let maxDurationSec: Int
  let directory: URL
  private let events: FileHandle, workflow: FileHandle, session: FileHandle
  private struct State: Sendable {
    var eventBuffer = Data()
    var flushedBytes: UInt64 = 0
    var lastFlush: Double = 0
    var steps = RecorderSteps()
    var eventCount = 0, redactedCount = 0
    var closed = false
  }
  private let state = OSAllocatedUnfairLock(initialState: State())

  init(maxDurationSec: Int, temporaryDirectory: URL = FileManager.default.temporaryDirectory) throws
  {
    self.maxDurationSec = maxDurationSec
    let root = temporaryDirectory.appendingPathComponent("macuse-recordings", isDirectory: true)
    directory = root.appendingPathComponent(id, isDirectory: true)
    if mkdir(root.path, 0o700) != 0 && errno != EEXIST { throw Self.fileError() }
    var info = stat()
    guard lstat(root.path, &info) == 0, info.st_uid == geteuid(),
      info.st_mode & (S_IFMT | 0o777) == S_IFDIR | 0o700
    else { throw RPCError(.actionFailed, "Recording root is not a private directory.") }
    guard mkdir(directory.path, 0o700) == 0 else { throw Self.fileError() }
    var opened = [FileHandle]()
    do {
      events = try Self.create(directory.appendingPathComponent("events.jsonl"))
      opened.append(events)
      workflow = try Self.create(directory.appendingPathComponent("steps.json"))
      opened.append(workflow)
      session = try Self.create(directory.appendingPathComponent("session.json"))
      opened.append(session)
      try session.write(contentsOf: Self.encode(summary(active: true)))
    } catch {
      try Self.close(opened, removing: directory, after: error)
      throw error
    }
  }

  private static func close(
    _ handles: [FileHandle], removing directory: URL? = nil, after failure: Error? = nil
  ) throws {
    var errors = [String]()
    for handle in handles.reversed() {
      do { try handle.close() } catch {
        errors.append("Closing a recording file: \(error.localizedDescription)")
      }
    }
    if let directory {
      do { try FileManager.default.removeItem(at: directory) } catch {
        errors.append("Removing the recording directory: \(error.localizedDescription)")
      }
    }
    guard !errors.isEmpty else { return }
    if let failure { errors.insert(errorFor(failure).message, at: 0) }
    throw RPCError(.actionFailed, errors.joined(separator: " "))
  }

  func discard(after failure: Error) throws {
    state.withLock { $0.closed = true }
    try Self.close([events, workflow, session], removing: directory, after: failure)
  }

  private static func fileError() -> Error { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }

  private static func create(_ url: URL) throws -> FileHandle {
    let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw fileError() }
    return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  }

  private static func encode(_ object: Object) throws -> Data {
    try JSONSerialization.data(
      withJSONObject: object, options: [.withoutEscapingSlashes, .sortedKeys])
  }

  func summary(active: Bool, stoppedAt: Date? = nil, reason: String? = nil, uptime: Double? = nil)
    -> Object
  {
    let counts = state.withLock { ($0.eventCount, $0.steps.count, $0.redactedCount) }
    let time = uptime ?? ProcessInfo.processInfo.systemUptime
    let elapsed = Int(exactly: ((time - startedUptime) * 1000).rounded(.towardZero)) ?? 0
    return [
      "active": active, "state": active ? "recording" : "stopped", "sessionId": id,
      "startedAt": startedAt.ISO8601Format(), "stoppedAt": nullable(stoppedAt?.ISO8601Format()),
      "stopReason": nullable(reason), "elapsedMs": elapsed,
      "maxDurationSec": maxDurationSec, "eventCount": counts.0, "stepCount": counts.1,
      "redactedCount": counts.2, "directory": directory.path,
      "eventsPath": directory.appendingPathComponent("events.jsonl").path,
      "stepsPath": directory.appendingPathComponent("steps.json").path,
      "sessionPath": directory.appendingPathComponent("session.json").path,
    ]
  }

  func append(_ fields: Object, app: RecorderApp, at time: Double) throws {
    let event = fields.merging(app.json) { old, _ in old }.merging(["timestamp": time]) { old, _ in
      old
    }
    let encoded = try Self.encode(event)
    let payload = JSONPayload(event)
    try state.withLock { state in
      // A timed-out AX lookup may finish after the recorder has stopped.
      guard !state.closed else { return }
      state.eventBuffer.append(encoded)
      state.eventBuffer.append(10)
      // Finish retries a failed flush, so account for every event already in the buffer.
      state.eventCount += 1
      let event = payload.object
      if event["kind"] as? String == "redacted_input" { state.redactedCount += 1 }
      state.steps.accept(event, at: time)
      if state.eventBuffer.count >= 64 * 1024 || time - state.lastFlush >= 1 {
        try flushEvents(&state)
        state.lastFlush = time
      }
    }
  }

  private func flushEvents(_ state: inout State) throws {
    guard !state.eventBuffer.isEmpty else { return }
    // A failed write may have emitted a prefix. Overwrite it instead of duplicating it.
    try events.seek(toOffset: state.flushedBytes)
    try events.write(contentsOf: state.eventBuffer)
    state.flushedBytes += UInt64(state.eventBuffer.count)
    state.eventBuffer.removeAll(keepingCapacity: true)
  }

  func finish(at date: Date, uptime: Double, reason: String) throws -> Object {
    let result: Object
    do {
      var steps = try state.withLock { state in
        state.closed = true
        try flushEvents(&state)
        return state.steps
      }
      result = try writeSummary(steps.finish(), at: date, uptime: uptime, reason: reason)
    } catch {
      try Self.close([events, workflow, session], after: error)
      throw error
    }
    try Self.close([events, workflow, session])
    return result
  }

  private func writeSummary(_ recorded: [Object], at date: Date, uptime: Double, reason: String)
    throws -> Object
  {
    var result = summary(active: false, stoppedAt: date, reason: reason, uptime: uptime)
    try workflow.write(
      contentsOf: Self.encode([
        "version": 1, "sessionId": id, "startedAt": result["startedAt"] ?? "",
        "stoppedAt": date.ISO8601Format(), "stopReason": reason,
        "durationMs": result["elapsedMs"] ?? 0,
        "redactedCount": result["redactedCount"] ?? 0, "steps": recorded,
      ]))
    try session.truncate(atOffset: 0)
    try session.seek(toOffset: 0)
    try session.write(contentsOf: Self.encode(result))
    // Bound the JSON preview by size, including steps with long typed text or titles.
    var bytes = 0
    var preview = [Object]()
    for step in recorded {
      bytes += try Self.encode(step).count + 1
      if bytes > 8192 { break }
      preview.append(step)
    }
    result["stepsPreview"] = preview
    result["previewTruncated"] = preview.count < recorded.count
    return result
  }
}
