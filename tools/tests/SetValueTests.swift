import AppKit
import Foundation

@MainActor enum SetValueTest {
  static func run() async throws {
    try checkVerifyModeParsing()
    try await checkReadText()
    try checkLiteralReplacement()
    try await checkTextOccurrences()
    try checkAutomaticSelectionText()
    try checkSelectionWrite()
    try checkKeyboardRecipient()
    try checkChildKeyboardRecipient()
    try checkReadbackMatching()
    try checkChangedMode()
    try checkReadbackResponses()
    try checkSecureFieldVerificationAndRedaction()
    try await checkPerformSetValuePreDispatchValidation()
    try checkSetCheckedPreflight()
    try checkSetValuePreflight()
    try checkAXErrorDescriptions()
    try await checkControlValues()
    try await checkWriteAndVerifyAXAsyncNativeFormatter()
    print("Passed set_value readback, verify modes, AXWebArea normalization, and secure redaction")
  }

  private static func checkVerifyModeParsing() throws {
    try require(SetValueVerifyMode.parse([:]) == .exact)
    let modes: [(String, SetValueVerifyMode)] = [
      ("exact", .exact), ("normalized", .normalized), ("changed", .changed), ("none", .none),
    ]
    for (name, mode) in modes {
      try require(SetValueVerifyMode.parse(["verify": name]) == mode)
    }
  }

  private static func checkReadbackMatching() throws {
    let webActual = "\u{FEFF}@Gemini\u{200B} hello\nworld"
    let webExpected = "@Gemini hello\r\nworld"
    let cases: [(SetValueVerifyMode, Bool, Any, Any, SetValueMatchKind?)] = [
      (.exact, false, "Verified Ω🦊", "Verified Ω🦊", .exact),
      (.exact, false, NSNumber(value: 42), NSNumber(value: 42), .exact),
      (.exact, false, kCFBooleanTrue as NSNumber, NSNumber(value: 1), nil),
      (.exact, false, webExpected, webActual, nil),
      (.exact, false, "a\r\nb", "a\nb", nil),
      (.exact, true, webExpected, webActual, .normalized),
      (.exact, true, "100", "$100", nil),
      (.exact, true, "hello", "hello ", nil),
      (.normalized, false, "hello\r\nworld", "\u{FEFF}  hello\nworld \u{200B}\n", .normalized),
      (.normalized, false, "100", "$100", nil),
      (.normalized, false, kCFBooleanTrue as NSNumber, NSNumber(value: 1), .normalized),
      (.normalized, false, NSNumber(value: 0), kCFBooleanFalse as NSNumber, .normalized),
      (.normalized, false, kCFBooleanTrue as NSNumber, NSNumber(value: 2), nil),
    ]
    for (mode, inWebArea, expected, actual, match) in cases {
      try require(
        evaluateSetValueReadback(
          mode: mode, expected: expected, inWebArea: inWebArea, before: nil,
          sample: .scalar(actual)) == match,
        "\(mode) readback for \(expected) with actual \(actual)")
    }
  }

  private static func checkChangedMode() throws {
    let absent = classifyAXValueResult(.noValue, nil)
    let failed = classifyAXValueResult(.cannotComplete, nil)
    let original = classifyAXValueResult(.success, "old" as CFString)
    let reformatted = classifyAXValueResult(.success, "$100" as CFString)
    let requested = AXReadbackSample.scalar("100")
    let cases: [(String, AXReadbackSample?, AXReadbackSample, SetValueMatchKind?)] = [
      ("formatter changed the value", original, reformatted, .changed),
      ("already the requested value", requested, requested, .changed),
      ("app ignored the write", reformatted, reformatted, nil),
      ("value remained absent", absent, absent, nil),
      ("value appeared", absent, reformatted, .changed),
      ("value disappeared", original, absent, .changed),
      ("post-write value redacted", original, .redacted, nil),
      ("readback failed", original, failed, nil),
      ("baseline failed despite desired readback", failed, requested, nil),
      ("no baseline", nil, reformatted, nil),
    ]
    for (label, before, sample, match) in cases {
      try require(
        evaluateSetValueReadback(
          mode: .changed, expected: "100", inWebArea: false, before: before, sample: sample)
          == match,
        label)
    }
    for mode: SetValueVerifyMode in [.exact, .normalized] {
      try require(
        evaluateSetValueReadback(
          mode: mode, expected: "100", inWebArea: false, before: nil, sample: failed) == nil)
    }
  }

