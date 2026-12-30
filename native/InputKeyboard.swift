import AppKit
import ApplicationServices
import Carbon.HIToolbox
import IOKit.hidsystem

func hasKeyFocus(_ w: NativeWindow, in app: AXUIElement) -> Bool {
  guard let key = axElement(app, kAXFocusedWindowAttribute) else { return false }
  if CFEqual(key, w.el) { return true }
  if let parent = w.parentEl, CFEqual(key, parent),
    let focusedEl = axElement(app, kAXFocusedUIElementAttribute),
    isDescendant(focusedEl, of: w.el)
  {
    return true
  }
  return false
}

@MainActor private func verifyKeyFocus(_ w: NativeWindow, remotePid: pid_t?) throws {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid,
    hasKeyFocus(w, in: appAX(w.pid)),
    NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid
  else {
    let remote = remotePid.map { remoteViewDescription(role: w.role, pid: $0) }
    throw RPCError(
      .focusRequired,
      "\(remote ?? "Window") needs verified frontmost key focus for keyboard input. Use an Accessibility action or allowFocus: true."
    )
  }
}

@MainActor func focusWindow(
  _ w: NativeWindow, _ dispatch: ActionDispatch, raise: Bool = false
) async throws {
  let app = appAX(w.pid)
  func focused() -> Bool {
    NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid && hasKeyFocus(w, in: app)
  }
  if !raise && !w.minimized && !(w.app.running?.isHidden ?? false) && focused() { return }
  guard let running = w.app.running else {
    throw RPCError(.actionFailed, "Application is not running.")
  }
  let wake = AXWake()
  defer { wake.invalidate() }
  wake.watchWorkspaceLifecycle(pid: w.pid)
  wake.setWatches(AXWatch.on(w.pid, app, AXWake.focusChanges))
  if w.minimized {
    try dispatch.setAX(w.el, kAXMinimizedAttribute, kCFBooleanFalse)
  }
  try dispatch.checkBeforeInput()
  if running.isHidden {
    dispatch.sent = true
    _ = running.unhide()
  }
  dispatch.sent = true
  guard running.activate(options: []) else {
    throw RPCError(.actionFailed, "Application refused activation.")
  }
  do {
    try dispatch.performAX(w.el, kAXRaiseAction)
  } catch {
    if let parent = w.parentEl {
      try dispatch.performAX(parent, kAXRaiseAction)
    } else {
      throw error
    }
  }
  if isSettable(w.el, kAXMainAttribute) {
    try dispatch.setAX(w.el, kAXMainAttribute, kCFBooleanTrue)
  } else if let parent = w.parentEl, isSettable(parent, kAXMainAttribute) {
    try dispatch.setAX(parent, kAXMainAttribute, kCFBooleanTrue)
  }
  let deadline = ContinuousClock.now + .milliseconds(1000)
  while true {
    let seen = wake.revision
    if focused() { return }
    let now = ContinuousClock.now
    if now >= deadline { break }
    try await wake.wait(after: seen, until: min(deadline, now + .milliseconds(50)))
  }
  var message = "Could not verify key focus on target; no input posted."
  if let id = focusedDialogWindowId(in: app, excluding: w) {
    message += " Child dialog/sheet windowId \(id) currently holds focus; target that windowId."
  }
  throw RPCError(.verificationFailed, message)
}
@MainActor func checkRecipient(
  _ w: NativeWindow, _ dispatch: ActionDispatch, allowFocus: Bool,
  refusal: String =
    "Menu command targets another key window. Use allowFocus: true to authorize focus."
) async throws {
  let app = appAX(w.pid)
  if hasKeyFocus(w, in: app) { return }
  let recipient =
    axElement(app, kAXFocusedWindowAttribute) ?? axElement(app, kAXMainWindowAttribute)
  let ambiguous = recipient == nil && ((try? Discovery().windows(w.app).count) ?? 2) > 1
  if ambiguous || recipient.map({ !CFEqual($0, w.el) }) == true {
    guard allowFocus else {
      throw RPCError(.focusRequired, refusal)
    }
    try await focusWindow(w, dispatch)
  }
}

