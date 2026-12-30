import AppKit
import ApplicationServices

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

func requestedCheckedState(_ p: Object) throws -> Bool {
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
    guard
      role == kAXCheckBoxRole || role == kAXSwitchSubrole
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
func validateSetValueScalar(_ p: Object) throws -> Any {
  guard let value = p["value"], value is String || value is NSNumber else {
    throw RPCError(.invalidArgument, "Expected a scalar AX value.")
  }
  return value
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
        "AX value baseline could not be read before writing: \(axErrorSummary(rc))",
        details)
    }
    return RPCError(
      .verificationFailed,
      "\(prefix): AX readback failed: \(axErrorSummary(rc)) "
        + "The write was already dispatched; observe fresh state before deciding whether another write is needed.",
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
  let value = try validateSetValueScalar(p)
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

@MainActor func setSelectedRange(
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

@MainActor func performElementRead(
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
    try checkUnchanged(
      value: current, range: axRange(readAttribute(ref.el, kAXSelectedTextRangeAttribute)))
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
        if range.length > 0,
          !sameValue(ax(el, kAXSelectedTextAttribute), source.substring(with: range))
        {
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

@MainActor func writeCurrentSelection(
  _ text: String, automatic: Bool, pid: pid_t, ref: StoredElement, dispatch: ActionDispatch
) async throws -> String? {
  guard let selection = currentTextSelection(ref),
    let attribute = selection.inputAttribute(
      role: ref.role, inWebArea: ref.inWebArea,
      writableValue: isSettable(ref.el, kAXValueAttribute),
      allowFieldSelection: !automatic || ax(ref.el, kAXFocusedAttribute) as? Bool == true)
  else { return nil }
  try await writeTextSelection(
    text, selection: selection, attribute: attribute, pid: pid, ref: ref, dispatch: dispatch)
  return attribute
}

@MainActor func setSelectedText(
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
