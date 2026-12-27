import AppKit
import ApplicationServices
import Carbon.HIToolbox
import IOKit.hidsystem
import MachO
import OSAKit

struct FocusChange: Equatable {
  var any = false
  var user: Bool? = false

  mutating func include(_ other: FocusChange) {
    any = any || other.any
    // A confirmed move wins over an incomplete sample, which wins over no change.
    if user != true && other.user != false { user = other.user }
  }
}

struct FocusState {
  let pid: pid_t?, app: String?, window: CGWindowID?
  @OptionalAXReference var recipient: AXUIElement?
  let target: pid_t?, targetWindow: CGWindowID?

  var json: Object {
    [
      "frontmostPid": nullable(pid), "frontmostApp": nullable(app),
      "frontmostWindowId": nullable(window), "targetFocusedWindowId": nullable(targetWindow),
    ]
  }

  func change(to next: FocusState) -> FocusChange {
    // A missing ID changes the legacy snapshot but doesn't prove the user moved.
    let appDiff = pid != next.pid, windowDiff = window != next.window
    if (appDiff && pid != nil && next.pid != nil)
      || (windowDiff && window != nil && next.window != nil)
    {
      return FocusChange(any: true, user: true)
    }
    let local = target == next.target && targetWindow != next.targetWindow
    let any = appDiff || windowDiff || local
    guard let recipient, let other = next.recipient else { return FocusChange(any: any, user: nil) }
    if !CFEqual(recipient, other) { return FocusChange(any: true, user: true) }
    let complete = !appDiff && !windowDiff && pid != nil && window != nil
    return FocusChange(any: any, user: complete ? false : nil)
  }
}

struct BatchFocus {
  private(set) var first: FocusState?, last: FocusState?
  private var observed = FocusChange()

  var change: FocusChange? {
    guard let first, let last else { return nil }
    var result = observed
    result.include(first.change(to: last))
    return result
  }

  mutating func record(_ before: FocusState?, _ after: FocusState) -> FocusChange? {
    let step = before.map { $0.change(to: after) }
    if let last { observed.include(last.change(to: before ?? after)) }
    else { first = before }
    if let step { observed.include(step) }
    last = after
    return step
  }
}

private func appFocus(_ pid: pid_t, frontmost: Bool) -> (CGWindowID?, AXUIElement?) {
  let app = appAX(pid)
  guard frontmost else {
    return (axElement(app, kAXFocusedWindowAttribute).flatMap { axWindowId(for: $0) }, nil)
  }
  let attrs = AXBatch(app, [kAXFocusedWindowAttribute, kAXFocusedUIElementAttribute])
  func element(_ key: String) -> AXUIElement? {
    checkedCF(attrs[key], as: AXUIElement.self)
  }
  return (
    element(kAXFocusedWindowAttribute).flatMap { axWindowId(for: $0) },
    element(kAXFocusedUIElementAttribute)
  )
}

func focusState(
  _ target: pid_t?, frontmost app: NSRunningApplication? = NSWorkspace.shared.frontmostApplication,
  lookup: (pid_t, Bool) -> (CGWindowID?, AXUIElement?) = appFocus
) -> FocusState {
  let pid = app?.processIdentifier
  let (window, recipient) = pid.map { lookup($0, true) } ?? (nil, nil)
  let targetWindow = target == pid ? window : target.flatMap { lookup($0, false).0 }
  return FocusState(
    pid: pid, app: app?.localizedName, window: window, recipient: recipient,
    target: target, targetWindow: targetWindow)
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
func isPassiveStep(_ kind: String) -> Bool {
  kind == "sleep" || kind == "wait" || isReadAction(kind)
}

private enum KeyboardStep {
  case passthrough, targeted, dependent, other

  init(_ kind: String, _ action: Object) {
    if isPassiveStep(kind) || (kind == "key" && systemKeyCode(action) != nil) {
      self = .passthrough
    } else if kind == "key" || kind == "type" || kind == "paste" {
      self = action["ref"] == nil ? .dependent : .targeted
    } else {
      self = .other
    }
  }
}

/// Only an uninterrupted keyboard sequence inherits a live ref's attached window.
struct KeyboardRecipient {
  private var child: NativeWindow?

  mutating func followUp(
    _ kind: String, _ action: Object, liveChild: NativeWindow?,
    resolve: (String) throws -> NativeWindow
  ) throws -> NativeWindow? {
    switch KeyboardStep(kind, action) {
    case .passthrough: break
    case .targeted: child = liveChild
    case .other: child = nil
    case .dependent:
      guard let child, let role = child.role else { return nil }
      let live = try resolve(role)
      guard sameWindow(live, child), live.parentEl == child.parentEl,
        child.document == nil || live.document == child.document
      else { throw RPCError(.targetChanged, "Attached \(role) changed before keyboard input.") }
      return live
    }
    return nil
  }
}

@MainActor final class ActionDispatch {
  var sent = false
  // An interrupted chord or drag can throw before returning its delivery details.
  var postedBackgroundInput = false
  var liveDeadline: ContinuousClock.Instant?

  func beginLiveLookup(
    _ kind: String, requestDeadline: DispatchTime?, now: ContinuousClock.Instant = .now
  ) -> ContinuousClock.Instant {
    let request = browserScanDeadline(from: requestDeadline)
    let lookup = request ?? now + .seconds(10)
    // The default wait bounds discovery, not a subsequent scan of a resolved table.
    liveDeadline = kind == "select_rows" || kind == "read_rows" ? request : lookup
    return lookup
  }

  func checkBeforeInput() throws {
    try Task.checkCancellation()
    guard !sent, let liveDeadline else { return }
    guard ContinuousClock.now < liveDeadline else {
      throw RPCError(.targetNotFound, "Live ref expired before dispatch.")
    }
  }

  func setAX(_ el: AXUIElement, _ key: String, _ value: CFTypeRef) throws {
    guard isSettable(el, key) else { throw RPCError(.unsupportedAction, "\(key) is not settable.") }
    try checkBeforeInput()
    sent = true
    try checkAX(AXUIElementSetAttributeValue(el, key as CFString, value), key)
  }

  func performAX(_ el: AXUIElement, _ name: String) throws {
    try checkBeforeInput()
    sent = true
    try checkAX(AXUIElementPerformAction(el, name as CFString), name)
  }

  func changeChecked(_ el: AXUIElement, _ checked: Bool) throws {
    // Standard checkboxes own their state and send their action on AXPress.
    if actionNames(el).contains(kAXPressAction) {
      try performAX(el, kAXPressAction)
    } else {
      try setAX(el, kAXValueAttribute, checked ? kCFBooleanTrue : kCFBooleanFalse)
    }
  }

  let needsKeyboardRecipient: Bool

  init(following actions: ArraySlice<(String, Object)> = []) {
    // An unreferenced keyboard action uses the focus established by the preceding input.
    let next = actions.lazy.map { KeyboardStep($0.0, $0.1) }.first { $0 != .passthrough }
    needsKeyboardRecipient = next == .dependent
  }
}

func nonsecureRole(
  _ ref: StoredElement, readAttribute: (AXUIElement, String) throws -> CFTypeRef? = readAX
) throws -> (role: String, subrole: String?) {
  guard !ref.secure, let role = try readAttribute(ref.el, kAXRoleAttribute) as? String else {
    throw RPCError(.permissionDenied, "Cannot confirm the field is nonsecure.")
  }
  let subrole = try readAttribute(ref.el, kAXSubroleAttribute) as? String
  guard !isSecureAXRole(role, subrole) else {
    throw RPCError(.permissionDenied, "Cannot confirm the field is nonsecure.")
  }
  return (role, subrole)
}

func readScalarValue(
  _ ref: StoredElement, readAttribute: (AXUIElement, String) throws -> CFTypeRef? = readAX
) throws -> Any {
  _ = try nonsecureRole(ref, readAttribute: readAttribute)
  let raw = try readAttribute(ref.el, kAXValueAttribute)
  if let text = raw as? String { return text }
  if let number = raw as? NSNumber, number.doubleValue.isFinite { return number }
  throw RPCError(.unsupportedAction, "AXValue is not a string, boolean or finite number.")
}

private func requestedCheckedState(_ p: Object) throws -> Bool {
  guard p["checked"] != nil else {
    throw RPCError(.invalidArgument, "Expected a boolean for checked.")
  }
  return try p.flag("checked")
}

@MainActor func performSetChecked(
  _ p: Object, pid: pid_t, ref: StoredElement,
  readAttribute: (AXUIElement, String) throws -> CFTypeRef? = readAX,
  write: (AXUIElement, Bool) throws -> Void
) async throws -> Object {
  let requested = try requestedCheckedState(p)
  func current() throws -> Bool {
    let (role, subrole) = try nonsecureRole(ref, readAttribute: readAttribute)
    guard role == kAXCheckBoxRole || role == kAXSwitchSubrole
      || subrole == kAXSwitchSubrole || subrole == kAXToggleSubrole
    else { throw RPCError(.unsupportedAction, "Expected a checkbox or switch.") }
    let raw = try readAttribute(ref.el, kAXValueAttribute)
    if let number = raw as? NSNumber {
      if number == 0 { return false }
      if number == 1 { return true }
    }
    // NSAccessibilitySwitch also permits string values; never treat mixed as off.
    switch (raw as? String)?.lowercased() {
    case "0", "false", "off": return false
    case "1", "true", "on": return true
    default: throw RPCError(.unsupportedAction, "AXValue does not expose an on/off state.")
    }
  }
  let result: Object = ["checked": requested, "verified": true]
  if try current() == requested { return result }
  let verified = try await writeAndVerifyAX(
    pid: pid, element: ref.el, waitForReadback: true, notifications: [kAXValueChangedNotification],
    write: {
      // Recheck after installing the observer: a stale press would undo the requested state.
      if try current() != requested { try write(ref.el, requested) }
    },
    matches: { (try? current()) == requested })
  guard verified else {
    throw RPCError(.verificationFailed, "Could not verify checked: \(requested).")
  }
  return result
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
  write: @MainActor () async throws -> Void, matches: () -> Bool
) async throws -> Bool {
  guard waitForReadback else {
    try await write()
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
  try await write()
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
@MainActor private func setSelectedRange(
  location: Int, length: Int, pid: pid_t, ref: StoredElement, dispatch: ActionDispatch,
  outOfBounds: ErrorCode = .invalidArgument
) async throws {
  let el = ref.el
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
        outOfBounds,
        "Selected range \(location)..<\(end) is out of bounds for characterCount \(count).")
    }
  }
  var range = CFRange(location: location, length: length)
  guard let rangeVal = AXValueCreate(.cfRange, &range) else {
    throw RPCError(.invalidArgument, "Invalid selected range.")
  }
  let verified = try await writeAndVerifyAX(
    pid: pid, element: el, waitForReadback: ref.inWebArea,
    notifications: [kAXSelectedTextChangedNotification],
    write: { try dispatch.setAX(el, kAXSelectedTextRangeAttribute, rangeVal) },
    matches: {
      let actualRange = axRange(el, kAXSelectedTextRangeAttribute)
      return actualRange?.location == location && actualRange?.length == length
    })
  guard verified else {
    throw RPCError(
      .actionFailed,
      "AXSelectedTextRange readback did not match requested range \(location)..<\(end).")
  }
}