func inputModifiers(_ p: Object) throws -> NSEvent.ModifierFlags {
  var flags: NSEvent.ModifierFlags = []
  for name in try p.strings("modifiers") {
    switch name.lowercased() {
    case "cmd", "command": flags.insert(.command)
    case "shift": flags.insert(.shift)
    case "alt", "option": flags.insert(.option)
    case "ctrl", "control": flags.insert(.control)
    case "fn", "function", "globe": flags.insert(.function)
    case "capslock": flags.insert(.capsLock)
    default: throw RPCError(.invalidArgument, "Unknown modifier \(name).")
    }
  }
  return flags
}
private let namedKeys: [String: Int] = [
  "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space,
  "backspace": kVK_Delete, "delete": kVK_Delete, "forwarddelete": kVK_ForwardDelete,
  "escape": kVK_Escape, "esc": kVK_Escape, "left": kVK_LeftArrow, "right": kVK_RightArrow,
  "up": kVK_UpArrow, "down": kVK_DownArrow, "home": kVK_Home, "end": kVK_End,
  "pageup": kVK_PageUp, "pagedown": kVK_PageDown, "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3,
  "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9,
  "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12,
  "f13": kVK_F13, "f14": kVK_F14, "f15": kVK_F15, "f16": kVK_F16, "f17": kVK_F17,
  "f18": kVK_F18, "f19": kVK_F19, "f20": kVK_F20, "help": kVK_Help, "capslock": kVK_CapsLock,
  "keypad0": kVK_ANSI_Keypad0, "keypad1": kVK_ANSI_Keypad1, "keypad2": kVK_ANSI_Keypad2,
  "keypad3": kVK_ANSI_Keypad3, "keypad4": kVK_ANSI_Keypad4, "keypad5": kVK_ANSI_Keypad5,
  "keypad6": kVK_ANSI_Keypad6, "keypad7": kVK_ANSI_Keypad7, "keypad8": kVK_ANSI_Keypad8,
  "keypad9": kVK_ANSI_Keypad9, "keypadenter": kVK_ANSI_KeypadEnter,
  "keypadclear": kVK_ANSI_KeypadClear,
  "fn": kVK_Function, "function": kVK_Function, "globe": kVK_Function,
  "command": kVK_Command, "cmd": kVK_Command, "shift": kVK_Shift, "option": kVK_Option,
  "alt": kVK_Option, "ctrl": kVK_Control, "control": kVK_Control,
]
private struct ModifierKey {
  let code: CGKeyCode
  let flag: NSEvent.ModifierFlags
  let deviceMask: UInt64
  var eventFlag: CGEventFlags { CGEventFlags(rawValue: UInt64(flag.rawValue) | deviceMask) }

  init(_ code: Int, _ flag: NSEvent.ModifierFlags, _ deviceMask: Int32 = 0) {
    self.code = CGKeyCode(code)
    self.flag = flag
    self.deviceMask = UInt64(deviceMask)
  }
}

