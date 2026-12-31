import AppKit
import Foundation

extension SetValueTest {
  static func checkKeyboardRecipient() throws {
    let enter: (String, Object) = ("key", ["key": "return"])
    let delay: (String, Object) = ("sleep", ["ms": 20])
    let wait: (String, Object) = ("wait", ["condition": ["kind": "window_present"]])
    let media: (String, Object) = ("key", ["key": "volume_up"])
    for (kind, params) in [enter, ("type", ["text": "x"]), ("paste", ["text": "y"])] {
      try require(ActionDispatch(following: [(kind, params)]).needsKeyboardRecipient)
      let delayed = ActionDispatch(following: [delay, delay, (kind, params)])
      try require(delayed.needsKeyboardRecipient)
      try require(ActionDispatch(following: [wait, (kind, params)]).needsKeyboardRecipient)
      var targeted = params
      targeted["ref"] = "e2"
      try require(!ActionDispatch(following: [(kind, targeted)]).needsKeyboardRecipient)
    }
    try require(!ActionDispatch().needsKeyboardRecipient)
    try require(!ActionDispatch(following: [delay]).needsKeyboardRecipient)
    try require(!ActionDispatch(following: [media]).needsKeyboardRecipient)
    try require(ActionDispatch(following: [media, enter]).needsKeyboardRecipient)
    try require(
      !ActionDispatch(following: [("click", ["ref": "e2"]), enter]).needsKeyboardRecipient)
  }

  static func checkChildKeyboardRecipient() throws {
    let parent = AXUIElementCreateApplication(getpid())
    let field = AXUIElementCreateSystemWide()
    let parentRef = AXReference(wrappedValue: parent)
    let fieldRef = AXReference(wrappedValue: field)
    func sheet(
      id: CGWindowID = 42, element: AXUIElement = fieldRef.wrappedValue,
      owner: AXUIElement = parentRef.wrappedValue
    ) -> NativeWindow {
      NativeWindow(
        app: NativeApp(pid: getpid()), birth: "fixture", el: element, id: id, cg: nil,
        role: kAXSheetRole, title: nil, document: nil, frame: nil, minimized: false, focused: false,
        main: false, parentWindowId: 1, parentEl: owner)
    }
    var recipient = KeyboardRecipient()
    let original = sheet()
    let target: Object = ["ref": ["childRole": kAXSheetRole, "role": kAXTextFieldRole]]
    func step(_ kind: String, _ action: Object, child: NativeWindow? = nil) throws -> NativeWindow?
    {
      try recipient.followUp(kind, action, liveChild: child) { role in
        try require(role == kAXSheetRole)
        return sheet()
      }
    }
    let first = try step("type", target, child: original)
    let sleep = try step("sleep", ["ms": 70])
    let wait = try step("wait", ["condition": ["kind": "window_present"]])
    let media = try step("key", ["key": "volume_up"])
    try require(first == nil && sleep == nil && wait == nil && media == nil)
    for kind in ["type", "key", "paste"] {
      let next = try step(kind, [:])
      try require(next.map { sameWindow($0, original) } == true)
    }
    for replacement in [sheet(id: 43), sheet(element: parent), sheet(owner: field)] {
      do {
        _ = try recipient.followUp("key", ["key": "return"], liveChild: nil) { _ in replacement }
        throw TestFailure("A changed or detached sheet must not receive dependent input")
      } catch let error as RPCError {
        try require(error.code == .targetChanged)
      }
    }
    for (kind, action) in [("click", target), ("type", ["ref": "e2"])] {
      _ = try step("paste", target, child: original)
      _ = try step(kind, action)
      let next = try step("key", ["key": "return"])
      try require(next == nil)
    }
  }

