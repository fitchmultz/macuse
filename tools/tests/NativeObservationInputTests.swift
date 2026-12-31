import AppKit
import Carbon.HIToolbox
import os

extension NativeObservationTest {
  static func checkBackgroundDrags() async throws {
    let remote = try ManagedTestProcess.spawnSleeper()
    defer { remote.terminateAndWait() }
    let remotePid = remote.process.processIdentifier
    let source = makeWindow(
      pid: remotePid, birth: try processBirthToken(pid: remotePid), id: 7,
      frame: CGRect(x: 300, y: 500, width: 100, height: 200))
    let params: Object = [
      "fromX": 20, "fromY": 30, "toX": 220, "toY": -10,
      "allowFocus": false, "durationMs": 0, "steps": 2,
    ]
    for delivery in [nil, "background"] {
      var action = params
      action["delivery"] = delivery
      let dispatch = ActionDispatch()
      var points = [CGPoint]()
      let result = try await pointer(
        "drag", action, dispatch,
        dragHit: { _ in
          expect(false, "A tear-off has no pinned destination")
          return nil
        },
        window: source, fromRef: nil, toRef: nil,
        post: { event, pid in
          expect(
            pid == source.pid && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7
          )
          points.append(event.location)
        })
      try require(
        dispatch.sent && result["delivery"] as? String == "background"
          && result["verified"] as? Bool == false
          && points == [
            CGPoint(x: 320, y: 530), CGPoint(x: 420, y: 510),
            CGPoint(x: 520, y: 490), CGPoint(x: 520, y: 490),
          ])
    }

    let frame = CGRect(x: 410, y: 500, width: 300, height: 200)
    let receiver = CGEntry(
      id: 8, pid: getpid(), frame: frame, layer: 0, zOrder: nil, onScreen: true, name: nil)
    let birth = try processBirthToken(pid: receiver.pid)
    func receivingWindow(_ entry: CGEntry, birthToken: String) -> NativeWindow {
      makeWindow(pid: entry.pid, birth: birthToken, id: entry.id, cg: entry, frame: entry.frame)
    }
    let destination = receivingWindow(receiver, birthToken: birth)
    var drop = params
    drop["toX"] = 210
    drop["toY"] = 10
    let end = CGPoint(x: 620, y: 510)
    let overlay = CGEntry(
      id: 15, pid: Int32.max, frame: CGRect(x: 0, y: 0, width: 1920, height: 1080),
      layer: 23, zOrder: 0, onScreen: true, name: nil)
    let windows = [overlay, receiver]
    try require(
      sessionPointVisible(end, in: destination, windows: windows, hitWindow: { _ in receiver })
        && !sessionPointVisible(end, in: destination, windows: windows, hitWindow: { _ in overlay })
        && sessionPointVisible(end, in: destination, windows: [receiver], hitWindow: { _ in nil }))

    var births = [pid_t: String?]()
    let fromRef = makeStoredElement(
      el: source.el, role: kAXApplicationRole, hostPid: source.pid, remoteBirths: &births)
    let toRef = makeStoredElement(
      el: destination.el, role: kAXApplicationRole, hostPid: destination.pid, remoteBirths: &births)
    try require(
      fromRef.pid == source.pid && toRef.pid == destination.pid && fromRef.pid != toRef.pid)
    let expectedDropPoints = [CGPoint(x: 320, y: 530), CGPoint(x: 470, y: 520), end, end]
    for delivery in [nil, "background"] {
      drop["delivery"] = delivery
      var events = [CGEvent]()
      let result = try await pointer(
        "drag", drop, ActionDispatch(), dragHit: { point in point == end ? receiver : nil },
        window: source, fromRef: nil, toRef: nil, toWindow: destination,
        post: { event, pid in
          expect(
            pid == source.pid
              && event.getIntegerValueField(.eventTargetUnixProcessID) == Int64(source.pid)
              && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
          events.append(event)
        })
      try require(
        result["delivery"] as? String == "background" && result["verified"] as? Bool == false
          && events.map(\.type) == [
            .leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp,
          ]
          && events.map(\.location) == expectedDropPoints)

      var refs: Object = ["allowFocus": false, "steps": 2, "durationMs": 0]
      refs["delivery"] = delivery
      events.removeAll()
      let byRef = try await pointer(
        "drag", refs, ActionDispatch(), dragHit: { point in point == end ? receiver : nil },
        window: source, fromRef: fromRef, toRef: toRef, toWindow: destination,
        frameOf: { el in
          el == source.el
            ? CGRect(x: 310, y: 520, width: 20, height: 20)
            : CGRect(x: 610, y: 500, width: 20, height: 20)
        },
        post: { event, pid in
          expect(pid == source.pid)
          events.append(event)
        })
      try require(
        byRef["delivery"] as? String == "background"
          && events.map(\.location) == expectedDropPoints)
    }

    // Cancel over another window releases at the source origin for both pinned and tear-off drags.
    for target in [destination, nil] {
      try await Task {
        var action = target == nil ? params : drop
        if target == nil { action["durationMs"] = 10 }
        let dispatch = ActionDispatch()
        let events = OSAllocatedUnfairLock(initialState: [(type: CGEventType, location: CGPoint)]())
        do {
          _ = try await pointer(
            "drag", action, dispatch, dragHit: { _ in receiver },
            window: source, fromRef: nil, toRef: nil, toWindow: target,
            post: { event, pid in
              expect(
                pid == source.pid
                  && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
              let type = event.type
              let location = event.location
              events.withLock { $0.append((type, location)) }
              if type == .leftMouseDragged { withUnsafeCurrentTask { $0?.cancel() } }
            })
          throw TestFailure("Drag ignored cancellation")
        } catch is CancellationError {}
        let recorded = events.withLock { $0 }
        try require(
          dispatch.sent
            && recorded.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp]
            && frame.contains(recorded[1].location)
            && recorded[2].location == CGPoint(x: 320, y: 530))
      }.value
    }

    // Destination obstruction, movement, replacement, and mid-drag cover/move scenarios.
    let moved = CGEntry(
      id: 8, pid: getpid(), frame: frame.offsetBy(dx: 10, dy: 0),
      layer: 0, zOrder: nil, onScreen: true, name: nil)
    let covered = CGEntry(
      id: 9, pid: getpid(), frame: frame, layer: 0, zOrder: nil, onScreen: true, name: nil)
    enum Obstruction: CaseIterable {
      case before
      case strict
      case noFocus
      case moved
      case replaced
      case movedOnRaise
      case coveredDuring
      case movedDuring
    }
    for obstruction in Obstruction.allCases {
      let midDrag = obstruction == .coveredDuring || obstruction == .movedDuring
      var action = drop
      action["allowFocus"] = obstruction != .noFocus && !midDrag
      action["delivery"] = obstruction == .strict ? "background" : "auto"
      var hit = midDrag ? receiver : covered
      var raises = 0
      var events = [CGEvent]()
      let dispatch = ActionDispatch()
      do {
        let result = try await pointer(
          "drag", action, dispatch, dragHit: { _ in hit },
          window: source, fromRef: nil, toRef: nil, toWindow: destination,
          resolveDrop: { pid, id in
            try require(pid == receiver.pid && id == receiver.id)
            if obstruction == .moved || (obstruction == .movedOnRaise && raises > 0) {
              return receivingWindow(moved, birthToken: birth)
            }
            if obstruction == .replaced {
              return receivingWindow(receiver, birthToken: "replacement")
            }
            return destination
          },
          raiseWindow: { window, dispatch in
            try require(sameWindow(window, destination) && !dispatch.sent)
            raises += 1
            dispatch.sent = true
            hit = receiver
          },
          post: { event, pid in
            expect(pid == source.pid)
            events.append(event)
            if event.type == .leftMouseDragged {
              if obstruction == .coveredDuring { hit = covered }
              if obstruction == .movedDuring { hit = moved }
            }
          })
        try require(
          obstruction == .before && raises == 1 && result["delivery"] as? String == "background"
            && events.map(\.type) == [
              .leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp,
            ] && events.last?.location == end)
      } catch let error as RPCError {
        try require(
          obstruction != .before && error.code == .targetChanged
            && raises == (obstruction == .movedOnRaise ? 1 : 0))
        if obstruction == .movedOnRaise {
          try require(dispatch.sent && events.isEmpty)
        } else if midDrag {
          try require(
            dispatch.sent
              && events.map(\.type) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp]
              && events.last?.location == CGPoint(x: 320, y: 530))
        } else {
          try require(!dispatch.sent && events.isEmpty)
        }
      }
    }

    for window in [source, nil] {
      var action = params
      if window != nil { action["delivery"] = "session" }
      let dispatch = ActionDispatch()
      try await expectRPCError(.focusRequired, "session drag without allowFocus") {
        _ = try await pointer(
          "drag", action, dispatch, window: window, fromRef: nil, toRef: nil,
          post: { _, _ in expect(false, "Session drag posted without allowFocus") })
      }
      try require(!dispatch.sent)
    }
  }