// The first entry for each flag is the side used for an unspecified modifier.
private let modifierKeys = [
  ModifierKey(kVK_Command, .command, NX_DEVICELCMDKEYMASK),
  ModifierKey(kVK_Option, .option, NX_DEVICELALTKEYMASK),
  ModifierKey(kVK_Control, .control, NX_DEVICELCTLKEYMASK),
  ModifierKey(kVK_Shift, .shift, NX_DEVICELSHIFTKEYMASK),
  ModifierKey(kVK_Function, .function),
  ModifierKey(kVK_CapsLock, .capsLock),
  ModifierKey(kVK_RightCommand, .command, NX_DEVICERCMDKEYMASK),
  ModifierKey(kVK_RightOption, .option, NX_DEVICERALTKEYMASK),
  ModifierKey(kVK_RightControl, .control, NX_DEVICERCTLKEYMASK),
  ModifierKey(kVK_RightShift, .shift, NX_DEVICERSHIFTKEYMASK),
]
private let systemKeys: [String: Int32] = [
  "volume_up": NX_KEYTYPE_SOUND_UP, "volume_down": NX_KEYTYPE_SOUND_DOWN,
  "brightness_up": NX_KEYTYPE_BRIGHTNESS_UP, "brightness_down": NX_KEYTYPE_BRIGHTNESS_DOWN,
  "mute": NX_KEYTYPE_MUTE, "play_pause": NX_KEYTYPE_PLAY,
  "next_track": NX_KEYTYPE_NEXT, "previous_track": NX_KEYTYPE_PREVIOUS,
]
func systemKeyCode(_ p: Object) -> Int32? {
  guard p["keyCode"] == nil, let name = p["key"] as? String else { return nil }
  return systemKeys[name.lowercased()]
}

private func keyCode(_ name: String) throws -> CGKeyCode {
  let lower = name.lowercased()
  if let code = namedKeys[lower] { return CGKeyCode(code) }
  // ANSI virtual-key positions from HIToolbox/Events.h. Unicode text uses a separate path.
  let keys = Array("asdfhgzxcv§bqweryt123465=97-80]ou[ip\rlj'k;\\,/nm.\t `")
  if lower.count == 1, let char = lower.first, let i = keys.firstIndex(of: char) {
    return CGKeyCode(i)
  }
  throw RPCError(.invalidArgument, "Unknown key \(name). Use type for Unicode text.")
}
private func typingKeyCode(_ character: Character) -> CGKeyCode? {
  switch character {
  case "\n", "\r", "\r\n": CGKeyCode(kVK_Return)
  case "\t": CGKeyCode(kVK_Tab)
  default: nil
  }
}

struct KeyboardLayoutEntry: Equatable {
  let keyCode: CGKeyCode
  let modifiers: NSEvent.ModifierFlags
}

// Keypad events depend on the remote Num Lock state and can shadow shifted main-row keys.
private let keypadCodes: Set<Int> = [
  kVK_ANSI_KeypadDecimal, kVK_ANSI_KeypadMultiply, kVK_ANSI_KeypadPlus, kVK_ANSI_KeypadClear,
  kVK_ANSI_KeypadDivide, kVK_ANSI_KeypadEnter, kVK_ANSI_KeypadMinus, kVK_ANSI_KeypadEquals,
  kVK_ANSI_Keypad0, kVK_ANSI_Keypad1, kVK_ANSI_Keypad2, kVK_ANSI_Keypad3, kVK_ANSI_Keypad4,
  kVK_ANSI_Keypad5, kVK_ANSI_Keypad6, kVK_ANSI_Keypad7, kVK_ANSI_Keypad8, kVK_ANSI_Keypad9,
]

@MainActor func activeKeyboardLayoutMap() -> [Character: KeyboardLayoutEntry] {
  guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else {
    return [:]
  }
  let data: Data? = withExtendedLifetime(source) {
    guard let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else {
      return nil
    }
    let raw = Unmanaged<CFTypeRef>.fromOpaque(property).takeUnretainedValue()
    guard CFGetTypeID(raw) == CFDataGetTypeID() else { return nil }
    let layout = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(layout) else { return nil }
    return Data(bytes: bytes, count: CFDataGetLength(layout))
  }
  guard let data else { return [:] }
  return data.withUnsafeBytes { bytes in
    guard let base = bytes.baseAddress, bytes.count >= MemoryLayout<UCKeyboardLayout>.stride,
      Int(bitPattern: base).isMultiple(of: MemoryLayout<UCKeyboardLayout>.alignment)
    else { return [:] }
    return base.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { layout in
      let keyboardType = UInt32(LMGetKbdType())
      var map = [Character: KeyboardLayoutEntry]()
      var buffer = [UniChar](repeating: 0, count: 255)
      for (flags, carbon): (NSEvent.ModifierFlags, Int) in [
        ([], 0), (.shift, shiftKey), (.option, optionKey),
        ([.shift, .option], shiftKey | optionKey),
      ] {
        for code: CGKeyCode in 0..<128
        where !keypadCodes.contains(Int(code))
          && !modifierKeys.contains(where: { $0.code == code })
        {
          var deadKey: UInt32 = 0
          var length = 0
          let status = UCKeyTranslate(
            layout, code, UInt16(kUCKeyActionDown), UInt32(carbon >> 8) & 0xff, keyboardType, 0,
            &deadKey, buffer.count, &length, &buffer)
          guard status == noErr, deadKey == 0, length > 0, length <= buffer.count else { continue }
          let string = String(decoding: buffer.prefix(length), as: UTF16.self)
          guard string.count == 1, let character = string.first, map[character] == nil,
            string.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7f })
          else { continue }
          map[character] = KeyboardLayoutEntry(keyCode: code, modifiers: flags)
        }
      }
      return map
    }
  }
}