  static func checkPerformSetValuePreDispatchValidation() async throws {
    var remoteBirths = [pid_t: String?]()
    let pid = getpid()
    let appEl = AXUIElementCreateApplication(pid)
    let secureRef = StoredElement(
      el: appEl, role: "AXSecureTextField", enabled: true, secure: true, inWebArea: false,
      hostPid: pid, remoteBirths: &remoteBirths)
    let normalRef = StoredElement(
      el: appEl, role: "AXTextField", enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &remoteBirths)

    let d1 = ActionDispatch()
    try await expectRPCError(.invalidArgument, "invalid verify mode") {
      _ = try await performSetValue(
        ["value": "abc", "verify": "bogus"], pid: pid, ref: normalRef, dispatch: d1)
    }
    try require(!d1.sent)

    let d2 = ActionDispatch()
    try await expectRPCError(.invalidArgument, "non-scalar value") {
      _ = try await performSetValue(
        ["value": ["nested"]], pid: pid, ref: normalRef, dispatch: d2)
    }
    try require(!d2.sent)

    let d3 = ActionDispatch()
    try await expectRPCError(.invalidArgument, "non-string secure value") {
      _ = try await performSetValue(
        ["value": NSNumber(value: 1234)], pid: pid, ref: secureRef, dispatch: d3)
    }
    try require(!d3.sent)

    let d4 = ActionDispatch()
    do {
      _ = try await performTextEdit(
        "replace_text", ["oldText": "secret", "newText": ""], pid: pid, ref: secureRef, dispatch: d4
      )
      throw TestFailure("Expected secure literal replacement to be rejected")
    } catch let error as RPCError {
      try require(
        error.code == .permissionDenied && !error.message.contains("secret") && error.details == nil
      )
    }
    try require(!d4.sent)
  }

  static func checkSetCheckedPreflight() async throws {
    func preflight(_ checked: Any?) throws {
      let press: Object = ["type": "press", "ref": ["role": kAXButtonRole]]
      var toggle: Object = ["type": "set_checked", "ref": ["role": kAXCheckBoxRole]]
      toggle["checked"] = checked
      let request = RPCRequest("act", ["pid": getpid(), "actions": [press, toggle]])
      _ = try GlobalAction.preflightTarget(
        for: request.actions.get(), baseTarget: request.params, store: SnapshotStore())
    }
    for invalid: Any? in [nil, NSNull(), 0, 1, "false"] {
      try await expectRPCError(
        .invalidArgument, "invalid set_checked must reject the batch before press"
      ) {
        try preflight(invalid)
      }
    }
    try preflight(false)
  }

  static func checkSetValuePreflight() async throws {
    func preflight(_ value: Any?, verify: Any? = nil) throws {
      let press: Object = ["type": "press", "ref": ["role": kAXButtonRole]]
      var setValue: Object = ["type": "set_value", "ref": ["role": kAXTextFieldRole]]
      if let value { setValue["value"] = value }
      if let verify { setValue["verify"] = verify }
      let request = RPCRequest("act", ["pid": getpid(), "actions": [press, setValue]])
      _ = try GlobalAction.preflightTarget(
        for: request.actions.get(), baseTarget: request.params, store: SnapshotStore())
    }
    for invalid: Any? in [nil, NSNull(), ["nested"], ["key": "value"]] {
      try await expectRPCError(
        .invalidArgument, "invalid set_value scalar must reject the batch before press"
      ) {
        try preflight(invalid)
      }
    }
    for invalidVerify: Any in ["bogus", "", 123, true, ["exact"]] {
      try await expectRPCError(
        .invalidArgument, "invalid set_value verify must reject the batch before press"
      ) {
        try preflight("text", verify: invalidVerify)
      }
    }
    for valid: Any in ["text", NSNumber(value: 42), NSNumber(value: true), NSNumber(value: false)] {
      try preflight(valid)
      try preflight(valid, verify: "none")
    }
  }