func checkReadDeadline(_ deadline: DispatchTime?) throws {
  if let deadline, DispatchTime.now() >= deadline {
    throw RPCError(.actionFailed, "The request timed out while reading the element.")
  }
}

@MainActor private func performElementRead(
  _ kind: String, _ p: Object, ref: StoredElement, deadline: DispatchTime?
) async throws -> Object {
  try await AXWorker.run { [params = JSONPayload(p)] in
    let p = params.object
    try checkReadDeadline(deadline)
    switch kind {
    case "read_value": return ["value": try readScalarValue(ref)]
    case "read_rows": return try readRows(p, table: ref, deadline: deadline)
    case "read_text", "find_text": return try TextRead(kind, p).read(ref, deadline: deadline)
    default: throw RPCError(.unsupportedAction, "Unsupported element read \(kind).")
    }
  }
}

@MainActor func performTextEdit(
  _ kind: String, _ p: Object, pid: pid_t, ref: StoredElement, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  let edit = try LiteralTextEdit(kind, p)
  let text = try readTextValue(ref)
  return try await edit.apply(to: text, requestDeadline: requestDeadline) { selection in
    if edit.replacement != nil, !isSettable(ref.el, kAXSelectedTextAttribute) {
      throw RPCError(.unsupportedAction, "AXSelectedText is not settable.")
    }
    try await setSelectedRange(
      location: selection.range.location, length: selection.range.length,
      pid: pid, ref: ref, dispatch: dispatch, outOfBounds: .targetChanged)
    guard let replacement = edit.replacement else {
      try selection.verifySelection(ref)
      return selection.value
    }
    guard sameValue(try readTextValue(ref), selection.value) else {
      throw RPCError(.targetChanged, "The field changed while selecting text.")
    }
    return try await writeTextSelection(
      replacement, selection: selection, pid: pid, ref: ref, dispatch: dispatch)
  }
}

struct TextSelection {
  let value: String
  let range: NSRange

  func inputAttribute(
    role: String, inWebArea: Bool, writableValue: @autoclosure () -> Bool,
    allowFieldSelection: @autoclosure () -> Bool
  ) -> String? {
    guard role == kAXTextFieldRole, !inWebArea else { return kAXSelectedTextAttribute }
    // A non-key AppKit field can silently ignore AXSelectedText. Use AXValue only
    // when replacing the entire field; a partial edit needs a focused field editor.
    if range.location == 0, range.length == value.utf16.count, writableValue() {
      return kAXValueAttribute
    }
    return allowFieldSelection() ? kAXSelectedTextAttribute : nil
  }

  func checkUnchanged(value: String?, range: CFRange?) throws {
    guard sameValue(value, self.value), range?.location == self.range.location,
      range?.length == self.range.length
    else { throw RPCError(.targetChanged, "Field value or selection changed before editing.") }
  }

  func verifySelection(
    _ ref: StoredElement, readAttribute: (AXUIElement, String) throws -> CFTypeRef? = readAX
  ) throws {
    let current = try readTextValue(ref, readAttribute: readAttribute)
    let selected = try readAttribute(ref.el, kAXSelectedTextAttribute)
    // Reading the text can outlast the selection verified by the range write.
    try checkUnchanged(value: current, range: axRange(readAttribute(ref.el, kAXSelectedTextRangeAttribute)))
    if let selected, !sameValue(selected, (value as NSString).substring(with: range)) {
      throw RPCError(.verificationFailed, "AXSelectedText did not match the requested text.")
    }
  }
}

private func currentTextSelection(_ ref: StoredElement) -> TextSelection? {
  guard !ref.secure, let value = axScalar(ref.el) as? String,
    let range = axRange(ref.el, kAXSelectedTextRangeAttribute)
  else { return nil }
  let count = value.utf16.count
  guard range.location <= count, range.length <= count - range.location else { return nil }
  return TextSelection(value: value, range: NSRange(location: range.location, length: range.length))
}

@discardableResult @MainActor private func writeTextSelection(
  _ newText: String, selection: TextSelection, attribute: String = kAXSelectedTextAttribute,
  pid: pid_t, ref: StoredElement, dispatch: ActionDispatch
) async throws -> String {
  let el = ref.el
  let source = selection.value as NSString
  let range = selection.range
  let expected = source.replacingCharacters(in: range, with: newText)
  let verified = try await writeAndVerifyAX(
    pid: pid, element: el, waitForReadback: ref.inWebArea,
    notifications: [kAXValueChangedNotification],
    write: {
      @MainActor func checkField() throws {
        try selection.checkUnchanged(
          value: axScalar(el) as? String, range: axRange(el, kAXSelectedTextRangeAttribute))
      }
      if ref.role == kAXTextFieldRole && !ref.inWebArea {
        try checkField()
      } else {
        guard !isSecure(el), let current = axRange(el, kAXSelectedTextRangeAttribute),
          current.location == range.location, current.length == range.length
        else { throw RPCError(.targetChanged, "Text selection changed before editing.") }
        if range.length > 0, !sameValue(ax(el, kAXSelectedTextAttribute), source.substring(with: range)) {
          // A stale AXSelectedText is an unsupported input path, not evidence the user moved.
          try checkField()
          throw RPCError(.unsupportedAction, "Cannot verify the selected text.")
        }
      }
      try dispatch.setAX(el, attribute, newText as CFString)
    },
    matches: { sameValue(axScalar(el), expected) })
  guard verified else {
    throw RPCError(.verificationFailed, "The field did not match the expected replacement.")
  }
  return expected
}

@MainActor private func writeCurrentSelection(
  _ text: String, automatic: Bool, pid: pid_t, ref: StoredElement, dispatch: ActionDispatch
) async throws -> String? {
  guard let selection = currentTextSelection(ref),
    let attribute = selection.inputAttribute(
      role: ref.role, inWebArea: ref.inWebArea, writableValue: isSettable(ref.el, kAXValueAttribute),
      allowFieldSelection: !automatic || ax(ref.el, kAXFocusedAttribute) as? Bool == true)
  else { return nil }
  try await writeTextSelection(
    text, selection: selection, attribute: attribute, pid: pid, ref: ref, dispatch: dispatch)
  return attribute
}