enum InputDelivery: String {
  case auto, background, session

  init(_ p: Object) throws {
    let name = try p["delivery"].map { _ in try p.string("delivery") } ?? "auto"
    guard let delivery = Self(rawValue: name) else {
      throw RPCError(.invalidArgument, "Expected auto, background, or session delivery.")
    }
    self = delivery
  }

  func selectionText(_ kind: String, _ p: Object) throws -> String? {
    guard self == .auto, let text = p["text"] as? String, !text.isEmpty else { return nil }
    switch kind {
    case "type": return text.contains { typingKeyCode($0) != nil } ? nil : text
    case "paste":
      guard (p["format"] as? String ?? "text") == "text", try p.flag("preserveClipboard", true)
      else { return nil }
      return text
    default: return nil
    }
  }

  func session(required: Bool, allowFocus: Bool) throws -> Bool {
    if !allowFocus && (required || self == .session) {
      throw RPCError(.focusRequired, "Session input requires allowFocus.")
    }
    if required && self == .background {
      throw RPCError(.unsupportedAction, "This action requires session delivery.")
    }
    return required || self == .session
  }
}

func postInput(_ event: CGEvent, to pid: pid_t?) {
  event.setIntegerValueField(.eventSourceUserData, value: macuseSyntheticEventTag)
  if let pid { event.postToPid(pid) } else { event.post(tap: .cgSessionEventTap) }
}

private enum KeyboardInput {
  case type(String)
  case paste(String, format: String, preserve: Bool)
  case key(CGKeyCode, NSEvent.ModifierFlags, Int)
  case modifiers(NSEvent.ModifierFlags, Int)
  case system(Int32, NSEvent.ModifierFlags, Int)

  init(_ kind: String, _ p: Object) throws {
    switch kind {
    case "type": self = .type(try p.string("text"))
    case "paste":
      let format = try p["format"] == nil ? "text" : p.string("format")
      guard ["text", "md", "html"].contains(format) else {
        throw RPCError(.invalidArgument, "Unknown paste format.")
      }
      self = try .paste(
        p.string("text"), format: format, preserve: p.flag("preserveClipboard", true))
    default:
      let duration = try p.int("durationMs", 0)
      guard duration >= 0 else { throw RPCError(.invalidArgument, "Negative key duration.") }
      let flags = try inputModifiers(p)
      if p["keyCode"] != nil {
        self = .key(try p.integer("keyCode"), flags, duration)
      } else if let system = systemKeyCode(p) {
        self = .system(system, flags, duration)
      } else if p["key"] != nil {
        self = .key(try keyCode(p.string("key")), flags, duration)
      } else if !flags.isEmpty {
        self = .modifiers(flags, duration)
      } else {
        throw RPCError(.invalidArgument, "Expected key, keyCode, or modifiers.")
      }
    }
  }
}