  static func checkKeyboardChords() async throws {
    typealias Expected = (CGEventType, Int64, UInt64)
    func check(_ events: [CGEvent], _ expected: [Expected]) throws {
      try require(events.count == expected.count)
      for (event, (type, code, flags)) in zip(events, expected) {
        try require(
          event.type == type && event.getIntegerValueField(.keyboardEventKeycode) == code
            && event.flags.rawValue == flags, "Key \(code): \(event.flags.rawValue) != \(flags)")
      }
    }
    let plain = try keyboardChord(keyCode: 0, flags: [])
    let state = try requireValue(plain.source).sourceStateID
    try require(state != .combinedSessionState && state != .hidSystemState)
    try require(
      (plain.press + plain.release).allSatisfy { CGEventSource(event: $0)?.sourceStateID == state })
    try check(plain.press, [(.keyDown, 0, 0)])
    try check(plain.release, [(.keyUp, 0, 0)])

    let controlShift: [Expected] = [(.flagsChanged, 59, 0x40001), (.flagsChanged, 56, 0x60003)]
    let unwind: [Expected] = [(.flagsChanged, 56, 0x40001), (.flagsChanged, 59, 0)]
    let chord = try keyboardChord(keyCode: 17, flags: [.control, .shift])
    let presses = controlShift + [(.keyDown, 17, 0x60003)]
    let releases: [Expected] = [(.keyUp, 17, 0x60003)] + unwind
    try check(chord.press, presses)
    try check(chord.release, releases)

    let command = try keyboardChord(keyCode: 9, flags: .command)
    try check(command.press, [(.flagsChanged, 55, 0x100008), (.keyDown, 9, 0x100008)])
    try check(command.release, [(.keyUp, 9, 0x100008), (.flagsChanged, 55, 0)])

    for (code, flag, mask): (CGKeyCode, NSEvent.ModifierFlags, UInt64) in [
      (55, .command, 0x100008), (54, .command, 0x100010),
      (58, .option, 0x80020), (61, .option, 0x80040),
      (59, .control, 0x40001), (62, .control, 0x42000),
      (56, .shift, 0x20002), (60, .shift, 0x20004),
      (63, .function, 0x800000), (57, .capsLock, 0x10000),
    ] {
      for flags: NSEvent.ModifierFlags in [[], flag] {
        let single = try keyboardChord(keyCode: code, flags: flags)
        try check(single.press, [(.flagsChanged, Int64(code), mask)])
        try check(single.release, [(.flagsChanged, Int64(code), 0)])
      }
    }
    let right = try keyboardChord(keyCode: 60, flags: [.control, .shift])
    try check(right.press, [(.flagsChanged, 59, 0x40001), (.flagsChanged, 60, 0x60005)])
    try check(right.release, [(.flagsChanged, 60, 0x40001), (.flagsChanged, 59, 0)])
    let all = try keyboardChord(
      keyCode: nil, flags: [.shift, .option, .command, .function, .capsLock, .control])
    try require(
      all.press.map { $0.getIntegerValueField(.keyboardEventKeycode) } == [55, 58, 59, 56, 63, 57])

    var events = [CGEvent]()
    _ = try await keyboard(
      "key", ["modifiers": ["shift", "ctrl"], "allowFocus": true], ActionDispatch(), window: nil,
      ref: nil,
      post: { event, pid in
        expect(pid == nil)
        events.append(event)
      })
    try check(events, controlShift + unwind)

    // Cancelled key hold still releases held modifiers with non-decreasing timestamps.
    let windowField = try requireValue(CGEventField(rawValue: 51))
    events.removeAll()
    let dispatch = ActionDispatch()
    let task = Task { @MainActor in
      let target = KeyboardTarget(
        pid: 12345, windowId: 7,
        post: { event, pid in
          expect(
            pid == 12345
              && event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid())
              && event.getIntegerValueField(.eventTargetUnixProcessID) == 12345
              && event.getIntegerValueField(windowField) == 7)
          events.append(event)
          if event.type == .keyDown { withUnsafeCurrentTask { $0?.cancel() } }
        }
      ) {}
      try await target.send(chord, dispatch, duration: 1000)
    }
    do {
      try await task.value
      throw TestFailure("Cancelled key hold completed")
    } catch is CancellationError {}
    try require(dispatch.sent && dispatch.postedBackgroundInput)
    try check(events, presses + releases)
    for (earlier, later) in zip(events, events.dropFirst()) {
      try require(earlier.timestamp <= later.timestamp, "Chord timestamps must be non-decreasing")
    }