@MainActor private func setSelectedText(
  _ text: String, pid: pid_t, ref: StoredElement, dispatch: ActionDispatch
) async throws -> Object {
  if ref.role == kAXTextFieldRole, !ref.inWebArea,
    let method = try await writeCurrentSelection(
      text, automatic: false, pid: pid, ref: ref, dispatch: dispatch)
  {
    return ["method": method, "verified": true]
  }
  try dispatch.setAX(ref.el, kAXSelectedTextAttribute, text as CFString)
  return ref.secure || isSecure(ref.el) ? ["secure": true] : [:]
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
  let children = checkedAXElements(ax(w.el, kAXChildrenAttribute)) ?? []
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

@MainActor private func focusWindow(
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
@MainActor func dispatchSurfaceAction(
  _ kind: String, _ p: Object, _ item: SurfaceItem, _ dispatch: ActionDispatch,
  toItem: SurfaceItem? = nil, requestDeadline: DispatchTime? = nil
) async throws -> Object {
  let ref = item.stored
  let el = ref.el
  switch kind {
  case "click", "hover", "mouse_down", "mouse_up", "drag", "scroll":
    return try await pointer(kind, p, dispatch, window: nil, fromRef: ref, toRef: toItem?.stored)
  case "key", "type", "paste":
    return try await keyboard(kind, p, dispatch, window: nil, ref: ref)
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
  case "read_value", "read_text", "find_text":
    return try await performElementRead(kind, p, ref: ref, deadline: requestDeadline)
  case "set_checked":
    return try await performSetChecked(p, pid: item.owner.pid, ref: ref, write: dispatch.changeChecked)
  case "set_selected_text":
    return try await setSelectedText(p.string("text"), pid: item.owner.pid, ref: ref, dispatch: dispatch)
  case "select_text", "replace_text":
    return try await performTextEdit(
      kind, p, pid: item.owner.pid, ref: ref, dispatch: dispatch, requestDeadline: requestDeadline)
  case "set_value":
    return try await performSetValue(p, pid: item.owner.pid, ref: ref, dispatch: dispatch)
  default:
    throw RPCError(.unsupportedAction, "Unsupported surface action \(kind).")
  }
}
private func inputModifiers(_ p: Object) throws -> NSEvent.ModifierFlags {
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
  "keypad9": kVK_ANSI_Keypad9, "keypadenter": kVK_ANSI_KeypadEnter, "keypadclear": kVK_ANSI_KeypadClear,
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
  guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else { return [:] }
  let data: Data? = withExtendedLifetime(source) {
    guard let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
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
        ([], 0), (.shift, shiftKey), (.option, optionKey), ([.shift, .option], shiftKey | optionKey),
      ] {
        for code: CGKeyCode in 0..<128 where !keypadCodes.contains(Int(code))
          && !modifierKeys.contains(where: { $0.code == code }) {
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

private func postInput(_ event: CGEvent, to pid: pid_t?) {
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
      self = try .paste(p.string("text"), format: format, preserve: p.flag("preserveClipboard", true))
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
  keyCode: CGKeyCode?, flags: NSEvent.ModifierFlags, text: Character? = nil, source: CGEventSource? = nil
) throws -> KeyboardChord {
  guard let source = source ?? CGEventSource(stateID: .privateState) else {
    throw RPCError(.actionFailed, "Cannot construct keyboard event source.")
  }
  var press = [CGEvent](), release = [CGEvent]()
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

private func stampTarget(_ event: CGEvent, pid: pid_t, windowId: CGWindowID?) {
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
      guard let cg = NSEvent.otherEvent(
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
    } catch let error as RPCError where error.code == .unsupportedAction || error.code == .actionFailed {}
  }
  _ = try await pointer(
    "click", ["delivery": session ? "session" : "background"], dispatch,
    window: window, fromRef: ref, toRef: nil)
  for attempt in 0..<10 {
    if referenceFocused(ref, window: window) { return }
    if attempt < 9 { try await delay(ms: 25) }
  }
  throw RPCError(.verificationFailed, "Could not verify element focus after click; no keyboard input posted.")
}

@MainActor private func insertWithoutFocus(
  _ text: String, ref: StoredElement, window: NativeWindow?, dispatch: ActionDispatch
) async throws -> String? {
  let pid = window?.pid ?? ref.pid
  if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
    window.map({ hasKeyFocus($0, in: appAX(pid)) }) ?? true,
    referenceFocused(ref, window: window)
  { return nil }
  do {
    return try await writeCurrentSelection(
      text, automatic: true, pid: pid, ref: ref, dispatch: dispatch)
  } catch let error as RPCError where !dispatch.sent && error.code == .unsupportedAction {
    // Fall back to keyboard delivery only if no selection write was attempted.
    return nil
  }
}

// Read only the architecture table and each slice's header and load commands. A universal
// binary's native slice can be many megabytes beyond the beginning of the file.
private func machOLinksSDL3(size: Int, read: (Int, Int) throws -> Data) rethrows -> Bool {
  func thin(offset: Int, length: Int) throws -> Bool {
    let headerSize = MemoryLayout<mach_header_64>.size
    guard offset >= 0, length >= headerSize, offset <= size - length else { return false }
    let header = try read(offset, headerSize)
    guard header.count == headerSize, header.word(at: 0) == MH_MAGIC_64 else { return false }
    let count = Int(header.word(at: 16)), bytes = Int(header.word(at: 20))
    guard bytes <= length - headerSize, bytes <= 1 << 20, count <= bytes / 8 else { return false }
    let commands = try read(offset + headerSize, bytes)
    guard commands.count == bytes else { return false }
    var start = 0, found = false
    for _ in 0..<count {
      guard start <= bytes - 8 else { return false }
      let command = commands.word(at: start), length = Int(commands.word(at: start + 4))
      guard length >= 8, length.isMultiple(of: 8), length <= bytes - start else { return false }
      let end = start + length
      switch command {
      case UInt32(LC_LOAD_DYLIB), LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB, UInt32(LC_LAZY_LOAD_DYLIB):
        let minimum = MemoryLayout<dylib_command>.size
        guard length >= minimum else { return false }
        let name = Int(commands.word(at: start + 8))
        guard name >= minimum, name < length else { return false }
        let path = commands[(commands.startIndex + start + name)..<(commands.startIndex + end)]
        guard let nul = path.firstIndex(of: 0) else { return false }
        let dylib = String(decoding: path[..<nul], as: UTF8.self)
        if dylib.contains("libSDL3") || dylib.contains("/SDL3.framework/") { found = true }
      default: break
      }
      start = end
    }
    return found && start == bytes
  }

  guard size >= 8 else { return false }
  let header = try read(0, 8)
  guard header.count == 8 else { return false }
  let magic = header.word(at: 0)
  if magic == MH_MAGIC_64 { return try thin(offset: 0, length: size) }
  let wide = magic == FAT_MAGIC_64 || magic == FAT_CIGAM_64
  guard wide || magic == FAT_MAGIC || magic == FAT_CIGAM else { return false }
  let swapped = magic == FAT_CIGAM || magic == FAT_CIGAM_64
  let count = Int(header.word(at: 4, swapped: swapped))
  let stride = wide ? MemoryLayout<fat_arch_64>.size : MemoryLayout<fat_arch>.size
  guard count > 0, count <= 64, count * stride <= size - 8 else { return false }
  let table = try read(8, count * stride)
  guard table.count == count * stride else { return false }
  for index in 0..<count {
    let start = index * stride + 8
    func field(_ position: Int) -> Int? {
      if !wide { return Int(table.word(at: position, swapped: swapped)) }
      let value = table.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: position, as: UInt64.self) }
      return Int(exactly: swapped ? value.byteSwapped : value)
    }
    guard let offset = field(start), let length = field(start + (wide ? 8 : 4)),
      offset >= 8 + table.count
    else { continue }
    if try thin(offset: offset, length: length) { return true }
  }
  return false
}

private extension Data {
  // Callers validate the complete enclosing record before reading its fields.
  func word(at offset: Int, swapped: Bool = false) -> UInt32 {
    guard offset >= 0, offset <= count - MemoryLayout<UInt32>.size else { return 0 }
    let value = withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self) }
    return swapped ? value.byteSwapped : value
  }
}

func machOLinksSDL3(_ data: Data) -> Bool {
  machOLinksSDL3(size: data.count) { offset, length in
    data.dropFirst(offset).prefix(length)
  }
}

@MainActor private var sdl3Cache = [String: (mtime: Date, size: Int, linked: Bool)]()

private let freeRDPBundle = "com.freerdp.client.sdl3"

@MainActor func isFreeRDPSDL3Process(pid: pid_t) -> Bool {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
  if app.bundleIdentifier == freeRDPBundle { return true }
  guard let rawUrl = app.executableURL else { return false }
  let names = [rawUrl.lastPathComponent, rawUrl.resolvingSymlinksInPath().lastPathComponent]
  guard names.contains(where: { $0 == "sdl-freerdp" || $0 == "sdl-freerdp3" }) else { return false }
  return machOLinksSDL3(at: rawUrl)
}

@MainActor func isSDL3Process(pid: pid_t) -> Bool {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
  if app.bundleIdentifier == freeRDPBundle { return true }
  guard let rawUrl = app.executableURL else { return false }
  return machOLinksSDL3(at: rawUrl)
}

@MainActor func machOLinksSDL3(at rawUrl: URL) -> Bool {
  let url = rawUrl.resolvingSymlinksInPath()
  guard let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
    let mtime = values.contentModificationDate, let size = values.fileSize
  else { return false }
  if let cached = sdl3Cache[url.path], cached.mtime == mtime, cached.size == size { return cached.linked }
  do {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let linked = try machOLinksSDL3(size: size) { offset, length in
      try file.seek(toOffset: UInt64(offset))
      return try file.read(upToCount: length) ?? Data()
    }
    sdl3Cache[url.path] = (mtime, size, linked)
    return linked
  } catch {
    return false
  }
}

@MainActor func keyboard(
  _ kind: String, _ p: Object, _ dispatch: ActionDispatch, window: NativeWindow?, ref: StoredElement?,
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
      throw RPCError(.focusRequired,
        "Unfocused SDL3 windows drop background keyboard input; pass allowFocus: true for session delivery, or launch sdl-freerdp with /kbd:pipe:<fifo> for text-only background input.")
    }
    guard delivery != .background else {
      throw RPCError(.unsupportedAction, "Unfocused SDL3 windows drop background keyboard input and require session delivery.")
    }
    required = true
  }
  let session = try delivery.session(required: required, allowFocus: allow)
  let mayFocus = allow && delivery != .background
  let target = KeyboardTarget(pid: session ? nil : window?.pid, windowId: session ? nil : window?.id, post: post) {
    if let window, session, !systemKey { try verifyKeyFocus(window, remotePid: remote) }
  }
  if let window, !systemKey {
    if session {
      do { try target.checkFocus() }
      catch {
        guard mayFocus else { throw error }
        try await focusWindow(window, dispatch)
      }
    } else {
      try await checkRecipient(window, dispatch, allowFocus: mayFocus,
        refusal: "Keyboard input goes to another key window. Use auto delivery with allowFocus: true.")
    }
  }
  // A menu or Dock keyboard command acts on the open surface, not a clicked menu item.
  if let ref, window != nil || kind != "key" || isSettable(ref.el, kAXFocusedAttribute) {
    try await focusReference(ref, window: window, session: session, allow: mayFocus, dispatch: dispatch)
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

func pasteboardBackup(_ pb: NSPasteboard) throws -> [NSPasteboardItem] {
  guard let existingItems = pb.pasteboardItems else {
    throw RPCError(.actionFailed, "Cannot retrieve existing clipboard items for restoration.")
  }
  return try existingItems.compactMap { item in
    let copy = NSPasteboardItem()
    for type in item.types {
      // Promised representations may have no materialized data (Finder, Photos).
      guard let data = item.data(forType: type) else { continue }
      guard copy.setData(data, forType: type) else {
        throw RPCError(.actionFailed, "Cannot preserve pasteboard type \(type.rawValue).")
      }
    }
    return copy.types.isEmpty ? nil : copy
  }
}

@MainActor private func paste(
  _ text: String, _ format: String, _ preserve: Bool, _ target: KeyboardTarget, _ dispatch: ActionDispatch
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
private typealias SetLocal = @convention(c) (CGEvent, CGPoint) -> Void
private let setWindowLocation = dlsym(
  UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation"
).map { unsafeBitCast($0, to: SetLocal.self) }
private struct PointerTarget {
  let pid: pid_t, id: CGWindowID, frame: CGRect, setLocal: SetLocal

  init?(_ window: NativeWindow) {
    guard !window.minimized,
      !(window.app.running?.isHidden ?? false),
      window.cg?.onScreen != false,
      let id = window.id, let frame = window.frame, !frame.isEmpty, let setLocal = setWindowLocation
    else { return nil }
    self.pid = window.pid
    self.id = id
    self.frame = frame
    self.setLocal = setLocal
  }

  func route(_ event: CGEvent, at point: CGPoint) {
    setLocal(event, CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
    stampTarget(event, pid: pid, windowId: id)
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
    event.setIntegerValueField(
      .mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(id))
  }
}

private func pointerPoint(
  _ p: Object, prefix: String, ref: StoredElement?, window: NativeWindow?,
  frameOf: (AXUIElement) -> CGRect?
) throws -> CGPoint? {
  let point: CGPoint
  if let ref {
    guard let rect = frameOf(ref.el), !rect.isEmpty else { return nil }
    point = CGPoint(x: rect.midX, y: rect.midY)
  } else {
    var origin = CGPoint.zero
    if let window {
      guard let frame = window.frame else {
        throw RPCError(.targetChanged, "Target window has no bounds.")
      }
      origin = frame.origin
    } else if p["displayId"] != nil {
      let id: CGDirectDisplayID = try p.integer("displayId")
      guard CGDisplayIsActive(id) != 0 else {
        throw RPCError(.targetNotFound, "Display is not active.")
      }
      origin = CGDisplayBounds(id).origin
    }
    point = try CGPoint(
      x: origin.x + p.number(prefix.isEmpty ? "x" : prefix + "X"),
      y: origin.y + p.number(prefix.isEmpty ? "y" : prefix + "Y"))
  }
  return point
}

@MainActor func sessionPointVisible(
  _ point: CGPoint, in window: NativeWindow, windows: [CGEntry],
  hitWindow: (@MainActor (CGPoint) -> CGEntry?)? = nil
) -> Bool {
  // AppKit skips mouse-transparent overlays that CGWindowList still reports as full-screen.
  guard let front = hitWindow?(point) ?? windows.first(where: { $0.onScreen && $0.frame.contains(point) }) else {
    return false
  }
  if front.id == window.id { return front.pid == window.pid }
  // A sheet or remote view can have its own WindowServer ID. Only accept it if
  // the actual hit belongs to the pinned AX subtree, never by process alone.
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(
    AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
    let hit, axWindowId(for: hit) == front.id
  else { return false }
  return isDescendant(hit, of: window.el)
}

@MainActor private func dragWindow(at point: CGPoint) -> CGEntry? {
  // AppKit hit testing skips mouse-transparent windows such as the drag image.
  let screen = CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
  let number = NSWindow.windowNumber(at: screen, belowWindowWithWindowNumber: 0)
  guard number > 0, let id = CGWindowID(exactly: number) else { return nil }
  return CGEntry.pinned(id)
}

@MainActor func pointer(
  _ action: String, _ p: Object, _ dispatch: ActionDispatch,
  dragHit: @escaping @MainActor (CGPoint) -> CGEntry? = dragWindow(at:), window: NativeWindow?,
  fromRef: StoredElement?, toRef: StoredElement?, toWindow: NativeWindow? = nil, menuBar: Bool = false,
  visual: VisualPointer? = nil, liveDrag: ResolvedDrag? = nil,
  frameOf: (AXUIElement) -> CGRect? = axFrame,
  resolveDrop: @MainActor (pid_t, CGWindowID) async throws -> NativeWindow = { pid, id in
    try await AXWorker.run { try Discovery().resolveWindow(["pid": pid, "windowId": id]) }
  },
  raiseWindow: @MainActor (NativeWindow, ActionDispatch) async throws -> Void = {
    try await focusWindow($0, $1, raise: true)
  },
  pressButton: (AXUIElement, ActionDispatch) throws -> Bool = { el, dispatch in
    guard actionNames(el).contains(kAXPressAction) else { return false }
    try dispatch.performAX(el, kAXPressAction)
    return true
  },
  isSDL3: @MainActor (pid_t) -> Bool = isSDL3Process,
  isFreeRDPSDL3: @MainActor (pid_t) -> Bool = isFreeRDPSDL3Process,
  post: (CGEvent, pid_t?) -> Void = postInput
) async throws -> Object {
  let dragging = action == "drag"
  let from = try pointerPoint(
    p, prefix: dragging ? "from" : "", ref: fromRef, window: window, frameOf: frameOf)
  let sourceOutside = from.map { window?.frame?.contains($0) == false } ?? false
  let allowOutside = liveDrag.map { !$0.explicitDestination && $0.to.selector == nil } ?? (toWindow == nil)
  let to = try dragging
    ? pointerPoint(p, prefix: "to", ref: toRef, window: toWindow ?? window, frameOf: frameOf)
    : from
  let delivery = try InputDelivery(p)
  func remote() -> Bool {
    guard let window else { return false }
    if remoteHostPID(for: window, element: fromRef?.el, checkFocusedElement: false) != nil {
      return true
    }
    guard let toRef else { return false }
    return remoteHostPID(for: toWindow ?? window, element: toRef.el, checkFocusedElement: false) != nil
  }
  let allow = try p.flag("allowFocus", true)
  let flags = try inputModifiers(p)
  let button: CGMouseButton
  let down, up, dragged: CGEventType
  switch p["button"] as? String ?? "left" {
  case "left":
    (button, down, up, dragged) = (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
  case "right":
    (button, down, up, dragged) = (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
  case "middle":
    (button, down, up, dragged) = (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
  default: throw RPCError(.invalidArgument, "Unknown mouse button.")
  }
  let duration = try p.int("durationMs", dragging ? 150 : 0)
  let count = try p.int("clickCount", 1)
  // A targeted mouse-down can make another window key. Choose once, before posting any input.
  if action == "click", delivery == .auto, button == .left, flags.isEmpty, count == 1, duration == 0,
    p["x"] == nil, p["y"] == nil, let window, !menuBar, let ref = fromRef, ref.role == kAXButtonRole,
    // Resolution rejected disabled buttons and permits false → true. Only unknown remains to exclude.
    ref.enabled != nil,
    from == nil || sourceOutside || NSWorkspace.shared.frontmostApplication?.processIdentifier != window.pid
      || !hasKeyFocus(window, in: appAX(window.pid)),
    try pressButton(ref.el, dispatch)
  {
    return ["verified": false, "delivery": "background", "method": kAXPressAction]
  }
  guard let from, let to else {
    throw RPCError(.targetChanged,
      "Referenced element has no bounds. Use scroll_to_visible, press, or page_click.")
  }
  guard from.x.isFinite, from.y.isFinite, to.x.isFinite, to.y.isFinite,
    (to.x - from.x).isFinite, (to.y - from.y).isFinite else {
    throw RPCError(.invalidArgument, "Invalid pointer coordinates.")
  }
  if sourceOutside || (!allowOutside && (toWindow ?? window)?.frame?.contains(to) == false) {
    throw RPCError(.invalidArgument, "Pointer point is outside target window.")
  }
  let needsSession = action != "scroll" && window.map { isFreeRDPSDL3($0.pid) } == true
  if needsSession {
    guard allow else {
      throw RPCError(.focusRequired,
        "FreeRDP SDL3 windows ignore or self-activate on background pointer input and read the live pointer on macOS 26+; pass allowFocus: true for session delivery.")
    }
    guard delivery != .background else {
      throw RPCError(.unsupportedAction, "FreeRDP SDL3 windows require session delivery for pointer input.")
    }
  }
  let local = window.flatMap(PointerTarget.init)
  // The source tracks the entire drag, even when its screen coordinates leave the window.
  let session = try delivery.session(
    required: needsSession || local == nil || (delivery != .session && remote()), allowFocus: allow)
  let target = session ? nil : local
  let skipMotionPrimer = target.map { isSDL3($0.pid) } ?? false
  let result: Object = ["verified": false, "delivery": session ? "session" : "background"]
  if let window, !allow,
    dragging || (button == .left && (action == "click" || action == "mouse_down")),
    NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid,
    !hasKeyFocus(window, in: appAX(window.pid))
  {
    throw RPCError(.focusRequired, "Mouse input may change key focus. Use press or allowFocus: true.")
  }

  let destination = allowOutside
    ? (toWindow ?? window).flatMap { $0.frame?.contains(to) == true ? $0 : nil }
    : toWindow
  let backgroundCrossing = !session && dragging && destination?.id != window?.id
  func validateTargets() async throws {
    if let visual {
      try dispatch.checkBeforeInput()
      try await AXWorker.run { try visual.validate() }
    }
    if let liveDrag {
      try dispatch.checkBeforeInput()
      try await AXWorker.run { try liveDrag.validate(from: from, to: to) }
    }
  }
  func ensureBackgroundDrop() async throws {
    guard backgroundCrossing, let destination else { return }
    var hit = dragHit(to)
    if !dispatch.sent, delivery == .auto, allow, let id = destination.id, hit?.id != id {
      // Only an obstruction can be fixed by raising. Never follow a moved or replaced window.
      func checkPin() async throws {
        let live = try await resolveDrop(destination.pid, id)
        guard sameOCRWindow(live, destination) else {
          throw RPCError(.targetChanged, "Drag destination changed before input.")
        }
      }
      try await checkPin()
      try await raiseWindow(destination, dispatch)
      try await validateTargets()
      try await checkPin()
      hit = dragHit(to)
    }
    guard let hit, hit.onScreen, hit.id == destination.id, hit.pid == destination.pid,
      hit.frame == (destination.cg?.frame ?? destination.frame),
      (try? processBirthToken(pid: hit.pid)) == destination.birth
    else { throw RPCError(.targetChanged, "Drag destination changed or is obscured.") }
  }
  func preparePointer() async throws {
    // Raising a window can move a control, replace a sheet or navigate.
    try await validateTargets()
    try await ensureBackgroundDrop()
    guard session, window != nil || destination != nil else { return }
    var windows = CGEntry.inventory(onlyOnScreen: true)
    func ensureVisible(_ point: CGPoint, _ w: NativeWindow, requireKey: Bool = false) async throws {
      if sessionPointVisible(point, in: w, windows: windows, hitWindow: dragHit),
        !requireKey || (NSWorkspace.shared.frontmostApplication?.processIdentifier == w.pid
          && hasKeyFocus(w, in: appAX(w.pid)))
      { return }
      guard allow else { throw RPCError(.focusRequired, "Target window is obscured.") }
      try await raiseWindow(w, dispatch)
      try await validateTargets()
      windows = CGEntry.inventory(onlyOnScreen: true)
      guard sessionPointVisible(point, in: w, windows: windows, hitWindow: dragHit), frameOf(w.el) == w.frame else {
        throw RPCError(.targetChanged, "Target window moved or is still obscured at the pointer point.")
      }
    }
    // Raising either end of a cross-window drag can cover the other.
    if dragging, let destination { try await ensureVisible(to, destination) }
    if let window { try await ensureVisible(from, window, requireKey: needsSession) }
    if dragging, let destination, !sessionPointVisible(to, in: destination, windows: windows, hitWindow: dragHit) {
      throw RPCError(.targetChanged, "Drag destination is obscured.")
    }
  }

  func send(_ event: CGEvent, at point: CGPoint) {
    event.location = point
    event.flags = CGEventFlags(rawValue: UInt64(flags.rawValue))
    target?.route(event, at: point)
    dispatch.sent = true
    if target != nil { dispatch.postedBackgroundInput = true }
    post(event, target?.pid)
  }
  func mouse(_ type: CGEventType, _ point: CGPoint, _ count: Int) throws -> CGEvent {
    guard let event = CGEvent(
      mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    else { throw RPCError(.actionFailed, "Cannot construct mouse event.") }
    event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
    event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
    return event
  }
  if action == "hover" {
    try await preparePointer()
    try dispatch.checkBeforeInput()
    send(try mouse(.mouseMoved, from, 0), at: from)
    return result
  }
  if action == "scroll" {
    let direction = try p.string("direction")
    let amount = try p["amount"] == nil ? 120.0 : p.number("amount")
    guard ["up", "down", "left", "right"].contains(direction),
      let delta = Int32(exactly: amount.rounded()), delta > 0
    else { throw RPCError(.invalidArgument, "Invalid scroll direction or amount.") }
    let vertical: Int32 = direction == "up" ? delta : (direction == "down" ? -delta : 0)
    let horizontal: Int32 = direction == "left" ? delta : (direction == "right" ? -delta : 0)
    guard let event = CGEvent(
      scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: vertical,
      wheel2: horizontal, wheel3: 0)
    else { throw RPCError(.actionFailed, "Cannot construct scroll event.") }
    try await preparePointer()
    try dispatch.checkBeforeInput()
    // A motion primer can cause SDL3 clients to activate themselves before the wheel event.
    if !skipMotionPrimer {
      send(try mouse(.mouseMoved, from, 0), at: from)
      try dispatch.checkBeforeInput()
    }
    send(event, at: from)
    return result
  }
  let steps = try p.int("steps", max(2, duration / 16))
  guard duration >= 0, count > 0, steps > 0 else {
    throw RPCError(.invalidArgument, "Invalid click count, steps or duration.")
  }
  // FreeRDP reads the last processed motion position at button edges. Give SDL
  // one frame to consume the move before pressing or releasing at a new point.
  let motionSettleMs = 16
  func primeDown() async throws {
    try dispatch.checkBeforeInput()
    send(try mouse(.mouseMoved, from, 0), at: from)
    try await delay(ms: motionSettleMs)
    if let window,
      !sessionPointVisible(
        from, in: window, windows: CGEntry.inventory(onlyOnScreen: true), hitWindow: dragHit)
        || frameOf(window.el) != window.frame
    {
      throw RPCError(.targetChanged, "Target window moved or became obscured at the pointer point.")
    }
  }
  if action == "mouse_down" || action == "mouse_up" {
    try await preparePointer()
    if needsSession && action == "mouse_up" {
      let end = try mouse(up, to, count)
      try dispatch.checkBeforeInput()
      defer {
        end.timestamp = DispatchTime.now().uptimeNanoseconds
        send(end, at: to)
      }
      send(try mouse(dragged, to, 0), at: to)
      try await delay(ms: motionSettleMs)
      return result
    }
    if needsSession { try await primeDown() }
    if action == "mouse_down" || visual != nil { try dispatch.checkBeforeInput() }
    send(try mouse(action == "mouse_down" ? down : up, from, count), at: from)
    return result
  }
  for n in 1...count {
    try await preparePointer()
    if needsSession { try await primeDown() }
    // Some canvas views hit-test the last motion event rather than the down event's coordinates.
    let move = try action == "click" && target != nil && down == .leftMouseDown && !skipMotionPrimer
      ? mouse(.mouseMoved, from, 0) : nil
    let start = try mouse(down, from, n)
    let end = try mouse(up, to, n)
    var release = from
    try dispatch.checkBeforeInput()
    // Session delivery can already have raised a window, but the drag hasn't begun.
    if let liveDrag, ContinuousClock.now >= liveDrag.deadline {
      throw RPCError(.targetNotFound, "Live drag expired before input.")
    }
    if let move { send(move, at: from) }
    send(start, at: from)
    defer {
      end.timestamp = DispatchTime.now().uptimeNanoseconds
      send(end, at: release)
    }
    if dragging {
      var last = from
      let began = ContinuousClock.now
      for i in 1...steps {
        let t = Double(i) / Double(steps)
        if duration > 0 {
          try await Task.sleep(until: began + .milliseconds(Double(duration) * t), clock: .continuous)
        }
        if i == steps { try await ensureBackgroundDrop() }
        if session, i == steps, let destination,
          !sessionPointVisible(
            to, in: destination, windows: CGEntry.inventory(onlyOnScreen: true), hitWindow: dragHit)
        {
          throw RPCError(.targetChanged, "Drag destination became obscured.")
        }
        let point = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        let event = try mouse(dragged, point, n)
        event.setDoubleValueField(.mouseEventDeltaX, value: point.x - last.x)
        event.setDoubleValueField(.mouseEventDeltaY, value: point.y - last.y)
        try Task.checkCancellation()
        send(event, at: point)
        last = point
        // Never release a cancelled background drag over an unchecked intermediate window.
        if !backgroundCrossing || i == steps { release = point }
      }
      if needsSession {
        release = to
        try await delay(ms: motionSettleMs)
      }
    } else if duration > 0 {
      try await delay(ms: duration)
    }
  }
  return result
}

func installedApplicationURL(_ selector: String) -> URL? {
  let ws = NSWorkspace.shared
  return ws.urlForApplication(withBundleIdentifier: selector)
    ?? MacuseApplicationPath(ws, selector).map { URL(fileURLWithPath: $0) }
}

private func isApplicationPath(_ selector: String) -> Bool {
  selector.contains("/") || selector.hasPrefix("~")
}

func launchBundleURL(
  _ urls: [URL?], newInstance: Bool, candidates: @autoclosure () -> [Object] = []
) throws -> URL? {
  guard urls.count > 1 else { return urls.first ?? nil }
  // A new instance targets an installation, not any of its running processes.
  if newInstance, let first = urls[0], urls.dropFirst().allSatisfy({ $0 == first }) {
    return first
  }
  throw RPCError(.ambiguousTarget, "Multiple applications match. Specify the application path.", candidates())
}

func applicationURL(_ selector: String, cwd: String? = nil, newInstance: Bool = false) throws -> URL {
  var url: URL?
  if isApplicationPath(selector) {
    url = try localPath(selector, cwd: cwd)
  } else {
    let discovery = Discovery()
    let matches = try discovery.listApps(["app": selector])
    url = matches.isEmpty ? installedApplicationURL(selector)
      : try launchBundleURL(matches.map(\.bundleURL), newInstance: newInstance,
        candidates: matches.map(discovery.appCandidate))
  }
  guard let url, url.pathExtension == "app", Bundle(url: url)?.executableURL != nil else {
    throw RPCError(.targetNotFound, "Cannot resolve application bundle.")
  }
  return url
}

func launchConfiguration(_ p: Object) throws -> NSWorkspace.OpenConfiguration {
  let config = NSWorkspace.OpenConfiguration()
  config.activates = try p.flag("activate")
  if !config.activates { config.promptsUserIfNeeded = false }
  if try isApplicationPath(p.string("app")) { config.allowsRunningApplicationSubstitution = false }
  config.createsNewApplicationInstance = try p.flag("newInstance")
  config.arguments = try p.strings("args")
  return config
}

@MainActor private func launch(_ p: Object, _ dispatch: ActionDispatch) async throws -> Object {
  let config = try launchConfiguration(p)
  let url = try applicationURL(p.string("app"), cwd: p["cwd"] as? String,
    newInstance: config.createsNewApplicationInstance)
  dispatch.sent = true
  let running = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
  return [
    "pid": running.processIdentifier, "app": nullable(running.localizedName),
    "bundleId": nullable(running.bundleIdentifier), "bundlePath": (running.bundleURL ?? url).path,
  ]
}

/// A launch can create a second process with the same app name. Resolve subsequent
/// selectors against this batch's launches before consulting the system inventory.
struct BatchLaunch {
  let pid: pid_t
  private let birth: String?
  private let selectors: [String]

  init(pid: pid_t, selector: String, result: Object) {
    self.pid = pid
    birth = try? processBirthToken(pid: pid)
    selectors = [selector] + ["app", "bundleId", "bundlePath"].compactMap { result[$0] as? String }
  }

  func validate() throws {
    guard let birth, (try? processBirthToken(pid: pid)) == birth else {
      throw RPCError(.targetChanged, "Launched process identity changed.")
    }
  }

  @discardableResult static func bind(
    _ target: inout Object, from launches: [BatchLaunch], defaultToLast: Bool = false
  ) throws -> BatchLaunch? {
    guard !launches.isEmpty, target["pid"] == nil, target["windowId"] == nil else { return nil }
    let match: BatchLaunch?
    if let selector = target["app"] as? String {
      match = launches.last { launch in
        launch.selectors.contains { $0.caseInsensitiveCompare(selector) == .orderedSame }
      }
    } else {
      match = defaultToLast ? launches.last : nil
    }
    guard let match else { return nil }
    try match.validate()
    target["pid"] = match.pid
    // The original launch selector may be relative or a Launch Services alias.
    target.removeValue(forKey: "app")
    return match
  }
}

private let scriptQueue = DispatchQueue(label: "macuse.osa")

@MainActor private func runScript(
  language: String, source: String, deadline: DispatchTime, dispatch: ActionDispatch
) async throws -> Object {
  // OSAScript execution is synchronous and cannot be interrupted reliably. Never start
  // expired work from the serial queue; a timeout after execution starts is ambiguous.
  let operation = BrowserOperation(deadline)
  let (result, sent): (Result<Object, Error>, Bool) = await withTaskCancellationHandler {
    await withCheckedContinuation { continuation in
      operation.onCancel { continuation.resume(returning: (.failure(CancellationError()), false)) }
      scriptQueue.async {
        let result: Result<Object, Error> = Result {
          guard let language = OSALanguage(forName: language) else {
            throw RPCError(.unsupportedAction, "The requested scripting language is unavailable.")
          }
          let script = OSAScript(source: source, language: language)
          var error: NSDictionary?
          do { try operation.check(mutating: true) }
          catch { throw RPCError(.actionFailed, "Script expired before execution.") }
          guard let descriptor = script.executeAndReturnError(&error) else {
            let number = error?[OSAScriptErrorNumber] as? Int
            throw RPCError(
              number == errAEEventNotPermitted ? .permissionDenied : .actionFailed,
              error?[OSAScriptErrorMessage] as? String ?? "Script execution failed.",
              ["number": nullable(number), "dispatched": true])
          }
          return [
            "output": descriptor.stringValue ?? descriptor.description,
            "descriptorType": descriptor.descriptorType,
          ]
        }
        if let sent = operation.finish() { continuation.resume(returning: (result, sent)) }
      }
      DispatchQueue.global().asyncAfter(deadline: deadline) {
        if let sent = operation.finish() {
          let error = RPCError(
            sent ? .unknownOutcome : .actionFailed,
            sent ? "Script timed out and may still be running." : "Script expired before execution.")
          continuation.resume(returning: (.failure(error), sent))
        }
      }
    }
  } onCancel: { operation.cancel() }
  dispatch.sent = sent
  return try result.get()
}

enum GlobalAction: String {
  case sleep
  case launchApp = "launch_app"
  case clipboardWrite = "clipboard_write"
  case openURL = "open_url"
  case openFile = "open_file"
  case runShortcut = "run_shortcut"
  case runAppleScript = "run_applescript"
  case runJXA = "run_jxa"
  case appActivate = "app_activate"
  case appHide = "app_hide"
  case appUnhide = "app_unhide"
  case appQuit = "app_quit"

  private static func hasWindowTarget(_ target: Object) -> Bool {
    ["windowId", "pid", "app", "snapshotId"].contains { target[$0] != nil }
  }

  static let rawInput: Set<String> = [
    "click", "hover", "mouse_down", "mouse_up", "drag", "scroll", "key", "type", "paste",
  ]

  static func needsWindow(_ kind: String, _ action: Object, target: Object) -> Bool {
    if match(kind, action) != nil { return false }
    switch kind {
    case "wait": return !ClipboardWait.matches(action["condition"])
    case _ where rawInput.contains(kind):
      return action["ref"] is Object || (kind == "drag" && LiveDrag.usesLiveRef(action))
        || hasWindowTarget(target)
    default: return true
    }
  }

  static func match(_ kind: String, _ action: Object) -> Self? {
    if kind == Self.openURL.rawValue, action["windowId"] != nil { return nil }
    return Self(rawValue: kind)
  }

  static func launchesBeforeWindowAction(_ actions: [(String, Object)]) -> Bool {
    for (kind, action) in actions {
      if kind == Self.launchApp.rawValue { return true }
      if kind == "wait", ClipboardWait.matches(action["condition"]) { continue }
      if Self.match(kind, action) == nil { return false }
    }
    return false
  }

  private static func preflightRows(
    _ kind: String, _ action: Object, snapshot: WindowSnapshot?
  ) throws {
    func checkSnapshotRef(_ raw: Any) throws {
      guard let ref = raw as? String, !ref.isEmpty else {
        throw RPCError(.invalidArgument, "Expected a nonempty element ref.")
      }
      guard let snapshot else { throw RPCError(.staleSnapshot, "Element refs require snapshotId.") }
      _ = try snapshot.element(ref)
    }
    if let ref = action["ref"], !(ref is Object) { try checkSnapshotRef(ref) }
    if kind == "read_rows" {
      _ = try RowRange(action)
      return
    }
    guard let refs = action["rowRefs"] as? [Any] else {
      throw RPCError(.invalidArgument, "Expected an array of rowRefs.")
    }
    for ref in refs {
      if let selector = ref as? Object {
        _ = try RowSelector(selector)
      } else {
        try checkSnapshotRef(ref)
      }
    }
  }

  @MainActor static func preflightTarget(
    for actions: [(String, Object)], baseTarget: Object, store: SnapshotStore,
    priorWindow: WindowSnapshot? = nil
  ) throws -> (target: Object, waits: [WaitPlan?], drags: [Int: LiveDrag]) {
    var result = baseTarget
    var expected = priorWindow
    var drags = [Int: LiveDrag]()
    // Advance only the validation target. Dispatch acquires each pin at its own step.
    let waits = try actions.enumerated().map { index, step -> WaitPlan? in
      let (kind, action) = step
      switch kind {
      case "read_text", "find_text": _ = try TextRead(kind, action)
      case "select_text", "replace_text": _ = try LiteralTextEdit(kind, action)
      case "set_checked": _ = try requestedCheckedState(action)
      case "window_tile": _ = try WindowTile(action)
      default: break
      }
      if kind == "wait" {
        let wait = try WaitPlan(action, store: store, batchTarget: result, priorWindow: expected)
        expected = wait.snapshots.pinnedSnapshot ?? expected
        wait.advanceTarget(&result)
        return wait
      }
      let rowAction = kind == "read_rows" || kind == "select_rows"
      let implicitTable = rowAction && action["ref"] == nil
      let liveDrag = kind == "drag" && LiveDrag.usesLiveRef(action)
      if (implicitTable || action["ref"] is Object || liveDrag) && !hasWindowTarget(result) {
        throw RPCError(.invalidArgument, "Live refs require a windowId, pid, app or window snapshot.")
      }
      if liveDrag {
        if let scope = result["scope"] as? String, scope == "menubar" || SurfaceScope(rawValue: scope) != nil {
          throw RPCError(.invalidArgument, "Live drag refs require a window.")
        }
        drags[index] = try LiveDrag(action, prior: priorWindow, store: store)
      }
      if rowAction { try preflightRows(kind, action, snapshot: priorWindow) }
      guard kind == Self.openURL.rawValue, action["windowId"] != nil else { return nil }
      let id: CGWindowID = try action.integer("windowId")
      if result["windowId"] != nil, try result.integer("windowId", as: CGWindowID.self) != id {
        throw RPCError(.invalidArgument, "open_url.windowId must match the action batch's windowId.")
      }
      result["windowId"] = id
      return nil
    }
    return (result, waits, drags)
  }

  @MainActor func dispatch(
    _ p: Object, _ evidence: ActionDispatch, requestDeadline: DispatchTime? = nil
  ) async throws -> Object {
    switch self {
    case .launchApp: return try await launch(p, evidence)
    case .sleep:
      try await delay(ms: p.milliseconds("ms"))
      return [:]
    case .appActivate, .appHide, .appUnhide, .appQuit:
      let app = try Discovery().resolveApp(p)
      guard let running = app.running else {
        throw RPCError(.targetNotFound, "Application is no longer running.")
      }
      let force = try p.flag("force")
      evidence.sent = true
      let accepted: Bool
      switch self {
      case .appActivate: accepted = running.activate(options: [])
      case .appHide: accepted = running.isHidden || running.hide()
      case .appUnhide: accepted = !running.isHidden || running.unhide()
      default: accepted = force ? running.forceTerminate() : running.terminate()
      }
      guard accepted else { throw RPCError(.actionFailed, "Application refused \(rawValue).") }
      return ["pid": running.processIdentifier, "verified": false]
    case .runAppleScript, .runJXA:
      let timeout = try optionalTimeoutMs(p)
      let deadline = min(
        requestDeadline ?? .distantFuture,
        timeout.map { DispatchTime.now() + .milliseconds($0) }
          ?? (requestDeadline ?? .now() + .seconds(30)))
      return try await runScript(
        language: self == .runJXA ? "JavaScript" : "AppleScript",
        source: p.string("script"), deadline: deadline, dispatch: evidence)
    case .clipboardWrite: return try writeClipboard(p, to: .general)
    case .runShortcut: return try await Shortcut.run(p)
    case .openURL, .openFile:
      let url: URL
      if self == .openFile {
        url = try existingPath(p.string("path"), cwd: p["cwd"] as? String)
      } else {
        guard p["newTab"] == nil else {
          throw RPCError(.invalidArgument, "open_url.newTab requires an action-level windowId.")
        }
        url = try actionURL(p)
      }
      let config = NSWorkspace.OpenConfiguration()
      config.activates = try p.flag("activate")
      config.promptsUserIfNeeded = false
      let application = try p["application"].map { _ in
        try applicationURL(p.string("application"), cwd: p["cwd"] as? String)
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

func actionURL(_ p: Object) throws -> URL {
  guard let url = try parseInternationalURL(p.string("url")),
    let scheme = url.scheme?.lowercased(),
    !["http", "https"].contains(scheme) || url.host?.isEmpty == false
  else { throw RPCError(.invalidArgument, "Expected an absolute URL.") }
  return url
}

private func resolveSelectedRows(
  _ refs: [Any], reader: AXTableRows, snapshot: WindowSnapshot?, window: NativeWindow
) throws -> (rows: [AXUIElement], named: [LiveRowMatch]) {
  let selectors = refs.compactMap { $0 as? Object }
  var retained = [AXUIElement?]()
  if selectors.count != refs.count {
    guard let snapshot else { throw RPCError(.staleSnapshot, "Row refs require snapshotId.") }
    // A live table in a sheet uses refs retained against its parent window.
    let parent =
      try window.parentEl == snapshot.windowElement
      ? Discovery().resolveWindow(["windowId": snapshot.windowId, "pid": snapshot.pid]) : window
    retained = try refs.map { ref in
      try reader.check()
      if ref is Object { return nil }
      guard let key = ref as? String else {
        throw RPCError(.invalidArgument, "Expected a row ref or row selector.")
      }
      return try snapshot.resolve(key, parent).el
    }
  }
  let named = try reader.resolve(selectors)
  guard !retained.isEmpty else { return (named.map(\.el), named) }
  let members = checkedAXElements(try readAX(reader.table, kAXRowsAttribute)).map { Set($0) }
  var matches = named.makeIterator()
  let rows = try retained.map { entry in
    guard let row = entry ?? matches.next()?.el,
      members?.contains(row) ?? (row != reader.table && isDescendant(row, of: reader.table))
    else {
      throw RPCError(.targetChanged, "A requested row does not belong to the target table.")
    }
    return row
  }
  return (rows, named)
}

@MainActor func writeSelectedRows(
  _ rows: [AXUIElement], changes: [(AXUIElement, Bool)]?, reader: AXTableRows, named: [LiveRowMatch],
  write: (AXUIElement, String, CFTypeRef) throws -> Void
) async throws {
  let matchesByRow = changes == nil ? [:] : Dictionary(grouping: named, by: \.el)
  // Window validation, fallback planning and observer setup can all outlive a
  // table refresh. Check every guard before the first write, even a deselection.
  if !named.isEmpty {
    try await AXWorker.run { try reader.recheck(named) }
  }
  try reader.check()
  guard let changes else {
    try write(reader.table, kAXSelectedRowsAttribute, rows as CFArray)
    return
  }
  for (index, (row, selected)) in changes.enumerated() {
    // A previous toggle can recycle this handle. Recheck all selectors for this write only.
    if index > 0, let matches = matchesByRow[row] {
      try await AXWorker.run { try reader.recheck(matches) }
    }
    try write(row, kAXSelectedAttribute, selected ? kCFBooleanTrue : kCFBooleanFalse)
  }
}

@MainActor func dispatchAction(
  _ kind: String, _ p: Object, _ w: NativeWindow?, _ store: SnapshotStore, _ dispatch: ActionDispatch,
  liveMatch: LiveActionRef.Match? = nil, liveDrag: ResolvedDrag? = nil, keyboardChild: NativeWindow? = nil,
  requestDeadline: DispatchTime? = nil, onElement: (AXUIElement) -> Void
) async throws -> Object {
  let allow = try p.flag("allowFocus", true)
  if !allow {
    switch kind {
    case "window_focus", "app_activate":
      throw RPCError(.focusRequired, "\(kind) requires allowFocus.")
    case "launch_app", "open_url", "open_file":
      if try p.flag("activate") {
        throw RPCError(.focusRequired, "Activation requires allowFocus. Omit activate to open in the background.")
      }
    default: break
    }
  }
  if let global = GlobalAction.match(kind, p) {
    return try await global.dispatch(p, dispatch, requestDeadline: requestDeadline)
  }
  if let liveDrag {
    try dispatch.checkBeforeInput()
    var args = p
    for (prefix, endpoint) in [("from", liveDrag.from), ("to", liveDrag.to)] {
      if let element = endpoint.element { onElement(element.el) }
      if let visual = endpoint.visual {
        args[prefix + "X"] = visual.match.frame.midX
        args[prefix + "Y"] = visual.match.frame.midY
      }
    }
    var result = try await pointer(
      kind, args, dispatch, window: liveDrag.from.window,
      fromRef: liveDrag.from.element, toRef: liveDrag.to.element,
      toWindow: liveDrag.to.window, liveDrag: liveDrag)
    result["fromOcrMatch"] = liveDrag.from.visual?.match.json
    result["toOcrMatch"] = liveDrag.to.visual?.match.json
    return result
  }
  if case .visual(let visual) = liveMatch {
    var result = try await pointer(
      kind, visual.coordinates(p), dispatch, window: visual.window, fromRef: nil, toRef: nil,
      visual: visual)
    result["ocrMatch"] = visual.match.json
    return result
  }
  let prior =
    try liveMatch == nil || kind == "select_rows"
    ? (p["snapshotId"] as? String).map { try store.get($0).requireWindow() } : nil
  if let w, liveMatch == nil { try prior?.validate(w) }
  let snapshotReference: @Sendable (String) throws -> StoredElement = { id in
    guard let prior, let w else { throw RPCError(.staleSnapshot, "Element refs require snapshotId.") }
    return try prior.resolve(id, w, access: ElementAccess(kind))
  }
  func reference(_ key: String) throws -> StoredElement {
    if case .element(let liveElement) = liveMatch {
      onElement(liveElement.el)
      try dispatch.checkBeforeInput()
      return liveElement
    }
    let entry = try snapshotReference(p.string(key))
    onElement(entry.el)
    return entry
  }
  switch kind {
  case "click", "hover", "mouse_down", "mouse_up", "drag", "scroll":
    if let prior, prior.windowFrame != w?.frame {
      throw RPCError(.targetChanged, "Window frame changed since snapshot.")
    }
    let fromKey = kind == "drag" ? "fromRef" : "ref"
    let fromRef = try p[fromKey].map { _ in try reference(fromKey) }
    var toWindow: NativeWindow?
    var toRef: StoredElement?
    if kind == "drag" {
      let request = try DragDestination(p, store: store)
      let destination = request.snapshot
      if let id = request.id {
        let live = try Discovery().resolveWindow(["windowId": id])
        try destination?.validate(live)
        toWindow = live
        if let destination, destination.windowFrame != live.frame {
          throw RPCError(.targetChanged, "Destination frame changed since snapshot.")
        }
      }
      if p["toRef"] != nil {
        guard let snapshot = destination ?? prior, let target = toWindow ?? w else {
          throw RPCError(.staleSnapshot, "Drag destination needs a snapshot.")
        }
        let entry = try snapshot.resolve(p.string("toRef"), target)
        onElement(entry.el)
        toRef = entry
      }
    }
    return try await pointer(
      kind, p, dispatch, window: w, fromRef: fromRef, toRef: toRef, toWindow: toWindow,
      menuBar: prior?.menuBar != nil)
  case "type", "key", "paste":
    let ref = try p["ref"].map { _ in try reference("ref") }
    return try await keyboard(kind, p, dispatch, window: keyboardChild ?? w, ref: ref)
  default: break
  }
  guard let w else { throw RPCError(.invalidArgument, "Action needs an exact window target.") }
  if isReadAction(kind) {
    let ref: StoredElement
    if liveMatch == nil {
      // Snapshot validation traverses live AX parents. Arm settle watches back on
      // the main actor only after validation, before reading the element.
      let id = try p.string("ref")
      ref = try await AXWorker.run {
        try checkReadDeadline(requestDeadline)
        return try snapshotReference(id)
      }
      onElement(ref.el)
    } else {
      ref = try reference("ref")
    }
    return try await performElementRead(kind, p, ref: ref, deadline: requestDeadline)
  }
  switch kind {
  case "switch_tab", "close_tab", "reload_tab":
    let index: Int? = try p["tabIndex"].map { _ in try p.integer("tabIndex") }
    let id = try p["tabId"].map { _ in try p.string("tabId") }
    let control = kind == "switch_tab" ? switchTab : (kind == "close_tab" ? closeTab : reloadTab)
    return try await control(w, index, id, dispatch, requestDeadline)
  case "navigate_url", "open_url":
    guard p["application"] == nil else {
      throw RPCError(.invalidArgument, "Pinned browser navigation does not accept application.")
    }
    return try await navigateBrowserWindow(
      w, url: actionURL(p), newTab: p.flag("newTab", kind == "open_url"), dispatch: dispatch,
      requestDeadline: try requestDeadline ?? requestWorkDeadline(optionalTimeoutMs(p)))
  case "select_menu":
    let path = try p.strings("path")
    guard path.count >= 2, path.allSatisfy({ !$0.isEmpty }) else {
      throw RPCError(.invalidArgument, "Expected a menu path with at least two nonempty titles.")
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
        "\(error.message) The web element did not advertise AXPress. Use a background browser/CDP tool for a DOM click, or click with allowFocus: true if a focus change is authorized.",
        ["actions": advertised])
    }
    return ["verified": false]
  case "set_checked":
    return try await performSetChecked(
      p, pid: w.pid, ref: reference("ref"), write: dispatch.changeChecked)
  case "set_value", "set_selected_text", "focus_element", "scroll_to_visible":
    let ref = try reference("ref")
    let el = ref.el
    switch kind {
    case "focus_element": try dispatch.setAX(el, kAXFocusedAttribute, kCFBooleanTrue)
    case "scroll_to_visible": try dispatch.performAX(el, "AXScrollToVisible")
    case "set_selected_text":
      return try await setSelectedText(p.string("text"), pid: w.pid, ref: ref, dispatch: dispatch)
    default:
      return try await performSetValue(p, pid: w.pid, ref: ref, dispatch: dispatch)
    }
  case "select_text", "replace_text":
    return try await performTextEdit(
      kind, p, pid: w.pid, ref: reference("ref"), dispatch: dispatch, requestDeadline: requestDeadline)
  case "set_selected_range":
    let ref = try reference("ref")
    let location: Int = try p.integer("location")
    let length: Int = try p.integer("length")
    try await setSelectedRange(
      location: location, length: length, pid: w.pid, ref: ref, dispatch: dispatch)
    return ["selectedRange": ["location": location, "length": length]]
  case "select_rows":
    let tableRef = try reference("ref")
    // Resolve the entire replacement before either the container write or any per-row toggle.
    let reader = AXTableRows(table: tableRef.el, deadline: requestDeadline)
    // Snapshot refs skip live lookup. Keep the caller's deadline through setAX's settable check.
    if liveMatch == nil { dispatch.liveDeadline = browserScanDeadline(from: requestDeadline) }
    let (rows, named) = try await AXWorker.run { [params = JSONPayload(p)] in
      let p = params.object
      guard let rowRefs = p["rowRefs"] as? [Any] else {
        throw RPCError(.invalidArgument, "Expected an array of rowRefs.")
      }
      let selection = try resolveSelectedRows(rowRefs, reader: reader, snapshot: prior, window: w)
      if liveMatch != nil || !selection.named.isEmpty {
        // A long scan may outlive the original document or table. Recheck the pinned
        // handles and selector, never search for a replacement or replay the scan.
        let selector = try LiveActionRef(p)
        var target: Object = ["pid": w.pid]
        target["windowId"] = selector?.childRole == nil ? w.id : w.parentWindowId
        let current = try Discovery().resolveWindow(target, childRole: selector?.childRole)
        guard sameWindow(current, w), current.parentEl == w.parentEl,
          w.document == nil || current.document == w.document
        else { throw RPCError(.targetChanged, "Window or document changed while resolving rows.") }
        try WindowSnapshot.validateElement(
          tableRef, current, menuBar: prior?.menuBar, selector: selector,
          deadline: browserScanDeadline(from: requestDeadline))
      }
      return selection
    }
    for row in rows { onElement(row) }
    let expectedSet = Set(rows)
    let changes: [(AXUIElement, Bool)]?
    if isSettable(tableRef.el, kAXSelectedRowsAttribute) {
      changes = nil
    } else {
      let unsupported = RPCError(
        .unsupportedAction,
        "AXSelectedRows is not settable on the container "
          + "and exact per-row AXSelected replacement is unavailable.")
      guard let current = checkedAXElements(ax(tableRef.el, kAXSelectedRowsAttribute)) else {
        throw unsupported
      }
      let currentSet = Set(current)
      let toggles =
        current.filter { !expectedSet.contains($0) }.map { ($0, false) }
        + rows.filter { !currentSet.contains($0) }.map { ($0, true) }
      guard toggles.allSatisfy({ isSettable($0.0, kAXSelectedAttribute) }) else {
        throw unsupported
      }
      changes = toggles
    }
    var actualSet = Set<AXUIElement>()
    let verified = try await writeAndVerifyAX(
      pid: w.pid, element: tableRef.el, waitForReadback: tableRef.inWebArea,
      notifications: [kAXSelectedRowsChangedNotification, kAXSelectedChildrenChangedNotification],
      write: {
        try await writeSelectedRows(rows, changes: changes, reader: reader, named: named, write: dispatch.setAX)
      },
      matches: {
        actualSet = Set(checkedAXElements(ax(tableRef.el, kAXSelectedRowsAttribute)) ?? [])
        return actualSet == expectedSet
      })
    guard verified else {
      throw RPCError(
        .actionFailed,
        "AXSelectedRows readback did not match requested rows "
          + "(expected \(expectedSet.count), got \(actualSet.count)).")
    }
    if !named.isEmpty {
      // Selection can sort the table. The original handles must still satisfy their exact guards.
      try await AXWorker.run { try reader.recheck(named, verifyPosition: false) }
    }
    return ["selectedCount": actualSet.count]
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
  case "window_focus":
    try await focusWindow(w, dispatch)
  case "window_fullscreen":
    let current = ax(w.el, "AXFullScreen") as? Bool
    let requested = try p["fullscreen"].map { _ in try p.flag("fullscreen") }
    if let requested, requested == current { return ["fullscreen": requested, "verified": true] }
    if let value = requested ?? current.map({ !$0 }), isSettable(w.el, "AXFullScreen") {
      try dispatch.setAX(w.el, "AXFullScreen", value ? kCFBooleanTrue : kCFBooleanFalse)
    } else if let button = axElement(w.el, "AXFullScreenButton") {
      try dispatch.performAX(button, kAXPressAction)
    } else {
      throw RPCError(.unsupportedAction, "Window has no full-screen control.")
    }
    return ["verified": false]
  case "window_zoom":
    guard let button = axElement(w.el, kAXZoomButtonAttribute) else {
      throw RPCError(.unsupportedAction, "Window has no zoom button.")
    }
    try dispatch.performAX(button, kAXPressAction)
  case "window_close":
    return try await closeWindow(
      w, confirmSheet: p.flag("confirmSheet"),
      confirmButton: p["confirmButton"].map { _ in try p.string("confirmButton") },
      allowFocus: allow, dispatch: dispatch)
  case "window_minimize":
    try dispatch.setAX(
      w.el, kAXMinimizedAttribute, p.flag("minimized", true) ? kCFBooleanTrue : kCFBooleanFalse)
  case "window_tile":
    let tile = try WindowTile(p)
    try requireWindowLayout(w, "tile")
    return try tile.apply(
      on: displayAreas(), readFrame: { AXBatch(w.el, AXBatch.geometry).frame },
      canSet: { isSettable(w.el, $0) }, write: { try dispatch.setAX(w.el, $0, $1) })
  case "window_move":
    let v = try windowPositionValue(CGPoint(x: p.number("x"), y: p.number("y")))
    try requireWindowLayout(w, "move")
    try dispatch.setAX(w.el, kAXPositionAttribute, v)
  case "window_resize":
    let v = try windowSizeValue(CGSize(width: p.number("width"), height: p.number("height")))
    try requireWindowLayout(w, "resize")
    try dispatch.setAX(w.el, kAXSizeAttribute, v)
  default: throw RPCError(.unsupportedAction, "Unsupported action \(kind).")
  }
  return [:]
}

struct CloseSheetButton<ID: Equatable> {
  let id: ID, title: String
  var label: String {
    title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      .replacingOccurrences(of: "’", with: "'")
  }
  var confirmsClose: Bool {
    ["close", "close all", "close tabs", "close window", "leave", "leave page", "leave site",
      "don't save", "discard", "quit", "ok", "continue"]
      .contains(label)
  }
}

func selectCloseSheetConfirmation<ID: Equatable>(
  sheetRole: String?, buttons: [CloseSheetButton<ID>], complete: Bool, cancelId: ID?,
  confirmButton: String? = nil
) -> ID? {
  guard complete, sheetRole == kAXSheetRole else { return nil }
  let matches = buttons.filter { button in
    guard button.id != cancelId else { return false }
    if let confirmButton { return button.title.caseInsensitiveCompare(confirmButton) == .orderedSame }
    return button.confirmsClose
  }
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

  func confirmation(
    in scan: (buttons: [CloseSheetButton<AXUIElement>], complete: Bool), title: String?
  ) -> AXUIElement? {
    guard scan.complete else { return nil }
    let sheetRole: String?
    let cancel: AXUIElement?
    do {
      sheetRole = try readAX(el, kAXRoleAttribute) as? String
      cancel = checkedCF(try readAX(el, kAXCancelButtonAttribute), as: AXUIElement.self)
    } catch {
      return nil
    }
    return selectCloseSheetConfirmation(
      sheetRole: sheetRole, buttons: scan.buttons, complete: true, cancelId: cancel,
      confirmButton: title)
  }
}

@MainActor private func closeWindow(
  _ w: NativeWindow, confirmSheet: Bool, confirmButton: String?, allowFocus: Bool,
  dispatch: ActionDispatch
) async throws -> Object {
  let button = axElement(w.el, kAXCloseButtonAttribute)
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
        if let list = checkedAXElements(raw) {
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

  if let button {
    try dispatch.performAX(button, kAXPressAction)
  } else {
    _ = try await keyboard(
      "key", ["key": "w", "modifiers": ["command"], "allowFocus": allowFocus],
      dispatch, window: w, ref: nil)
  }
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
  if confirmSheet || confirmButton != nil {
    guard outcomeAfterPress.complete, outcomeAfterPress.sheets.count == 1,
      let confirm = sheet.confirmation(in: scan, title: confirmButton)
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