  static func checkAXErrorDescriptions() throws {
    let cases: [(AXError, String)] = [
      (.cannotComplete, "Observe fresh state"),
      (.apiDisabled, "Accessibility"),
      (.actionUnsupported, "action"),
      (.attributeUnsupported, "attribute"),
      (.invalidUIElement, "Observe again"),
      (.failure, "failed"),
      (.notImplemented, "implement"),
    ]
    for (code, expected) in cases {
      let message = describeAXError(code)
      try require(message.contains("\(code.rawValue)"), "Missing AX code for \(code): \(message)")
      try require(
        message.contains(expected), "Missing plain-English guidance for \(code): \(message)")
    }
    let cannotComplete = describeAXError(.cannotComplete)
    try require(
      !cannotComplete.contains("Wait and try again"),
      "cannotComplete must not suggest retrying an unknown outcome")
    try require(
      cannotComplete.contains("action may already have applied"),
      "cannotComplete must warn that the action may already have applied")
    let failureGuidance = describeAXError(.failure)
    try require(
      failureGuidance.contains("Observe fresh state")
        && !failureGuidance.lowercased().contains("retry"),
      "AX failure guidance must direct the caller to observe fresh state")
    let readbackErr = setValueVerificationError(
      mode: .changed, sample: .unreadable(.failure), dispatched: true)
    try require(
      readbackErr.message.contains(
        "The write was already dispatched; observe fresh state")
        && !readbackErr.message.contains("try again"),
      "Post-write readback error must not recommend retrying")
    let deterministicReadback = setValueVerificationError(
      mode: .changed, sample: .unreadable(.illegalArgument), dispatched: true)
    try require(
      deterministicReadback.message.contains(
        "The write was already dispatched; observe fresh state")
        && !deterministicReadback.message.lowercased().contains("retry"),
      "Post-write readback must omit recovery hints that suggest retrying")
    try require(
      describeAXError(.apiDisabled).contains("System Settings"),
      "Missing Accessibility recovery hint")
  }

