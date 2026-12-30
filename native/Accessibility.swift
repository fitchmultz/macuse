import AppKit
import ApplicationServices
import Carbon.HIToolbox

func axPid(_ el: AXUIElement) -> pid_t? {
  var pid: pid_t = 0
  return AXUIElementGetPid(el, &pid) == .success && pid > 0 ? pid : nil
}

func isSettable(_ el: AXUIElement, _ attribute: String) -> Bool {
  var b = DarwinBoolean(false)
  return AXUIElementIsAttributeSettable(el, attribute as CFString, &b) == .success && b.boolValue
}
func actionNames(_ el: AXUIElement) -> [String] {
  var raw: CFArray?
  guard AXUIElementCopyActionNames(el, &raw) == .success else { return [] }
  return raw as? [String] ?? []
}
func isSecure(_ el: AXUIElement) -> Bool {
  isSecureAXRole(ax(el, kAXRoleAttribute) as? String, ax(el, kAXSubroleAttribute) as? String)
}
func axScalar(_ el: AXUIElement, secure: Bool) -> Any? {
  guard !secure, let v = ax(el, kAXValueAttribute) else { return nil }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n }
  return nil
}
func axScalar(_ el: AXUIElement) -> Any? {
  axScalar(el, secure: isSecure(el))
}

/// Values are local to one traversal. Missing attributes and per-slot AX errors are
/// distinct from failure of the whole IPC; AXValue is never in the identity batch.
struct AXBatch {
  static let identity = [kAXRoleAttribute, kAXSubroleAttribute]
  static let geometry = [kAXPositionAttribute, kAXSizeAttribute]
  static let menuKeys = [
    kAXMenuItemCmdCharAttribute, kAXMenuItemCmdModifiersAttribute,
    kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemCmdGlyphAttribute,
  ]
  static let textLabels = [
    kAXTitleAttribute, kAXDescriptionAttribute, "AXAttributedDescription",
    kAXIdentifierAttribute,
  ]
  static let labels = textLabels + [kAXEnabledAttribute]
  let el: AXUIElement
  private var values: [String: (code: AXError, slotFailure: Bool, value: CFTypeRef?)] = [:]

  init(_ el: AXUIElement, _ keys: [String]) {
    self.el = el
    read(keys)
  }

  func didRead(_ key: String) -> Bool { values[key] != nil }

  mutating func read(_ keys: [String]) {
    let missing = keys.filter { !didRead($0) }
    if missing.isEmpty || Task.isCancelled { return }
    var raw: CFArray?
    let rc = AXUIElementCopyMultipleAttributeValues(el, missing as CFArray, [], &raw)
    merge(missing, raw as? [CFTypeRef], status: rc)
  }

  mutating func merge(_ keys: [String], _ items: [CFTypeRef]?, status: AXError = .success) {
    guard status == .success, let items, items.count == keys.count else {
      for key in keys { values[key] = (status == .success ? .failure : status, false, nil) }
      return
    }
    for (key, item) in zip(keys, items) {
      if CFGetTypeID(item) == CFNullGetTypeID() {
        values[key] = (.noValue, false, nil)
      } else if let value = checkedCF(item, as: AXValue.self), AXValueGetType(value) == .axError {
        var error = AXError.failure
        let decoded = AXValueGetValue(value, .axError, &error)
        values[key] = (error, decoded && error == .failure, nil)
      } else {
        values[key] = (.success, false, item)
      }
    }
  }

  subscript(_ key: String) -> CFTypeRef? { values[key]?.value }

  func checkSelectorMetadata(_ key: String) throws {
    // AppKit can advertise optional attributes with no usable value. Only ignore
    // a per-slot failure here; keep the original subrole error for canReadValue.
    if values[key]?.slotFailure != true { _ = try checked(key) }
  }

  mutating func selectorText() throws -> [String?] {
    try checkSelectorMetadata(kAXSubroleAttribute)
    let readValue = canReadValue
    read(Self.textLabels + (readValue ? [kAXValueAttribute] : []))
    for key in Self.textLabels { try checkSelectorMetadata(key) }
    if readValue { _ = try checked(kAXValueAttribute) }
    return [
      self[kAXTitleAttribute] as? String, description, self[kAXIdentifierAttribute] as? String,
      readValue ? self[kAXValueAttribute] as? String : nil,
    ]
  }