  private static func checkReadbackResponses() throws {
    let exact = setValueSuccessResult(matched: .exact, sample: .scalar("ok"))
    try require(
      exact["verified"] as? Bool == true && exact["readbackMatched"] as? String == "exact")
    try require(exact["actualValue"] == nil)
    let formatted = setValueSuccessResult(matched: .normalized, sample: .scalar("New\nvalue"))
    try require(formatted["actualValue"] as? String == "New\nvalue")
    try require(formatted["readbackMatched"] as? String == "normalized")
    let absent = setValueSuccessResult(matched: .changed, sample: .absent)
    try require(absent["actualValue"] is NSNull)

    // Both response paths bound text without splitting a surrogate pair.
    let prefix = String(repeating: "x", count: 119) + "🦊" + String(repeating: "y", count: 378)
    let long = AXReadbackSample.scalar(prefix + "🦊tail")
    let clipped = setValueSuccessResult(matched: .normalized, sample: long)
    try require(
      clipped["actualValue"] as? String == prefix
        && clipped["actualValueTruncated"] as? Bool == true)
    let failure = setValueVerificationError(mode: .exact, sample: long, dispatched: true)
    let details = try requireValue(failure.details as? Object)
    try require(failure.code == .verificationFailed && details["dispatched"] as? Bool == true)
    try require(
      details["actual"] as? String == prefix && details["actualTruncated"] as? Bool == true)
    try require(!failure.message.contains("🦊") && !failure.message.contains("tail"))

    var point = CGPoint(x: 1, y: 2)
    let composite = try requireValue(AXValueCreate(.cgPoint, &point))
    let nonScalar = classifyAXValueResult(.success, composite)
    guard case .nonScalar(let compositeType) = nonScalar else {
      throw TestFailure("A native AXValue is not a scalar")
    }
    let unavailable: [(AXReadbackSample, String)] = [
      (.absent, "nil"), (nonScalar, compositeType),
      (.unreadable(.cannotComplete), "unreadable"),
      (.scalar(NSNumber(value: Double.nan)), "nan"),
      (.scalar(NSNumber(value: Double.infinity)), "infinity"),
      (.scalar(NSNumber(value: -Double.infinity)), "-infinity"),
    ]
    for (sample, type) in unavailable {
      let error = setValueVerificationError(mode: .changed, sample: sample, dispatched: true)
      let fields = try requireValue(error.details as? Object)
      try require(fields["actual"] is NSNull && fields["actualType"] as? String == type, type)
      _ = try JSONSerialization.data(withJSONObject: error.json)
    }
    for (raw, type) in [
      (Double.nan, "nan"), (Double.infinity, "infinity"), (-Double.infinity, "-infinity"),
    ] {
      let result = setValueSuccessResult(matched: .changed, sample: .scalar(NSNumber(value: raw)))
      try require(result["actualValue"] is NSNull && result["actualValueType"] as? String == type)
      _ = try JSONSerialization.data(withJSONObject: result)
    }
    let boolean = setValueVerificationError(
      mode: .exact, sample: .scalar(kCFBooleanFalse as NSNumber), dispatched: true)
    try require(sameValue((boolean.details as? Object)?["actual"], kCFBooleanFalse as NSNumber))

    let baseline = setValueVerificationError(
      mode: .changed, sample: .unreadable(.attributeUnsupported), dispatched: false,
      baselineUnreadable: true)
    let before = try requireValue(baseline.details as? Object)
    try require(
      before["dispatched"] as? Bool == false && before["baselineUnreadable"] as? Bool == true)
    try require(before["axError"] as? Int == Int(AXError.attributeUnsupported.rawValue))
    let after = setValueVerificationError(
      mode: .changed, sample: .unreadable(.cannotComplete), dispatched: true)
    try require(
      (after.details as? Object)?["axError"] as? Int == Int(AXError.cannotComplete.rawValue))
  }