  static func checkRetainedReadState() throws {
    let pid = Int32.max
    let el = AXUIElementCreateApplication(pid)
    var births = [pid_t: String?]()
    let ref = StoredElement(
      el: el, role: kAXCheckBoxRole, enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &births)
    var disabled = AXBatch(el, [])
    disabled.merge(
      AXBatch.identity + [kAXEnabledAttribute, kAXValueAttribute],
      [
        kAXCheckBoxRole as CFString, NSNull(), kCFBooleanFalse, NSNumber(value: 1),
      ])
    for kind in ["read_value", "read_text", "find_text", "read_rows"] {
      try ref.validateState(disabled, hostPid: pid, access: ElementAccess(kind))
    }
    let value = try readScalarValue(ref) { _, key in disabled[key] }
    try require(value as? Int == 1)

    func reject(_ attrs: AXBatch, _ kind: String, owner: pid_t = Int32.max) throws {
      do {
        try ref.validateState(attrs, hostPid: owner, access: ElementAccess(kind))
        throw TestFailure("Unexpectedly accepted changed \(kind) target")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
    }
    try reject(disabled, "set_checked")
    try reject(disabled, "hover")
    try reject(disabled, "read_value", owner: pid - 1)
    var changed = disabled
    changed.merge([kAXRoleAttribute], [kAXButtonRole as CFString])
    try reject(changed, "read_value")
    changed = disabled
    changed.merge([kAXSubroleAttribute], [kAXSecureTextFieldSubrole as CFString])
    try reject(changed, "read_value")
  }

  static func checkControlValues() async throws {
    try checkRetainedReadState()
    let pid = getpid()
    let el = AXUIElementCreateApplication(pid)
    var births = [pid_t: String?]()
    let ref = StoredElement(
      el: el, role: kAXCheckBoxRole, enabled: true, secure: false, inWebArea: false,
      hostPid: pid, remoteBirths: &births)
    let read = try requireValue(
      LiveActionRef(["type": "read_value", "ref": ["role": kAXCheckBoxRole]]))
    try require(!read.enabledRequired && isPassiveStep("read_value"))
    try require(ElementAccess("set_checked") == .requireEnabled && !isPassiveStep("set_checked"))

    var role = kAXCheckBoxRole
    var subrole: String?
    var value: CFTypeRef?
    var reads = 0
    func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
      expect(element == el, "Unexpected control element")
      switch key {
      case kAXRoleAttribute: return role as CFString
      case kAXSubroleAttribute: return subrole as CFString?
      case kAXValueAttribute:
        reads += 1
        return value
      default:
        fatalError("Unexpected control read: \(key)")
      }
    }
    for scalar: CFTypeRef in [
      "" as CFString, String(repeating: "🦊\r\n", count: 300) as CFString,
      kCFBooleanFalse, kCFBooleanTrue, NSNumber(value: 0), NSNumber(value: 1),
      NSNumber(value: 2), NSNumber(value: 0.25),
    ] {
      value = scalar
      let actual = try readScalarValue(ref, readAttribute: attribute)
      try require(sameValue(actual, scalar), "Must preserve AX scalar types and complete strings")
    }
    for invalid: CFTypeRef? in [
      nil, el, NSNumber(value: Double.infinity), NSNumber(value: Double.nan),
    ] {
      value = invalid
      try await expectRPCError(.unsupportedAction, "missing, composite or nonfinite AXValue") {
        _ = try readScalarValue(ref, readAttribute: attribute)
      }
    }
    var writes = [Bool]()
    func set(_ p: Object) async throws -> Object {
      try await performSetChecked(p, pid: pid, ref: ref, readAttribute: attribute) {
        target, checked in
        try require(target == el)
        writes.append(checked)
      }
    }
    for invalid: Object in [[:], ["checked": 0], ["checked": "false"]] {
      try await expectRPCError(.invalidArgument, "explicit checked boolean required") {
        _ = try await set(invalid)
      }
    }
    reads = 0
    subrole = "AXSecureTextField"
    try await expectRPCError(.permissionDenied, "live secure subrole") {
      _ = try readScalarValue(ref, readAttribute: attribute)
    }
    try await expectRPCError(.permissionDenied, "secure control") {
      _ = try await set(["checked": true])
    }
    try require(reads == 0)
    subrole = nil
    for invalid: CFTypeRef? in [nil, NSNumber(value: 2), NSNumber(value: -1), "mixed" as CFString] {
      value = invalid
      try await expectRPCError(.unsupportedAction, "unknown or mixed state") {
        _ = try await set(["checked": false])
      }
    }
    role = kAXButtonRole
    value = NSNumber(value: 0)
    try await expectRPCError(.unsupportedAction, "ordinary button") {
      _ = try await set(["checked": true])
    }
    subrole = kAXSwitchSubrole
    value = "Off" as CFString
    let off = try await set(["checked": false])
    try require(
      off["checked"] as? Bool == false && off["verified"] as? Bool == true && writes.isEmpty)

    // An independent change between the initial read and dispatch must not be toggled back.
    _ = try await performSetChecked(
      ["checked": true], pid: pid, ref: ref,
      readAttribute: { element, key in
        let result = attribute(element, key)
        if key == kAXValueAttribute { value = "On" as CFString }
        return result
      }, write: { _, _ in throw TestFailure("Pressed a switch that was already on") })

    // First readback is still stale. Only verification, never the press, should repeat.
    role = kAXCheckBoxRole
    subrole = nil
    value = NSNumber(value: 0)
    let on = try await performSetChecked(
      ["checked": true], pid: pid, ref: ref,
      readAttribute: { element, key in
        let result = attribute(element, key)
        if key == kAXValueAttribute && !writes.isEmpty { value = kCFBooleanTrue }
        return result
      }, write: { _, checked in writes.append(checked) })
    try require(on["checked"] as? Bool == true && on["verified"] as? Bool == true)
    _ = try await set(["checked": true])
    try require(writes == [true])
    try await expectRPCError(.verificationFailed, "unchanged state after dispatch") {
      _ = try await set(["checked": false])
    }
    try require(writes == [true, false])
  }
}