struct KeyboardChord {
  let source: CGEventSource?
  let press: [CGEvent]
  let release: [CGEvent]
}

func keyboardChord(
  keyCode: CGKeyCode?, flags: NSEvent.ModifierFlags, text: Character? = nil,
  source: CGEventSource? = nil
) throws -> KeyboardChord {
  guard let source = source ?? CGEventSource(stateID: .privateState) else {
    throw RPCError(.actionFailed, "Cannot construct keyboard event source.")
  }
  var press = [CGEvent]()
  var release = [CGEvent]()
  var held = CGEventFlags()
  func event(_ code: CGKeyCode, down: Bool, modifier: Bool) throws -> CGEvent {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
      throw RPCError(.actionFailed, "Cannot construct key event.")
    }
    if modifier {
      event.type = .flagsChanged
    } else if let text {
      let units = Array(text.utf16)
      event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    }
    event.flags = held
    return event
  }
  func hold(_ key: ModifierKey) throws {
    // Before pressing this key, held is exactly the state to restore when releasing it.
    release.append(try event(key.code, down: false, modifier: true))
    held.formUnion(key.eventFlag)
    press.append(try event(key.code, down: true, modifier: true))
  }
  let primary = modifierKeys.first { $0.code == keyCode }
  var remaining = flags.subtracting(primary?.flag ?? [])
  for key in modifierKeys where remaining.remove(key.flag) != nil {
    try hold(key)
  }
  if let primary {
    try hold(primary)
  } else if let keyCode {
    press.append(try event(keyCode, down: true, modifier: false))
    release.append(try event(keyCode, down: false, modifier: false))
  }
  return KeyboardChord(source: source, press: press, release: release.reversed())
}

func stampTarget(_ event: CGEvent, pid: pid_t, windowId: CGWindowID?) {
  event.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(getpid()))
  event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
  if let windowId, let windowField = CGEventField(rawValue: 51) {
    event.setIntegerValueField(windowField, value: Int64(windowId))
  }
}

@MainActor struct KeyboardTarget {
  let pid: pid_t?
  let windowId: CGWindowID?
  let post: (CGEvent, pid_t?) -> Void
  let checkFocus: () throws -> Void

  init(
    pid: pid_t?, windowId: CGWindowID?, post: @escaping (CGEvent, pid_t?) -> Void = postInput,
    checkFocus: @escaping () throws -> Void
  ) {
    self.pid = pid
    self.windowId = windowId
    self.post = post
    self.checkFocus = checkFocus
  }

  private func emit(_ event: CGEvent) {
    event.timestamp = DispatchTime.now().uptimeNanoseconds
    if let pid { stampTarget(event, pid: pid, windowId: windowId) }
    post(event, pid)
  }

  func send(_ chord: KeyboardChord, _ dispatch: ActionDispatch, duration: Int) async throws {
    try checkFocus()
    try dispatch.checkBeforeInput()
    dispatch.sent = true
    if pid != nil { dispatch.postedBackgroundInput = true }
    for event in chord.press { emit(event) }
    // Always unwind the entire chord, even on cancellation or if focus moves.
    defer {
      withExtendedLifetime(chord.source) {
        for event in chord.release { emit(event) }
      }
    }
    if duration > 0 { try await delay(ms: duration) }
  }

  func pair(
    _ code: CGKeyCode?, _ dispatch: ActionDispatch, flags: NSEvent.ModifierFlags = [],
    text: Character? = nil, duration: Int = 0
  ) async throws {
    let chord = try keyboardChord(keyCode: code, flags: flags, text: text)
    try await send(chord, dispatch, duration: duration)
  }