  private static func checkSecureFieldVerificationAndRedaction() throws {
    let appEl = AXUIElementCreateApplication(getpid())
    let counts: [(AXError, CFTypeRef?, Int?)] = [
      (.success, NSNumber(value: 0), 0), (.success, NSNumber(value: 14), 14),
      (.attributeUnsupported, nil, nil), (.noValue, nil, nil), (.cannotComplete, nil, nil),
      (.success, NSNumber(value: -1), nil), (.success, kCFBooleanFalse, nil),
    ]
    for (status, value, expected) in counts {
      let count = sampleSecureAXLength(appEl) { _, attribute in
        expect(attribute == kAXNumberOfCharactersAttribute, "Secure verification read \(attribute)")
        return (status, value)
      }
      try require(count == expected, "Unexpected secure length for \(status)")
    }

    let matches: [(SetValueVerifyMode, Int, Int?, Int?, SetValueMatchKind?)] = [
      (.exact, 0, nil, 0, .length), (.exact, 10, nil, 8, nil),
      (.exact, 10, nil, nil, nil), (.normalized, 5, nil, 5, .length),
      (.changed, 10, 0, 8, .changed), (.changed, 8, 8, 8, nil),
      (.changed, 10, 0, nil, nil), (.changed, 10, nil, 8, nil),
      (.changed, 0, 5, 0, .changed),
    ]
    for (mode, wanted, before, actual, match) in matches {
      try require(
        evaluateSecureSetValueLength(
          mode: mode, expectedLength: wanted, beforeLength: before, actualLength: actual) == match)
    }

    let baseline = secureSetValueVerificationError(
      mode: .changed, expectedLength: 8, actualLength: nil, dispatched: false,
      baselineUnreadable: true)
    let baselineDetails = try requireValue(baseline.details as? Object)
    try require(baselineDetails["dispatched"] as? Bool == false)
    try require(baselineDetails["baselineUnreadable"] as? Bool == true)
    let knownLength = secureSetValueVerificationError(
      mode: .exact, expectedLength: 12, actualLength: 4, dispatched: true)
    try require((knownLength.details as? Object)?["expectedLength"] as? Int == 12)
    try require((knownLength.details as? Object)?["actualLength"] as? Int == 4)
    let missingLength = secureSetValueVerificationError(
      mode: .exact, expectedLength: 12, actualLength: nil, dispatched: true)
    try require((missingLength.details as? Object)?["actualType"] as? String == "nil")
    let live = setValueVerificationError(mode: .exact, sample: .redacted, dispatched: true)
    for error in [baseline, knownLength, missingLength, live] {
      let details = try requireValue(error.details as? Object)
      try require(error.code == .verificationFailed && details["secure"] as? Bool == true)
      try require(details["actualRedacted"] as? Bool == true && details["actual"] == nil)
    }
  }

  private static func checkWriteAndVerifyAXAsyncNativeFormatter() async throws {
    let pid = getpid()
    let appEl = AXUIElementCreateApplication(pid)

    // Simulate a native field whose formatter updates AXValue asynchronously after dispatch.
    var value = "old"
    var checks = 0
    var updater: Task<Void, Never>?
    defer { updater?.cancel() }
    let verified = try await writeAndVerifyAX(
      pid: pid, element: appEl, waitForReadback: true,
      notifications: [kAXValueChangedNotification],
      write: {
        updater = Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(10))
          value = "$100.00"
        }
      },
      matches: {
        checks += 1
        return evaluateSetValueReadback(
          mode: .changed, expected: "100", inWebArea: false, before: .scalar("old"),
          sample: .scalar(value)) == .changed
      })
    try require(verified, "Expected async native formatter update to verify under changed mode")
    try require(checks >= 2, "Expected at least one retry after initial stale read")
  }
}
