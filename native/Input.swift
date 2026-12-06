import AppKit
import ApplicationServices
import Carbon.HIToolbox

private func focusedWindow(_ pid: pid_t) -> CGWindowID? {
  axElement(appAX(pid), kAXFocusedWindowAttribute).flatMap { axWindowId(for: $0) }
}
func focusState(_ target: pid_t?) -> Object {
  let app = NSWorkspace.shared.frontmostApplication
  return [
    "frontmostPid": nullable(app?.processIdentifier), "frontmostApp": nullable(app?.localizedName),
    "frontmostWindowId": nullable(app.flatMap { focusedWindow($0.processIdentifier) }),
    "targetFocusedWindowId": nullable(target.flatMap(focusedWindow)),
  ]
}
private func checkAX(_ rc: AXError, _ label: String) throws {
  guard rc != .success else { return }
  let code: ErrorCode
  switch rc {
  case .cannotComplete: code = .unknownOutcome
  case .apiDisabled: code = .permissionDenied
  case .actionUnsupported, .attributeUnsupported, .notImplemented: code = .unsupportedAction
  default: code = .actionFailed
  }
  throw RPCError(code, "\(label) returned AX error \(rc.rawValue).")
}
final class ActionDispatch {
  var sent = false

  func setAX(_ el: AXUIElement, _ key: String, _ value: CFTypeRef) throws {
    guard isSettable(el, key) else { throw RPCError(.unsupportedAction, "\(key) is not settable.") }
    sent = true
    try checkAX(AXUIElementSetAttributeValue(el, key as CFString, value), key)
  }

  func performAX(_ el: AXUIElement, _ name: String) throws {
    sent = true
    try checkAX(AXUIElementPerformAction(el, name as CFString), name)
  }
}
func sameValue(_ a: Any?, _ b: Any?) -> Bool {
  if let x = a as? String, let y = b as? String { return x.utf16.elementsEqual(y.utf16) }
  if let x = a as? NSNumber, let y = b as? NSNumber {
    return CFGetTypeID(x) == CFGetTypeID(y) && x == y
  }
  return false
}
enum SetValueVerifyMode: String {
  case exact, normalized, changed, none