  func systemKey(
    _ system: Int32, flags: NSEvent.ModifierFlags, duration: Int, dispatch: ActionDispatch
  ) async throws {
    func event(_ state: Int) throws -> CGEvent {
      let bits = state << 8
      guard
        let cg = NSEvent.otherEvent(
          with: .systemDefined, location: .zero,
          modifierFlags: flags.union(.init(rawValue: UInt(bits))),
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
          subtype: 8, data1: (Int(system) << 16) | bits, data2: -1)?.cgEvent
      else { throw RPCError(.actionFailed, "Cannot construct system key event.") }
      return cg
    }
    let chord = try KeyboardChord(source: nil, press: [event(0xA)], release: [event(0xB)])
    try await send(chord, dispatch, duration: duration)
  }
}

private func referenceFocused(_ ref: StoredElement, window: NativeWindow?) -> Bool {
  func matches(_ pid: pid_t) -> Bool {
    axElement(appAX(pid), kAXFocusedUIElementAttribute).map { CFEqual($0, ref.el) } == true
  }
  return matches(ref.pid) || (window.map { $0.pid != ref.pid && matches($0.pid) } ?? false)
    || ax(ref.el, kAXFocusedAttribute) as? Bool == true
}

@MainActor private func focusReference(
  _ ref: StoredElement, window: NativeWindow?, session: Bool, allow: Bool, dispatch: ActionDispatch
) async throws {
  if referenceFocused(ref, window: window) { return }
  guard allow else { throw RPCError(.focusRequired, "Referenced element needs keyboard focus.") }
  if isSettable(ref.el, kAXFocusedAttribute) {
    do {
      try dispatch.setAX(ref.el, kAXFocusedAttribute, kCFBooleanTrue)
      if referenceFocused(ref, window: window) { return }
    } catch let error as RPCError
      where error.code == .unsupportedAction || error.code == .actionFailed
    {}
  }
  _ = try await pointer(
    "click", ["delivery": session ? "session" : "background"], dispatch,
    window: window, fromRef: ref, toRef: nil)
  for attempt in 0..<10 {
    if referenceFocused(ref, window: window) { return }
    if attempt < 9 { try await delay(ms: 25) }
  }
  throw RPCError(
    .verificationFailed, "Could not verify element focus after click; no keyboard input posted.")
}

@MainActor private func insertWithoutFocus(
  _ text: String, ref: StoredElement, window: NativeWindow?, dispatch: ActionDispatch
) async throws -> String? {
  let pid = window?.pid ?? ref.pid
  if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
    window.map({ hasKeyFocus($0, in: appAX(pid)) }) ?? true,
    referenceFocused(ref, window: window)
  {
    return nil
  }
  do {
    return try await writeCurrentSelection(
      text, automatic: true, pid: pid, ref: ref, dispatch: dispatch)
  } catch let error as RPCError where !dispatch.sent && error.code == .unsupportedAction {
    // Fall back to keyboard delivery only if no selection write was attempted.
    return nil
  }
}