  func checked(_ key: String) throws -> CFTypeRef? {
    guard let (rc, _, value) = values[key] else {
      try Task.checkCancellation()
      throw RPCError(.actionFailed, "No AX read was performed for \(key).")
    }
    if rc == .noValue || rc == .attributeUnsupported { return nil }
    guard rc == .success else {
      throw RPCError(
        rc == .apiDisabled ? .permissionDenied : .actionFailed,
        "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
    }
    return value
  }

  func optional(_ key: String) throws -> CFTypeRef? {
    guard let (rc, _, value) = values[key] else { return nil }
    if rc == .apiDisabled {
      throw RPCError(
        .permissionDenied, "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
    }
    return rc == .success ? value : nil
  }

  var role: String? { self[kAXRoleAttribute] as? String }
  var subrole: String? { self[kAXSubroleAttribute] as? String }
  var secure: Bool { isSecureAXRole(role, subrole) }
  var canReadValue: Bool {
    guard role != nil, !secure, let error = values[kAXSubroleAttribute]?.code else { return false }
    return error == .success || error == .attributeUnsupported || error == .noValue
  }
  var scalar: Any? {
    if let text = self[kAXValueAttribute] as? String { return text }
    return self[kAXValueAttribute] as? NSNumber
  }
  var description: String? {
    let plain = self[kAXDescriptionAttribute] as? String
    if let plain, !plain.isEmpty { return plain }
    let rich = self["AXAttributedDescription"] as? NSAttributedString
    return rich?.string.isEmpty == false ? rich?.string : plain
  }
  var frame: CGRect? { axFrame(check: {}, read: { self[$0] }) }
  func checkedFrame() throws -> CGRect? {
    let position = try membershipRead(kAXPositionAttribute, optional: true)
    let size = try membershipRead(kAXSizeAttribute, optional: true)
    guard position != nil, size != nil else { return nil }
    guard let resolved = frame else {
      throw RPCError(.actionFailed, "AX position and size could not be read.")
    }
    return resolved
  }
  func membershipRead(_ key: String, optional: Bool) throws -> CFTypeRef? {
    guard let (rc, _, value) = values[key] else {
      try Task.checkCancellation()
      throw RPCError(.actionFailed, "No AX read was performed for \(key).")
    }
    switch rc {
    case .success:
      return value
    case .invalidUIElement:
      throw RPCError(
        .targetChanged, "Element is no longer valid for membership.", axError: .invalidUIElement)
    case .attributeUnsupported, .noValue, .notImplemented:
      if optional { return nil }
      throw RPCError(
        .actionFailed, "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
    case .apiDisabled:
      throw RPCError(
        .permissionDenied, "Reading \(key) returned AX error \(rc.rawValue).", axError: .apiDisabled
      )
    default:
      throw RPCError(
        .actionFailed, "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
    }
  }

  func children(truncation: inout TruncationTracker) -> [AXUIElement] {
    do {
      guard let raw = try checked(kAXChildrenAttribute) else { return [] }
      if let list = checkedAXElements(raw) { return list }
    } catch {
      // Record an incomplete walk rather than concluding absence.
    }
    truncation.record(.axError)
    return []
  }

  func count(_ key: String) -> Int? {
    var count = 0
    return AXUIElementGetAttributeValueCount(el, key as CFString, &count) == .success ? count : nil
  }
}

// Freeze a wait's cached prefix before transferring it to the next AX job.
// Nonportable presentation attributes stay uncached, so projection reads them on demand.
extension AXBatch {
  struct Seed: Sendable {
    private enum Field: Sendable {
      case text(String)
      case number(NSNumber)
      case attributed(String)
      case element(AXReference)
      case children([AXReference])
      case point(CGPoint)
      case size(CGSize)
      case range(CFRange)

      init?(_ raw: CFTypeRef) {
        if let element = checkedCF(raw, as: AXUIElement.self) {
          self = .element(AXReference(wrappedValue: element))
        } else if let value = checkedCF(raw, as: AXValue.self) {
          var point = CGPoint.zero
          var size = CGSize.zero
          if AXValueGetValue(value, .cgPoint, &point) {
            self = .point(point)
          } else if AXValueGetValue(value, .cgSize, &size) {
            self = .size(size)
          } else if let range = axRange(raw) {
            self = .range(range)
          } else {
            return nil
          }
        } else if let list = checkedAXElements(raw) {
          self = .children(list.map(AXReference.init))
        } else if let text = raw as? String {
          self = .text(text)
        } else if let number = raw as? NSNumber {
          self = .number(number)
        } else if let rich = raw as? NSAttributedString {
          self = .attributed(rich.string)
        } else {
          return nil
        }
      }

      var value: CFTypeRef? {
        switch self {
        case .text(let text): return text as CFString
        case .number(let n): return n
        case .attributed(let text): return NSAttributedString(string: text)
        case .element(let ref): return ref.wrappedValue
        case .children(let children): return children.map(\.wrappedValue) as CFArray
        case .point(var point): return AXValueCreate(.cgPoint, &point)
        case .size(var size): return AXValueCreate(.cgSize, &size)
        case .range(var range): return AXValueCreate(.cfRange, &range)
        }
      }
    }
    private let fields: [String: (AXError, Bool, Field?)]
    @AXReference var element: AXUIElement

    init(_ batch: AXBatch) {
      _element = AXReference(wrappedValue: batch.el)
      fields = batch.values.compactMapValues { slot in
        let field = slot.value.flatMap(Field.init)
        if slot.value != nil && field == nil { return nil }
        return (slot.code, slot.slotFailure, field)
      }
    }
    func makeBatch() -> AXBatch {
      var batch = AXBatch(element, [])
      batch.values = fields.mapValues { ($0.0, $0.1, $0.2?.value) }
      return batch
    }
  }
}

func asAXInt(_ raw: CFTypeRef?) -> Int? {
  guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else {
    return nil
  }
  return Int(exactly: n.int64Value)
}
func axInt(_ el: AXUIElement, _ attribute: String) -> Int? {
  asAXInt(ax(el, attribute))
}
func axRange(_ el: AXUIElement, _ attribute: String) -> CFRange? {
  axRange(ax(el, attribute))
}
func axRange(_ raw: CFTypeRef?) -> CFRange? {
  guard let val = checkedCF(raw, as: AXValue.self) else { return nil }
  guard AXValueGetType(val) == .cfRange else { return nil }
  var range = CFRange(location: 0, length: 0)
  guard AXValueGetValue(val, .cfRange, &range), range.location >= 0, range.length >= 0,
    range.length <= Int.max - range.location
  else {
    return nil
  }
  return range
}
func truncatedUTF16(_ text: String, limit: Int) -> (text: String, truncated: Bool) {
  let utf16 = text.utf16
  guard utf16.count > limit else { return (text, false) }
  var end = utf16.index(utf16.startIndex, offsetBy: limit)
  if end > utf16.startIndex && UTF16.isTrailSurrogate(utf16[end]) {
    end = utf16.index(before: end)
  }
  return (String(decoding: utf16[..<end], as: UTF16.self), true)
}
func recordSurfaceLabelFailures(
  _ attrs: AXBatch, keys: [String] = AXBatch.textLabels, truncation: inout TruncationTracker
) {
  for key in keys where attrs.didRead(key) {
    do { try attrs.checkSelectorMetadata(key) } catch { truncation.record(.axError) }
  }
}

func matchesText(
  _ candidates: [String?], query: String, mode: TextMatchMode, caseSensitive: Bool = false
) -> Bool {
  guard !query.isEmpty else { return false }
  return candidates.contains { candidate in
    guard let candidate else { return false }
    switch mode {
    case .contains:
      return caseSensitive
        ? candidate.contains(query)
        : candidate.localizedCaseInsensitiveContains(query)
    case .exact:
      return caseSensitive
        ? candidate == query
        : candidate.localizedCaseInsensitiveCompare(query) == .orderedSame
    case .prefix:
      return caseSensitive
        ? candidate.hasPrefix(query)
        : candidate.range(of: query, options: [.caseInsensitive, .anchored]) != nil
    }
  }
}

struct AXFilter: Equatable {
  let query: String?, role: String?, matchMode: TextMatchMode

  var isActive: Bool { query != nil || role != nil }

  init(_ p: Object) throws {
    query = try p["query"].map { _ in try p.string("query") }
    if let role = try p["role"].map({ _ in try p.string("role") }) {
      guard !role.isEmpty else {
        throw RPCError(.invalidArgument, "role must be a non-empty string.")
      }
      self.role = role
    } else {
      self.role = nil
    }
    matchMode = try TextMatchMode(p["matchMode"])
  }

  func matches(role: String, candidates: [String?]) -> Bool {
    if let wantedRole = self.role, wantedRole != role { return false }
    guard let query else { return true }
    return matchesText(candidates, query: query, mode: matchMode, caseSensitive: false)
  }
}

enum AXWalkDefaults {
  static let maximumDepth = 120
  static let unfilteredMaxDepth = 24
  static let filteredMaxDepth = 48
  static let maxElements = 600
  static let unfilteredVisitLimitFloor = 8_000
  static let filteredVisitLimit = 50_000
  static let observeScanBudgetMs = 10_000
}

func observeScanDeadline(_ p: Object, now: ContinuousClock.Instant = ContinuousClock().now) throws
  -> ContinuousClock.Instant
{
  if let ms = try optionalTimeoutMs(p) {
    // Leave margin for serialization so a partial observation returns before the client RPC times out.
    return now.advanced(by: .milliseconds(requestWorkBudgetMs(ms)))
  }
  return now.advanced(by: .milliseconds(AXWalkDefaults.observeScanBudgetMs))
}

struct AXProjection: Equatable {
  let compact: Bool, interactiveOnly: Bool, includeBounds: Bool, filter: AXFilter,
    maxDepth: Int, maxElements: Int

  var query: String? { filter.query }
  var role: String? { filter.role }
  var matchMode: TextMatchMode { filter.matchMode }

  init(_ p: Object, defaultFilteredDepth: Bool = false) throws {
    self.compact = try p.flag("compact", true)
    self.interactiveOnly = try p.flag("interactiveOnly")
    self.includeBounds = try p.flag("includeBounds")
    self.filter = try AXFilter(p)
    let defaultDepth =
      (self.filter.isActive || defaultFilteredDepth)
      ? AXWalkDefaults.filteredMaxDepth
      : AXWalkDefaults.unfilteredMaxDepth
    let (maxDepth, maxElements) = try axWalkLimits(p, defaultMaxDepth: defaultDepth)
    self.maxDepth = maxDepth
    self.maxElements = maxElements
  }

  func effectiveVisitLimit(hasPredicate: Bool = false) -> Int {
    let floor =
      (filter.isActive || hasPredicate)
      ? AXWalkDefaults.filteredVisitLimit
      : AXWalkDefaults.unfilteredVisitLimitFloor
    return max(maxElements * 12, floor)
  }
}

enum AXText {
  private static let shortcutGlyphs: [Int: String] = [
    kMenuTabRightGlyph: "⇥", kMenuTabLeftGlyph: "⇤", kMenuEnterGlyph: "⌤",
    kMenuSpaceGlyph: "␣", kMenuReturnGlyph: "↩", kMenuReturnR2LGlyph: "↩",
    kMenuNonmarkingReturnGlyph: "↩", kMenuDeleteLeftGlyph: "⌫", kMenuDeleteRightGlyph: "⌦",
    kMenuEscapeGlyph: "⎋", kMenuLeftArrowGlyph: "←", kMenuRightArrowGlyph: "→",
    kMenuUpArrowGlyph: "↑", kMenuDownArrowGlyph: "↓",
  ]

  static func shortcut(_ fields: Object) -> String? {
    let char = fields["cmdChar"] as? String
    let glyph = (fields["cmdGlyph"] as? NSNumber).flatMap { shortcutGlyphs[$0.intValue] }
    let key: String
    if let char, !char.isEmpty,
      char.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) })
    {
      key = char == " " ? "␣" : char
    } else if let glyph {
      key = glyph
    } else {
      return nil
    }
    let modifiers = AXMenuItemModifiers(
      rawValue: (fields["cmdModifiers"] as? NSNumber)?.uint32Value ?? 0)
    var keys = ""
    if modifiers.contains(.control) { keys += "⌃" }
    if modifiers.contains(.option) { keys += "⌥" }
    if modifiers.contains(.shift) { keys += "⇧" }
    if !modifiers.contains(.noCommand) { keys += "⌘" }
    return "shortcut=\(keys)\(key)"
  }

  static func identifier(_ id: String?, label: String?) -> String? {
    guard let id, !id.isEmpty, id != label else { return nil }
    return "id=\(id.debugDescription)"
  }

  private static func sanitizeFlag(_ flag: String) -> String {
    guard flag.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    else {
      return flag
    }
    return String(flag.debugDescription.dropFirst().dropLast())
  }

  static func flags(_ flags: [String], enabled: Bool?) -> String? {
    let allFlags = flags.map(sanitizeFlag) + (enabled == false ? ["disabled"] : [])
    return allFlags.isEmpty ? nil : "(\(allFlags.joined(separator: ", ")))"
  }

  static func singleLine(_ text: String) -> String {
    var result = ""
    for scalar in text.unicodeScalars {
      if CharacterSet.newlines.contains(scalar) || CharacterSet.controlCharacters.contains(scalar) {
        result += "\\u{\(String(scalar.value, radix: 16, uppercase: true))}"
      } else {
        result.unicodeScalars.append(scalar)
      }
    }
    return result
  }

  static func treeLine(
    ref: String, role: String, fields: Object, notificationContainer: Bool, frame: CGRect?,
    indent: Int
  ) -> String {
    var parts = ["[\(ref)] \(role)"]
    if notificationContainer, let subrole = fields["subrole"] as? String { parts.append(subrole) }
    let label =
      (fields["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      ?? fields["description"] as? String
    if let label { parts.append(label.debugDescription) }
    if let id = identifier(fields["identifier"] as? String, label: label) { parts.append(id) }
    if let value = fields["value"] {
      parts.append("value=" + String(describing: value).debugDescription)
    }
    if let charCount = fields["characterCount"] as? Int { parts.append("chars=\(charCount)") }
    if let r = fields["selectedRange"] as? Object,
      let loc = r["location"] as? Int, let len = r["length"] as? Int
    {
      parts.append(len == 0 ? "caret=\(loc)" : "sel=\(loc)..\(loc + len)")
    }
    if let rowCount = fields["rowCount"] as? Int { parts.append("rows=\(rowCount)") }
    if let columnCount = fields["columnCount"] as? Int { parts.append("cols=\(columnCount)") }
    if let rowIndex = fields["index"] as? Int { parts.append("row=\(rowIndex)") }
    if let disclosureLevel = fields["disclosureLevel"] as? Int {
      parts.append("level=\(disclosureLevel)")
    }
    if fields["selected"] as? Bool == true { parts.append("selected") }
    if let rowDisclosing = fields["disclosing"] as? Bool {
      parts.append(rowDisclosing ? "expanded" : "collapsed")
    }
    if role == kAXMenuItemRole, let shortcut = shortcut(fields) { parts.append(shortcut) }
    var actions = fields["actions"] as? [String] ?? []
    if fields["settable"] as? Bool == true { actions.append("settable") }
    if fields["secure"] as? Bool == true { actions.append("secure") }
    if let flags = flags(actions, enabled: fields["enabled"] as? Bool) { parts.append(flags) }
    if let frame { parts.append("bounds=\(frame)") }
    return String(repeating: "  ", count: indent) + singleLine(parts.joined(separator: " "))
  }

  static func dockLine(ref: String, fields: Object, frame: CGRect?) -> String {
    let label = fields["title"] as? String ?? fields["subrole"] as? String ?? kAXDockItemRole
    var parts = ["[\(ref)] \(label)"]
    if fields["isRunning"] as? Bool == true { parts.append("running") }
    if let badge = fields["badge"] as? String { parts.append("badge=\(badge.debugDescription)") }
    if let url = fields["url"] as? String, !url.isEmpty {
      let displayURL = URL(string: url).flatMap { $0.isFileURL ? $0.path : nil } ?? url
      parts.append("url=\(displayURL.debugDescription)")
    }
    if fields["hasShownMenu"] as? Bool == true { parts.append("menu") }
    if let flags = flags(fields["actions"] as? [String] ?? [], enabled: fields["enabled"] as? Bool)
    {
      parts.append(flags)
    }
    if let frame { parts.append("bounds=\(frame)") }
    return singleLine(parts.joined(separator: " "))
  }

  static func extrasLine(
    ref: String, appName: String?, pid: pid_t, role: String, fields: Object, frame: CGRect?
  ) -> String {
    let label =
      [
        fields["title"] as? String, fields["description"] as? String,
        fields["identifier"] as? String,
      ]
      .compactMap { $0 }
      .first { !$0.isEmpty } ?? ""
    var parts = ["[\(ref)] \(appName ?? role) pid=\(pid) \(label.debugDescription)"]
    if let id = identifier(fields["identifier"] as? String, label: label) { parts.append(id) }
    if let flags = flags(fields["actions"] as? [String] ?? [], enabled: fields["enabled"] as? Bool)
    {
      parts.append(flags)
    }
    if let frame { parts.append("bounds=\(frame)") }
    return singleLine(parts.joined(separator: " "))
  }
}
