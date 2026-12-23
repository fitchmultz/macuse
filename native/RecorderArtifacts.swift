import AppKit
import Darwin
import Foundation

struct RecorderApp: Equatable {
  let pid: pid_t, name: String?, bundleId: String?
  var json: Object { ["pid": pid, "app": nullable(name), "bundleId": nullable(bundleId)] }
}

struct RecorderPointer {
  enum Phase: String {
    case down = "pointer_down", dragged = "pointer_dragged", up = "pointer_up"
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

struct RecorderSteps {
  private var steps = [Object]()
  private var pending: Object?
  private var pendingText = ""
  private var buttons = [String: Object]()
  private var menuClicks = [Object]()
  var count: Int { steps.count + menuClicks.count + (pending == nil ? 0 : 1) }

  mutating func flushIdle(at time: Double) {
    if let last = pending?["timestamp"] as? Double, time - last > 1.5 { flushPending() }
  }

  private mutating func flushPending() {
    if var pending {
      if pending["kind"] as? String == "type" { pending["text"] = pendingText }
      steps.append(pending)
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
    return steps
  }

  private func isMenuClick(_ event: Object) -> Bool {
    let role = (event["locator"] as? Object)?["role"] as? String
    return ["AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem"].contains(role ?? "")
  }

  private mutating func pointerUp(_ event: Object, button: String) {
    guard var down = buttons.removeValue(forKey: button),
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
        menuClicks.append(down)
        return
      }
    }
    flushMenuClicks()
    steps.append(down)
  }

  private func sameScrollTarget(_ a: Object, _ b: Object) -> Bool {
    if a["locator"] == nil && b["locator"] == nil {
      return a["location"] as? [String: Double] == b["location"] as? [String: Double]
    }
    guard var first = a["locator"] as? Object, var next = b["locator"] as? Object else { return false }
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
      if var current = pending, current["kind"] as? String == kind,
        current["pid"] as? pid_t == event["pid"] as? pid_t,
        kind != "scroll" || (current["direction"] as? String == event["direction"] as? String
          && sameScrollTarget(current, event))
      {
        current["timestamp"] = time
        if let text = event["text"] as? String { pendingText.append(contentsOf: text) }
        if let amount = event["amount"] as? Double {
          current["amount"] = (current["amount"] as? Double ?? 0) + amount
        }
        pending = current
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
        pending = step
      }
      return
    }
    if kind == "value_changed" { return }  // Never read or retain AXValue.
    flushPending()
    switch kind {
    case RecorderPointer.Phase.down.rawValue:
      if let button = event["button"] as? String { buttons[button] = event }
    case RecorderPointer.Phase.dragged.rawValue:
      if let button = event["button"] as? String { buttons[button]?["dragged"] = true }
    case RecorderPointer.Phase.up.rawValue:
      if let button = event["button"] as? String { pointerUp(event, button: button) }
    case "select_menu":
      menuClicks.removeAll()
      buttons = buttons.filter { !isMenuClick($0.value) }
      steps.append(event)
    case "focus_changed": break
    default:
      flushMenuClicks()
      var step = event
      step.removeValue(forKey: "characters")
      step.removeValue(forKey: "charactersIgnoringModifiers")
      steps.append(step)
    }
  }
}

final class RecorderArtifacts {
  let id = UUID().uuidString
  let startedAt = Date(), startedUptime = ProcessInfo.processInfo.systemUptime
  let maxDurationSec: Int
  let directory: URL
  private let events: FileHandle, workflow: FileHandle, session: FileHandle
  private var eventBuffer = Data()
  private var lastFlush: Double = 0
  private var steps = RecorderSteps()
  private var eventCount = 0, redactedCount = 0

  init(maxDurationSec: Int, temporaryDirectory: URL = FileManager.default.temporaryDirectory) throws {
    self.maxDurationSec = maxDurationSec
    let root = temporaryDirectory.appendingPathComponent("macuse-recordings", isDirectory: true)
    directory = root.appendingPathComponent(id, isDirectory: true)
    if mkdir(root.path, 0o700) != 0 && errno != EEXIST { throw Self.fileError() }
    var info = stat()
    guard lstat(root.path, &info) == 0, info.st_uid == geteuid(),
      info.st_mode & (S_IFMT | 0o777) == S_IFDIR | 0o700
    else { throw RPCError(.actionFailed, "Recording root is not a private directory.") }
    guard mkdir(directory.path, 0o700) == 0 else { throw Self.fileError() }
    do {
      events = try Self.create(directory.appendingPathComponent("events.jsonl"))
      workflow = try Self.create(directory.appendingPathComponent("steps.json"))
      session = try Self.create(directory.appendingPathComponent("session.json"))
      try session.write(contentsOf: Self.encode(summary(active: true)))
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
  }

  private static func fileError() -> Error { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }

  private static func create(_ url: URL) throws -> FileHandle {
    let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw fileError() }
    return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  }

  private static func encode(_ object: Object) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes, .sortedKeys])
  }

  func summary(active: Bool, stoppedAt: Date? = nil, reason: String? = nil, uptime: Double? = nil)
    -> Object
  {
    let time = uptime ?? ProcessInfo.processInfo.systemUptime
    let elapsed = Int((time - startedUptime) * 1000)
    return [
      "active": active, "state": active ? "recording" : "stopped", "sessionId": id,
      "startedAt": startedAt.ISO8601Format(), "stoppedAt": nullable(stoppedAt?.ISO8601Format()),
      "stopReason": nullable(reason), "elapsedMs": elapsed,
      "maxDurationSec": maxDurationSec, "eventCount": eventCount, "stepCount": steps.count,
      "redactedCount": redactedCount, "directory": directory.path,
      "eventsPath": directory.appendingPathComponent("events.jsonl").path,
      "stepsPath": directory.appendingPathComponent("steps.json").path,
      "sessionPath": directory.appendingPathComponent("session.json").path,
    ]
  }

  func append(_ fields: Object, app: RecorderApp, at time: Double) throws {
    let event = fields.merging(app.json) { old, _ in old }.merging(["timestamp": time]) { old, _ in old }
    eventBuffer.append(try Self.encode(event))
    eventBuffer.append(10)
    if eventBuffer.count >= 64 * 1024 || time - lastFlush >= 1 {
      try flushEvents()
      lastFlush = time
    }
    eventCount += 1
    if event["kind"] as? String == "redacted_input" { redactedCount += 1 }
    steps.accept(event, at: time)
  }

  private func flushEvents() throws {
    guard !eventBuffer.isEmpty else { return }
    try events.write(contentsOf: eventBuffer)
    eventBuffer.removeAll(keepingCapacity: true)
  }

  func finish(at date: Date, uptime: Double, reason: String) throws -> Object {
    defer {
      try? events.close()
      try? workflow.close()
      try? session.close()
    }
    try flushEvents()
    let recorded = steps.finish()
    var result = summary(active: false, stoppedAt: date, reason: reason, uptime: uptime)
    try workflow.write(contentsOf: Self.encode([
      "version": 1, "sessionId": id, "startedAt": result["startedAt"] ?? "",
      "stoppedAt": date.ISO8601Format(), "stopReason": reason, "durationMs": result["elapsedMs"] ?? 0,
      "redactedCount": redactedCount, "steps": recorded,
    ]))
    try session.truncate(atOffset: 0)
    try session.seek(toOffset: 0)
    try session.write(contentsOf: Self.encode(result))
    // Bound the JSON preview by size, including steps with long typed text or titles.
    var bytes = 0, preview = [Object]()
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