    // Session delivery preserves Quartz-supplied PID/window fields.
    let fields: [CGEventField] = [
      .eventSourceUnixProcessID, .eventTargetUnixProcessID, windowField,
    ]
    for event in plain.press + plain.release {
      for field in fields { event.setIntegerValueField(field, value: 42) }
    }
    events.removeAll()
    let session = KeyboardTarget(
      pid: nil, windowId: nil,
      post: { event, pid in
        expect(pid == nil && fields.allSatisfy { event.getIntegerValueField($0) == 42 })
        events.append(event)
      }, checkFocus: {})
    try await session.send(plain, ActionDispatch(), duration: 0)
    try check(events, [(.keyDown, 0, 0), (.keyUp, 0, 0)])
  }

  static func checkKeyboardLayout() async throws {
    let map = activeKeyboardLayoutMap()
    if !map.isEmpty { try require(map[" "]?.keyCode == CGKeyCode(kVK_Space)) }
    try require(map["\n"] == nil && map["\t"] == nil && map["\u{1F4DD}"] == nil)
    if !map.isEmpty, let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() {
      try withExtendedLifetime(source) {
        guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return }
        let id = Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
        if id == "com.apple.keylayout.US" || id == "com.apple.keylayout.ABC" {
          try require(map["h"] == KeyboardLayoutEntry(keyCode: 4, modifiers: []))
          try require(map["!"] == KeyboardLayoutEntry(keyCode: 18, modifiers: .shift))
          try require(
            map["+"] == KeyboardLayoutEntry(keyCode: CGKeyCode(kVK_ANSI_Equal), modifiers: .shift))
          try require(
            map["*"] == KeyboardLayoutEntry(keyCode: CGKeyCode(kVK_ANSI_8), modifiers: .shift))
          try require(map["\u{00E5}"] == KeyboardLayoutEntry(keyCode: 0, modifiers: .option))
          // Option-E starts a composition and must never be sent alone for a standalone acute.
          try require(map["\u{00B4}"] != KeyboardLayoutEntry(keyCode: 14, modifiers: .option))
        }
      }
    }
    let text = "hello! 123+*\u{00E5}\u{00B4}\u{1F4DD}"
    var events = [CGEvent]()
    _ = try await keyboard(
      "type", ["text": text + "\r\n\t\n\r", "allowFocus": true], ActionDispatch(), window: nil,
      ref: nil,
      post: { event, pid in
        expect(pid == nil)
        events.append(event)
      })
    for type: CGEventType in [.keyDown, .keyUp] {
      let keys = events.filter { $0.type == type }
      try require(keys.count == text.count + 4)
      for (char, event) in zip(text, keys) {
        let mapped = map[char]
        try require(
          event.getIntegerValueField(.keyboardEventKeycode) == Int64(mapped?.keyCode ?? 0))
        var units = [UniChar](repeating: 0, count: char.utf16.count + 1)
        var length = 0
        event.keyboardGetUnicodeString(
          maxStringLength: units.count, actualStringLength: &length, unicodeString: &units)
        try require(
          units.prefix(length).elementsEqual(char.utf16)
            && event.flags.contains(.maskShift) == (mapped?.modifiers.contains(.shift) ?? false)
            && event.flags.contains(.maskAlternate)
              == (mapped?.modifiers.contains(.option) ?? false)
        )
      }
      try require(
        keys.suffix(4).map { $0.getIntegerValueField(.keyboardEventKeycode) } == [36, 48, 36, 36])
    }
  }

  static func checkMachO() throws {
    func words(_ values: [UInt32], big: Bool = false) -> Data {
      values.map { big ? $0.bigEndian : $0.littleEndian }.withUnsafeBytes { Data($0) }
    }
    func thin(_ name: String, command: UInt32 = 0xc) -> Data {
      let path = Data(name.utf8)
      let size = (24 + path.count + 8) & ~7
      return words([0xfeed_facf, 0x100000c, 0, 2, 1, UInt32(size), 0, 0])
        + words([command, UInt32(size), 24, 0, 0, 0]) + path + Data(count: size - 24 - path.count)
    }
    let linked = thin("@rpath/libSDL3.0.dylib")
    let other = thin("/usr/lib/libSystem.B.dylib")
    try require(machOLinksSDL3(linked) && !machOLinksSDL3(other))
    let files = FileManager.default
    let directory = files.temporaryDirectory.appendingPathComponent(
      "macuse-sdl3-\(UUID().uuidString)")
    try files.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: directory) }
    let executable = directory.appendingPathComponent("sdl-freerdp3")
    let symlink = directory.appendingPathComponent("sdl-freerdp")
    try linked.write(to: executable)
    try files.createSymbolicLink(
      atPath: symlink.path, withDestinationPath: executable.lastPathComponent)
    try require(machOLinksSDL3(at: symlink))
    for command: UInt32 in [0x8000_0018, 0x8000_001f, 0x20] {
      try require(machOLinksSDL3(thin("@rpath/SDL3.framework/Versions/A/SDL3", command: command)))
    }
    try require(!machOLinksSDL3(thin("libSDL3.dylib", command: 0xd)))
    for big in [true, false] {
      let fat =
        words(
          [
            0xcafe_babe, 2, 0x1000007, 3, 48, UInt32(other.count), 0,
            0x100000c, 0, UInt32(48 + other.count), UInt32(linked.count), 0,
          ], big: big) + other + linked
      try require(machOLinksSDL3(fat))
      let wide =
        words([0xcafe_babf, 1, 0x100000c, 0], big: big)
        + [UInt64(40), UInt64(linked.count)].map { big ? $0.bigEndian : $0.littleEndian }
        .withUnsafeBytes { Data($0) } + words([0, 0]) + linked
      try require(machOLinksSDL3(wide))
      for data in [fat, wide, linked] {
        for count in 0..<data.count { try require(!machOLinksSDL3(data.prefix(count))) }
      }
      var overflow = wide
      overflow.replaceSubrange(16..<24, with: Data(repeating: 0xff, count: 8))
      try require(!machOLinksSDL3(overflow))
    }
    for (offset, value): (Int, UInt32) in [
      (16, .max), (20, .max), (36, 0), (36, .max), (40, 4), (40, .max),
    ] {
      var malformed = linked
      malformed.replaceSubrange(offset..<(offset + 4), with: words([value]))
      try require(!machOLinksSDL3(malformed))
    }
    var unterminated = linked
    for i in 56..<unterminated.count where unterminated[i] == 0 { unterminated[i] = 65 }
    try require(!machOLinksSDL3(unterminated))
    try require(machOLinksSDL3((Data([0]) + linked).dropFirst()))
  }

  static func checkSessionPointer(_ window: NativeWindow) async throws {
    let frame = try requireValue(window.frame)
    let hit = CGEntry(
      id: try requireValue(window.id), pid: window.pid, frame: frame, layer: 0, zOrder: 0,
      onScreen: true, name: nil)
    let from = CGPoint(x: frame.minX + 5, y: frame.minY + 8)
    let to = CGPoint(x: frame.minX + 17, y: frame.minY + 10)
    let mid = CGPoint(x: frame.minX + 11, y: frame.minY + 9)
    typealias Edge = (CGEventType, CGPoint)
    let move: Edge = (.mouseMoved, from)
    let click: [Edge] = [(.leftMouseDown, from), (.leftMouseUp, from)]
    let drag: [Edge] = [
      (.leftMouseDown, from), (.leftMouseDragged, mid), (.leftMouseDragged, to), (.leftMouseUp, to),
    ]
    let down: [Edge] = [(.rightMouseDown, from)]
    let up: [Edge] = [(.rightMouseUp, to)]
    for (kind, normal, primed): (String, [Edge], [Edge]) in [
      ("click", click, [move] + click),
      ("mouse_down", down, [move] + down),
      ("mouse_up", up, [(.rightMouseDragged, to)] + up),
      ("drag", drag, [move] + drag),
      ("hover", [move], [move]),
      ("scroll", [move, (.scrollWheel, from)], [move, (.scrollWheel, from)]),
    ] {
      let params: Object = [
        "delivery": "session", "allowFocus": true, "steps": 2, "durationMs": 0,
        "clickCount": kind == "mouse_up" ? 2 : 1,
        "x": kind == "mouse_up" ? 17 : 5, "y": kind == "mouse_up" ? 10 : 8,
        "fromX": 5, "fromY": 8, "toX": 17, "toY": 10, "direction": "down",
        "button": kind.hasPrefix("mouse_") ? "right" : "left",
      ]
      if kind == "mouse_up" {
        let expired = ActionDispatch()
        expired.liveDeadline = .now
        try await expectRPCError(.targetNotFound, "expired mouse_up") {
          _ = try await pointer(
            kind, params, expired, dragHit: { _ in hit }, window: window, fromRef: nil, toRef: nil,
            frameOf: { _ in frame }, raiseWindow: { _, _ in }, isFreeRDPSDL3: { _ in true },
            post: { _, _ in expect(false, "Expired mouse_up posted input") })
        }
        try require(!expired.sent)
      }
      for (freeRDP, cancel) in [(false, false), (true, false), (true, true)] {
        if cancel && (kind == "hover" || kind == "scroll") { continue }
        let dispatch = ActionDispatch()
        var posted = [CGEvent]()
        let task = Task { @MainActor in
          let result = try await pointer(
            kind, params, dispatch, dragHit: { _ in hit }, window: window, fromRef: nil, toRef: nil,
            frameOf: { _ in frame }, raiseWindow: { _, _ in }, isFreeRDPSDL3: { _ in freeRDP },
            post: { event, pid in
              expect(pid == nil)
              posted.append(event)
              if cancel
                && (kind == "drag" || kind == "mouse_up"
                  ? event.location == to : event.type == .mouseMoved)
              {
                withUnsafeCurrentTask { $0?.cancel() }
              }
            })
          try require(result["delivery"] as? String == "session")
        }
        do {
          try await task.value
          try require(!cancel)
        } catch is CancellationError { try require(cancel) }
        let expected =
          cancel && (kind == "click" || kind == "mouse_down") ? [move] : (freeRDP ? primed : normal)
        try require(
          dispatch.sent && !dispatch.postedBackgroundInput && posted.count == expected.count)
        for (event, edge) in zip(posted, expected) {
          try require(event.type == edge.0 && event.location == edge.1, kind)
        }
        if kind == "mouse_up" {
          try require(posted.last?.getIntegerValueField(.mouseEventClickState) == 2)
        }
      }
    }

    // Recheck session visibility after FreeRDP's motion primer before pressing.
    let occluder = CGEntry(
      id: 99, pid: window.pid - 1, frame: frame, layer: 0, zOrder: 0, onScreen: true, name: nil)
    var obscured = false
    var postedAfterMove = [CGEventType]()
    let obscuredDispatch = ActionDispatch()
    try await expectRPCError(.targetChanged, "click continued after obscured during motion settle")
    {
      _ = try await pointer(
        "click", ["delivery": "session", "allowFocus": true, "x": 5, "y": 8], obscuredDispatch,
        dragHit: { _ in obscured ? occluder : hit }, window: window, fromRef: nil, toRef: nil,
        frameOf: { _ in frame }, raiseWindow: { _, _ in }, isFreeRDPSDL3: { _ in true },
        post: { event, _ in
          postedAfterMove.append(event.type)
          if event.type == .mouseMoved { obscured = true }
        })
    }
    try require(obscuredDispatch.sent && postedAfterMove == [.mouseMoved])
  }

  static func checkSDL3Routing(_ window: NativeWindow) async throws {
    let pointerKinds = ["click", "hover", "mouse_down", "mouse_up", "drag", "scroll"]
    let keyboardKinds = ["key", "type", "paste"]
    let windowField = try requireValue(CGEventField(rawValue: 51))
    for kind in keyboardKinds + pointerKinds {
      var action: Object = [
        "key": "a", "text": "a", "direction": "down", "durationMs": 0, "steps": 2,
        "x": 5, "y": 8, "fromX": 5, "fromY": 8, "toX": 17, "toY": 10,
      ]
      let keyboardAction = keyboardKinds.contains(kind)
      for (sdl, freeRDP) in [(false, false), (true, false), (true, true)] {
        if keyboardAction && !sdl { continue }
        let blocked = keyboardAction || (freeRDP && kind != "scroll")
        for (delivery, allow) in [
          ("auto", false), ("background", false), ("background", true), ("session", false),
        ] {
          if !blocked && delivery == "session" { continue }
          action["allowFocus"] = allow
          action["delivery"] = delivery
          let dispatch = ActionDispatch()
          var posted = [CGEventType]()
          func post(_ event: CGEvent, _ pid: pid_t?) {
            expect(
              pid == window.pid
                && event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid())
                && event.getIntegerValueField(.eventTargetUnixProcessID) == Int64(window.pid)
                && event.getIntegerValueField(windowField) == 7)
            posted.append(event.type)
          }
          do {
            let result =
              keyboardAction
              ? try await keyboard(
                kind, action, dispatch, window: window, ref: nil,
                isSDL3: { _ in sdl }, frontmostPid: { nil }, post: post)
              : try await pointer(
                kind, action, dispatch, window: window, fromRef: nil, toRef: nil,
                isSDL3: { _ in sdl }, isFreeRDPSDL3: { _ in freeRDP }, post: post)
            try require(
              !blocked && dispatch.sent && dispatch.postedBackgroundInput
                && result["delivery"] as? String == "background" && !posted.isEmpty)
            if kind == "scroll" {
              try require(posted == (sdl ? [.scrollWheel] : [.mouseMoved, .scrollWheel]))
            } else if kind == "click" {
              let click: [CGEventType] = [.leftMouseDown, .leftMouseUp]
              try require(posted == (sdl ? click : [.mouseMoved] + click))
            }
          } catch let error as RPCError {
            try require(
              blocked && !dispatch.sent && posted.isEmpty
                && error.code == (allow ? .unsupportedAction : .focusRequired)
                && error.message.contains("SDL3"), error.message)
          }
        }
      }
    }
  }

  static func checkInputRouting() async throws {
    try await checkKeyboardChords()
    try await checkKeyboardLayout()
    try checkMachO()
    try require(systemKeyCode(["key": "volume_up"]) != nil)
    try require(systemKeyCode(["key": "volume_up", "keyCode": 0]) == nil)

    // Invalid keyboard args and empty typing complete before recipient preparation.
    for params: Object in [
      ["key": "not-a-key"], ["keyCode": -1], ["key": "a", "modifiers": ["bogus"]],
      ["key": "a", "durationMs": -1], ["key": 3, "modifiers": ["shift"]], ["text": 42],
    ] {
      let dispatch = ActionDispatch()
      try await expectRPCError(.invalidArgument, "invalid keyboard input") {
        _ = try await dispatchAction(
          params["text"] == nil ? "key" : "type",
          params.merging(["allowFocus": false]) { a, _ in a },
          nil, SnapshotStore(), dispatch
        ) { _ in }
      }
      try require(!dispatch.sent)
    }
    let empty = ActionDispatch()
    _ = try await dispatchAction(
      "type", ["text": "", "allowFocus": false], nil, SnapshotStore(), empty
    ) { _ in }
    try require(!empty.sent)

    let pid = Int32.max
    let frame = CGRect(x: 300, y: 500, width: 100, height: 200)
    let window = makeWindow(pid: pid, id: 7, frame: frame)
    try await checkSDL3Routing(window)
    try await checkSessionPointer(window)

    for (kind, params, expected): (String, Object, ErrorCode) in [
      ("key", ["delivery": "background", "key": "a"], .focusRequired),
      ("type", ["delivery": "background", "text": "a"], .focusRequired),
      ("select_menu", ["path": ["File", ""]], .invalidArgument),
    ] {
      let dispatch = ActionDispatch()
      try await expectRPCError(expected, "nonexistent recipient \(kind)") {
        _ = try await dispatchAction(kind, params, window, SnapshotStore(), dispatch) { _ in }
      }
      try require(!dispatch.sent)
    }

    var events = [CGEventType]()
    _ = try await pointer(
      "click", ["delivery": "background", "x": 5, "y": 8], ActionDispatch(),
      window: window, fromRef: nil, toRef: nil,
      post: { event, recipient in
        expect(
          recipient == pid && event.location == CGPoint(x: 305, y: 508)
            && event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 7)
        events.append(event.type)
      })
    try require(events == [.mouseMoved, .leftMouseDown, .leftMouseUp])

    // Clipped button falls back to AXPress on auto single-click; refuses pointer delivery otherwise.
    var births = [pid_t: String?]()
    let button = makeStoredElement(
      el: window.el, role: kAXButtonRole, hostPid: pid, remoteBirths: &births)
    let clipped = CGRect(x: frame.minX, y: frame.maxY - 5, width: 100, height: 30)
    var presses = 0
    func clippedClick(_ input: Object, advertised: Bool) async throws -> Object {
      try await pointer(
        "click", input, ActionDispatch(), window: window, fromRef: button, toRef: nil,
        frameOf: { _ in clipped },
        pressButton: { el, _ in
          try require(el == button.el)
          if advertised { presses += 1 }
          return advertised
        },
        isSDL3: { _ in true }, isFreeRDPSDL3: { _ in true },
        post: { _, _ in expect(false, "Posted a mouse event outside the window") })
    }
    let click = try await clippedClick(["allowFocus": false], advertised: true)
    try require(click["method"] as? String == kAXPressAction && presses == 1)
    for (params, advertised): (Object, Bool) in [
      (["delivery": "background"], true), (["clickCount": 2], true), ([:], false),
    ] {
      try await expectRPCError(.invalidArgument, "clipped pointer click") {
        _ = try await clippedClick(params, advertised: advertised)
      }
      try require(presses == 1)
    }
    try await expectRPCError(.targetChanged, "missing bounds for pointer delivery") {
      _ = try await pointer(
        "click", ["delivery": "background"], ActionDispatch(), window: window,
        fromRef: button, toRef: nil,
        post: { _, _ in expect(false, "Posted click without target point") })
    }
    for kind in ["window_focus", "app_activate", "launch_app", "open_url", "open_file"] {
      let dispatch = ActionDispatch()
      try await expectRPCError(.focusRequired, "unexpected activation \(kind)") {
        _ = try await dispatchAction(
          kind, ["allowFocus": false, "activate": true], nil, SnapshotStore(), dispatch
        ) { _ in }
      }
      try require(!dispatch.sent)
    }
  }

  static func checkShortcutCancellation() async throws {
    let ready = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: ready) }
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/bin/sh")
    child.arguments = ["-c", #"trap '' TERM; : > "$1"; exec /bin/sleep 5"#, "test", ready.path]
    let task = Task { @MainActor in
      _ = try await Shortcut.execute(child, stage: nil)
    }
    do {
      let deadline = ContinuousClock.now + .seconds(2)
      while !FileManager.default.fileExists(atPath: ready.path) {
        try require(ContinuousClock.now < deadline, "Child failed to start")
        try await Task.sleep(for: .milliseconds(10))
      }
      task.cancel()
      try await expectRPCError(.unknownOutcome, "cancelled shortcut") { try await task.value }
      try require(
        !child.isRunning && child.terminationStatus == SIGKILL
          && kill(child.processIdentifier, 0) == -1 && errno == ESRCH)
    } catch {
      task.cancel()
      if child.isRunning { kill(child.processIdentifier, SIGKILL) }
      _ = await task.result
      throw error
    }
  }

  static func checkShortcutPostExitPipeDrain() async throws {
    func runWithDescendant(
      _ script: String, stdoutTruncated: Bool, stderrTruncated: Bool
    ) async throws {
      let pidFile = FileManager.default.temporaryDirectory
        .appendingPathComponent("macuse-descendant-\(UUID().uuidString).pid")
      var descendantPid: pid_t?
      defer {
        if let pid = descendantPid
          ?? (try? String(contentsOf: pidFile, encoding: .utf8))
          .flatMap({ pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }),
          pid > 1
        {
          kill(pid, SIGKILL)
        }
        try? FileManager.default.removeItem(at: pidFile)
      }
      let child = Process()
      child.executableURL = URL(fileURLWithPath: "/bin/sh")
      child.arguments = ["-c", script, "test", pidFile.path]
      let clock = ContinuousClock()
      let started = clock.now
      let result = try await Shortcut.execute(child, stage: nil)
      let elapsed = clock.now - started
      let pidText = try String(contentsOf: pidFile, encoding: .utf8)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard let pid = pid_t(pidText), pid > 1 else {
        throw RPCError(.verificationFailed, "Missing background descendant PID")
      }
      descendantPid = pid
      try require(
        kill(pid, 0) == 0 && elapsed < .seconds(2) && result["exitStatus"] as? Int32 == 0
          && result["stdout"] as? String == "buffered-out\n"
          && result["stderr"] as? String == "buffered-err\n"
          && (result["stdoutTruncated"] as? Bool == true) == stdoutTruncated
          && (result["stderrTruncated"] as? Bool == true) == stderrTruncated)
    }
    try await runWithDescendant(
      #"printf 'buffered-out\n'; printf 'buffered-err\n' >&2; /bin/sleep 10 & echo $! > "$1"; exit 0"#,
      stdoutTruncated: true, stderrTruncated: true)
    try await runWithDescendant(
      #"printf 'buffered-out\n'; printf 'buffered-err\n' >&2; /bin/sleep 10 2>&- & echo $! > "$1"; exit 0"#,
      stdoutTruncated: true, stderrTruncated: false)
    let clean = Process()
    clean.executableURL = URL(fileURLWithPath: "/bin/sh")
    clean.arguments = ["-c", #"printf 'clean-out\n'; printf 'clean-err\n' >&2; exit 0"#]
    let cleanResult = try await Shortcut.execute(clean, stage: nil)
    try require(
      cleanResult["stdout"] as? String == "clean-out\n"
        && cleanResult["stderr"] as? String == "clean-err\n"
        && cleanResult["stdoutTruncated"] == nil && cleanResult["stderrTruncated"] == nil)
    print("Passed shortcut post-exit pipe drain with open descendant")
  }
}