  static func parse(_ p: Object) throws -> SetValueVerifyMode {
    guard let raw = p["verify"] else { return .exact }
    guard let name = raw as? String, let mode = SetValueVerifyMode(rawValue: name) else {
      throw RPCError(
        .invalidArgument, "verify must be one of exact, normalized, changed, or none.")
    }
    return mode
  }
}
enum SetValueMatchKind: String {
  case exact, normalized, changed, length
}
enum AXReadbackSample {
  case scalar(Any)
  case absent
  case nonScalar(String)
  case unreadable(AXError)
  case redacted
}
private let setValueMessageClipLimit = 120
private let setValueDetailsClipLimit = 500
func normalizeWebAreaString(_ s: String) -> String {
  var out = s.replacingOccurrences(of: "\r\n", with: "\n")
  out.unicodeScalars.removeAll { $0 == "\u{FEFF}" || $0 == "\u{200B}" }
  return out
}
func normalizeSetValueString(_ s: String) -> String {
  normalizeWebAreaString(s).trimmingCharacters(in: .whitespacesAndNewlines)
}
func normalizedSameValue(_ expected: Any?, _ actual: Any?) -> Bool {
  if let x = expected as? String, let y = actual as? String {
    return normalizeSetValueString(x).utf16.elementsEqual(normalizeSetValueString(y).utf16)
  }
  if let x = expected as? NSNumber, let y = actual as? NSNumber {
    let isBoolX = CFGetTypeID(x) == CFBooleanGetTypeID()
    let isBoolY = CFGetTypeID(y) == CFBooleanGetTypeID()
    if isBoolX == isBoolY { return x == y }
    let flag = isBoolX ? x.boolValue : y.boolValue
    let num = isBoolX ? y : x
    return flag ? num.doubleValue == 1.0 : num.doubleValue == 0.0
  }
  return false
}
func classifyAXValueResult(_ rc: AXError, _ raw: CFTypeRef?) -> AXReadbackSample {
  switch rc {
  case .success:
    guard let raw else { return .absent }
    if let s = raw as? String { return .scalar(s) }
    if let n = raw as? NSNumber { return .scalar(n) }
    let typeDesc = (CFCopyTypeIDDescription(CFGetTypeID(raw)) as String?) ?? "non_scalar"
    return .nonScalar(typeDesc)
  case .noValue:
    return .absent
  default:
    return .unreadable(rc)
  }
}
func sampleAXValue(
  _ el: AXUIElement,
  readAttribute: (AXUIElement, String) -> (AXError, CFTypeRef?) = axResult
) -> AXReadbackSample {
  guard !isSecure(el) else { return .redacted }
  let (rc, raw) = readAttribute(el, kAXValueAttribute)
  return classifyAXValueResult(rc, raw)
}
func sampleSecureAXLength(
  _ el: AXUIElement,
  readAttribute: (AXUIElement, String) -> (AXError, CFTypeRef?) = axResult
) -> Int? {
  let (rc, raw) = readAttribute(el, kAXNumberOfCharactersAttribute)
  guard rc == .success, let count = asAXInt(raw), count >= 0 else { return nil }
  return count
}
func evaluateSetValueReadback(
  mode: SetValueVerifyMode, expected: Any, inWebArea: Bool, before: AXReadbackSample?,
  sample: AXReadbackSample
) -> SetValueMatchKind? {
  let actualScalar: Any?
  switch sample {
  case .redacted, .unreadable, .nonScalar: return nil
  case .scalar(let value): actualScalar = value
  case .absent: actualScalar = nil
  }
  switch mode {
  case .exact:
    if sameValue(expected, actualScalar) { return .exact }
    if inWebArea, let expStr = expected as? String, let actStr = actualScalar as? String,
      normalizeWebAreaString(expStr).utf16.elementsEqual(normalizeWebAreaString(actStr).utf16)
    {
      return .normalized
    }
    return nil
  case .normalized:
    return (sameValue(expected, actualScalar) || normalizedSameValue(expected, actualScalar))
      ? .normalized : nil
  case .changed:
    guard let before else { return nil }
    let beforeScalar: Any?
    switch before {
    case .redacted, .unreadable: return nil
    case .scalar(let value): beforeScalar = value
    case .absent, .nonScalar: beforeScalar = nil
    }
    if sameValue(expected, actualScalar) { return .changed }
    if beforeScalar == nil && actualScalar == nil { return nil }
    if beforeScalar == nil || actualScalar == nil { return .changed }
    return sameValue(beforeScalar, actualScalar) ? nil : .changed
  case .none:
    return nil
  }
}
private func jsonSafeNumber(_ n: NSNumber) -> (value: Any, nonFiniteType: String?) {
  if CFGetTypeID(n) == CFBooleanGetTypeID() { return (n, nil) }
  let d = n.doubleValue
  if d.isFinite { return (n, nil) }
  if d.isNaN { return (NSNull(), "nan") }
  return (NSNull(), d > 0 ? "infinity" : "-infinity")
}
func boundedActualValue(_ sample: AXReadbackSample) -> (
  value: Any, truncated: Bool, valueType: String?
) {
  switch sample {
  case .scalar(let s as String):
    let clip = truncatedUTF16(s, limit: setValueDetailsClipLimit)
    return (clip.text, clip.truncated, nil)
  case .scalar(let n as NSNumber):
    let safe = jsonSafeNumber(n)
    return (safe.value, false, safe.nonFiniteType)
  case .scalar, .absent, .nonScalar, .unreadable, .redacted:
    return (NSNull(), false, nil)
  }
}
func setValueSuccessResult(matched: SetValueMatchKind, sample: AXReadbackSample) -> Object {
  var result: Object = ["verified": true, "readbackMatched": matched.rawValue]
  if matched != .exact {
    if case .redacted = sample { return result }
    let bounded = boundedActualValue(sample)
    result["actualValue"] = bounded.value
    if bounded.truncated { result["actualValueTruncated"] = true }
    if let valueType = bounded.valueType { result["actualValueType"] = valueType }
  }
  return result
}
func setValueVerificationError(
  mode: SetValueVerifyMode, sample: AXReadbackSample, dispatched: Bool,
  baselineUnreadable: Bool = false
) -> RPCError {
  var details: Object = ["dispatched": dispatched, "verify": mode.rawValue]
  let prefix: String
  switch mode {
  case .exact: prefix = "AX value readback differed"
  case .normalized: prefix = "AX value readback differed (normalized)"
  case .changed: prefix = "AX value did not change after writing"
  case .none: prefix = "AX value verification failed"
  }
  switch sample {
  case .scalar(let s as String):
    let boundedDetails = truncatedUTF16(s, limit: setValueDetailsClipLimit)
    details["actual"] = boundedDetails.text
    if boundedDetails.truncated { details["actualTruncated"] = true }
    let boundedMsg = truncatedUTF16(s, limit: setValueMessageClipLimit)
    let preview =
      boundedMsg.truncated
      ? "\(boundedMsg.text.debugDescription)..." : boundedMsg.text.debugDescription
    return RPCError(.verificationFailed, "\(prefix): actual \(preview)", details)
  case .scalar(let n as NSNumber):
    let safe = jsonSafeNumber(n)
    details["actual"] = safe.value
    if let nonFinite = safe.nonFiniteType {
      details["actualType"] = nonFinite
      return RPCError(.verificationFailed, "\(prefix): actual \(nonFinite)", details)
    }
    let formatted =
      CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
    return RPCError(.verificationFailed, "\(prefix): actual \(formatted)", details)
  case .scalar:
    details["actual"] = NSNull()
    details["actualType"] = "unknown"
    return RPCError(.verificationFailed, "\(prefix): actual unknown scalar", details)
  case .absent:
    details["actual"] = NSNull()
    details["actualType"] = "nil"
    return RPCError(.verificationFailed, "\(prefix): actual nil", details)
  case .nonScalar(let typeDesc):
    details["actual"] = NSNull()
    details["actualType"] = typeDesc
    return RPCError(.verificationFailed, "\(prefix): actual non-scalar (\(typeDesc))", details)
  case .unreadable(let rc):
    details["actual"] = NSNull()
    details["actualType"] = "unreadable"
    details["axError"] = Int(rc.rawValue)
    if baselineUnreadable {
      details["baselineUnreadable"] = true
      return RPCError(
        .verificationFailed,
        "AX value baseline could not be read before writing (AX error \(rc.rawValue))",
        details)
    }
    return RPCError(
      .verificationFailed,
      "\(prefix): AX readback failed (AX error \(rc.rawValue))",
      details)
  case .redacted:
    details["actualRedacted"] = true
    details["secure"] = true
    return RPCError(.verificationFailed, "\(prefix): actual redacted (secure field).", details)
  }
}
func evaluateSecureSetValueLength(
  mode: SetValueVerifyMode, expectedLength: Int, beforeLength: Int?, actualLength: Int?
) -> SetValueMatchKind? {
  guard let actualLength else { return nil }
  switch mode {
  case .exact, .normalized:
    return actualLength == expectedLength ? .length : nil
  case .changed:
    guard let beforeLength else { return nil }
    return actualLength != beforeLength ? .changed : nil
  case .none:
    return nil
  }
}
func secureSetValueVerificationError(
  mode: SetValueVerifyMode, expectedLength: Int, actualLength: Int?, dispatched: Bool,
  baselineUnreadable: Bool = false
) -> RPCError {
  var details: Object = [
    "dispatched": dispatched,
    "verify": mode.rawValue,
    "secure": true,
    "actualRedacted": true,
    "expectedLength": expectedLength,
  ]
  if baselineUnreadable {
    details["actualType"] = "nil"
    details["baselineUnreadable"] = true
    return RPCError(
      .verificationFailed,
      "Secure AX value baseline character count could not be read before writing (value redacted).",
      details)
  }
  if let actualLength {
    details["actualLength"] = actualLength
    return RPCError(
      .verificationFailed,
      "Secure AX value verification failed: expected length \(expectedLength), actual length \(actualLength) (value redacted).",
      details)
  }
  details["actualType"] = "nil"
  return RPCError(
    .verificationFailed,
    "Secure AX value verification failed: control does not expose character count (value redacted).",
    details)
}
@MainActor func performSetValue(
  _ p: Object, pid: pid_t, ref: StoredElement, dispatch: ActionDispatch
) async throws -> Object {
  let mode = try SetValueVerifyMode.parse(p)
  guard let value = p["value"], value is String || value is NSNumber else {
    throw RPCError(.invalidArgument, "Expected a scalar AX value.")
  }
  let el = ref.el
  if ref.secure || isSecure(el) {
    guard let text = value as? String else {
      throw RPCError(.invalidArgument, "Secure fields require a string value.")
    }
    if mode == .none {
      try dispatch.setAX(el, kAXValueAttribute, text as CFString)
      return ["verified": false, "secure": true]
    }
    let expectedLength = text.utf16.count
    let beforeLength: Int?
    if mode == .changed {
      guard isSettable(el, kAXValueAttribute) else {
        throw RPCError(.unsupportedAction, "AXValue is not settable.")
      }
      beforeLength = sampleSecureAXLength(el)
      if beforeLength == nil {
        throw secureSetValueVerificationError(
          mode: mode, expectedLength: expectedLength, actualLength: nil,
          dispatched: false, baselineUnreadable: true)
      }
    } else {
      beforeLength = nil
    }
    var lastLength: Int?
    var matched: SetValueMatchKind?
    let verified = try await writeAndVerifyAX(
      pid: pid, element: el, waitForReadback: ref.inWebArea || mode == .changed,
      notifications: [kAXValueChangedNotification],
      write: { try dispatch.setAX(el, kAXValueAttribute, text as CFString) },
      matches: {
        let current = sampleSecureAXLength(el)
        lastLength = current
        matched = evaluateSecureSetValueLength(
          mode: mode, expectedLength: expectedLength, beforeLength: beforeLength,
          actualLength: current)
        return matched != nil
      })
    guard verified, let matched else {
      throw secureSetValueVerificationError(
        mode: mode, expectedLength: expectedLength, actualLength: lastLength,
        dispatched: dispatch.sent)
    }
    return ["verified": true, "readbackMatched": matched.rawValue, "secure": true]
  }
  if mode == .none {
    try dispatch.setAX(el, kAXValueAttribute, value as CFTypeRef)
    return ["verified": false]
  }
  if mode == .changed {
    guard isSettable(el, kAXValueAttribute) else {
      throw RPCError(.unsupportedAction, "\(kAXValueAttribute) is not settable.")
    }
  }
  let before: AXReadbackSample? = mode == .changed ? sampleAXValue(el) : nil
  if case .unreadable(let rc) = before {
    throw setValueVerificationError(
      mode: mode, sample: .unreadable(rc), dispatched: dispatch.sent, baselineUnreadable: true)
  }
  if case .redacted = before {
    throw setValueVerificationError(mode: mode, sample: .redacted, dispatched: dispatch.sent)
  }
  var lastSample: AXReadbackSample = .absent
  var matched: SetValueMatchKind?
  let verified = try await writeAndVerifyAX(
    pid: pid, element: el, waitForReadback: ref.inWebArea || mode == .changed,
    notifications: [kAXValueChangedNotification],
    write: { try dispatch.setAX(el, kAXValueAttribute, value as CFTypeRef) },
    matches: {
      let sample = sampleAXValue(el)
      lastSample = sample
      matched = evaluateSetValueReadback(
        mode: mode, expected: value, inWebArea: ref.inWebArea, before: before, sample: sample)
      return matched != nil
    })
  guard verified, let matched else {
    throw setValueVerificationError(mode: mode, sample: lastSample, dispatched: dispatch.sent)
  }
  return setValueSuccessResult(matched: matched, sample: lastSample)
}
@MainActor func writeAndVerifyAX(
  pid: pid_t, element: AXUIElement, waitForReadback: Bool, notifications: [String],
  write: () throws -> Void, matches: () -> Bool
) async throws -> Bool {
  guard waitForReadback else {
    try write()
    return matches()
  }
  let wake = AXWake()
  defer { wake.invalidate() }
  let elPid = axPid(element) ?? pid
  var watches =
    AXWatch.on(elPid, element, notifications) + AXWatch.on(pid, appAX(pid), notifications)
  if elPid != pid { watches += AXWatch.on(elPid, appAX(elPid), notifications) }
  wake.setWatches(watches)
  var seen = wake.revision
  try write()
  let deadline = ContinuousClock.now + .milliseconds(200)
  while true {
    if matches() { return true }
    let now = ContinuousClock.now
    if now >= deadline { return false }
    let current = wake.revision
    if current != seen {
      seen = current
      continue
    }
    try await wake.wait(after: seen, until: min(deadline, now + .milliseconds(25)))
    seen = wake.revision
  }
}
private func hasKeyFocus(_ w: NativeWindow, in app: AXUIElement) -> Bool {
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

func cgWindowOwnerPID(_ id: CGWindowID) -> pid_t? {
  let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [Object]
  return windows?.first?[kCGWindowOwnerPID as String] as? pid_t
}

enum CGWindowOwnerLookup: Equatable {
  case owned(pid_t)
  case absent
  case unavailable
}

func cgWindowOwnerLookup(_ id: CGWindowID) -> CGWindowOwnerLookup {
  guard let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [Object] else {
    return .unavailable
  }
  if let pid = windows.first?[kCGWindowOwnerPID as String] as? pid_t {
    return .owned(pid)
  }
  guard windows.isEmpty else { return .unavailable }
  let inventory = CGEntry.inventory()
  guard !inventory.isEmpty else { return .unavailable }
  if let entry = inventory.first(where: { $0.id == id }) {
    return .owned(entry.pid)
  }
  return .absent
}

func isWindowCloseConfirmed(
  axRoleError: AXError, cgLookup: CGWindowOwnerLookup, expectedPid: pid_t
) -> Bool {
  if axRoleError == .invalidUIElement { return true }
  switch cgLookup {
  case .owned(let pid): return pid != expectedPid
  case .absent: return true
  case .unavailable: return false
  }
}

func remoteHostPID(
  for w: NativeWindow, element: AXUIElement? = nil, checkFocusedElement: Bool = true
) -> pid_t? {
  var inventory: [CGEntry]?
  func windowOwner(_ id: CGWindowID) -> pid_t? {
    if let pid = cgWindowOwnerPID(id) { return pid }
    // ViewBridge's off-screen backing window can be absent from a single-window lookup.
    if inventory == nil { inventory = CGEntry.inventory() }
    return inventory?.first { $0.id == id }?.pid
  }
  func remoteOwner(_ el: AXUIElement) -> pid_t? {
    if let pid = axPid(el), pid != w.pid { return pid }
    if let id = axWindowId(for: el), id != w.id,
      let pid = windowOwner(id), pid != w.pid
    {
      return pid
    }
    return nil
  }
  if let element, let pid = remoteOwner(element) { return pid }
  let childSurface = w.role == kAXSheetRole || w.role == kAXPopoverRole
  if checkFocusedElement || childSurface,
    let focused = axElement(appAX(w.pid), kAXFocusedUIElementAttribute),
    isDescendant(focused, of: w.el), let pid = remoteOwner(focused)
  {
    return pid
  }
  guard childSurface else { return nil }
  let children = ax(w.el, kAXChildrenAttribute) as? [AXUIElement] ?? []
  for child in children {
    if let pid = remoteOwner(child) { return pid }
  }
  return nil
}

func remoteViewDescription(role: String?, pid: pid_t) -> String {
  if role == kAXSheetRole || role == kAXPopoverRole {
    return "Out-of-process XPC sheet (remote pid \(pid))"
  }
  return "Window containing a remote/out-of-process view (pid \(pid))"
}

@MainActor private func verifyKeyFocus(_ w: NativeWindow, remotePid: pid_t?) throws {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid,
    hasKeyFocus(w, in: appAX(w.pid)),
    NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid
  else {
    let remote = remotePid.map { remoteViewDescription(role: w.role, pid: $0) }
    throw RPCError(
      .focusRequired,
      "\(remote ?? "Window") needs verified frontmost key focus for keyboard input. Use an Accessibility action or allowFocus: true.")
  }
}

@MainActor private func focusWindow(_ w: NativeWindow, _ dispatch: ActionDispatch) async throws {
  guard let running = w.app.running else {
    throw RPCError(.actionFailed, "Application is not running.")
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
  let app = appAX(w.pid)
  for _ in 0..<10 {
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid,
      hasKeyFocus(w, in: app)
    {
      return
    }
    try await delay(ms: 25)
  }
  throw RPCError(
    .verificationFailed, "Could not verify key focus on target; no keyboard input posted.")
}
@MainActor private func checkRecipient(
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
@MainActor func dispatchSurfaceAction(_ kind: String, _ p: Object, _ item: SurfaceItem, _ dispatch: ActionDispatch)
  async throws -> Object
{
  let ref = item.stored
  let el = ref.el
  switch kind {
  case "press", "action":
    let name = try kind == "press" ? kAXPressAction : p.string("name")
    guard actionNames(el).contains(name) else {
      throw RPCError(.unsupportedAction, "Surface element does not advertise \(name).")
    }
    try dispatch.performAX(el, name)
    return ["verified": false]
  case "focus_element":
    try dispatch.setAX(el, kAXFocusedAttribute, kCFBooleanTrue)
    return [:]
  case "scroll_to_visible":
    try dispatch.performAX(el, "AXScrollToVisible")
    return [:]
  case "set_selected_text":
    try dispatch.setAX(el, kAXSelectedTextAttribute, p.string("text") as CFString)
    return ref.secure || isSecure(el) ? ["secure": true] : [:]
  case "set_value":
    return try await performSetValue(p, pid: item.owner.pid, ref: ref, dispatch: dispatch)
  default:
    throw RPCError(.unsupportedAction, "Unsupported surface action \(kind).")
  }
}
private func modifiers(_ p: Object) throws -> NSEvent.ModifierFlags {
  guard let raw = p["modifiers"] else { return [] }
  guard let names = raw as? [String] else {
    throw RPCError(.invalidArgument, "Expected modifier names.")
  }
  var flags: NSEvent.ModifierFlags = []
  for name in names {
    switch name.lowercased() {
    case "cmd", "command": flags.insert(.command)
    case "shift": flags.insert(.shift)
    case "alt", "option": flags.insert(.option)
    case "ctrl", "control": flags.insert(.control)
    case "fn", "function": flags.insert(.function)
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
]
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
@MainActor private func keyPair(
  _ code: CGKeyCode, _ dispatch: ActionDispatch, pid: pid_t, flags: NSEvent.ModifierFlags = [], text: String? = nil,
  duration: Int = 0, useSessionTap: Bool = false, checkFocus: (@MainActor () throws -> Void)? = nil
) async throws {
  guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
    let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
  else { throw RPCError(.actionFailed, "Cannot construct key event.") }
  for e in [down, up] {
    e.flags = CGEventFlags(rawValue: UInt64(flags.rawValue))
    if let text {
      let units = Array(text.utf16)
      e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    }
  }
  func post(_ event: CGEvent) {
    event.setIntegerValueField(.eventSourceUserData, value: macuseSyntheticEventTag)
    if useSessionTap {
      event.post(tap: .cgSessionEventTap)
    } else {
      event.postToPid(pid)
    }
  }
  if useSessionTap {
    guard let checkFocus else {
      throw RPCError(.focusRequired, "Session keyboard input requires a live focus check.")
    }
    try checkFocus()
  }
  dispatch.sent = true
  post(down)
  // A key already pressed must be released, even if focus moves during the hold.
  defer { post(up) }
  if duration > 0 { try await delay(ms: duration) }
}
@MainActor private func paste(
  _ p: Object, _ pid: pid_t, _ dispatch: ActionDispatch, useSessionTap: Bool = false,
  checkFocus: (@MainActor () throws -> Void)? = nil
) async throws -> Object {
  let text = try p.string("text")
  let format = p["format"] as? String ?? "text"
  let pb = NSPasteboard.general
  guard ["text", "md", "html"].contains(format) else {
    throw RPCError(.invalidArgument, "Unknown paste format.")
  }
  let original = pb.changeCount
  guard let existingItems = pb.pasteboardItems else {
    throw RPCError(.actionFailed, "Cannot retrieve existing clipboard items for restoration.")
  }
  let saved = try existingItems.map { item in
    let copy = NSPasteboardItem()
    for type in item.types {
      guard let data = item.data(forType: type), copy.setData(data, forType: type) else {
        throw RPCError(.actionFailed, "Cannot preserve pasteboard type \(type.rawValue).")
      }
    }
    return copy
  }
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
  try restore.writeTemporaryItem(incoming, to: pb, replacing: original, savedItems: saved)
  dispatch.sent = true
  do {
    try await keyPair(
      CGKeyCode(kVK_ANSI_V), dispatch, pid: pid, flags: .command, useSessionTap: useSessionTap,
      checkFocus: checkFocus)
    try await delay(ms: 150)
  } catch {
    _ = try restore.restoreIfOwned()
    throw error
  }
  return ["pasteboardRestored": try restore.restoreIfOwned()]
}
private typealias SetLocal = @convention(c) (CGEvent, CGPoint) -> Void
private let setWindowLocation = dlsym(
  UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation"
).map { unsafeBitCast($0, to: SetLocal.self) }
private struct PointerTarget {
  let w: NativeWindow, id: CGWindowID, frame: CGRect, setLocal: SetLocal
  init(_ w: NativeWindow) throws {
    guard let id = w.id, let frame = w.frame, !frame.isEmpty, let setLocal = setWindowLocation
    else { throw RPCError(.unsupportedAction, "Native window-local event routing unavailable.") }
    self.w = w
    self.id = id
    self.frame = frame
    self.setLocal = setLocal
  }
  func route(_ e: CGEvent, _ pt: CGPoint) {
    e.setIntegerValueField(.eventSourceUserData, value: macuseSyntheticEventTag)
    e.location = CGPoint(x: frame.minX + pt.x, y: frame.minY + pt.y)
    setLocal(e, pt)
    e.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(getpid()))
    e.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(w.pid))
    if let windowField = CGEventField(rawValue: 51) {
      e.setIntegerValueField(windowField, value: Int64(id))
    }
    e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
    e.setIntegerValueField(
      .mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(id))
  }
  func mouse(_ type: NSEvent.EventType, _ pt: CGPoint, _ flags: NSEvent.ModifierFlags, _ count: Int)
    throws -> CGEvent
  {
    guard
      let e = NSEvent.mouseEvent(
        with: type, location: CGPoint(x: pt.x, y: frame.height - pt.y), modifierFlags: flags,
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(id), context: nil,
        eventNumber: 0, clickCount: count, pressure: 1)?.cgEvent
    else { throw RPCError(.actionFailed, "Cannot construct window-local mouse event.") }
    route(e, pt)
    return e
  }
  func point(_ p: Object, _ prefix: String, _ ref: StoredElement?) throws -> CGPoint {
    let pt: CGPoint
    if let ref {
      guard let rect = axFrame(ref.el), !rect.isEmpty else {
        throw RPCError(.targetChanged, "Referenced element has no bounds.")
      }
      pt = CGPoint(x: rect.midX - frame.minX, y: rect.midY - frame.minY)
    } else {
      pt = try CGPoint(
        x: p.number(prefix.isEmpty ? "x" : prefix + "X"),
        y: p.number(prefix.isEmpty ? "y" : prefix + "Y"))
    }
    guard CGRect(origin: .zero, size: frame.size).contains(pt) else {
      throw RPCError(.invalidArgument, "Pointer point is outside target window.")
    }
    return pt
  }
  @MainActor func pointer(
    _ action: String, _ p: Object, _ dispatch: ActionDispatch, fromRef: StoredElement?, toRef: StoredElement?
  ) async throws {
    let from = try point(p, action == "drag" ? "from" : "", fromRef)
    let flags = try modifiers(p)
    if action == "scroll" {
      let direction = try p.string("direction")
      let amount = try p["amount"] == nil ? 120.0 : p.number("amount")
      guard ["up", "down", "left", "right"].contains(direction), amount > 0,
        let delta = Int32(exactly: amount.rounded()), delta > 0
      else { throw RPCError(.invalidArgument, "Invalid scroll direction or amount.") }
      let vertical: Int32 = direction == "up" ? delta : (direction == "down" ? -delta : 0)
      let horizontal: Int32 = direction == "left" ? delta : (direction == "right" ? -delta : 0)
      let primer = try mouse(.mouseMoved, from, flags, 0)
      dispatch.sent = true
      primer.postToPid(w.pid)
      guard
        let e = CGEvent(
          scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: vertical,
          wheel2: horizontal, wheel3: 0)
      else { throw RPCError(.actionFailed, "Cannot construct scroll event.") }
      e.flags = CGEventFlags(rawValue: UInt64(flags.rawValue))
      route(e, from)
      e.postToPid(w.pid)
      return
    }
    let duration = try p.int("durationMs", action == "drag" ? 150 : 0)
    let count = try p.int("clickCount", 1)
    let button = p["button"] as? String ?? "left"
    guard duration >= 0, count > 0, ["left", "right", "middle"].contains(button) else {
      throw RPCError(.invalidArgument, "Invalid click count, button or duration.")
    }
    let to = try action == "drag" ? point(p, "to", toRef) : from
    let down: NSEvent.EventType =
      button == "left" ? .leftMouseDown : (button == "right" ? .rightMouseDown : .otherMouseDown)
    let up: NSEvent.EventType =
      button == "left" ? .leftMouseUp : (button == "right" ? .rightMouseUp : .otherMouseUp)
    for n in 1...count {
      let start = try mouse(down, from, flags, n)
      let end = try mouse(up, to, flags, n)
      let drag = try action == "drag" ? mouse(.leftMouseDragged, to, flags, n) : nil
      if button == "middle" {
        for e in [start, end] { e.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
      }
      dispatch.sent = true
      start.postToPid(w.pid)
      defer { end.postToPid(w.pid) }
      if duration > 0 { try await delay(ms: duration) }
      drag?.postToPid(w.pid)
    }
  }
}

private func applicationURL(_ selector: String) throws -> URL {
  let ws = NSWorkspace.shared
  var url: URL?
  if selector.hasPrefix("/") || selector.hasPrefix("~") {
    url = try localPath(selector)
  } else {
    do { url = try Discovery().resolveApp(["app": selector]).bundleURL } catch let e as RPCError
      where e.code == .targetNotFound
    {
      url =
        ws.urlForApplication(withBundleIdentifier: selector)
        ?? ws.fullPath(forApplication: selector).map { URL(fileURLWithPath: $0) }
    }
  }
  guard let url, url.pathExtension == "app", Bundle(url: url)?.executableURL != nil else {
    throw RPCError(.targetNotFound, "Cannot resolve application bundle.")
  }
  return url
}

private func launch(_ p: Object, _ dispatch: ActionDispatch) async throws -> Object {
  let url = try applicationURL(p.string("app"))
  let config = NSWorkspace.OpenConfiguration()
  config.activates = try p.flag("activate")
  config.createsNewApplicationInstance = try p.flag("newInstance")
  dispatch.sent = true
  let running = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
  return ["pid": running.processIdentifier, "app": nullable(running.localizedName)]
}

enum GlobalAction: String {
  case sleep
  case launchApp = "launch_app"
  case clipboardWrite = "clipboard_write"
  case openURL = "open_url"
  case openFile = "open_file"
  case runShortcut = "run_shortcut"

  static func match(_ kind: String, _ action: Object) -> Self? {
    if kind == Self.openURL.rawValue, action["windowId"] != nil { return nil }
    return Self(rawValue: kind)
  }

  /// Returns true only when `launch_app` appears before any window-local action.
  static func launchesBeforeWindowAction(_ actions: [(String, Object)]) -> Bool {
    for (kind, action) in actions {
      if kind == Self.launchApp.rawValue { return true }
      if Self.match(kind, action) == nil { return false }
    }
    return false
  }

  /// Returns a preflight target with any action-level `open_url.windowId` folded in,
  /// without mutating the caller's step-order dispatch target.
  static func preflightTarget(
    for actions: [(String, Object)], baseTarget: Object
  ) throws -> Object {
    var result = baseTarget
    var explicitWindow: CGWindowID?
    for (kind, action) in actions where kind == Self.openURL.rawValue && action["windowId"] != nil {
      let id: CGWindowID = try action.integer("windowId")
      if let existing = explicitWindow, existing != id {
        throw RPCError(.invalidArgument, "open_url.windowId must match the action batch's windowId.")
      }
      if result["windowId"] != nil, try result.integer("windowId", as: CGWindowID.self) != id {
        throw RPCError(.invalidArgument, "open_url.windowId must match the action batch's windowId.")
      }
      explicitWindow = id
    }
    if let explicitWindow {
      result["windowId"] = explicitWindow
    }
    return result
  }

  @MainActor func dispatch(_ p: Object, _ evidence: ActionDispatch) async throws -> Object {
    switch self {
    case .launchApp: return try await launch(p, evidence)
    case .sleep:
      try await delay(ms: min(5000, max(0, try p.integer("ms"))))
      return [:]
    case .clipboardWrite: return try writeClipboard(p, to: .general)
    case .runShortcut: return try await Shortcut.run(p)
    case .openURL, .openFile:
      let url: URL
      if self == .openFile {
        url = try existingPath(p.string("path"))
      } else {
        guard p["newTab"] == nil else {
          throw RPCError(.invalidArgument, "open_url.newTab requires an action-level windowId.")
        }
        url = try actionURL(p)
      }
      let config = NSWorkspace.OpenConfiguration()
      config.activates = false
      config.promptsUserIfNeeded = false
      let application = try p["application"].map { _ in try applicationURL(p.string("application"))
      }
      let running: NSRunningApplication
      evidence.sent = true
      do {
        if let application {
          config.allowsRunningApplicationSubstitution = false
          running = try await NSWorkspace.shared.open(
            [url], withApplicationAt: application, configuration: config)
        } else {
          running = try await NSWorkspace.shared.open(url, configuration: config)
        }
      } catch {
        throw RPCError(
          .actionFailed, "Workspace could not open the target: \(error.localizedDescription)")
      }
      return [
        "dispatched": true, "verified": false, "pid": running.processIdentifier,
        "bundleId": nullable(running.bundleIdentifier),
      ]
    }
  }
}

private func actionURL(_ p: Object) throws -> URL {
  guard let url = try URL(string: p.string("url"), encodingInvalidCharacters: false),
    let scheme = url.scheme?.lowercased(), scheme != "file",
    !["http", "https"].contains(scheme) || url.host?.isEmpty == false
  else { throw RPCError(.invalidArgument, "Expected an absolute non-file URL.") }
  return url
}

@MainActor func dispatchAction(
  _ kind: String, _ p: Object, _ w: NativeWindow?, _ store: SnapshotStore, _ dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil, onElement: (AXUIElement) -> Void
) async throws -> Object {
  if let global = GlobalAction.match(kind, p) { return try await global.dispatch(p, dispatch) }
  guard let w else { throw RPCError(.invalidArgument, "Action needs an exact window target.") }
  let prior = try (p["snapshotId"] as? String).map { try store.get($0).requireWindow() }
  try prior?.validate(w)
  func reference(_ key: String) throws -> StoredElement {
    guard let prior else { throw RPCError(.staleSnapshot, "Element refs require snapshotId.") }
    let entry = try prior.resolve(p.string(key), w)
    onElement(entry.el)
    return entry
  }
  let allow = try p.flag("allowFocus")
  switch kind {
  case "navigate_url", "open_url":
    guard p["application"] == nil else {
      throw RPCError(.invalidArgument, "Pinned browser navigation does not accept application.")
    }
    return try await navigateBrowserWindow(
      w, url: actionURL(p), newTab: p.flag("newTab", kind == "open_url"), dispatch: dispatch,
      requestDeadline: try requestDeadline ?? requestWorkDeadline(optionalTimeoutMs(p)))
  case "select_menu":
    guard let path = p["path"] as? [String], path.count >= 2 else {
      throw RPCError(.invalidArgument, "Expected a menu path with at least two titles.")
    }
    try await checkRecipient(w, dispatch, allowFocus: allow)
    let cmd = try resolveMenuCommand(path: path, pid: w.pid)
    onElement(cmd.el)
    try await checkRecipient(w, dispatch, allowFocus: false)
    try dispatch.performAX(cmd.el, kAXPressAction)
    return ["matchedPath": cmd.matchedPath, "verified": false]
  case "press", "action":
    var ref = try reference("ref")
    let menuCommand =
      try prior?.menuBar != nil && ref.role == kAXMenuItemRole && submenu(of: ref.el) == nil
    if menuCommand {
      try await checkRecipient(w, dispatch, allowFocus: allow)
      ref = try reference("ref")
    }
    let name = try kind == "press" ? kAXPressAction : p.string("name")
    let advertised = actionNames(ref.el)
    guard name == kAXPressAction || advertised.contains(name) else {
      throw RPCError(.unsupportedAction, "Unlisted AX action.")
    }
    if menuCommand { try await checkRecipient(w, dispatch, allowFocus: false) }
    do {
      try dispatch.performAX(ref.el, name)
    } catch let error as RPCError
      where ref.inWebArea && name == kAXPressAction && !advertised.contains(name)
    {
      throw RPCError(
        error.code,
        "\(error.message) The web element did not advertise AXPress. Use agent_browser --auto-connect --background for a background DOM click, or click with allowFocus: true if a focus change is authorized.",
        ["actions": advertised])
    }
  case "set_value", "set_selected_text", "focus_element", "scroll_to_visible":
    let ref = try reference("ref")
    let el = ref.el
    switch kind {
    case "focus_element": try dispatch.setAX(el, kAXFocusedAttribute, kCFBooleanTrue)
    case "scroll_to_visible": try dispatch.performAX(el, "AXScrollToVisible")
    case "set_selected_text":
      try dispatch.setAX(el, kAXSelectedTextAttribute, p.string("text") as CFString)
      return ref.secure || isSecure(el) ? ["secure": true] : [:]
    default:
      return try await performSetValue(p, pid: w.pid, ref: ref, dispatch: dispatch)
    }
  case "set_selected_range":
    let ref = try reference("ref")
    let el = ref.el
    guard !ref.secure && !isSecure(el) else { throw RPCError(.unsupportedAction, "Secure field.") }
    let location: Int = try p.integer("location")
    let length: Int = try p.integer("length")
    guard location >= 0, length >= 0 else {
      throw RPCError(.invalidArgument, "Selected range location and length must be non-negative.")
    }
    let (end, overflow) = location.addingReportingOverflow(length)
    guard !overflow else {
      throw RPCError(.invalidArgument, "Selected range location + length overflows.")
    }
    guard isSettable(el, kAXSelectedTextRangeAttribute) else {
      throw RPCError(.unsupportedAction, "AXSelectedTextRange is not settable.")
    }
    if let count = axInt(el, kAXNumberOfCharactersAttribute) {
      guard location <= count && end <= count else {
        throw RPCError(
          .invalidArgument,
          "Selected range \(location)..<\(end) is out of bounds for characterCount \(count).")
      }
    }
    var range = CFRange(location: location, length: length)
    guard let rangeVal = AXValueCreate(.cfRange, &range) else {
      throw RPCError(.invalidArgument, "Invalid selected range.")
    }
    var actualRange: CFRange?
    let verified = try await writeAndVerifyAX(
      pid: w.pid, element: el, waitForReadback: ref.inWebArea,
      notifications: [kAXSelectedTextChangedNotification],
      write: { try dispatch.setAX(el, kAXSelectedTextRangeAttribute, rangeVal) },
      matches: {
        actualRange = axRange(el, kAXSelectedTextRangeAttribute)
        return actualRange?.location == location && actualRange?.length == length
      })
    guard verified, let actual = actualRange else {
      throw RPCError(
        .actionFailed,
        "AXSelectedTextRange readback did not match requested range \(location)..<\(end).")
    }
    return ["selectedRange": ["location": actual.location, "length": actual.length]]
  case "select_rows":
    let tableRef = try reference("ref")
    guard let prior else { throw RPCError(.staleSnapshot, "Element refs require snapshotId.") }
    guard let rowRefs = p["rowRefs"] as? [String], rowRefs.allSatisfy({ !$0.isEmpty }) else {
      throw RPCError(.invalidArgument, "Expected rowRefs array of non-empty element refs.")
    }
    var rows = [AXUIElement]()
    rows.reserveCapacity(rowRefs.count)
    for rowRef in rowRefs {
      let entry = try prior.resolve(rowRef, w)
      onElement(entry.el)
      rows.append(entry.el)
    }
    let expectedSet = Set(rows)
    let rowNotifications = [
      kAXSelectedRowsChangedNotification, kAXSelectedChildrenChangedNotification,
    ]
    if isSettable(tableRef.el, kAXSelectedRowsAttribute) {
      var actualSet = Set<AXUIElement>()
      let verified = try await writeAndVerifyAX(
        pid: w.pid, element: tableRef.el, waitForReadback: tableRef.inWebArea,
        notifications: rowNotifications,
        write: { try dispatch.setAX(tableRef.el, kAXSelectedRowsAttribute, rows as CFArray) },
        matches: {
          actualSet = Set((ax(tableRef.el, kAXSelectedRowsAttribute) as? [AXUIElement]) ?? [])
          return actualSet == expectedSet
        })
      guard verified else {
        throw RPCError(
          .actionFailed,
          "AXSelectedRows readback did not match requested rows (expected \(expectedSet.count), got \(actualSet.count))."
        )
      }
      return ["selectedCount": actualSet.count]
    }
    if let current = ax(tableRef.el, kAXSelectedRowsAttribute) as? [AXUIElement] {
      let currentSet = Set(current)
      let toDeselect = current.filter { !expectedSet.contains($0) }
      let toSelect = rows.filter { !currentSet.contains($0) }
      let canToggleAll =
        toDeselect.allSatisfy { isSettable($0, kAXSelectedAttribute) }
        && toSelect.allSatisfy { isSettable($0, kAXSelectedAttribute) }
      if canToggleAll {
        var actualSet = Set<AXUIElement>()
        let verified = try await writeAndVerifyAX(
          pid: w.pid, element: tableRef.el, waitForReadback: tableRef.inWebArea,
          notifications: rowNotifications,
          write: {
            for rowEl in toDeselect {
              try dispatch.setAX(rowEl, kAXSelectedAttribute, kCFBooleanFalse)
            }
            for rowEl in toSelect {
              try dispatch.setAX(rowEl, kAXSelectedAttribute, kCFBooleanTrue)
            }
          },
          matches: {
            actualSet = Set((ax(tableRef.el, kAXSelectedRowsAttribute) as? [AXUIElement]) ?? [])
            return actualSet == expectedSet
          })
        guard verified else {
          throw RPCError(
            .actionFailed,
            "AXSelectedRows readback did not match requested rows after per-row fallback (expected \(expectedSet.count), got \(actualSet.count))."
          )
        }
        return ["selectedCount": actualSet.count]
      }
    }
    throw RPCError(
      .unsupportedAction,
      "AXSelectedRows is not settable on the container and exact per-row AXSelected replacement is unavailable."
    )
  case "set_disclosing":
    let ref = try reference("ref")
    guard p["disclosing"] != nil else {
      throw RPCError(.invalidArgument, "Expected a boolean for disclosing.")
    }
    let disclosing = try p.flag("disclosing")
    guard isSettable(ref.el, kAXDisclosingAttribute) else {
      throw RPCError(.unsupportedAction, "AXDisclosing is not settable.")
    }
    var actualDisclosing: Bool?
    let verified = try await writeAndVerifyAX(
      pid: w.pid, element: ref.el, waitForReadback: ref.inWebArea,
      notifications: [
        kAXRowExpandedNotification, kAXRowCollapsedNotification, kAXRowCountChangedNotification,
      ],
      write: {
        try dispatch.setAX(ref.el, kAXDisclosingAttribute, disclosing ? kCFBooleanTrue : kCFBooleanFalse)
      },
      matches: {
        actualDisclosing = ax(ref.el, kAXDisclosingAttribute) as? Bool
        return actualDisclosing == disclosing
      })
    guard verified, let actual = actualDisclosing else {
      throw RPCError(
        .actionFailed,
        "AXDisclosing readback did not match requested state (\(disclosing)).")
    }
    return ["disclosing": actual]
  case "click", "drag", "scroll":
    if let prior, prior.windowFrame != w.frame {
      throw RPCError(.targetChanged, "Window frame changed since snapshot.")
    }
    let fromKey = kind == "drag" ? "fromRef" : "ref"
    let fromRef = try p[fromKey].map { _ in try reference(fromKey) }
    let toRef = try kind == "drag" ? p["toRef"].map { _ in try reference("toRef") } : nil
    let remotePid =
      remoteHostPID(for: w, element: fromRef?.el, checkFocusedElement: false)
      ?? toRef.flatMap {
        remoteHostPID(for: w, element: $0.el, checkFocusedElement: false)
      }
    if let remotePid {
      throw RPCError(
        .unsupportedAction,
        "\(remoteViewDescription(role: w.role, pid: remotePid)) does not accept background window-targeted pointer events without moving the hardware cursor. Use pure Accessibility actions (press, action, set_value) or focused keyboard input (key, type, paste with allowFocus: true)."
      )
    }
    if kind == "drag" || (kind == "click" && (p["button"] as? String ?? "left") == "left"),
      NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid,
      !hasKeyFocus(w, in: appAX(w.pid)), !allow
    {
      throw RPCError(
        .focusRequired,
        "Left mouse input may change this app's key window. Use press or allowFocus: true.")
    }
    try await PointerTarget(w).pointer(kind, p, dispatch, fromRef: fromRef, toRef: toRef)
    return ["verified": false]
  case "type", "key", "paste":
    let entry = try p["ref"].map { _ in try reference("ref") }
    let remotePid = remoteHostPID(for: w, element: entry?.el)
    let useSessionTap = remotePid != nil
    let checkFocus: @MainActor () throws -> Void = { try verifyKeyFocus(w, remotePid: remotePid) }
    if useSessionTap {
      do {
        try checkFocus()
      } catch {
        guard allow else { throw error }
        try await focusWindow(w, dispatch)
      }
    } else {
      try await checkRecipient(
        w, dispatch, allowFocus: allow,
        refusal:
          "Keyboard input goes to another key window. Use set_value/set_selected_text, agent_browser for web pages, or allowFocus: true."
      )
    }
    if let ref = entry {
      func matchesFocus(_ pid: pid_t) -> Bool {
        axElement(appAX(pid), kAXFocusedUIElementAttribute).map { CFEqual($0, ref.el) } == true
      }
      guard matchesFocus(w.pid) || (ref.pid != w.pid && matchesFocus(ref.pid)) else {
        throw RPCError(.focusRequired, "Referenced element is not the keyboard target.")
      }
    }
    if kind == "paste" {
      let details = try await paste(
        p, w.pid, dispatch, useSessionTap: useSessionTap, checkFocus: checkFocus)
      return details.merging(["verified": false]) { a, _ in a }
    }
    if kind == "key" {
      let duration = try p.int("durationMs", 0)
      guard duration >= 0 else { throw RPCError(.invalidArgument, "Negative key duration.") }
      try await keyPair(
        keyCode(p.string("key")), dispatch, pid: w.pid, flags: modifiers(p), duration: duration,
        useSessionTap: useSessionTap, checkFocus: checkFocus)
    } else {
      for char in try p.string("text") {
        try await keyPair(
          0, dispatch, pid: w.pid, text: String(char), useSessionTap: useSessionTap,
          checkFocus: checkFocus)
      }
    }
    return ["verified": false]
  case "window_focus":
    guard allow else { throw RPCError(.focusRequired, "window_focus requires allowFocus: true.") }
    try await focusWindow(w, dispatch)
  case "window_close":
    return try await closeWindow(w, confirmSheet: p.flag("confirmSheet"), dispatch: dispatch)
  case "window_minimize":
    try dispatch.setAX(
      w.el, kAXMinimizedAttribute, p.flag("minimized", true) ? kCFBooleanTrue : kCFBooleanFalse)
  case "window_move":
    var pt = try CGPoint(x: p.number("x"), y: p.number("y"))
    guard let v = AXValueCreate(.cgPoint, &pt) else {
      throw RPCError(.invalidArgument, "Invalid position.")
    }
    try dispatch.setAX(w.el, kAXPositionAttribute, v)
  case "window_resize":
    var size = try CGSize(width: p.number("width"), height: p.number("height"))
    guard size.width > 0, size.height > 0, let v = AXValueCreate(.cgSize, &size) else {
      throw RPCError(.invalidArgument, "Invalid size.")
    }
    try dispatch.setAX(w.el, kAXSizeAttribute, v)
  default: throw RPCError(.unsupportedAction, "Unsupported action \(kind).")
  }
  return [:]
}

struct CloseSheetButton<ID: Equatable> {
  let id: ID, title: String
  var label: String { title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
  var confirmsClose: Bool {
    ["close", "close all", "close tabs", "close window", "leave", "leave page", "leave site"]
      .contains(label)
  }
}

func selectCloseSheetConfirmation<ID: Equatable>(
  sheetRole: String?, buttons: [CloseSheetButton<ID>], complete: Bool, cancelId: ID?
) -> ID? {
  guard complete, sheetRole == kAXSheetRole else { return nil }
  let matches = buttons.filter { $0.confirmsClose && $0.id != cancelId }
  return matches.count == 1 ? matches.first?.id : nil
}

private struct CloseSheet {
  let el: AXUIElement, windowId: CGWindowID?

  func scanButtons() -> (buttons: [CloseSheetButton<AXUIElement>], complete: Bool) {
    var seen = Set<AXUIElement>()
    var pending = [el]
    var result = [CloseSheetButton<AXUIElement>]()
    var complete = true
    while let element = pending.popLast() {
      guard seen.insert(element).inserted else { continue }
      let role: String
      do {
        guard let value = try readAX(element, kAXRoleAttribute) as? String else { continue }
        role = value
      } catch {
        complete = false
        continue
      }
      if role == kAXButtonRole {
        var title = ""
        do {
          if let t = try readAX(element, kAXTitleAttribute) as? String {
            title = t
          } else if let d = try readAX(element, kAXDescriptionAttribute) as? String {
            title = d
          }
        } catch {
          complete = false
        }
        result.append(CloseSheetButton(id: element, title: title))
      } else if CFEqual(element, el) || ![kAXWindowRole, kAXSheetRole, kAXPopoverRole].contains(role) {
        do {
          pending.append(contentsOf: try childrenAX(element).reversed())
        } catch {
          complete = false
        }
      }
    }
    return (result, complete)
  }

  func confirmation(in scan: (buttons: [CloseSheetButton<AXUIElement>], complete: Bool)) -> AXUIElement? {
    guard scan.complete else { return nil }
    let sheetRole: String?
    let cancel: AXUIElement?
    do {
      sheetRole = try readAX(el, kAXRoleAttribute) as? String
      if let rawCancel = try readAX(el, kAXCancelButtonAttribute),
        CFGetTypeID(rawCancel) == AXUIElementGetTypeID()
      {
        cancel = (rawCancel as! AXUIElement)
      } else {
        cancel = nil
      }
    } catch {
      return nil
    }
    return selectCloseSheetConfirmation(
      sheetRole: sheetRole, buttons: scan.buttons, complete: true, cancelId: cancel)
  }
}

@MainActor private func closeWindow(
  _ w: NativeWindow, confirmSheet: Bool, dispatch: ActionDispatch
) async throws -> Object {
  guard let button = axElement(w.el, kAXCloseButtonAttribute) else {
    throw RPCError(.unsupportedAction, "No close button.")
  }
  let wake = AXWake()
  defer { wake.invalidate() }
  wake.setWatches(
    AXWatch.on(w.pid, appAX(w.pid), [kAXSheetCreatedNotification, kAXWindowCreatedNotification])
      + AXWatch.on(w.pid, w.el, [kAXSheetCreatedNotification, kAXUIElementDestroyedNotification]))

  func sheets(in windows: [NativeWindow]) -> (sheets: [CloseSheet], complete: Bool) {
    var complete = true
    var result = windows.compactMap { child -> CloseSheet? in
      guard child.role == kAXSheetRole || child.role == kAXPopoverRole,
        child.parentEl.map({ CFEqual($0, w.el) }) == true
          || (w.id != nil && child.parentWindowId == w.id)
      else { return nil }
      return CloseSheet(el: child.el, windowId: child.id)
    }
    var attached = [AXUIElement]()
    do {
      if let raw = try readAX(w.el, "AXSheets") {
        if let list = raw as? [AXUIElement] {
          attached.append(contentsOf: list)
        } else {
          complete = false
        }
      }
    } catch {
      complete = false
    }
    do {
      for child in try childrenAX(w.el) {
        do {
          let role = try readAX(child, kAXRoleAttribute) as? String
          if role == kAXSheetRole || role == kAXPopoverRole {
            attached.append(child)
          }
        } catch {
          complete = false
        }
      }
    } catch {
      complete = false
    }
    for el in attached where !result.contains(where: { CFEqual($0.el, el) }) {
      let id = axWindowId(for: el)
      result.append(CloseSheet(el: el, windowId: id == w.id ? nil : id))
    }
    return (result, complete)
  }

  let baselineScan = sheets(in: try Discovery().windows(w.app))
  let baseline = Set(baselineScan.sheets.map(\.el))
  func outcome(waitForSheet: Bool) async throws -> (
    closed: Bool, sheets: [CloseSheet], complete: Bool
  ) {
    let deadline = ContinuousClock.now + .milliseconds(250)
    while true {
      let seen = wake.revision
      if kill(w.pid, 0) != 0 && errno == ESRCH { return (true, [], true) }
      let birth = try? processBirthToken(pid: w.pid)
      if let birth, birth != w.birth { return (true, [], true) }
      if birth == w.birth, let live = try? Discovery().windows(w.app) {
        if !live.contains(where: { sameWindow($0, w) || CFEqual($0.el, w.el) }) {
          if isWindowCloseConfirmed(
            axRoleError: axResult(w.el, kAXRoleAttribute).0,
            cgLookup: w.id.map(cgWindowOwnerLookup) ?? .unavailable,
            expectedPid: w.pid)
          {
            return (true, [], true)
          }
        } else if waitForSheet {
          let postScan = sheets(in: live)
          let opened = postScan.sheets.filter { !baseline.contains($0.el) }
          if !opened.isEmpty {
            return (false, opened, baselineScan.complete && postScan.complete)
          }
        }
      }
      let now = ContinuousClock.now
      if now >= deadline { return (false, [], baselineScan.complete) }
      try await wake.wait(after: seen, until: min(deadline, now + .milliseconds(50)))
    }
  }

  try dispatch.performAX(button, kAXPressAction)
  let outcomeAfterPress = try await outcome(waitForSheet: true)
  guard let sheet = outcomeAfterPress.sheets.first else {
    return ["closed": outcomeAfterPress.closed, "verified": outcomeAfterPress.closed]
  }
  let scan = sheet.scanButtons()
  let buttons = scan.buttons
  let summary: Object = [
    "windowId": nullable(sheet.windowId), "parentWindowId": nullable(w.id),
    "role": nullable(ax(sheet.el, kAXRoleAttribute) as? String),
    "title": nullable(ax(sheet.el, kAXTitleAttribute) as? String), "buttons": buttons.map(\.title),
  ]
  var result: Object = ["closed": false, "verified": true, "blockingSheet": summary]
  if confirmSheet {
    guard outcomeAfterPress.complete, outcomeAfterPress.sheets.count == 1,
      let confirm = sheet.confirmation(in: scan)
    else {
      result["confirmedSheet"] = false
      return result
    }
    do {
      try dispatch.performAX(confirm, kAXPressAction)
    } catch let error as RPCError {
      throw RPCError(error.code, error.message, ["blockingSheet": summary])
    }
    let closed = try await outcome(waitForSheet: false).closed
    result["confirmedSheet"] = true
    result["closed"] = closed
    result["verified"] = closed
  }
  return result
}