@MainActor func keyboard(
  _ kind: String, _ p: Object, _ dispatch: ActionDispatch, window: NativeWindow?,
  ref: StoredElement?,
  isSDL3: @MainActor (pid_t) -> Bool = isSDL3Process,
  frontmostPid: () -> pid_t? = { NSWorkspace.shared.frontmostApplication?.processIdentifier },
  post: @escaping (CGEvent, pid_t?) -> Void = postInput
) async throws -> Object {
  let delivery = try InputDelivery(p)
  let allow = try p.flag("allowFocus", true)
  let input = try KeyboardInput(kind, p)
  if case .type("") = input { return ["verified": false] }
  if let ref, !dispatch.needsKeyboardRecipient, let text = try delivery.selectionText(kind, p),
    let method = try await insertWithoutFocus(text, ref: ref, window: window, dispatch: dispatch)
  {
    return ["verified": true, "delivery": "background", "method": method]
  }
  let systemKey = if case .system = input { true } else { false }
  let remote = window.flatMap { remoteHostPID(for: $0, element: ref?.el) }
  var required = window == nil || remote != nil || systemKey
  if let window, !systemKey, isSDL3(window.pid),
    frontmostPid() != window.pid || !hasKeyFocus(window, in: appAX(window.pid))
  {
    guard allow else {
      throw RPCError(
        .focusRequired,
        "Unfocused SDL3 windows drop background keyboard input; pass allowFocus: true for session delivery, or launch sdl-freerdp with /kbd:pipe:<fifo> for text-only background input."
      )
    }
    guard delivery != .background else {
      throw RPCError(
        .unsupportedAction,
        "Unfocused SDL3 windows drop background keyboard input and require session delivery.")
    }
    required = true
  }
  let session = try delivery.session(required: required, allowFocus: allow)
  let mayFocus = allow && delivery != .background
  let target = KeyboardTarget(
    pid: session ? nil : window?.pid, windowId: session ? nil : window?.id, post: post
  ) {
    if let window, session, !systemKey { try verifyKeyFocus(window, remotePid: remote) }
  }
  if let window, !systemKey {
    if session {
      do { try target.checkFocus() } catch {
        guard mayFocus else { throw error }
        try await focusWindow(window, dispatch)
      }
    } else {
      try await checkRecipient(
        window, dispatch, allowFocus: mayFocus,
        refusal:
          "Keyboard input goes to another key window. Use auto delivery with allowFocus: true.")
    }
  }
  // A menu or Dock keyboard command acts on the open surface, not a clicked menu item.
  if let ref, window != nil || kind != "key" || isSettable(ref.el, kAXFocusedAttribute) {
    try await focusReference(
      ref, window: window, session: session, allow: mayFocus, dispatch: dispatch)
  }
  var result: Object = ["verified": false, "delivery": session ? "session" : "background"]
  switch input {
  case .paste(let text, let format, let preserve):
    result["pasteboardRestored"] = try await paste(text, format, preserve, target, dispatch)
  case .key(let code, let flags, let duration):
    try await target.pair(code, dispatch, flags: flags, duration: duration)
  case .modifiers(let flags, let duration):
    try await target.pair(nil, dispatch, flags: flags, duration: duration)
  case .system(let code, let flags, let duration):
    try await target.systemKey(code, flags: flags, duration: duration, dispatch: dispatch)
  case .type(let text):
    let layout = activeKeyboardLayoutMap()
    for char in text {
      if let code = typingKeyCode(char) {
        try await target.pair(code, dispatch)
      } else if let mapped = layout[char] {
        try await target.pair(mapped.keyCode, dispatch, flags: mapped.modifiers, text: char)
      } else {
        try await target.pair(0, dispatch, text: char)
      }
    }
  }
  return result
}

@MainActor private func paste(
  _ text: String, _ format: String, _ preserve: Bool, _ target: KeyboardTarget,
  _ dispatch: ActionDispatch
) async throws -> Bool {
  let pb = NSPasteboard.general
  let original = pb.changeCount
  let saved = try preserve ? pasteboardBackup(pb) : []
  let incoming = NSPasteboardItem()
  guard incoming.setString(text, forType: .string) else {
    throw RPCError(.actionFailed, "Cannot prepare text.")
  }
  if format != "text" {
    guard
      incoming.setString(
        text,
        forType: format == "html"
          ? .html : NSPasteboard.PasteboardType("net.daringfireball.markdown"))
    else { throw RPCError(.actionFailed, "Cannot prepare rich pasteboard data.") }
  }
  let restore = PendingPasteRestore.shared
  try dispatch.checkBeforeInput()
  if preserve {
    try restore.writeTemporaryItem(incoming, to: pb, replacing: original, savedItems: saved)
  } else {
    dispatch.sent = true
    pb.clearContents()
    guard pb.writeObjects([incoming]) else {
      throw RPCError(.actionFailed, "Cannot write pasteboard.")
    }
  }
  dispatch.sent = true
  do {
    try await target.pair(CGKeyCode(kVK_ANSI_V), dispatch, flags: .command)
    try await delay(ms: 150)
  } catch {
    if preserve { _ = try restore.restoreIfOwned() }
    throw error
  }
  return try preserve && restore.restoreIfOwned()
}
