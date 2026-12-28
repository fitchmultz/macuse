import AppKit
import ApplicationServices
import os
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
  static let menuKeys = [kAXMenuItemCmdCharAttribute, kAXMenuItemCmdModifiersAttribute,
    kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemCmdGlyphAttribute]
  static let textLabels = [kAXTitleAttribute, kAXDescriptionAttribute, "AXAttributedDescription",
    kAXIdentifierAttribute]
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
    return [self[kAXTitleAttribute] as? String, description, self[kAXIdentifierAttribute] as? String,
      readValue ? self[kAXValueAttribute] as? String : nil]
  }

  func checked(_ key: String) throws -> CFTypeRef? {
    guard let (rc, _, value) = values[key] else {
      try Task.checkCancellation()
      throw RPCError(.actionFailed, "No AX read was performed for \(key).")
    }
    if rc == .noValue || rc == .attributeUnsupported { return nil }
    guard rc == .success else {
      throw RPCError(rc == .apiDisabled ? .permissionDenied : .actionFailed,
        "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
    }
    return value
  }

  func optional(_ key: String) throws -> CFTypeRef? {
    guard let (rc, _, value) = values[key] else { return nil }
    if rc == .apiDisabled {
      throw RPCError(.permissionDenied, "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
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
  var frame: CGRect? { axFrame(check: {}) { self[$0] } }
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
        .permissionDenied, "Reading \(key) returned AX error \(rc.rawValue).", axError: .apiDisabled)
    default:
      throw RPCError(
        .actionFailed, "Reading \(key) returned AX error \(rc.rawValue).", axError: rc)
    }
  }

  func children(truncation: inout TruncationTracker) -> [AXUIElement] {
    do {
      guard let raw = try checked(kAXChildrenAttribute) else { return [] }
      if let list = checkedAXElements(raw) { return list }
    } catch { /* Record an incomplete walk rather than concluding absence. */ }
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
      case text(String), number(NSNumber), attributed(String), element(AXReference), children([AXReference])
      case point(CGPoint), size(CGSize), range(CFRange)

      init?(_ raw: CFTypeRef) {
        if let element = checkedCF(raw, as: AXUIElement.self) {
          self = .element(AXReference(wrappedValue: element))
        } else if let value = checkedCF(raw, as: AXValue.self) {
          var point = CGPoint.zero, size = CGSize.zero
          if AXValueGetValue(value, .cgPoint, &point) { self = .point(point) }
          else if AXValueGetValue(value, .cgSize, &size) { self = .size(size) }
          else if let range = axRange(raw) { self = .range(range) }
          else { return nil }
        } else if let list = checkedAXElements(raw) { self = .children(list.map(AXReference.init)) }
        else if let text = raw as? String { self = .text(text) }
        else if let number = raw as? NSNumber { self = .number(number) }
        else if let rich = raw as? NSAttributedString { self = .attributed(rich.string) }
        else { return nil }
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
    range.length <= Int.max - range.location else {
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
private func axURLString(_ raw: CFTypeRef?) -> String? {
  guard let raw else { return nil }
  if let url = raw as? URL { return url.absoluteString }
  if let s = raw as? String { return s }
  return nil
}
private func dockBadge(_ raw: CFTypeRef?) -> String? {
  guard let raw else { return nil }
  if let s = raw as? String { return s }
  if let n = raw as? NSNumber { return n.stringValue }
  return String(describing: raw)
}
func submenu(of item: AXUIElement) throws -> AXUIElement? {
  try childrenAX(item).first { try readAX($0, kAXRoleAttribute) as? String == kAXMenuRole }
}
func focusedDialogWindowId(in app: AXUIElement, excluding window: NativeWindow) -> CGWindowID? {
  // AXFocusedWindow may still name the parent while its sheet owns the focused field.
  let top = axElement(app, kAXFocusedUIElementAttribute).flatMap {
    axElement($0, kAXTopLevelUIElementAttribute)
  }
  for element in [top, axElement(app, kAXFocusedWindowAttribute)].compactMap({ $0 }) {
    guard element != window.el, let id = axWindowId(for: element), id != window.id else { continue }
    if ax(element, kAXRoleAttribute) as? String == kAXSheetRole { return id }
    let subrole = ax(element, kAXSubroleAttribute) as? String
    if subrole == kAXDialogSubrole || subrole == kAXSystemDialogSubrole
      || ax(element, kAXModalAttribute) as? Bool == true
    { return id }
  }
  return nil
}

func resolveMenuCommand(path: [String], pid: pid_t) throws -> (
  el: AXUIElement, matchedPath: [String]
) {
  try Task.checkCancellation()
  guard (1...AXWalkDefaults.maximumDepth).contains(path.count) else {
    throw RPCError(.invalidArgument, "A menu path requires 1...\(AXWalkDefaults.maximumDepth) entries.")
  }
  guard var el = checkedCF(try readAX(appAX(pid), kAXMenuBarAttribute), as: AXUIElement.self)
  else { throw RPCError(.targetNotFound, "Menu bar unavailable for pid \(pid).") }
  func ellipsis(_ title: String) -> String {
    title.hasSuffix("...") ? String(title.dropLast(3)) + "…" : title
  }
  var matched = [String]()
  for (index, segment) in path.enumerated() {
    try Task.checkCancellation()
    let role = index == 0 ? kAXMenuBarItemRole : kAXMenuItemRole
    let container = try index == 0 ? el : submenu(of: el)
    var titles = [(el: AXUIElement, title: String)]()
    for child in try container.map(childrenAX) ?? [] {
      try Task.checkCancellation()
      if try readAX(child, kAXRoleAttribute) as? String == role,
        let title = try readAX(child, kAXTitleAttribute) as? String
      {
        titles.append((child, title))
      }
    }
    var matches = titles.filter { $0.title == segment }
    if matches.isEmpty { matches = titles.filter { ellipsis($0.title) == ellipsis(segment) } }
    let parent = matched.last ?? "menu bar"
    guard let item = matches.first else {
      throw RPCError(
        .targetNotFound, "No \(segment.debugDescription) under \(parent.debugDescription).")
    }
    guard matches.count == 1 else {
      throw RPCError(
        .ambiguousTarget,
        "Multiple commands match \(segment.debugDescription) under \(parent.debugDescription).",
        matches.map { $0.title })
    }
    matched.append(item.title)
    el = item.el
  }
  guard try submenu(of: el) == nil, try readAX(el, kAXEnabledAttribute) as? Bool != false,
    actionNames(el).contains(kAXPressAction)
  else {
    throw RPCError(
      .unsupportedAction, "Command is disabled, a submenu, or does not advertise AXPress.")
  }
  return (el, matched)
}

struct StoredElement {
  @AXReference var el: AXUIElement
  let role: String, enabled: Bool?, secure: Bool, inWebArea: Bool
  let pid: pid_t, birthToken: String?

  init(
    el: AXUIElement, role: String, enabled: Bool?, secure: Bool, inWebArea: Bool,
    hostPid: pid_t, remoteBirths: inout [pid_t: String?]
  ) {
    _el = AXReference(wrappedValue: el)
    self.role = role
    self.enabled = enabled
    self.secure = secure
    self.inWebArea = inWebArea
    pid = axPid(el) ?? 0
    if pid > 0 && pid != hostPid {
      if remoteBirths[pid] == nil {
        remoteBirths[pid] = .some(try? processBirthToken(pid: pid))
      }
      birthToken = remoteBirths[pid] ?? nil
    } else {
      birthToken = nil
    }
  }

  // Reuse the verified process pin rather than looking up a new birth token after the wait.
  fileprivate init(refreshing previous: Self, role: String, enabled: Bool?, secure: Bool) {
    _el = previous._el
    pid = previous.pid
    birthToken = previous.birthToken
    inWebArea = previous.inWebArea
    self.role = role
    self.enabled = enabled
    self.secure = secure
  }

  fileprivate func hasLiveProcess(hostPid: pid_t) -> Bool {
    axPid(el) == pid && (pid == hostPid || birthToken.map { processAlive(pid, birth: $0) } == true)
  }

  func validateState(_ live: AXBatch, hostPid: pid_t, access: ElementAccess) throws {
    let current = live[kAXEnabledAttribute] as? Bool
    guard hasLiveProcess(hostPid: hostPid), live.role == role, live.secure == secure,
      access == .read || current == enabled || (enabled == false && current == true)
    else {
      throw RPCError(.targetChanged, "Element process, role, security or enabled state changed.")
    }
  }
}
extension CGRect {
  var isMeasurable: Bool {
    origin.x.isFinite && origin.y.isFinite && size.width.isFinite && size.height.isFinite
      && size.width > 0 && size.height > 0
  }
  fileprivate func measuredRelative(to origin: CGPoint) -> CGRect? {
    guard isMeasurable else { return nil }
    let local = offsetBy(dx: -origin.x, dy: -origin.y)
    return local.isMeasurable ? local : nil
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
struct ObservedElement {
  let ref: String, stored: StoredElement
  @JSONPayload var fields: Object
  var record: Object { fields.merging(["ref": ref]) { _, ref in ref } }

  func changes(from before: Self) -> Object {
    var changes: Object = [:]
    for key in Set(before.fields.keys).union(fields.keys) {
      let old = (before.fields[key] ?? NSNull()) as CFTypeRef
      let new = (fields[key] ?? NSNull()) as CFTypeRef
      // Foundation can compare numeric 1 and true as equal; their JSON types differ.
      if CFGetTypeID(old) != CFGetTypeID(new) || !CFEqual(old, new) {
        changes[key] = ["before": old, "after": new]
      }
    }
    return changes
  }
}
struct WindowSnapshot {
  let pid: pid_t, birthToken: String, windowId: CGWindowID,
    windowDocument: String?, windowFrame: CGRect?
  @AXReference var windowElement: AXUIElement
  @OptionalAXReference var menuBar: AXUIElement?
  var elements: [String: StoredElement]
  @AXReference var root: AXUIElement
  let projection: AXProjection, records: [ObservedElement],
    truncated: Bool, truncatedReasons: [TruncationReason]
  // A filtered subtree can omit its own root from records. Keep its process and web
  // context so a later change probe doesn't need the original rootRef snapshot.
  var rootEntry: StoredElement? = nil
  @OptionalJSONPayload var windowMetadata: Object? = nil

  private func pins(_ w: NativeWindow) -> Bool {
    w.pid == pid && w.birth == birthToken && w.id == windowId && CFEqual(w.el, windowElement)
  }
  func pinsChild(_ child: NativeWindow) -> Bool {
    child.pid == pid && child.birth == birthToken
      && (child.id == windowId || child.parentWindowId == windowId)
  }
  func validate(_ w: NativeWindow) throws {
    guard pins(w), windowDocument == nil || w.document == windowDocument else {
      throw RPCError(
        .targetChanged, "Snapshot window, document or process identity changed. Observe again.")
    }
  }
  fileprivate func validateDiffTarget(_ w: NativeWindow, menuRoot: AXUIElement?) throws {
    // The same pinned window can navigate or move between observations.
    guard pins(w), menuBar == menuRoot else {
      throw RPCError(.targetChanged, "Diff window, process or menu bar changed. Observe again.")
    }
  }
  func validateExplicitTarget(
    _ target: Object,
    mismatchMessage: String = "Snapshot window, document or process identity changed. Observe again."
  ) throws {
    if target["windowId"] != nil {
      let explicitWid: CGWindowID = try target.integer("windowId")
      guard explicitWid == windowId else {
        throw RPCError(.targetChanged, mismatchMessage)
      }
    }
    if target["pid"] != nil {
      let explicitPid: pid_t = try target.integer("pid")
      guard explicitPid == pid else {
        throw RPCError(.targetChanged, mismatchMessage)
      }
    }
  }
  func validatePreDispatchTarget(
    target: Object, priorWindow: WindowSnapshot?, pinned: NativeWindow?,
    mismatchMessage: String = "Snapshot window, document or process identity changed. Observe again."
  ) throws {
    if let pinned {
      guard pins(pinned) else { throw RPCError(.targetChanged, mismatchMessage) }
      return
    }
    if let priorWindow {
      guard priorWindow.pid == pid && priorWindow.birthToken == birthToken
        && priorWindow.windowId == windowId
        && CFEqual(priorWindow.windowElement, windowElement)
      else { throw RPCError(.targetChanged, mismatchMessage) }
      return
    }
    try validateExplicitTarget(target, mismatchMessage: mismatchMessage)
  }
  func validatePreDispatchDiff(
    _ projection: AXProjection, menuBarScope: Bool,
    expectedRoot: AXUIElement? = nil,
    target: Object = [:], priorWindow: WindowSnapshot? = nil, pinned: NativeWindow? = nil
  ) throws {
    let mismatch = "Diff window, process or menu bar changed. Observe again."
    guard (menuBar != nil) == menuBarScope else {
      throw RPCError(.targetChanged, mismatch)
    }
    try validatePreDispatchTarget(
      target: target, priorWindow: priorWindow, pinned: pinned, mismatchMessage: mismatch)
    if let pinned, menuBarScope {
      guard menuBar == axElement(appAX(pinned.pid), kAXMenuBarAttribute) else {
        throw RPCError(.targetChanged, mismatch)
      }
    }
    let resolvedRoot = expectedRoot ?? (menuBarScope ? menuBar : windowElement)
    guard self.projection == projection, let resolvedRoot, CFEqual(self.root, resolvedRoot) else {
      throw RPCError(
        .invalidArgument, "Diff projection changed. Use the baseline filters, limits and root.")
    }
  }
  func removed(from baseline: Self) -> [Object] {
    let current = Set(records.map { $0.stored.el })
    return baseline.records.filter { !current.contains($0.stored.el) }.map(\.record)
  }
  func diff(from baseline: Self, id: String) -> (data: Object, text: String) {
    let previous = Dictionary(uniqueKeysWithValues: baseline.records.map { ($0.stored.el, $0) })
    let additionsUnknown = baseline.truncated
    let removalsUnknown = truncated || !truncatedReasons.isEmpty
    var added = [Object]()
    var changed = [Object]()
    var changedRefs = [String]()
    for item in records {
      if let before = previous[item.stored.el] {
        let changes = item.changes(from: before)
        if !changes.isEmpty {
          changed.append(["beforeRef": before.ref, "element": item.record, "changes": changes])
          changedRefs.append(item.ref)
        }
      } else {
        added.append(item.record)
      }
    }
    let removed = removalsUnknown ? [] : removed(from: baseline)
    let addedSummary =
      additionsUnknown ? "\(added.count) newly observed (baseline truncated)" : "\(added.count) added"
    let removedSummary =
      removalsUnknown
      ? "removals unknown (\(truncatedReasons.contains(.timeout) ? "timed out" : "truncated"))"
      : "\(removed.count) removed"
    let summary = "AX diff: \(addedSummary), \(removedSummary), \(changed.count) changed"
    var lines = [summary]
    if !changedRefs.isEmpty { lines.append("Changed refs: " + changedRefs.joined(separator: ", ")) }
    if baseline.truncated { lines.append("Baseline AX snapshot was truncated.") }
    if truncated { lines.append("New AX snapshot was truncated.") }
    var data: Object = [
      "fromSnapshotId": id, "baselineTruncated": baseline.truncated,
      "added": added, "removed": removed, "changed": changed,
    ]
    if additionsUnknown { data["additionsUnknown"] = true }
    if removalsUnknown { data["removalsUnknown"] = true }
    return (data, lines.joined(separator: "\n"))
  }
  func element(_ ref: String) throws -> StoredElement {
    guard let e = elements[ref] else {
      throw RPCError(.staleSnapshot, "Unknown element reference \(ref).")
    }
    return e
  }
  fileprivate func validateMembership(
    _ el: AXUIElement, _ w: NativeWindow,
    readAttributes: (AXUIElement, [String]) -> AXBatch = { AXBatch($0, $1) }
  ) throws {
    try Self.validateMembership(el, w, menuBar: menuBar, readAttributes: readAttributes)
  }
  private static func validateMembership(
    _ el: AXUIElement, _ w: NativeWindow, menuBar: AXUIElement?,
    readAttributes: (AXUIElement, [String]) -> AXBatch = { AXBatch($0, $1) }
  ) throws {
    if let menuBar {
      guard
        let live = try membershipElement(
          appAX(w.pid), kAXMenuBarAttribute, readAttributes: readAttributes),
        CFEqual(live, menuBar)
      else {
        throw RPCError(.targetChanged, "Menu bar changed.")
      }
      guard try isDescendant(el, of: live, readAttributes: readAttributes) else {
        throw RPCError(.targetChanged, "Element no longer belongs to the observed target.")
      }
    } else if CFEqual(el, w.el) {
      return
    } else {
      if let top = try membershipElement(
        el, kAXTopLevelUIElementAttribute, readAttributes: readAttributes),
        CFEqual(top, w.el)
      {
        return
      }
      if w.role == kAXWindowRole,
        let owner = try membershipElement(
          el, kAXWindowAttribute, readAttributes: readAttributes),
        CFEqual(owner, w.el)
      {
        return
      }
      guard try isDescendant(el, of: w.el, readAttributes: readAttributes) else {
        throw RPCError(.targetChanged, "Element no longer belongs to the observed target.")
      }
    }
  }
  func resolve(_ ref: String, _ w: NativeWindow, access: ElementAccess = .requireEnabled) throws
    -> StoredElement
  {
    try validate(w)
    let e = try element(ref)
    try Self.validateElement(e, w, menuBar: menuBar, access: access)
    return e
  }
  static func validateElement(
    _ e: StoredElement, _ w: NativeWindow, menuBar: AXUIElement? = nil, access: ElementAccess = .requireEnabled,
    selector: LiveActionRef? = nil, deadline: ContinuousClock.Instant? = nil
  ) throws {
    var live = AXBatch(e.el, AXBatch.identity + [kAXEnabledAttribute])
    try selector?.recheck(&live, root: w.el, deadline: deadline)
    try e.validateState(live, hostPid: w.pid, access: access)
    try validateMembership(e.el, w, menuBar: menuBar)
    if access == .requireEnabled && live[kAXEnabledAttribute] as? Bool == false {
      throw RPCError(.unsupportedAction, "Element is disabled.")
    }
  }
  func validateCropRefPreDispatch(_ ref: String, _ w: NativeWindow) throws {
    guard menuBar == nil else {
      throw RPCError(.invalidArgument, "cropRef cannot use a menu bar snapshot.")
    }
    try validate(w)
    _ = try element(ref)
    guard windowFrame == w.frame else {
      throw RPCError(
        .targetChanged, "Window frame changed since the cropRef snapshot. Observe again.")
    }
    _ = try resolve(ref, w, access: .allowDisabled)
  }
  func cropBounds(_ ref: String, _ w: NativeWindow) throws -> CGRect {
    try validateCropRefPreDispatch(ref, w)
    return try element(ref).cropBounds(in: w)
  }
}
extension StoredElement {
  fileprivate func cropBounds(in w: NativeWindow) throws -> CGRect {
    guard let frame = w.frame, frame.isMeasurable,
      let crop = axFrame(el)?.measuredRelative(to: frame.origin)
    else { throw RPCError(.captureUnavailable, "Window or cropRef has no measurable bounds.") }
    return crop
  }
}
func isDescendant(
  _ el: AXUIElement, of root: AXUIElement, expired: () -> Bool = { false }
) -> Bool {
  isDescendant(el, of: root, expired: expired) { node, _ in axElement(node, kAXParentAttribute) }
}

private func isDescendant(
  _ el: AXUIElement, of root: AXUIElement, expired: () -> Bool,
  parent: (AXUIElement, Int) throws -> AXUIElement?
) rethrows -> Bool {
  var cursor: AXUIElement? = el
  var seen = Set<AXUIElement>()
  while let node = cursor, seen.insert(node).inserted {
    if expired() { return false }
    if CFEqual(node, root) { return true }
    cursor = try parent(node, seen.count)
  }
  return false
}

private func membershipElement(
  _ el: AXUIElement, _ key: String,
  readAttributes: (AXUIElement, [String]) -> AXBatch
) throws -> AXUIElement? {
  guard
    let raw = try readAttributes(el, [key]).membershipRead(key, optional: true)
  else {
    return nil
  }
  guard let element = checkedCF(raw, as: AXUIElement.self) else {
    throw RPCError(.actionFailed, "\(key) did not contain an element.")
  }
  return element
}

private func membershipElements(
  _ el: AXUIElement, _ key: String,
  readAttributes: (AXUIElement, [String]) -> AXBatch
) throws -> [AXUIElement]? {
  guard
    let raw = try readAttributes(el, [key]).membershipRead(key, optional: false)
  else {
    return nil
  }
  guard let elements = checkedAXElements(raw) else {
    throw RPCError(.actionFailed, "\(key) did not contain elements.")
  }
  return elements
}

func isDescendant(
  _ el: AXUIElement, of root: AXUIElement, expired: () -> Bool = { false },
  readAttributes: (AXUIElement, [String]) -> AXBatch
) throws -> Bool {
  try isDescendant(el, of: root, expired: expired) { node, depth in
    guard depth <= AXWalkDefaults.maximumDepth else {
      throw RPCError(.actionFailed, "AX parent traversal exceeded the safe accessibility limit.")
    }
    return try membershipElement(node, kAXParentAttribute, readAttributes: readAttributes)
  }
}

enum SurfaceScope: String {
  case extras, dock, notifications, menus
}
struct SurfaceItem {
  let owner: SurfaceOwner, stored: StoredElement, subrole: String?
}
private func processAlive(_ pid: pid_t, birth: String) -> Bool {
  guard processExists(pid) else { return false }
  if let app = NSRunningApplication(processIdentifier: pid), app.isTerminated { return false }
  return (try? processBirthToken(pid: pid)) == birth
}
extension SurfaceOwner {
  func watchElements(element: AXUIElement? = nil) -> [AXUIElement] {
    if let element { return [root, element, appAX(pid)] }
    return [root, appAX(pid)]
  }
}
struct SurfaceSnapshot {
  let scope: SurfaceScope
  var elements: [String: SurfaceItem]
  let owners: [SurfaceOwner]
  let captureElements: [AXReference]

  init(
    scope: SurfaceScope, elements: [String: SurfaceItem], owners: [SurfaceOwner] = [],
    captureElements: [AXReference] = []
  ) {
    self.scope = scope
    self.elements = elements
    self.owners = owners
    self.captureElements = captureElements
  }

  var uniqueOwners: [SurfaceOwner] {
    var result = [SurfaceOwner]()
    func appendUnique(_ owner: SurfaceOwner) {
      if !result.contains(where: { $0.pid == owner.pid && CFEqual($0.root, owner.root) }) {
        result.append(owner)
      }
    }
    for owner in owners { appendUnique(owner) }
    for item in elements.values { appendUnique(item.owner) }
    return result
  }

  func settleWatchTargets(filterParams p: Object) throws -> [(pid: pid_t, elements: [AXUIElement])] {
    let filterPid: pid_t? = try p["pid"] == nil ? nil : p.integer("pid")
    let filterApp = try p["app"].map { _ in try p.string("app") }
    if let filterApp, filterApp.isEmpty {
      throw RPCError(.invalidArgument, "Empty app selector.")
    }
    let discovery = Discovery()
    var matched = [(pid: pid_t, elements: [AXUIElement])]()
    for owner in uniqueOwners {
      if let filterPid, owner.pid != filterPid { continue }
      guard processAlive(owner.pid, birth: owner.birth) else { continue }
      if let filterApp, (try? discovery.resolveApp(["app": filterApp, "pid": owner.pid])) == nil {
        continue
      }
      matched.append((pid: owner.pid, elements: owner.watchElements()))
    }
    if !matched.isEmpty { return matched }
    switch scope {
    case .dock:
      if let pid = try? discovery.dockApp().processIdentifier {
        return [(pid: pid, elements: [appAX(pid)])]
      }
    case .notifications:
      if let pid = try? discovery.notificationCenterApp().processIdentifier {
        return [(pid: pid, elements: [appAX(pid)])]
      }
    case .extras, .menus:
      if p["pid"] != nil || p["app"] != nil,
        let pid = try? discovery.resolveApp(p).processIdentifier
      {
        return [(pid: pid, elements: [appAX(pid)])]
      }
    }
    return []
  }

  func resolve(_ ref: String, pidFilter: pid_t?, access: ElementAccess = .requireEnabled) throws -> SurfaceItem {
    guard let item = elements[ref] else {
      throw RPCError(.staleSnapshot, "Unknown \(scope.rawValue) ref \(ref).")
    }
    let owner = item.owner
    try validateOwner(owner, pidFilter: pidFilter)
    let entry = item.stored
    let live = AXBatch(entry.el, AXBatch.identity + [kAXEnabledAttribute])
    let enabled = try live.optional(kAXEnabledAttribute) as? Bool
    _ = try live.checked(kAXRoleAttribute)
    guard try live.optional(kAXSubroleAttribute) as? String == item.subrole
    else { throw RPCError(.targetChanged, "Surface element identity or state changed.") }
    try entry.validateState(live, hostPid: owner.pid, access: access)
    try validateMembership(item)
    if access == .requireEnabled && enabled == false {
      throw RPCError(.unsupportedAction, "Surface element is disabled.")
    }
    return item
  }
  func validateOwner(_ owner: SurfaceOwner, pidFilter: pid_t?) throws {
    guard pidFilter == nil || pidFilter == owner.pid else {
      throw RPCError(.targetChanged, "Surface item belongs to a different process.")
    }
    guard processAlive(owner.pid, birth: owner.birth) else {
      throw RPCError(.targetChanged, "Surface owner process changed or exited. Observe again.")
    }
  }
  fileprivate func validateMembership(
    _ item: SurfaceItem, direct: Bool = false, ancestors: [AXUIElement]? = nil,
    readAttributes: (AXUIElement, [String]) -> AXBatch = { AXBatch($0, $1) }
  ) throws {
    let owner = item.owner
    let entry = item.stored
    func belongs() throws -> Bool {
      if let ancestors { return ancestors.last == owner.root }
      return try isDescendant(entry.el, of: owner.root, readAttributes: readAttributes)
    }
    func mapReadError(_ error: RPCError, _ message: String) -> RPCError {
      switch error.axError {
      case .cannotComplete, .failure:
        return error
      case .apiDisabled:
        return RPCError(.permissionDenied, error.message, axError: .apiDisabled)
      case .invalidUIElement:
        return RPCError(.targetChanged, message, axError: error.axError)
      default:
        return error
      }
    }
    switch scope {
    case .extras:
      let message = "Extras item or its owner changed. Observe again."
      guard
        let root = try membershipElement(
          appAX(owner.pid), kAXExtrasMenuBarAttribute, readAttributes: readAttributes),
        CFEqual(root, owner.root)
      else {
        throw RPCError(.targetChanged, message)
      }
      let found: Bool
      if direct {
        found = try belongs()
      } else {
        do {
          found = try extrasItems(under: root).contains(where: { CFEqual($0, entry.el) })
        } catch let error as RPCError {
          throw mapReadError(error, message)
        }
      }
      guard found else {
        throw RPCError(.targetChanged, "Extras item or its owner changed. Observe again.")
      }
    case .dock:
      let message = "Dock item or Dock list changed. Observe again."
      let lists: [AXUIElement]?
      do {
        lists = try membershipElements(
          appAX(owner.pid), kAXChildrenAttribute, readAttributes: readAttributes)
      } catch let error as RPCError {
        throw mapReadError(error, message)
      }
      guard lists?.contains(where: { CFEqual($0, owner.root) }) == true else {
        throw RPCError(.targetChanged, message)
      }
      let listed =
        direct
        ? try belongs()
        : try membershipElements(
          owner.root, kAXChildrenAttribute, readAttributes: readAttributes
        )?.contains(where: { CFEqual($0, entry.el) }) == true
      guard listed else {
        throw RPCError(.targetChanged, message)
      }
    case .notifications:
      let message = "Notification Center surface changed. Observe again."
      let ncApp = appAX(owner.pid)
      var ncWindows = [AXUIElement]()
      var readError: RPCError?
      var provedBySource = false
      func readContainer(_ key: String) {
        guard !provedBySource else { return }
        do {
          ncWindows = try membershipElements(ncApp, key, readAttributes: readAttributes) ?? []
          if ncWindows.contains(where: { CFEqual($0, owner.root) }) {
            provedBySource = true
          }
        } catch let error as RPCError {
          if readError == nil { readError = error }
        } catch {
          if readError == nil {
            readError = RPCError(.actionFailed, String(describing: error))
          }
        }
      }
      do {
        readContainer(kAXWindowsAttribute)
        if !provedBySource { readContainer(kAXChildrenAttribute) }
        if provedBySource {
          let isMember = CFEqual(entry.el, owner.root) ? true : try belongs()
          guard isMember else { throw RPCError(.targetChanged, message) }
        } else if let readError {
          throw mapReadError(readError, message)
        } else {
          throw RPCError(.targetChanged, message)
        }
      } catch let error as RPCError where error.code != .targetChanged {
        throw mapReadError(error, message)
      }
    case .menus:
      let message = "Menu closed or changed. Observe again."
      do {
        let rootAttrs = readAttributes(owner.root, AXBatch.identity + AXBatch.geometry)
        guard try rootAttrs.checked(kAXRoleAttribute) as? String == kAXMenuRole else {
          throw RPCError(.targetChanged, message)
        }
        let rootFrame = try rootAttrs.checkedFrame()
        guard rootFrame?.isMeasurable == true else {
          throw RPCError(.targetChanged, message)
        }
        if !CFEqual(entry.el, owner.root) {
          guard try belongs() else { throw RPCError(.targetChanged, message) }
          let parentMenu: AXUIElement?
          if let ancestors {
            parentMenu = ancestors.first
          } else {
            parentMenu = try membershipElement(
              entry.el, kAXParentAttribute, readAttributes: readAttributes)
          }
          if let parentMenu {
            let parentAttrs = readAttributes(parentMenu, AXBatch.identity + AXBatch.geometry)
            if try parentAttrs.checked(kAXRoleAttribute) as? String == kAXMenuRole {
              let parentFrame = try parentAttrs.checkedFrame()
              if parentFrame?.isMeasurable != true {
                throw RPCError(.targetChanged, "Submenu closed or changed. Observe again.")
              }
            }
          }
        }
      } catch let error as RPCError where error.code != .targetChanged {
        throw mapReadError(error, message)
      }
    }
  }
}
enum Snapshot {
  case window(WindowSnapshot)
  case surface(SurfaceSnapshot)

  func requireWindow() throws -> WindowSnapshot {
    guard case .window(let w) = self else {
      throw RPCError(.invalidArgument, "Window operation cannot use a surface snapshot.")
    }
    return w
  }
}
// Hold AX references locally while asynchronous capture finishes. Only
// delivered observations should occupy a slot in the shared snapshot store.
struct PendingObservation {
  var fields: Object
  var snapshot: Snapshot?

  func withAXText() -> Self {
    var result = self
    result.fields["axText"] = result.fields.removeValue(forKey: "text")
    return result
  }

  mutating func attachScreenshot(_ image: Object) {
    var screenshot = image
    fields["ocr"] = screenshot.removeValue(forKey: "ocr")
    fields["screenshot"] = screenshot.isEmpty ? nil : screenshot
  }

  @MainActor func retain(in store: SnapshotStore) throws -> Object {
    try Task.checkCancellation()
    var result = fields
    if let snapshot { result["snapshotId"] = store.retain(snapshot) }
    return result
  }
}

@MainActor final class SnapshotStore {
  private var snapshots: [(id: String, target: Snapshot)] = []

  // A parallel observation can evict a source between read steps or before observeAfter.
  // Hold just the batch's inputs locally without extending their session lifetime.
  func actionInputs(for request: RPCRequest, observeOptions: Object) -> SnapshotStore {
    guard request.isRead else { return self }
    let ids = [
      request.params["snapshotId"], observeOptions["snapshotId"], observeOptions["diffFromSnapshotId"],
    ].compactMap { $0 as? String }
    guard !ids.isEmpty else { return self }
    let inputs = SnapshotStore()
    inputs.snapshots = snapshots.filter { ids.contains($0.id) }
    return inputs
  }

  func get(_ id: String) throws -> Snapshot {
    guard let s = snapshots.first(where: { $0.id == id }) else {
      throw RPCError(.staleSnapshot, "Snapshot expired or unknown. Observe again.")
    }
    return s.target
  }
  func retain(_ snapshot: Snapshot) -> String {
    let id = UUID().uuidString
    snapshots.append((id, snapshot))
    // Bound retained AXUIElement IPC handles in long sessions while keeping recent multi-window snapshots alive.
    if snapshots.count > 64 { snapshots.removeFirst() }
    return id
  }
  func clear() -> Int {
    let count = snapshots.count
    snapshots.removeAll()
    return count
  }
}
struct AXWithin: Hashable {
  let role: String, text: String, matchMode: TextMatchMode

  init(_ raw: Any) throws {
    guard let fields = raw as? Object,
      fields.keys.allSatisfy({ ["role", "text", "matchMode"].contains($0) }),
      let role = fields["role"] as? String, !role.isEmpty,
      let text = fields["text"] as? String, !text.isEmpty
    else { throw RPCError(.invalidArgument, "within requires a nonempty role and text.") }
    self.role = role
    self.text = text
    matchMode = try TextMatchMode(fields["matchMode"] ?? "exact")
  }
}

/// Local to one probe. AXChildren can expose a cell through both its row and its column;
/// use the actual AXParent chain, batched with the regular walk, to qualify a control.
struct AXScopeScan {
  let root: AXUIElement
  let deadline: ContinuousClock.Instant?
  let now: () -> ContinuousClock.Instant
  var batches = [AXUIElement: AXBatch]()
  let readAttributes: (AXUIElement, [String]) -> AXBatch
  private var results = [AXWithin: [AXUIElement: Result<Bool, Error>]]()

  init(
    root: AXUIElement, deadline: ContinuousClock.Instant?,
    now: @escaping () -> ContinuousClock.Instant = { .now },
    readAttributes: @escaping (AXUIElement, [String]) -> AXBatch = AXBatch.init
  ) {
    self.root = root
    self.deadline = deadline
    self.now = now
    self.readAttributes = readAttributes
  }

  mutating func attributes(_ el: AXUIElement) -> AXBatch {
    if let attrs = batches[el] { return attrs }
    setAXMessagingTimeout(el, 2)
    let attrs = readAttributes(el, AXBatch.identity + [kAXChildrenAttribute, kAXParentAttribute])
    batches[el] = attrs
    return attrs
  }

  private func checkDeadline() throws {
    try Task.checkCancellation()
    if let deadline, now() >= deadline {
      throw RPCError(.targetNotFound, "Timed out reading the enclosing element.")
    }
  }

  fileprivate mutating func ancestors(of element: AXUIElement) throws -> [AXUIElement]? {
    var cursor = element
    var seen = Set<AXUIElement>()
    var ancestors = [AXUIElement]()
    while cursor != root {
      try checkDeadline()
      guard let raw = try attributes(cursor).checked(kAXParentAttribute) else { return nil }
      guard seen.count < AXWalkDefaults.maximumDepth, seen.insert(cursor).inserted,
        let parent = checkedCF(raw, as: AXUIElement.self)
      else { throw RPCError(.targetNotFound, "Cannot verify the enclosing element.") }
      cursor = parent
      ancestors.append(cursor)
    }
    return ancestors
  }

  private mutating func requiredAncestors(of element: AXUIElement) throws -> [AXUIElement] {
    guard let path = try ancestors(of: element) else {
      throw RPCError(.targetNotFound, "Cannot verify the enclosing element.")
    }
    return path
  }

  mutating func matches(_ scope: AXWithin, element: AXUIElement) throws -> Bool {
    try matches(scope, ancestors: requiredAncestors(of: element))
  }

  fileprivate mutating func matches(_ scope: AXWithin, ancestors: [AXUIElement]) throws -> Bool {
    for ancestor in ancestors {
      guard let role = try attributes(ancestor).checked(kAXRoleAttribute) as? String else {
        throw RPCError(.targetNotFound, "Cannot verify the enclosing role.")
      }
      guard role == scope.role else { continue }
      if results[scope]?[ancestor] == nil {
        let result = Result { try containsText(scope, under: ancestor) }
        results[scope, default: [:]][ancestor] = result
      }
      if try results[scope]?[ancestor]?.get() == true { return true }
    }
    return false
  }

  // A label may follow the candidate in a sibling cell. Read ahead only in the
  // requested container and reuse both the attributes and the result for later hits.
  private mutating func containsText(_ scope: AXWithin, under ancestor: AXUIElement) throws -> Bool {
    var pending = [(ancestor, 0)]
    var seen = Set<AXUIElement>()
    var truncated = false
    while let (el, depth) = pending.popLast() {
      try checkDeadline()
      if depth > AXWalkDefaults.maximumDepth {
        truncated = true
        continue
      }
      guard seen.insert(el).inserted else { continue }
      if seen.count > AXWalkDefaults.filteredVisitLimit {
        truncated = true
        break
      }
      var attrs = attributes(el)
      guard try attrs.checked(kAXRoleAttribute) is String else {
        throw RPCError(.targetNotFound, "Cannot verify the enclosing text.")
      }
      let strings = try attrs.selectorText()
      batches[el] = attrs
      if matchesText(strings, query: scope.text, mode: scope.matchMode, caseSensitive: true),
        try el == ancestor || requiredAncestors(of: el).contains(ancestor)
      {
        return true
      }
      if let raw = try attrs.checked(kAXChildrenAttribute) {
        guard let children = checkedAXElements(raw) else {
          throw RPCError(.targetNotFound, "Cannot verify the enclosing children.")
        }
        let remaining = AXWalkDefaults.filteredVisitLimit - pending.count
        if children.count > remaining { truncated = true }
        for child in children.prefix(remaining).reversed() {
          pending.append((child, depth + 1))
        }
      }
    }
    if truncated {
      throw RPCError(.targetNotFound, "Could not verify the enclosing text within the AX walk budget.")
    }
    return false
  }
}

struct WaitPredicate {
  static let elementKinds: Set<String> = [
    "element_present", "element_absent", "element_value", "element_enabled",
  ]
  static let windowTextKinds: Set<String> = ["window_title", "window_url"]
  static let ocrKinds: Set<String> = ["ocr_present", "ocr_absent"]
  static let legacyTextKinds: Set<String> = ["title_contains", "document_contains"]
  static let windowKinds: Set<String> = [
    "window_present", "window_absent", "title_contains", "document_contains",
    "window_title", "window_url", "ui_changed",
  ]
  static let leafKinds: Set<String> = elementKinds.union(windowKinds).union(ocrKinds)

  let kind: String, role: String?, title: String?, text: String?, matchMode: TextMatchMode
  private let expected: JSONValue?
  var value: Any? { expected?.foundation }
  var comparesValue: Bool { kind == "element_value" || (kind == "element_absent" && expected != nil) }
  let within: AXWithin?
  let ocr: OCRQuery?

  var isElementKind: Bool { Self.elementKinds.contains(kind) }

  init(_ condition: Object, kind: String) throws {
    guard Self.leafKinds.contains(kind) else {
      if kind == "anyOf" {
        throw RPCError(.invalidArgument, "Nested anyOf wait conditions are not allowed.")
      }
      throw RPCError(.invalidArgument, "Unknown wait condition \(kind).")
    }
    guard condition["conditions"] == nil else {
      throw RPCError(.invalidArgument, "conditions is only supported when kind is \"anyOf\".")
    }
    guard condition["changeCount"] == nil else {
      throw RPCError(.invalidArgument, "changeCount requires a clipboard_changed wait.")
    }
    self.kind = kind
    if Self.ocrKinds.contains(kind) {
      for field in condition.keys
        where !["kind", "text", "matchMode", "sameRowAs", "sameColumnAs"].contains(field)
      {
        throw RPCError(.invalidArgument, "\(kind) does not support condition.\(field).")
      }
      let query = try OCRQuery(condition, textKey: "text")
      ocr = query
      text = query.text
      matchMode = query.mode
      role = nil
      title = nil
      expected = nil
      within = nil
      return
    }
    ocr = nil
    if condition["sameRowAs"] != nil || condition["sameColumnAs"] != nil {
      throw RPCError(.invalidArgument, "sameRowAs and sameColumnAs require an OCR wait condition.")
    }
    if condition["within"] != nil && !Self.elementKinds.contains(kind) {
      throw RPCError(.invalidArgument, "within is only supported for element_* conditions.")
    }
    within = try condition["within"].map(AXWithin.init)
    role = try condition["role"].map { _ in try condition.string("role") }
    title = try condition["title"].map { _ in try condition.string("title") }
    text = try condition["text"].map { _ in try condition.string("text") }
    if Self.windowTextKinds.contains(kind) {
      guard let text, !text.isEmpty else {
        throw RPCError(
          .invalidArgument, "condition.kind: \"\(kind)\" requires a non-empty text string.")
      }
    } else if Self.legacyTextKinds.contains(kind) {
      guard text != nil else {
        throw RPCError(.invalidArgument, "Expected condition text.")
      }
    }
    if condition["matchMode"] != nil {
      guard Self.elementKinds.contains(kind) || Self.windowTextKinds.contains(kind) else {
        throw RPCError(
          .invalidArgument,
          "condition.matchMode is only supported for element_*, ocr_*, window_title, and window_url wait conditions."
        )
      }
      guard text != nil else {
        throw RPCError(.invalidArgument, "condition.matchMode requires condition.text.")
      }
      matchMode = try TextMatchMode(condition["matchMode"])
    } else {
      matchMode = .contains
    }
    expected = condition["value"].flatMap(JSONValue.init)
    if kind == "element_value", value == nil {
      throw RPCError(.invalidArgument, "element_value needs value.")
    }
  }

  func accepts(role: String) -> Bool {
    self.role == nil || self.role == role
  }

  func matches(title: String?, desc: String?, id: String?, value: Any?, enabled: Bool?) -> Bool {
    if let wanted = self.title, wanted != title { return false }
    if let text,
      !matchesText(
        [title, desc, id, value as? String], query: text, mode: matchMode, caseSensitive: true)
    {
      return false
    }
    if comparesValue { return sameValue(self.value, value) }
    return kind != "element_enabled" || enabled == true
  }

  func checkMiss(_ attrs: AXBatch) throws {
    // A readable title mismatch alone rules out this element. Otherwise a failed
    // label or value read can hide a text match and cannot prove absence.
    if let title, title != attrs[kAXTitleAttribute] as? String {
      try attrs.checkSelectorMetadata(kAXTitleAttribute)
    } else if text != nil || comparesValue {
      if text != nil {
        for key in AXBatch.textLabels { try attrs.checkSelectorMetadata(key) }
      }
      try attrs.checkSelectorMetadata(kAXSubroleAttribute)
      if attrs.canReadValue { _ = try attrs.checked(kAXValueAttribute) }
    }
  }

  func matchesWindowText(_ candidate: String?) -> Bool {
    guard let text, !text.isEmpty else { return false }
    return matchesText([candidate], query: text, mode: matchMode, caseSensitive: true)
  }
}

struct ParsedWaitBranch {
  let index: Int
  @JSONPayload var raw: Object
  let predicate: WaitPredicate
  let snapshotId: String?
  let ref: String?

  var childRole: String? {
    (predicate.kind == "window_present" || predicate.kind == "window_absent")
      && [kAXSheetRole, kAXPopoverRole].contains(predicate.role ?? "") ? predicate.role : nil
  }
}

struct ParsedWaitCondition {
  private static let anyOfDisallowedFields = [
    "text", "matchMode", "role", "title", "value", "ref", "snapshotId", "within",
    "sameRowAs", "sameColumnAs", "childRole", "changeCount",
  ]

  let isAnyOf: Bool
  let branches: [ParsedWaitBranch]
  let clipboard: ClipboardWait?

  var containsOCR: Bool {
    branches.contains { $0.predicate.ocr != nil }
  }

  var allElementKinds: Bool {
    branches.allSatisfy { $0.predicate.isElementKind }
  }

  init(_ condition: Object) throws {
    let kind = try condition.string("kind")
    clipboard = try ClipboardWait(condition)
    if clipboard != nil {
      isAnyOf = false
      branches = []
    } else if kind == "anyOf" {
      for field in Self.anyOfDisallowedFields where condition[field] != nil {
        throw RPCError(
          .invalidArgument,
          "condition.kind: \"anyOf\" only accepts conditions (move \(field) into condition.conditions)."
        )
      }
      guard let rawConditions = condition["conditions"] as? [Any] else {
        throw RPCError(.invalidArgument, "condition.kind: \"anyOf\" requires a conditions array.")
      }
      guard rawConditions.count >= 2 else {
        throw RPCError(
          .invalidArgument, "condition.kind: \"anyOf\" requires at least two leaf conditions.")
      }
      var parsed = [ParsedWaitBranch]()
      parsed.reserveCapacity(rawConditions.count)
      for (index, item) in rawConditions.enumerated() {
        guard let sub = item as? Object else {
          throw RPCError(.invalidArgument, "condition.conditions[\(index)] must be an object.")
        }
        let subKind = try sub.string("kind")
        let predicate = try WaitPredicate(sub, kind: subKind)
        let subSnap = try sub["snapshotId"].map { _ in try sub.string("snapshotId") }
        let subRef = try sub["ref"].map { _ in try sub.string("ref") }
        parsed.append(
          ParsedWaitBranch(
            index: index, raw: sub, predicate: predicate, snapshotId: subSnap, ref: subRef))
      }
      self.isAnyOf = true
      self.branches = parsed
    } else {
      let predicate = try WaitPredicate(condition, kind: kind)
      let subSnap = try condition["snapshotId"].map { _ in try condition.string("snapshotId") }
      let subRef = try condition["ref"].map { _ in try condition.string("ref") }
      self.isAnyOf = false
      self.branches = [
        ParsedWaitBranch(
          index: 0, raw: condition, predicate: predicate, snapshotId: subSnap, ref: subRef)
      ]
    }
  }

  func validateCaptureArgs(_ p: Object) throws -> String? {
    guard p["cropRect"] == nil, p["cropRef"] == nil, p["annotate"] == nil else {
      throw RPCError(.invalidArgument, "Wait does not support cropRect, cropRef, or annotate.")
    }
    let savePath = try p["saveImagePath"].map { _ in try p.string("saveImagePath") }
    if let savePath, savePath.isEmpty {
      throw RPCError(.invalidArgument, "saveImagePath must be non-empty.")
    }
    let capture = try CaptureRequest(p)
    if capture.requested && branches.allSatisfy({ $0.predicate.kind == "window_absent" }) {
      throw RPCError(
        .invalidArgument,
        "Capture requires at least one condition other than window_absent.")
    }
    return savePath
  }

  func validateSurfaceScope(_ scope: SurfaceScope, target: Object) throws {
    guard allElementKinds else {
      throw RPCError(.invalidArgument, "Non-window scopes require element_* wait conditions.")
    }
    try validateSurfaceObserveArgs(scope, target)
  }
}

struct IndexedWaitPredicate {
  let index: Int
  let predicate: WaitPredicate
}

struct MultiWaitResult {
  let matches: [Int: WaitMatch]
  let eliminated: Set<Int>
  let truncated: Bool
  let truncatedReasons: [TruncationReason]
  let visitedCount: Int
  var lazyWebPending = false
  var prefix: [AXUIElement: AXBatch]?

  func winner(in entries: [IndexedWaitPredicate]) -> (index: Int, match: WaitMatch)? {
    for entry in entries {
      if entry.predicate.kind == "element_absent" {
        if !eliminated.contains(entry.index) && !truncated && !lazyWebPending {
          return (entry.index, WaitMatch(visitedCount: visitedCount))
        }
      } else if let hit = matches[entry.index] {
        return (
          entry.index,
          WaitMatch(fields: hit.fields, element: hit.element, visitedCount: visitedCount))
      }
    }
    return nil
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

  fileprivate static func shortcut(_ fields: Object) -> String? {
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

  fileprivate static func identifier(_ id: String?, label: String?) -> String? {
    guard let id, !id.isEmpty, id != label else { return nil }
    return "id=\(id.debugDescription)"
  }

  fileprivate static func sanitizeFlag(_ flag: String) -> String {
    guard flag.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    else {
      return flag
    }
    return String(flag.debugDescription.dropFirst().dropLast())
  }

  fileprivate static func flags(_ flags: [String], enabled: Bool?) -> String? {
    let allFlags = flags.map(sanitizeFlag) + (enabled == false ? ["disabled"] : [])
    return allFlags.isEmpty ? nil : "(\(allFlags.joined(separator: ", ")))"
  }

  fileprivate static func singleLine(_ text: String) -> String {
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
    let label = (fields["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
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
      [fields["title"] as? String, fields["description"] as? String, fields["identifier"] as? String]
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

struct Tree {
  private static let textRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField",
  ]
  private static let interactiveRoles: Set<String> = [
    "AXButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXLink", "AXTab",
    "AXMenuItem", "AXSlider", "AXPopUpButton", "AXComboBox", "AXSearchField",
  ]
  private static let wrapperRoles: Set<String> = ["AXGroup", "AXSplitGroup", "AXScrollArea"]

  let projection: AXProjection, focused: AXUIElement?, menu: Bool, renderLines: Bool
  let markWindow: (root: AXUIElement, origin: CGPoint)?
  let hostPid: pid_t
  private var remoteBirths = [pid_t: String?]()
  let waitPredicates: [IndexedWaitPredicate]
  let liveRef: LiveActionRef?
  var liveMatches = [StoredElement]()
  var waitIndexCap: Int
  var waitMatches = [Int: WaitMatch]()
  var waitEliminated = Set<Int>()
  private(set) var projectedCount = 0
  let refOffset: Int, maxRecords: Int, visitLimit: Int
  let deadline: ContinuousClock.Instant?
  let now: @Sendable () -> ContinuousClock.Instant
  // Only wait probes that may deliver an observation keep their visited prefix.
  // Replay uses the same children/attributes and reads only missing projection fields.
  var waitPrefix: [AXUIElement: AXBatch]?
  var cachedPrefix = [AXUIElement: AXBatch]()
  private var scopeScan: AXScopeScan?
  var records = [ObservedElement](), lines = [String](), seen = Set<AXUIElement>(),
    marks = [ScreenshotMark]()
  var focusedRef: String?, truncation = TruncationTracker(), emptyWebArea = false,
    sawPopulatedWebArea = false, sawBrowserChrome = false, lazyWebPending = false,
    validateLabelReads = false
  private var refreshEmptyWebArea: (@Sendable (AXUIElement) -> AXBatch)?
  private var rendererReady: Bool {
    guard refreshEmptyWebArea != nil else { return sawPopulatedWebArea }
    return (sawPopulatedWebArea || emptyWebArea) && !lazyWebPending
  }
  var truncated: Bool { truncation.isTruncated }
  var truncatedReasons: [TruncationReason] { truncation.reasons }
  var visitedCount: Int { seen.count }
  var hasWaitPredicates: Bool { liveRef != nil || !waitPredicates.isEmpty }
  var hasUndecidedWaitPredicate: Bool {
    if liveRef != nil { return liveMatches.count < 2 }
    return waitPredicates.contains { entry in
      entry.index < waitIndexCap
        && waitMatches[entry.index] == nil
        && !waitEliminated.contains(entry.index)
    }
  }
  var stopped: Bool {
    (hasWaitPredicates && !hasUndecidedWaitPredicate) || truncation.reasons.contains(.timeout)
  }

  init(
    projection: AXProjection, focused: AXUIElement?, menu: Bool, renderLines: Bool,
    markWindow: (root: AXUIElement, origin: CGPoint)?, hostPid: pid_t,
    predicate: WaitPredicate? = nil, liveRef: LiveActionRef? = nil,
    waitPredicates: [IndexedWaitPredicate]? = nil,
    waitIndexCap: Int = Int.max,
    refOffset: Int = 0, maxRecords: Int? = nil, visitLimit: Int? = nil,
    deadline: ContinuousClock.Instant? = nil,
    now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
  ) {
    self.projection = projection
    self.focused = focused
    self.menu = menu
    self.renderLines = renderLines
    self.markWindow = markWindow
    self.hostPid = hostPid
    let predicates =
      waitPredicates ?? predicate.map { [IndexedWaitPredicate(index: 0, predicate: $0)] } ?? []
    self.waitPredicates = predicates
    self.liveRef = liveRef
    self.waitIndexCap = waitIndexCap
    self.refOffset = refOffset
    self.maxRecords = maxRecords ?? projection.maxElements
    self.visitLimit =
      visitLimit ?? projection.effectiveVisitLimit(hasPredicate: liveRef != nil || !predicates.isEmpty)
    self.deadline = deadline
    self.now = now
  }

  private mutating func expired() -> Bool {
    if Task.isCancelled { return true }
    if let deadline, now() >= deadline {
      truncation.record(.timeout)
      return true
    }
    return false
  }

  mutating func checkBudget() -> Bool {
    if projectedCount >= maxRecords {
      truncation.record(.maxElements)
      return true
    }
    if seen.count >= visitLimit {
      truncation.record(.visitLimit)
      return true
    }
    return expired()
  }

  mutating func walk(
    _ el: AXUIElement, depth: Int, indent: Int, web: Bool, selectableRows: Bool = false
  ) {
    guard !stopped else { return }
    if checkBudget() { return }
    guard seen.insert(el).inserted else { return }
    if depth == 0, liveRef?.within != nil || waitPredicates.contains(where: { $0.predicate.within != nil }) {
      scopeScan = AXScopeScan(root: el, deadline: deadline, now: now)
      scopeScan?.batches = cachedPrefix
    }
    let outerTablesOnly = if case .outerTable = liveRef?.query { true } else { false }
    var base: AXBatch
    if let cached = scopeScan?.attributes(el) ?? cachedPrefix[el] {
      base = cached
    } else {
      setAXMessagingTimeout(el, 2)
      base = AXBatch(el, outerTablesOnly ? AXBatch.identity : AXBatch.identity + [kAXChildrenAttribute])
    }
    guard !expired() else { return }
    guard let role = base.role else {
      waitPrefix?[el] = base
      truncation.record(.axError)
      return
    }
    // Asking for AXChildren on a table can materialize thousands of rows.
    // Only implicit row targets stop at the table itself; sibling branches still count.
    let isTableOrOutline = isAXTableRole(role)
    if outerTablesOnly && !isTableOrOutline {
      base.read([kAXChildrenAttribute])
      guard !expired() else { return }
    }
    var children = outerTablesOnly && isTableOrOutline ? [] : base.children(truncation: &truncation)
    let inWeb = web || role == "AXWebArea"
    if role == "AXTabGroup" || role == "AXTab" || role == "AXTabButton"
      || (!inWeb && role == kAXToolbarRole)
    {
      sawBrowserChrome = true
    }
    if role == "AXWebArea" {
      if children.isEmpty, let refreshEmptyWebArea {
        // Chromium initially publishes an empty placeholder. Read children again
        // alongside AXLoaded: the renderer may have appeared since the first read.
        let refreshed = refreshEmptyWebArea(el)
        guard !expired() else { return }
        children = refreshed.children(truncation: &truncation)
        if children.isEmpty && refreshed[kAXLoadedAttribute] as? Bool != true {
          lazyWebPending = true
        }
      }
      if children.isEmpty {
        emptyWebArea = true
      } else {
        sawPopulatedWebArea = true
      }
    }
    // Tables and rows aren't compact wrappers. Only filters and marks need their selectability.
    let tableSelectable = liveRef == nil && isTableOrOutline
      && (projection.interactiveOnly || markWindow != nil) && isSettable(el, kAXSelectedRowsAttribute)
    let childSelectableRows = isTableOrOutline ? tableSelectable : selectableRows
    let visible = project(
      el, role: role, inWeb: inWeb, childCount: children.count, indent: indent,
      selectableRows: selectableRows, base: base, tableSelectable: tableSelectable)
    if stopped || Task.isCancelled { return }
    if depth == projection.maxDepth {
      if !children.isEmpty { truncation.record(.maxDepth) }
      return
    }
    for child in children {
      if stopped || Task.isCancelled || checkBudget() { break }
      walk(
        child, depth: depth + 1, indent: indent + (visible ? 1 : 0), web: inWeb,
        selectableRows: childSelectableRows)
    }
  }

  private mutating func qualifies(_ scope: AXWithin?, element: AXUIElement) -> Bool {
    guard let scope else { return true }
    do {
      return try scopeScan?.matches(scope, element: element) == true
    } catch {
      if !expired() { truncation.record(.axError) }
      return false
    }
  }

  mutating func project(
    _ el: AXUIElement, role: String, inWeb: Bool, childCount: Int,
    indent: Int, selectableRows: Bool, base: AXBatch? = nil, tableSelectable: Bool = false
  ) -> Bool {
    var attrs = base ?? AXBatch(el, AXBatch.identity)
    if let liveRef {
      // Lookup needs neither presentation attributes nor a retained snapshot.
      do {
        let matched = try liveRef.matches(&attrs)
        scopeScan?.batches[el] = attrs
        if matched, qualifies(liveRef.within, element: el) {
          liveMatches.append(StoredElement(
            el: el, role: role, enabled: attrs[kAXEnabledAttribute] as? Bool, secure: attrs.secure,
            inWebArea: inWeb, hostPid: hostPid, remoteBirths: &remoteBirths))
        }
      } catch { truncation.record(.axError) }
      return false
    }
    defer { waitPrefix?[el] = attrs }
    let candidates = waitPredicates.filter { entry in
      entry.index < waitIndexCap && waitMatches[entry.index] == nil
        && !waitEliminated.contains(entry.index) && entry.predicate.accepts(role: role)
    }
    if hasWaitPredicates && candidates.isEmpty { return false }
    if let wantedRole = projection.role, role != wantedRole { return false }
    let subrole = attrs.subrole
    let secure = isSecureAXRole(role, subrole)
    let canReadValue = !secure && attrs.canReadValue
    // Role/subrole hits can go straight to the full batch. Otherwise filter before
    // probing selection support (a separate AX round trip) or reading presentation state.
    let needsQueryText = projection.query != nil
      && !projection.filter.matches(role: role, candidates: [role, subrole])
    var matchedEntries = [IndexedWaitPredicate]()
    if needsQueryText || hasWaitPredicates {
      let needsText = needsQueryText || candidates.contains { $0.predicate.text != nil }
      var needed = needsText ? AXBatch.labels : []
      if !needsText {
        if candidates.contains(where: { $0.predicate.title != nil }) { needed.append(kAXTitleAttribute) }
        if candidates.contains(where: { $0.predicate.kind == "element_enabled" }) {
          needed.append(kAXEnabledAttribute)
        }
      }
      if canReadValue && (needsText || candidates.contains { $0.predicate.comparesValue }) {
        needed.append(kAXValueAttribute)
      }
      attrs.read(needed)
      guard !expired() else { return false }
      scopeScan?.batches[el] = attrs
      let title = attrs[kAXTitleAttribute] as? String
      let desc = attrs.description
      let id = attrs[kAXIdentifierAttribute] as? String
      let value = attrs.scalar
      if needsQueryText,
        !projection.filter.matches(
          role: role, candidates: [title, desc, id, value.map { String(describing: $0) }])
      {
        return false
      }
      for entry in candidates {
        let pred = entry.predicate
        guard pred.matches(
          title: title, desc: desc, id: id, value: value, enabled: attrs[kAXEnabledAttribute] as? Bool)
        else {
          if pred.kind == "element_absent" {
            do { try pred.checkMiss(attrs) } catch { truncation.record(.axError) }
          }
          continue
        }
        guard qualifies(pred.within, element: el) else { continue }
        matchedEntries.append(entry)
        if pred.kind != "element_absent" { break }
      }
      if hasWaitPredicates && matchedEntries.isEmpty { return false }
    }
    let isTextElement = !secure
      && (Self.textRoles.contains(role) || isSettable(el, kAXSelectedTextRangeAttribute))
    let isTableOrOutline = role == kAXTableRole || role == kAXOutlineRole
    let isRowOrCell =
      role == kAXRowRole || role == kAXCellRole || subrole == kAXOutlineRowSubrole
    var keys = AXBatch.labels + [kAXFocusedAttribute]
    if canReadValue { keys.append(kAXValueAttribute) }
    if projection.includeBounds || markWindow != nil { keys += AXBatch.geometry }
    if isTextElement && canReadValue {
      keys += [kAXNumberOfCharactersAttribute, kAXSelectedTextRangeAttribute, kAXSelectedTextAttribute]
    }
    if isTableOrOutline { keys += [kAXRowCountAttribute, kAXColumnCountAttribute] }
    if isRowOrCell {
      keys += [kAXIndexAttribute, kAXSelectedAttribute, kAXDisclosingAttribute, kAXDisclosureLevelAttribute]
    }
    if menu && role == kAXMenuItemRole { keys += AXBatch.menuKeys }
    attrs.read(keys)
    if validateLabelReads {
      recordSurfaceLabelFailures(
        attrs,
        keys: AXBatch.textLabels + (canReadValue ? [kAXValueAttribute] : []),
        truncation: &truncation)
    }
    let title = attrs[kAXTitleAttribute] as? String
    let desc = attrs.description
    let id = attrs[kAXIdentifierAttribute] as? String
    let enabled = attrs[kAXEnabledAttribute] as? Bool
    let value = attrs.scalar
    if (!hasWaitPredicates || base != nil) && expired() { return false }
    let anonymous = [title, desc, id].allSatisfy { $0?.isEmpty != false } && value == nil
    let isFocused =
      focused.map { CFEqual($0, el) } == true || attrs[kAXFocusedAttribute] as? Bool == true
    let passive = !inWeb && !isFocused && enabled == nil && subrole == nil && anonymous
      && childCount > 0 && Self.wrapperRoles.contains(role)
    let actions = passive ? [] : actionNames(el)
    if base != nil && expired() { return false }
    let settable = !passive && isSettable(el, kAXValueAttribute)
    if base != nil && expired() { return false }
    let notificationContainer = subrole?.hasPrefix("AXNotificationCenter") == true
    let compactCandidate = projection.compact && childCount == 1 && anonymous && !isFocused
      && !notificationContainer && Self.wrapperRoles.contains(role)
    let markCandidate = markWindow.flatMap { CFEqual(el, $0.root) ? nil : $0.origin }
    let needsInteraction = projection.interactiveOnly || compactCandidate || markCandidate != nil
    let interactive = needsInteraction && (
      !actions.isEmpty || settable || secure || isTextElement || tableSelectable
      || Self.interactiveRoles.contains(role)
      || (isRowOrCell && ((role == kAXRowRole && selectableRows)
        || isSettable(el, kAXSelectedAttribute) || isSettable(el, kAXDisclosingAttribute)))
      || (!passive && isSettable(el, kAXFocusedAttribute)))
    let visible = interactive || (!compactCandidate && !projection.interactiveOnly)
    if visible {
      let ref = "e\(refOffset + records.count + 1)"
      let markOrigin = interactive ? markCandidate : nil
      let frame = projection.includeBounds || markOrigin != nil ? attrs.frame : nil
      let stored = StoredElement(
        el: el, role: role, enabled: enabled, secure: secure, inWebArea: inWeb,
        hostPid: hostPid, remoteBirths: &remoteBirths)
      var item: Object = [
        "role": role, "actions": actions, "settable": settable, "secure": secure,
        "inWebArea": inWeb, "enabled": nullable(enabled),
      ]
      if isFocused { item["isFocused"] = true }
      item["subrole"] = subrole
      item["title"] = title
      item["description"] = desc
      item["identifier"] = id
      item["value"] = value
      if projection.includeBounds { item["frame"] = frame?.json }
      var charCount: Int?
      var selectedRange: CFRange?
      if isTextElement {
        charCount = asAXInt(attrs[kAXNumberOfCharactersAttribute])
        selectedRange = axRange(attrs[kAXSelectedTextRangeAttribute])
        if let charCount { item["characterCount"] = charCount }
        if let r = selectedRange {
          item["selectedRange"] = ["location": r.location, "length": r.length]
          if r.length > 0, let rawSelected = attrs[kAXSelectedTextAttribute] as? String {
            let preview = truncatedUTF16(rawSelected, limit: 200)
            item["selectedText"] = preview.text
            if preview.truncated { item["selectedTextTruncated"] = true }
          }
        }
      }
      var rowCount: Int?
      var columnCount: Int?
      if isTableOrOutline {
        rowCount = asAXInt(attrs[kAXRowCountAttribute]) ?? attrs.count(kAXRowsAttribute)
        columnCount = asAXInt(attrs[kAXColumnCountAttribute]) ?? attrs.count(kAXColumnsAttribute)
        if let rowCount { item["rowCount"] = rowCount }
        if let columnCount { item["columnCount"] = columnCount }
      }
      var rowIndex: Int?
      var rowSelected: Bool?
      var rowDisclosing: Bool?
      var disclosureLevel: Int?
      if isRowOrCell {
        rowIndex = asAXInt(attrs[kAXIndexAttribute])
        rowSelected = attrs[kAXSelectedAttribute] as? Bool
        rowDisclosing = attrs[kAXDisclosingAttribute] as? Bool
        disclosureLevel = asAXInt(attrs[kAXDisclosureLevelAttribute])
        if let rowIndex { item["index"] = rowIndex }
        if let rowSelected { item["selected"] = rowSelected }
        if let rowDisclosing { item["disclosing"] = rowDisclosing }
        if let disclosureLevel { item["disclosureLevel"] = disclosureLevel }
      }
      if menu && role == kAXMenuItemRole {
        item["cmdChar"] = attrs[kAXMenuItemCmdCharAttribute] as? String
        item["cmdModifiers"] = attrs[kAXMenuItemCmdModifiersAttribute] as? NSNumber
        item["cmdVirtualKey"] = attrs[kAXMenuItemCmdVirtualKeyAttribute] as? NSNumber
        item["cmdGlyph"] = attrs[kAXMenuItemCmdGlyphAttribute] as? NSNumber
      }
      guard !expired() else { return false }
      projectedCount += 1
      if let markOrigin, let bounds = frame?.measuredRelative(to: markOrigin) {
        marks.append(ScreenshotMark(ref: ref, frame: bounds))
      }
      records.append(ObservedElement(ref: ref, stored: stored, fields: item))
      if !matchedEntries.isEmpty {
        let hit = WaitMatch(fields: item, element: .window(stored), visitedCount: visitedCount)
        for entry in matchedEntries {
          waitMatches[entry.index] = hit
          if entry.predicate.kind == "element_absent" {
            waitEliminated.insert(entry.index)
          } else {
            waitIndexCap = min(waitIndexCap, entry.index)
          }
        }
      }
      if isFocused { focusedRef = ref }
      if renderLines {
        lines.append(
          AXText.treeLine(
            ref: ref, role: role, fields: item, notificationContainer: notificationContainer,
            frame: projection.includeBounds ? frame : nil, indent: indent))
      }
    }
    return visible
  }
}
private let lazyWebHosts = BundleLookup<Bool>()

func supportsLazyWebAccessibility(_ app: NativeApp) -> Bool {
  if let family = BrowserFamily(app: app) { return family == .chromium }
  return lazyWebHosts.value(for: app) { _, url in
    guard let frameworks = url?.appendingPathComponent("Contents/Frameworks"),
      let entries = try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)
    else { return false }
    let renderers: Set<String> = [
      "Chromium Framework.framework", "Chromium Embedded Framework.framework",
      "Electron Framework.framework", "Google Chrome Framework.framework",
      "Brave Browser Framework.framework",
    ]
    return entries.contains(where: renderers.contains)
  }
}

func wakeLazyWebAccessibility(pid: pid_t) -> Bool {
  let app = appAX(pid)
  let keys = ["AXEnhancedUserInterface", "AXManualAccessibility"]
  let before = AXBatch(app, keys)
  var woke = false
  for key in keys {
    let result = AXUIElementSetAttributeValue(app, key as CFString, kCFBooleanTrue)
    if result == .success, before[key] as? Bool != true { woke = true }
  }
  return woke
}

extension Tree {
  func shouldRetryLazyWebAX(lazyHost: Bool) -> Bool {
    lazyHost && !rendererReady
      && !truncatedReasons.contains(.timeout)
      && (!hasWaitPredicates || hasUndecidedWaitPredicate)
  }

  @MainActor func scanned(root: AXUIElement, web: Bool) async throws -> Tree {
    let target = AXReference(wrappedValue: root)
    let focus = focused.map(AXReference.init)
    let mark = markWindow.map { (AXReference(wrappedValue: $0.root), $0.origin) }
    let seed = cachedPrefix.map { (AXReference(wrappedValue: $0.key), AXBatch.Seed($0.value)) }
    let retainPrefix = waitPrefix != nil
    return try await AXWorker.run {
      [projection, menu, renderLines, hostPid, waitPredicates, liveRef, waitIndexCap,
       refOffset, maxRecords, visitLimit, deadline, now, refreshEmptyWebArea] in
      try Task.checkCancellation()
      var tree = Tree(
        projection: projection, focused: focus?.wrappedValue, menu: menu, renderLines: renderLines,
        markWindow: mark.map { ($0.0.wrappedValue, $0.1) }, hostPid: hostPid,
        liveRef: liveRef, waitPredicates: waitPredicates, waitIndexCap: waitIndexCap,
        refOffset: refOffset, maxRecords: maxRecords, visitLimit: visitLimit, deadline: deadline, now: now)
      tree.refreshEmptyWebArea = refreshEmptyWebArea
      if retainPrefix { tree.waitPrefix = [:] }
      for (key, batch) in seed { tree.cachedPrefix[key.wrappedValue] = batch.makeBatch() }
      tree.walk(target.wrappedValue, depth: 0, indent: 0, web: web)
      tree.scopeScan = nil
      return tree
    }
  }

  @MainActor func collect(
    root: AXUIElement, window: NativeWindow, web: Bool, manual: Bool,
    lazyWebWakeUntil: inout ContinuousClock.Instant?,
    isLazyHost: (NativeApp) -> Bool = supportsLazyWebAccessibility,
    readEmptyWebArea: @escaping @Sendable (AXUIElement) -> AXBatch = {
      AXBatch($0, [kAXLoadedAttribute, kAXChildrenAttribute])
    },
    wakeLazyAX: (pid_t) async -> Bool = { pid in
      await AXWorker.run { wakeLazyWebAccessibility(pid: pid) } ?? false
    }
  ) async throws -> Self {
    let lazyHost = !menu && window.role == kAXWindowRole && window.parentEl == nil
      && isLazyHost(window.app)
    let plainObserve = liveRef == nil && waitPredicates.isEmpty
    var base = self
    if lazyHost && (liveRef != nil || plainObserve) { base.refreshEmptyWebArea = readEmptyWebArea }
    var justWoke = false
    try Task.checkCancellation()
    if manual { justWoke = await wakeLazyAX(window.pid) }
    var tree = try await base.scanned(root: root, web: web)
    if !manual && tree.shouldRetryLazyWebAX(lazyHost: lazyHost),
      liveRef == nil || lazyWebWakeUntil == nil
    {
      justWoke = await wakeLazyAX(window.pid)
      if justWoke {
        tree = try await base.scanned(root: root, web: web)
      }
    }
    let strongRendererEvidence = lazyHost && (tree.emptyWebArea || window.document != nil)
    let windowExpectsWebArea = strongRendererEvidence || (lazyHost && tree.sawBrowserChrome)
    if tree.rendererReady {
      lazyWebWakeUntil = nil
    } else if justWoke && windowExpectsWebArea {
      lazyWebWakeUntil = self.now().advanced(by: .milliseconds(2500))
    }
    if let wakeUntil = lazyWebWakeUntil, !tree.rendererReady, windowExpectsWebArea,
      self.now() < wakeUntil, tree.shouldRetryLazyWebAX(lazyHost: lazyHost)
    {
      if tree.hasWaitPredicates {
        tree.lazyWebPending = true
      } else {
        // Cold Chromium/Brave renderer AXWebArea takes ~2.0s to materialize after
        // AXEnhancedUserInterface transitions 0 -> 1. Await AXWake on the main run loop so
        // AXObserver sources fire without blocking the main actor, bounded to 2.5s or deadline.
        let wake = AXWake()
        defer { wake.invalidate() }
        wake.setWatches(
          AXWatch.on(window.pid, appAX(window.pid), treeChanges)
            + AXWatch.on(axPid(window.el) ?? window.pid, window.el, treeChanges))
        let pollEnd = self.deadline.map { min($0, wakeUntil) } ?? wakeUntil
        while !tree.sawPopulatedWebArea && self.now() < pollEnd
          && tree.shouldRetryLazyWebAX(lazyHost: lazyHost)
        {
          let seen = wake.revision
          let stepEnd = min(pollEnd, self.now().advanced(by: .milliseconds(100)))
          try await wake.wait(after: seen, until: stepEnd)
          if let deadline = self.deadline, self.now() >= deadline { break }
          tree = try await scanned(root: root, web: web)
        }
        if !tree.sawPopulatedWebArea, let deadline = self.deadline, self.now() >= deadline {
          tree.truncation.record(.timeout)
        }
        if tree.sawPopulatedWebArea || self.now() >= wakeUntil {
          lazyWebWakeUntil = nil
        }
      }
    } else {
      if !windowExpectsWebArea {
        lazyWebWakeUntil = nil
      } else if let wakeUntil = lazyWebWakeUntil, self.now() >= wakeUntil {
        lazyWebWakeUntil = nil
      }
      // Expiry alone proves neither absence nor a unique live match.
      if tree.hasWaitPredicates && !tree.rendererReady && strongRendererEvidence {
        tree.lazyWebPending = true
      }
    }
    if plainObserve && lazyHost && !tree.rendererReady && windowExpectsWebArea {
      tree.truncation.record(.webContentNotReady)
    }
    try Task.checkCancellation()
    return tree
  }

  mutating func waitMatchResult() -> WaitMatch {
    if let first = records.first {
      return WaitMatch(
        fields: first.fields, element: .window(first.stored), truncated: truncated,
        truncatedReasons: truncatedReasons, visitedCount: visitedCount)
    }
    if let deadline, now() >= deadline {
      truncation.record(.timeout)
    }
    return WaitMatch(
      truncated: truncated, truncatedReasons: truncatedReasons, visitedCount: visitedCount)
  }

  mutating func multiWaitResult() -> MultiWaitResult {
    if hasUndecidedWaitPredicate, let deadline, now() >= deadline {
      truncation.record(.timeout)
    }
    if deadline != nil, truncatedReasons.contains(.timeout) {
      return MultiWaitResult(
        matches: [:], eliminated: [],
        truncated: true, truncatedReasons: truncatedReasons,
        visitedCount: visitedCount, lazyWebPending: lazyWebPending)
    }
    return MultiWaitResult(
      matches: waitMatches, eliminated: waitEliminated,
      truncated: truncated, truncatedReasons: truncatedReasons,
      visitedCount: visitedCount, lazyWebPending: lazyWebPending, prefix: waitPrefix)
  }
}

enum WaitElement {
  case window(StoredElement, menuBar: AXUIElement? = nil)
  case surface(SurfaceItem)

  var el: AXUIElement {
    switch self {
    case .window(let stored, _): return stored.el
    case .surface(let item): return item.stored.el
    }
  }
}

struct WaitMatch {
  let fields: Object?
  let element: WaitElement?
  var el: AXUIElement? { element?.el }
  let truncated: Bool
  let truncatedReasons: [TruncationReason]
  let visitedCount: Int?

  init(
    fields: Object? = nil, element: WaitElement? = nil, truncated: Bool = false,
    truncatedReasons: [TruncationReason] = [], visitedCount: Int? = nil
  ) {
    self.fields = fields
    self.element = element
    self.truncated = truncated
    self.truncatedReasons = truncatedReasons
    self.visitedCount = visitedCount
  }

  func satisfiesRef(_ predicate: WaitPredicate) -> Bool {
    predicate.kind == "element_absent" ? el == nil && !truncated : el != nil
  }
}

enum WaitRef {
  case window(WindowSnapshot, StoredElement)
  case surface(SurfaceSnapshot, SurfaceItem)

  init(snapshot: Snapshot, ref: String) throws {
    switch snapshot {
    case .window(let s): self = .window(s, try s.element(ref))
    case .surface(let s):
      guard let item = s.elements[ref] else {
        throw RPCError(.staleSnapshot, "Unknown condition ref.")
      }
      self = .surface(s, item)
    }
  }

  private var stored: StoredElement {
    switch self {
    case .window(_, let entry): return entry
    case .surface(_, let item): return item.stored
    }
  }
  var element: AXUIElement { stored.el }

  private func matches(_ scope: AXWithin, in scan: inout AXScopeScan) throws -> Bool {
    // A checked path proves both membership and scope. isDescendant's Boolean
    // result cannot distinguish a removed item from a transient AXParent error.
    let path: [AXUIElement]
    do {
      guard let parents = try scan.ancestors(of: element), !parents.isEmpty else { return false }
      path = parents
    } catch let error as RPCError where error.axError == .invalidUIElement {
      return false
    }
    func checkMenuRoot(_ pid: pid_t, _ key: String) throws -> Bool {
      guard let live = try membershipElement(appAX(pid), key, readAttributes: scan.readAttributes)
      else { return false }
      return CFEqual(live, scan.root)
    }
    switch self {
    case .window(let snapshot, _):
      if snapshot.menuBar != nil, try !checkMenuRoot(snapshot.pid, kAXMenuBarAttribute) { return false }
    case .surface(let snapshot, let item):
      if snapshot.scope == .extras {
        guard try checkMenuRoot(item.owner.pid, kAXExtrasMenuBarAttribute) else { return false }
      } else {
        try snapshot.validateMembership(
          item, direct: true, ancestors: path, readAttributes: scan.readAttributes)
      }
    }
    return try scan.matches(scope, ancestors: path)
  }

  func evaluate(
    _ predicate: WaitPredicate, window: NativeWindow? = nil, pidFilter: pid_t? = nil,
    deadline: ContinuousClock.Instant? = nil,
    now: @escaping () -> ContinuousClock.Instant = { .now },
    readAttributes: @escaping (AXUIElement, [String]) -> AXBatch = AXBatch.init
  ) throws -> WaitMatch {
    let root: AXUIElement
    switch self {
    case .window(let snapshot, _):
      guard let window else { throw RPCError(.targetChanged, "Snapshot window disappeared.") }
      root = snapshot.menuBar ?? window.el
      try snapshot.validate(window)
      guard stored.hasLiveProcess(hostPid: window.pid) else { return WaitMatch() }
      if predicate.within == nil {
        do {
          try snapshot.validateMembership(element, window, readAttributes: readAttributes)
        } catch let error as RPCError {
          if error.code == .permissionDenied { throw error }
          if error.code == .targetChanged || error.axError == .invalidUIElement {
            return WaitMatch()
          }
          return WaitMatch(truncated: true, truncatedReasons: [.axError])
        }
      }
    case .surface(let snapshot, let item):
      root = item.owner.root
      try snapshot.validateOwner(item.owner, pidFilter: pidFilter)
      guard stored.hasLiveProcess(hostPid: item.owner.pid) else { return WaitMatch() }
      if predicate.within == nil {
        do {
          try snapshot.validateMembership(
            item, direct: true, readAttributes: readAttributes)
        } catch let error as RPCError {
          if error.code == .permissionDenied { throw error }
          if error.code == .targetChanged || error.axError == .invalidUIElement {
            return WaitMatch()
          }
          return WaitMatch(truncated: true, truncatedReasons: [.axError])
        }
      }
    }
    var attrs = readAttributes(element, AXBatch.identity + AXBatch.labels)
    guard let role = attrs.role else {
      return try missing(predicate, attributes: attrs, checking: [kAXRoleAttribute])
    }
    guard predicate.accepts(role: role) else { return WaitMatch() }
    let subrole = attrs.subrole
    let title = attrs[kAXTitleAttribute] as? String
    let desc = attrs.description
    let id = attrs[kAXIdentifierAttribute] as? String
    let secure = stored.secure || attrs.secure
    let readValue = !secure && attrs.canReadValue
    if readValue { attrs.read([kAXValueAttribute]) }
    let value = readValue ? attrs.scalar : nil
    let enabled = attrs[kAXEnabledAttribute] as? Bool
    guard predicate.matches(title: title, desc: desc, id: id, value: value, enabled: enabled)
    else {
      // Only a failed comparison depends on unreadable fields. A title mismatch alone
      // rules out the element; text, in contrast, can match any label or readable value.
      if let wanted = predicate.title, wanted != title {
        return try missing(predicate, attributes: attrs, checking: [kAXTitleAttribute])
      }
      var keys = AXBatch.textLabels
      if !secure { keys.append(kAXSubroleAttribute) }
      if readValue { keys.append(kAXValueAttribute) }
      return try missing(predicate, attributes: attrs, checking: keys)
    }
    if let within = predicate.within {
      var scan = AXScopeScan(root: root, deadline: deadline, now: now, readAttributes: readAttributes)
      do {
        guard try matches(within, in: &scan) else { return WaitMatch() }
      } catch let error as RPCError where error.code == .targetChanged {
        return WaitMatch()
      } catch let error as RPCError where error.axError == .invalidUIElement {
        return WaitMatch()
      } catch let error as RPCError where error.code != .permissionDenied {
        return WaitMatch(truncated: true, truncatedReasons: [.axError])
      }
    }
    var fields: Object = ["role": role, "secure": secure]
    fields["subrole"] = subrole
    fields["title"] = title
    fields["description"] = desc
    fields["identifier"] = id
    fields["value"] = value
    fields["enabled"] = enabled
    let current = StoredElement(refreshing: stored, role: role, enabled: enabled, secure: secure)
    switch self {
    case .window(let snapshot, _):
      return WaitMatch(fields: fields, element: .window(current, menuBar: snapshot.menuBar))
    case .surface(_, let item):
      let updated = SurfaceItem(owner: item.owner, stored: current, subrole: subrole)
      return WaitMatch(fields: fields, element: .surface(updated))
    }
  }

  private func missing(_ predicate: WaitPredicate, attributes: AXBatch, checking keys: [String])
    throws -> WaitMatch
  {
    guard predicate.kind == "element_absent" else { return WaitMatch() }
    do {
      for key in keys { try attributes.checkSelectorMetadata(key) }
    } catch let error as RPCError where error.isTransientAXReadFailure {
      return WaitMatch(truncated: true, truncatedReasons: [.axError])
    } catch let error as RPCError where error.axError == .invalidUIElement {
      return WaitMatch()
    }
    return WaitMatch()
  }
}

@MainActor func waitMatchAny(
  _ predicates: [IndexedWaitPredicate], in w: NativeWindow,
  indexCap: Int = Int.max, deadline: ContinuousClock.Instant? = nil,
  now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now },
  lazyWebWakeUntil: inout ContinuousClock.Instant?, retainPrefix: Bool = false
) async throws -> MultiWaitResult {
  var base = try Tree(
    projection: AXProjection(["compact": false], defaultFilteredDepth: true), focused: nil,
    menu: false, renderLines: false, markWindow: nil, hostPid: w.pid,
    waitPredicates: predicates, waitIndexCap: indexCap, deadline: deadline, now: now
  )
  if retainPrefix { base.waitPrefix = [:] }
  var tree = try await base.collect(
    root: w.el, window: w, web: false, manual: false, lazyWebWakeUntil: &lazyWebWakeUntil)
  return tree.multiWaitResult()
}

@MainActor func waitMatchAny(
  _ predicates: [IndexedWaitPredicate], in w: NativeWindow,
  indexCap: Int = Int.max, deadline: ContinuousClock.Instant? = nil,
  now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
) async throws -> MultiWaitResult {
  var lazyWebWakeUntil: ContinuousClock.Instant?
  return try await waitMatchAny(
    predicates, in: w, indexCap: indexCap, deadline: deadline, now: now,
    lazyWebWakeUntil: &lazyWebWakeUntil)
}

@MainActor func waitMatch(
  _ predicate: WaitPredicate, in w: NativeWindow, deadline: ContinuousClock.Instant? = nil
) async throws -> WaitMatch {
  let result = try await waitMatchAny(
    [IndexedWaitPredicate(index: 0, predicate: predicate)], in: w, deadline: deadline)
  let hit = result.matches[0]
  return WaitMatch(
    fields: hit?.fields, element: hit?.element, truncated: result.truncated,
    truncatedReasons: result.truncatedReasons, visitedCount: result.visitedCount)
}

func validateSurfaceObserveArgs(_ scope: SurfaceScope, _ p: Object) throws {
  guard p["windowId"] == nil, p["displayId"] == nil
  else {
    throw RPCError(
      .invalidArgument,
      "scope: \"\(scope.rawValue)\" cannot target a window or display.")
  }
  if (scope == .dock || scope == .notifications) && (p["app"] != nil || p["pid"] != nil) {
    throw RPCError(
      .invalidArgument, "scope: \"\(scope.rawValue)\" does not take app or pid.")
  }
}

struct SurfaceObservation {
  let snapshot: SurfaceSnapshot
  let records: [Object]
  let text: String
  let truncation: TruncationTracker
  let visitedCount: Int
  let unavailable: [Object]
  var truncated: Bool { truncation.isTruncated }
  var truncatedReasons: [TruncationReason] { truncation.reasons }

  init(
    snapshot: SurfaceSnapshot, records: [Object], text: String,
    truncation: TruncationTracker, visitedCount: Int, unavailable: [Object] = []
  ) {
    self.snapshot = snapshot
    self.records = records
    self.text = text
    var effectiveTruncation = truncation
    if !unavailable.isEmpty { effectiveTruncation.record(.axError) }
    self.truncation = effectiveTruncation
    self.visitedCount = visitedCount
    self.unavailable = unavailable
  }

  static func screenFrame(
    _ snapshot: SurfaceSnapshot,
    readFrame: (AXUIElement) -> CGRect? = { AXBatch($0, AXBatch.geometry).frame }
  ) -> CGRect? {
    // Extras roots can span the entire menu bar; capture the visible items instead.
    // Open menus can extend into submenu frames beyond the top-level menu root.
    let elements: [AXUIElement]
    switch snapshot.scope {
    case .extras:
      elements = snapshot.elements.values.map { $0.stored.el }
    case .menus:
      elements =
        snapshot.uniqueOwners.map(\.root)
        + snapshot.captureElements.map(\.wrappedValue)
        + snapshot.elements.values.map { $0.stored.el }
    case .dock, .notifications:
      elements = snapshot.uniqueOwners.map(\.root)
    }
    var bounds = CGRect.null
    var seen = Set<AXUIElement>()
    for el in elements {
      if Task.isCancelled { return nil }
      guard seen.insert(el).inserted else { continue }
      guard let frame = readFrame(el), frame.isMeasurable else { continue }
      bounds = bounds.union(frame)
    }
    return bounds.isMeasurable ? bounds : nil
  }

  @MainActor func observationWithCapture(
    _ p: Object, deadline: ContinuousClock.Instant? = nil
  ) async throws -> PendingObservation {
    var result = try p.flag("includeAx", true) ? observation.withAXText()
      : PendingObservation(fields: ["scope": snapshot.scope.rawValue], snapshot: nil)
    if try CaptureRequest(p).requested {
      let frame = try await AXWorker.run { [snapshot] in
        guard let frame = Self.screenFrame(snapshot) else {
          try Task.checkCancellation()
          throw RPCError(.captureUnavailable, "No measurable surface to capture.")
        }
        return frame
      }
      result.attachScreenshot(try await screenshotRegion(p, frame: frame, deadline: deadline))
    }
    return result
  }

  var observation: PendingObservation {
    var result: Object = [
      "scope": snapshot.scope.rawValue,
      "elements": records, "text": text, "truncated": truncated,
      "visitedCount": visitedCount,
    ]
    if !truncatedReasons.isEmpty { result["truncatedReasons"] = truncation.rawValues }
    if !unavailable.isEmpty { result["unavailable"] = unavailable }
    return PendingObservation(fields: result, snapshot: .surface(snapshot))
  }

  func matchAny(
    _ predicates: [IndexedWaitPredicate], indexCap: Int = Int.max,
    deadline: ContinuousClock.Instant? = nil,
    now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now },
    readAttributes: @escaping (AXUIElement, [String]) -> AXBatch = AXBatch.init
  ) -> MultiWaitResult {
    var effectiveTruncation = truncation
    var scopeScan: AXScopeScan?
    func timedOut() -> MultiWaitResult {
      effectiveTruncation.record(.timeout)
      return MultiWaitResult(
        matches: [:], eliminated: [],
        truncated: true,
        truncatedReasons: effectiveTruncation.reasons,
        visitedCount: visitedCount)
    }
    if deadline != nil, effectiveTruncation.reasons.contains(.timeout) {
      return timedOut()
    }
    if let deadline, now() >= deadline {
      return timedOut()
    }
    var cap = indexCap
    var matches = [Int: WaitMatch]()
    var eliminated = Set<Int>()
    func hasUndecided() -> Bool {
      predicates.contains { entry in
        entry.index < cap && matches[entry.index] == nil && !eliminated.contains(entry.index)
      }
    }
    for (recordIndex, record) in records.enumerated() {
      guard hasUndecided() else { break }
      if recordIndex > 0, let deadline, now() >= deadline {
        return timedOut()
      }
      guard let role = record["role"] as? String,
        let ref = record["ref"] as? String, let item = snapshot.elements[ref]
      else { continue }
      let candidates = predicates.filter { entry in
        entry.index < cap && matches[entry.index] == nil && !eliminated.contains(entry.index)
          && entry.predicate.accepts(role: role)
      }
      if candidates.isEmpty { continue }
      // Surface inventories record different subsets of the labels. An explicit
      // null is already a read; only fetch fields the inventory omitted.
      let needText = candidates.contains { $0.predicate.text != nil }
      let needValue = record["value"] == nil && !item.stored.secure
        && (needText || candidates.contains { $0.predicate.comparesValue })
      var keys = needValue ? AXBatch.identity : []
      if record["title"] == nil && (needText || candidates.contains { $0.predicate.title != nil }) {
        keys.append(kAXTitleAttribute)
      }
      if needText && record["description"] == nil {
        keys += [kAXDescriptionAttribute, "AXAttributedDescription"]
      }
      if needText && record["identifier"] == nil { keys.append(kAXIdentifierAttribute) }
      var title = record["title"] as? String
      var desc = record["description"] as? String
      var identifier = record["identifier"] as? String
      var value = record["value"]
      if !keys.isEmpty {
        let attrs = readAttributes(item.stored.el, keys)
        recordSurfaceLabelFailures(attrs, keys: keys, truncation: &effectiveTruncation)
        title = title ?? attrs[kAXTitleAttribute] as? String
        desc = desc ?? attrs.description
        identifier = identifier ?? attrs[kAXIdentifierAttribute] as? String
        if needValue && attrs.canReadValue {
          let scalar = readAttributes(item.stored.el, [kAXValueAttribute])
          do {
            _ = try scalar.checked(kAXValueAttribute)
            value = scalar.scalar
          } catch { effectiveTruncation.record(.axError) }
        }
      }
      for entry in candidates {
        if entry.index >= cap { break }
        let pred = entry.predicate
        let matchValue = pred.text != nil || pred.comparesValue ? value : record["value"]
        if pred.matches(
          title: title, desc: desc, id: identifier, value: matchValue,
          enabled: item.stored.enabled)
        {
          if let within = pred.within {
            if scopeScan?.root != item.owner.root {
              scopeScan = AXScopeScan(
                root: item.owner.root, deadline: deadline, now: now, readAttributes: readAttributes)
            }
            do {
              guard try scopeScan?.matches(within, element: item.stored.el) == true else { continue }
            } catch {
              effectiveTruncation.record(.axError)
              continue
            }
          }
          if let deadline, now() >= deadline {
            return timedOut()
          }
          var fields = record
          fields.removeValue(forKey: "ref")  // Refs are returned only with a retained observation.
          fields["value"] = matchValue
          matches[entry.index] = WaitMatch(
            fields: fields, element: .surface(item), visitedCount: visitedCount)
          if pred.kind == "element_absent" {
            eliminated.insert(entry.index)
          } else {
            cap = min(cap, entry.index)
            break
          }
        }
      }
    }
    if hasUndecided(), let deadline, now() >= deadline {
      return timedOut()
    }
    return MultiWaitResult(
      matches: matches, eliminated: eliminated,
      truncated: effectiveTruncation.isTruncated, truncatedReasons: effectiveTruncation.reasons,
      visitedCount: visitedCount)
  }

  func match(
    _ predicate: WaitPredicate, deadline: ContinuousClock.Instant? = nil,
    now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now }
  ) -> WaitMatch {
    let result = matchAny(
      [IndexedWaitPredicate(index: 0, predicate: predicate)], deadline: deadline, now: now)
    if let hit = result.matches[0] {
      return hit
    }
    return WaitMatch(
      truncated: result.truncated,
      truncatedReasons: result.truncatedReasons,
      visitedCount: result.visitedCount)
  }
}

@MainActor func scanSurfaceAsync(
  _ scope: SurfaceScope, _ p: Object, deadline: ContinuousClock.Instant? = nil
) async throws -> SurfaceObservation {
  try await AXWorker.run { [params = JSONPayload(p)] in
    try scanSurface(scope, params.object, deadline: deadline)
  }
}

func scanSurface(
  _ scope: SurfaceScope, _ p: Object, deadline: ContinuousClock.Instant? = nil
) throws -> SurfaceObservation {
  try validateSurfaceObserveArgs(scope, p)
  try requireAX()
  let effectiveDeadline = try deadline ?? observeScanDeadline(p)
  switch scope {
  case .extras: return try extrasSnapshot(p, deadline: effectiveDeadline)
  case .dock: return try dockSnapshot(p, deadline: effectiveDeadline)
  case .notifications: return try notificationsSnapshot(p, deadline: effectiveDeadline)
  case .menus: return try menusSnapshot(p, deadline: effectiveDeadline)
  }
}

private func extrasSnapshot(_ p: Object, deadline: ContinuousClock.Instant?) throws
  -> SurfaceObservation
{
  let limit = try p.int("maxElements", 600)
  let bounds = try p.flag("includeBounds")
  guard (1...10000).contains(limit) else {
    throw RPCError(.invalidArgument, "maxElements must be 1...10000.")
  }
  let filter = try AXFilter(p)
  var (owners, unavailable) = try Discovery().extrasOwners(p)
  var records = [Object]()
  var refs = [String: SurfaceItem]()
  var lines = ["Extras"]
  var truncation = TruncationTracker()
  if !unavailable.isEmpty { truncation.record(.axError) }
  var visitedCount = 0
  var remoteBirths = [pid_t: String?]()
  inventory: for owner in owners {
    if let deadline, ContinuousClock().now >= deadline {
      truncation.record(.timeout)
      break inventory
    }
    do {
      for el in try extrasItems(under: owner.root) {
        if let deadline, ContinuousClock().now >= deadline {
          truncation.record(.timeout)
          break inventory
        }
        visitedCount += 1
        let role = kAXMenuBarItemRole
        if let wantedRole = filter.role, wantedRole != role { continue }
        let attrs = AXBatch(el, AXBatch.labels + [kAXSubroleAttribute] + (bounds ? AXBatch.geometry : []))
        recordSurfaceLabelFailures(
          attrs, keys: AXBatch.textLabels, truncation: &truncation)
        let title = attrs[kAXTitleAttribute] as? String
        let description = attrs.description
        let identifier = attrs[kAXIdentifierAttribute] as? String
        let subrole = attrs[kAXSubroleAttribute] as? String
        if !filter.matches(
          role: role,
          candidates: [title, description, identifier, role, subrole, owner.appName, owner.bundleId])
        {
          continue
        }
        guard records.count < limit else {
          truncation.record(.maxElements)
          break inventory
        }
        let enabled = attrs[kAXEnabledAttribute] as? Bool
        let actions = actionNames(el)
        let ref = "e\(records.count + 1)"
        refs[ref] = SurfaceItem(
          owner: owner,
          stored: StoredElement(
            el: el, role: role, enabled: enabled, secure: isSecureAXRole(role, subrole), inWebArea: false,
            hostPid: owner.pid, remoteBirths: &remoteBirths),
          subrole: subrole)
        var record: Object = [
          "ref": ref, "pid": owner.pid, "bundleId": nullable(owner.bundleId),
          "appName": nullable(owner.appName),
          "role": role, "subrole": nullable(subrole), "title": nullable(title),
          "description": nullable(description),
          "identifier": nullable(identifier), "enabled": nullable(enabled), "actions": actions,
        ]
        let frame = attrs.frame
        if let frame { record["frame"] = frame.json }
        records.append(record)
        lines.append(
          AXText.extrasLine(
            ref: ref, appName: owner.appName, pid: owner.pid, role: role, fields: record,
            frame: frame))
      }
    } catch let error as RPCError {
      unavailable.append(["pid": owner.pid, "error": error.json])
      truncation.record(.axError)
    }
  }
  return SurfaceObservation(
    snapshot: SurfaceSnapshot(scope: .extras, elements: refs, owners: owners), records: records,
    text: lines.joined(separator: "\n"), truncation: truncation, visitedCount: visitedCount,
    unavailable: unavailable)
}

func dockSnapshot(
  _ p: Object, deadline: ContinuousClock.Instant?,
  dock: NativeApp? = nil,
  children: (AXUIElement) throws -> [AXUIElement] = childrenAX,
  readAttributes: (AXUIElement, [String]) -> AXBatch = { AXBatch($0, $1) },
  readActions: (AXUIElement) -> [String] = actionNames
) throws -> SurfaceObservation {
  let limit = try p.int("maxElements", 600)
  let bounds = try p.flag("includeBounds")
  let interactiveOnly = try p.flag("interactiveOnly")
  guard (1...10000).contains(limit) else {
    throw RPCError(.invalidArgument, "maxElements must be 1...10000.")
  }
  let filter = try AXFilter(p)
  let app = try dock ?? Discovery().dockApp()
  let pid = app.processIdentifier
  let birth = try processBirthToken(pid: pid)
  var records = [Object]()
  var refs = [String: SurfaceItem]()
  var lines = ["Dock"]
  var owners = [SurfaceOwner]()
  var truncation = TruncationTracker()
  var visitedCount = 0
  var remoteBirths = [pid_t: String?]()
  func recordReadError(_ error: RPCError) throws {
    if error.code == .permissionDenied { throw error }
    if error.axError != .invalidUIElement { truncation.record(.axError) }
  }
  let appChildren: [AXUIElement]
  do {
    appChildren = try children(appAX(pid))
  } catch let error as RPCError {
    try recordReadError(error)
    return SurfaceObservation(
      snapshot: SurfaceSnapshot(scope: .dock, elements: refs, owners: owners), records: records,
      text: lines.joined(separator: "\n"), truncation: truncation, visitedCount: visitedCount)
  }
  var lists = [AXUIElement]()
  for child in appChildren {
    do {
      if try readAttributes(child, [kAXRoleAttribute]).checked(kAXRoleAttribute) as? String
        == kAXListRole
      {
        lists.append(child)
      }
    } catch let error as RPCError {
      try recordReadError(error)
    }
  }
  inventory: for list in lists {
    let owner = SurfaceOwner(
      pid: pid, birth: birth, bundleId: app.bundleIdentifier, appName: app.localizedName,
      root: list)
    owners.append(owner)
    let items: [AXUIElement]
    do {
      items = try children(list)
    } catch let error as RPCError {
      try recordReadError(error)
      continue
    }
    for el in items {
      if let deadline, ContinuousClock().now >= deadline {
        truncation.record(.timeout)
        break inventory
      }
      visitedCount += 1
      do {
        let attrs = readAttributes(
          el,
          AXBatch.identity + [
            kAXTitleAttribute, "AXStatusLabel", kAXIsApplicationRunningAttribute, kAXURLAttribute,
            kAXShownMenuUIElementAttribute, kAXEnabledAttribute,
          ] + (bounds ? AXBatch.geometry : []))
        guard try attrs.checked(kAXRoleAttribute) as? String == kAXDockItemRole else { continue }
        recordSurfaceLabelFailures(
          attrs, keys: AXBatch.textLabels, truncation: &truncation)
        let role = kAXDockItemRole
        if let wantedRole = filter.role, wantedRole != role { continue }
        let subrole = attrs[kAXSubroleAttribute] as? String
        let title = attrs[kAXTitleAttribute] as? String
        let badge = dockBadge(attrs["AXStatusLabel"])
        let isRunning = attrs[kAXIsApplicationRunningAttribute] as? Bool
        let url = axURLString(attrs[kAXURLAttribute])
        let hasShownMenu =
          attrs[kAXShownMenuUIElementAttribute].map(CFGetTypeID) == AXUIElementGetTypeID()
        let enabled = attrs[kAXEnabledAttribute] as? Bool
        let actions = readActions(el)
        if interactiveOnly && actions.isEmpty { continue }
        if !filter.matches(role: role, candidates: [title, subrole, role, badge, url]) {
          continue
        }
        guard records.count < limit else {
          truncation.record(.maxElements)
          break inventory
        }
        let ref = "e\(records.count + 1)"
        refs[ref] = SurfaceItem(
          owner: owner,
          stored: StoredElement(
            el: el, role: role, enabled: enabled, secure: isSecureAXRole(role, subrole),
            inWebArea: false,
            hostPid: pid, remoteBirths: &remoteBirths),
          subrole: subrole)
        let frame = attrs.frame
        var record: Object = [
          "ref": ref, "role": role, "subrole": nullable(subrole), "title": nullable(title),
          "badge": nullable(badge), "isRunning": nullable(isRunning), "url": nullable(url),
          "hasShownMenu": hasShownMenu, "enabled": nullable(enabled), "actions": actions,
        ]
        if bounds { record["frame"] = frame?.json }
        records.append(record)
        lines.append(AXText.dockLine(ref: ref, fields: record, frame: frame))
      } catch let error as RPCError {
        try recordReadError(error)
      }
    }
  }
  return SurfaceObservation(
    snapshot: SurfaceSnapshot(scope: .dock, elements: refs, owners: owners), records: records,
    text: lines.joined(separator: "\n"), truncation: truncation, visitedCount: visitedCount)
}

private func notificationsSnapshot(_ p: Object, deadline: ContinuousClock.Instant?) throws
  -> SurfaceObservation
{
  let projection = try AXProjection(p)
  let nc = try Discovery().notificationCenterApp()
  let pid = nc.processIdentifier
  let birth = try processBirthToken(pid: pid)
  let ncApp = appAX(pid)
  var windows = [AXUIElement]()
  func addWindow(_ el: AXUIElement) {
    if !windows.contains(where: { CFEqual($0, el) }) { windows.append(el) }
  }
  if let wins = checkedAXElements(try readAX(ncApp, kAXWindowsAttribute)) {
    for win in wins { addWindow(win) }
  }
  for child in try childrenAX(ncApp)
  where ax(child, kAXRoleAttribute) as? String == kAXWindowRole {
    addWindow(child)
  }

  let focused = axElement(ncApp, kAXFocusedUIElementAttribute)
  var records = [Object]()
  var refs = [String: SurfaceItem]()
  var lines = ["Notifications"]
  var owners = [SurfaceOwner]()
  var truncation = TruncationTracker()
  var visitedCount = 0
  for win in windows {
    if let deadline, ContinuousClock().now >= deadline {
      truncation.record(.timeout)
      break
    }
    let remaining = projection.maxElements - records.count
    if remaining <= 0 {
      truncation.record(.maxElements)
      break
    }
    let owner = SurfaceOwner(
      pid: pid, birth: birth, bundleId: nc.bundleIdentifier, appName: nc.localizedName, root: win)
    owners.append(owner)
    var tree = Tree(
      projection: projection, focused: focused, menu: false, renderLines: true, markWindow: nil,
      hostPid: pid, refOffset: records.count, maxRecords: remaining, deadline: deadline)
    tree.validateLabelReads = true
    tree.walk(win, depth: 0, indent: 0, web: false)
    truncation.merge(tree.truncation)
    visitedCount += tree.visitedCount
    for obs in tree.records {
      refs[obs.ref] = SurfaceItem(
        owner: owner, stored: obs.stored, subrole: obs.fields["subrole"] as? String)
      records.append(obs.record)
    }
    lines += tree.lines
  }
  return SurfaceObservation(
    snapshot: SurfaceSnapshot(scope: .notifications, elements: refs, owners: owners),
    records: records,
    text: lines.joined(separator: "\n"), truncation: truncation, visitedCount: visitedCount)
}

private func openMenus(
  for app: NativeApp, popups: [CGEntry], deadline: ContinuousClock.Instant?, isCancelled: () -> Bool
) throws -> [AXUIElement] {
  func expired() -> Bool {
    isCancelled() || (deadline.map { ContinuousClock.now >= $0 } ?? false)
  }
  if expired() { return [] }
  let pid = app.processIdentifier
  let appEl = appAX(pid)
  var found = [AXUIElement]()
  func consider(_ candidate: AXUIElement?) {
    guard !expired(), let el = candidate,
      ax(el, kAXRoleAttribute) as? String == kAXMenuRole,
      axFrame(el)?.isMeasurable == true,
      !found.contains(where: { CFEqual($0, el) })
    else { return }
    found.append(el)
  }
  func optionalChildren(_ el: AXUIElement) -> [AXUIElement] {
    guard !expired() else { return [] }
    return checkedAXElements(ax(el, kAXChildrenAttribute)) ?? []
  }

  let directChildren = try childrenAX(appEl)
  for child in directChildren {
    if expired() { return [] }
    consider(child)
  }

  if expired() { return [] }
  var windows = checkedAXElements(ax(appEl, kAXWindowsAttribute)) ?? []
  for child in directChildren {
    if expired() { return [] }
    let role = ax(child, kAXRoleAttribute) as? String
    if [kAXWindowRole, kAXSheetRole, kAXPopoverRole].contains(role ?? ""),
      !windows.contains(where: { CFEqual($0, child) })
    {
      windows.append(child)
    }
  }
  for win in windows {
    if expired() { return [] }
    for child in optionalChildren(win) {
      if expired() { return [] }
      consider(child)
    }
  }

  if expired() { return [] }
  consider(axElement(appEl, kAXShownMenuUIElementAttribute))
  if expired() { return [] }
  if let focused = axElement(appEl, kAXFocusedUIElementAttribute) {
    consider(axElement(focused, kAXShownMenuUIElementAttribute))
    if !expired(), ax(focused, kAXRoleAttribute) as? String == kAXMenuRole { consider(focused) }
  }

  if !expired(), app.bundleIdentifier == "com.apple.dock" {
    for child in directChildren {
      if expired() { return [] }
      guard ax(child, kAXRoleAttribute) as? String == kAXListRole else { continue }
      for dockItem in optionalChildren(child) {
        if expired() { return [] }
        guard ax(dockItem, kAXRoleAttribute) as? String == kAXDockItemRole else { continue }
        consider(axElement(dockItem, kAXShownMenuUIElementAttribute))
        for sub in optionalChildren(dockItem) {
          if expired() { return [] }
          consider(sub)
        }
      }
    }
  }

  if !expired(), let extrasRoot = axElement(appEl, kAXExtrasMenuBarAttribute),
    let items = try? extrasItems(under: extrasRoot, check: {
      if expired() { throw CancellationError() }
    })
  {
    for item in items {
      if expired() { return [] }
      consider(axElement(item, kAXShownMenuUIElementAttribute))
      for sub in optionalChildren(item) {
        if expired() { return [] }
        consider(sub)
      }
    }
  }

  if !expired(), let menuBar = axElement(appEl, kAXMenuBarAttribute) {
    for item in optionalChildren(menuBar) {
      if expired() { return [] }
      consider(axElement(item, kAXShownMenuUIElementAttribute))
      for sub in optionalChildren(item) {
        if expired() { return [] }
        consider(sub)
      }
    }
  }

  // A popup can sit under an unfocused button. Hit-test its window within this
  // app and follow AX parents instead of searching the entire window tree.
  var visited = Set<AXUIElement>()
  for popup in popups {
    if expired() { return [] }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(
      appEl, Float(popup.frame.midX), Float(popup.frame.midY), &hit
    ) == .success else { continue }
    while let node = hit, visited.insert(node).inserted {
      consider(node)
      if expired() { return [] }
      hit = axElement(node, kAXParentAttribute)
    }
  }

  if expired() { return [] }
  return found.filter { menu in
    !found.contains { other in
      !CFEqual(menu, other) && isDescendant(menu, of: other, expired: expired)
    }
  }
}

private func menusSnapshot(_ p: Object, deadline: ContinuousClock.Instant?) throws
  -> SurfaceObservation
{
  let filter = try AXFilter(p)
  let (maxDepth, limit) = try axWalkLimits(
    p,
    defaultMaxDepth: filter.isActive
      ? AXWalkDefaults.filteredMaxDepth : AXWalkDefaults.unfilteredMaxDepth)
  let bounds = try p.flag("includeBounds")
  let interactiveOnly = try p.flag("interactiveOnly")
  let discovery = Discovery()
  let targets = try discovery.menuTargets(p)
  let singleTarget = p["pid"] != nil || p["app"] != nil
  var records = [Object]()
  var refs = [String: SurfaceItem]()
  var lines = ["Menus"]
  var owners = [SurfaceOwner]()
  var unavailable = [Object]()
  var truncation = TruncationTracker()
  var seen = Set<AXUIElement>()
  var captureElements = [AXReference]()
  var remoteBirths = [pid_t: String?]()

  func walkMenu(_ menuEl: AXUIElement, owner: SurfaceOwner, depth: Int, indent: Int) {
    if Task.isCancelled { return }
    if let deadline, ContinuousClock().now >= deadline {
      truncation.record(.timeout)
      return
    }
    guard seen.insert(menuEl).inserted else { return }
    captureElements.append(AXReference(wrappedValue: menuEl))
    let menuAttrs = AXBatch(menuEl, AXBatch.labels + [kAXSubroleAttribute, kAXChildrenAttribute]
      + (bounds ? AXBatch.geometry : []))
    recordSurfaceLabelFailures(
      menuAttrs, keys: AXBatch.textLabels, truncation: &truncation)
    let menuTitle = menuAttrs[kAXTitleAttribute] as? String
    let menuDesc = menuAttrs.description
    let menuId = menuAttrs[kAXIdentifierAttribute] as? String
    let menuSubrole = menuAttrs.subrole
    let menuEnabled = menuAttrs[kAXEnabledAttribute] as? Bool
    let menuActions = actionNames(menuEl)
    let menuMatches = filter.matches(
      role: kAXMenuRole,
      candidates: [
        menuTitle, menuDesc, menuId, kAXMenuRole, menuSubrole, owner.appName, owner.bundleId,
      ])
    if !interactiveOnly && menuMatches {
      if records.count >= limit {
        truncation.record(.maxElements)
        return
      }
      let ref = "e\(records.count + 1)"
      refs[ref] = SurfaceItem(
        owner: owner,
        stored: StoredElement(
          el: menuEl, role: kAXMenuRole, enabled: menuEnabled,
          secure: isSecureAXRole(kAXMenuRole, menuSubrole),
          inWebArea: false, hostPid: owner.pid, remoteBirths: &remoteBirths),
        subrole: menuSubrole)
      let frame = menuAttrs.frame
      var record: Object = [
        "ref": ref, "pid": owner.pid, "bundleId": nullable(owner.bundleId),
        "appName": nullable(owner.appName), "role": kAXMenuRole,
        "subrole": nullable(menuSubrole), "title": nullable(menuTitle),
        "description": nullable(menuDesc), "identifier": nullable(menuId),
        "enabled": nullable(menuEnabled), "actions": menuActions,
      ]
      if bounds { record["frame"] = frame?.json }
      records.append(record)
      var parts = ["[\(ref)] \(kAXMenuRole) \(owner.appName ?? "App") pid=\(owner.pid)"]
      if let menuTitle, !menuTitle.isEmpty { parts.append(menuTitle.debugDescription) }
      if bounds, let frame { parts.append("bounds=\(frame)") }
      lines.append(
        String(repeating: "  ", count: indent) + AXText.singleLine(parts.joined(separator: " ")))
    }
    let children = menuAttrs.children(truncation: &truncation)
    if depth >= maxDepth {
      if !children.isEmpty { truncation.record(.maxDepth) }
      return
    }
    for child in children {
      if Task.isCancelled { return }
      if let deadline, ContinuousClock().now >= deadline {
        truncation.record(.timeout)
        return
      }
      guard seen.insert(child).inserted else { continue }
      let attrs = AXBatch(child, AXBatch.identity + AXBatch.labels + AXBatch.menuKeys
        + [kAXMenuItemMarkCharAttribute] + (bounds ? AXBatch.geometry : []))
      do {
        guard try attrs.checked(kAXRoleAttribute) as? String == kAXMenuItemRole else { continue }
      } catch {
        truncation.record(.axError)
        continue
      }
      captureElements.append(AXReference(wrappedValue: child))
      recordSurfaceLabelFailures(
        attrs, keys: AXBatch.textLabels, truncation: &truncation)
      let title = attrs[kAXTitleAttribute] as? String
      let desc = attrs.description
      let id = attrs[kAXIdentifierAttribute] as? String
      let subrole = attrs.subrole
      let enabled = attrs[kAXEnabledAttribute] as? Bool
      let actions = actionNames(child)
      let markChar = attrs[kAXMenuItemMarkCharAttribute] as? String
      let cmdChar = attrs[kAXMenuItemCmdCharAttribute] as? String
      let cmdModifiers = attrs[kAXMenuItemCmdModifiersAttribute] as? NSNumber
      let cmdVirtualKey = attrs[kAXMenuItemCmdVirtualKeyAttribute] as? NSNumber
      let cmdGlyph = attrs[kAXMenuItemCmdGlyphAttribute] as? NSNumber
      let subMenu =
        (try? submenu(of: child)) ?? axElement(child, kAXShownMenuUIElementAttribute).flatMap {
          ax($0, kAXRoleAttribute) as? String == kAXMenuRole ? $0 : nil
        }
      let hasSubmenu = subMenu != nil
      let isInteractive = !actions.isEmpty || enabled != false
      let matchesFilter = filter.matches(
        role: kAXMenuItemRole,
        candidates: [
          title, desc, id, kAXMenuItemRole, subrole, owner.appName, owner.bundleId, markChar,
          cmdChar,
        ])
      if (!interactiveOnly || isInteractive) && matchesFilter {
        if records.count >= limit {
          truncation.record(.maxElements)
          return
        }
        let ref = "e\(records.count + 1)"
        refs[ref] = SurfaceItem(
          owner: owner,
          stored: StoredElement(
            el: child, role: kAXMenuItemRole, enabled: enabled,
            secure: isSecureAXRole(kAXMenuItemRole, subrole),
            inWebArea: false, hostPid: owner.pid, remoteBirths: &remoteBirths),
          subrole: subrole)
        let frame = attrs.frame
        var record: Object = [
          "ref": ref, "pid": owner.pid, "bundleId": nullable(owner.bundleId),
          "appName": nullable(owner.appName), "role": kAXMenuItemRole,
          "subrole": nullable(subrole), "title": nullable(title),
          "description": nullable(desc), "identifier": nullable(id),
          "enabled": nullable(enabled), "actions": actions, "hasSubmenu": hasSubmenu,
        ]
        if let markChar { record["markChar"] = markChar }
        if let cmdChar { record["cmdChar"] = cmdChar }
        if let cmdModifiers { record["cmdModifiers"] = cmdModifiers }
        if let cmdVirtualKey { record["cmdVirtualKey"] = cmdVirtualKey }
        if let cmdGlyph { record["cmdGlyph"] = cmdGlyph }
        if bounds { record["frame"] = frame?.json }
        records.append(record)
        let label = [title, desc, id].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        var parts = ["[\(ref)] \(kAXMenuItemRole) \(label.debugDescription)"]
        if let id = AXText.identifier(id, label: label) { parts.append(id) }
        if let markChar, !markChar.isEmpty { parts.append("mark=\(markChar.debugDescription)") }
        if let shortcut = AXText.shortcut(record) { parts.append(shortcut) }
        if hasSubmenu { parts.append("submenu") }
        if let flags = AXText.flags(actions, enabled: enabled) { parts.append(flags) }
        if bounds, let frame { parts.append("bounds=\(frame)") }
        lines.append(
          String(repeating: "  ", count: indent + 1) + AXText.singleLine(parts.joined(separator: " ")))
      }
      if let subMenu, axFrame(subMenu)?.isMeasurable == true {
        walkMenu(subMenu, owner: owner, depth: depth + 1, indent: indent + 2)
        if truncation.reasons.contains(.timeout) || truncation.reasons.contains(.maxElements) {
          return
        }
      }
    }
  }

  // Discover roots independently, then assign refs and apply the shared traversal budget
  // in inventory order, regardless of which application answered first.
  let isCancelled = AXWorker.cancellationCheck
  let popupLevel = Int(CGWindowLevelForKey(.popUpMenuWindow))
  let popups = Dictionary(grouping: discovery.cg.filter {
    $0.onScreen && $0.layer == popupLevel && $0.frame.isMeasurable
  }, by: \.pid)
  let scans = OSAllocatedUnfairLock(initialState:
    Array<Result<[AXReference], Error>>(repeating: .success([]), count: targets.count))
  DispatchQueue.concurrentPerform(iterations: targets.count) { i in
    let app = targets[i]
    let result = Result {
      try openMenus(
        for: app, popups: popups[app.processIdentifier] ?? [], deadline: deadline,
        isCancelled: isCancelled).map(AXReference.init)
    }
    scans.withLock { $0[i] = result }
  }
  inventory: for (app, scan) in zip(targets, scans.withLock { $0 }) {
    try Task.checkCancellation()
    if let deadline, ContinuousClock.now >= deadline {
      truncation.record(.timeout)
      break inventory
    }
    let pid = app.processIdentifier
    do {
      let menus = try scan.get()
      guard !menus.isEmpty else { continue }
      let birth = try processBirthToken(pid: pid)
      for menuRef in menus {
        let menuEl = menuRef.wrappedValue
        if let deadline, ContinuousClock.now >= deadline {
          truncation.record(.timeout)
          break inventory
        }
        if records.count >= limit {
          truncation.record(.maxElements)
          break inventory
        }
        let owner = SurfaceOwner(
          pid: pid, birth: birth, bundleId: app.bundleIdentifier, appName: app.localizedName,
          root: menuEl)
        owners.append(owner)
        walkMenu(menuEl, owner: owner, depth: 0, indent: 0)
        if truncation.reasons.contains(.timeout) || truncation.reasons.contains(.maxElements) {
          break inventory
        }
      }
    } catch let error as RPCError {
      if singleTarget { throw error }
      if discovery.isSilentSystemDaemon(app, axError: error.axError) { continue }
      unavailable.append(["pid": pid, "error": error.json])
      truncation.record(.axError)
    }
  }

  return SurfaceObservation(
    snapshot: SurfaceSnapshot(
      scope: .menus, elements: refs, owners: owners, captureElements: captureElements),
    records: records,
    text: lines.joined(separator: "\n"), truncation: truncation, visitedCount: seen.count,
    unavailable: unavailable)
}

func axWalkLimits(
  _ p: Object, defaultMaxDepth: Int = AXWalkDefaults.unfilteredMaxDepth
) throws -> (maxDepth: Int, maxElements: Int) {
  let maxDepth = try p.int("maxDepth", defaultMaxDepth)
  let maxElements = try p.int("maxElements", AXWalkDefaults.maxElements)
  guard (0...120).contains(maxDepth), (1...10000).contains(maxElements) else {
    throw RPCError(
      .invalidArgument, "maxDepth must be 0...120 and maxElements must be 1...10000.")
  }
  return (maxDepth, maxElements)
}
private enum WindowRoot {
  case reference(WindowSnapshot, String)
  case retained(StoredElement?)
}

private func usesWindowReferences(_ p: Object) -> Bool {
  p["rootRef"] != nil || p["cropRef"] is String || p["textRange"] != nil
}

// Pin the shared root/text/crop source before window discovery can suspend and evict it.
@MainActor func windowReferenceSnapshot(
  _ p: Object, _ store: SnapshotStore, baseline: (id: String, snapshot: WindowSnapshot)?
) throws -> WindowSnapshot? {
  guard usesWindowReferences(p) else { return nil }
  let id = try p.string("snapshotId")
  if let baseline, baseline.id == id { return baseline.snapshot }
  return try store.get(id).requireWindow()
}

@MainActor func snapshot(
  _ p: Object, _ w: NativeWindow, prior: WindowSnapshot? = nil,
  collectMarks: (([ScreenshotMark]) -> Void)? = nil,
  baseline: (id: String, snapshot: WindowSnapshot)? = nil,
  deadline: ContinuousClock.Instant? = nil, waitPrefix: [AXUIElement: AXBatch]? = nil
) async throws -> PendingObservation {
  let root: WindowRoot
  if p["rootRef"] != nil {
    guard let prior else { throw RPCError(.invalidArgument, "rootRef requires a snapshotId.") }
    root = try .reference(prior, p.string("rootRef"))
  } else {
    root = .retained(nil)
  }
  return try await captureWindowSnapshot(
    w, menu: p["scope"] as? String == "menubar", root: root, projection: AXProjection(p),
    manual: p.flag("enableManualAX"), collectMarks: collectMarks, baseline: baseline,
    deadline: deadline ?? observeScanDeadline(p), waitPrefix: waitPrefix)
}

@MainActor func captureWindowSnapshot(
  _ w: NativeWindow, projection: AXProjection, deadline: ContinuousClock.Instant? = nil
) async throws -> PendingObservation {
  try await captureWindowSnapshot(
    w, menu: false, root: .retained(nil), projection: projection, manual: false, collectMarks: nil,
    baseline: nil, deadline: deadline ?? observeScanDeadline([:]), waitPrefix: nil)
}

// A change probe uses the baseline's exact projection and subtree, even after the older
// snapshot that supplied its rootRef has expired. Retain only the winning observation.
@MainActor func captureWindowSnapshot(
  _ w: NativeWindow, matching baseline: (id: String, snapshot: WindowSnapshot),
  deadline: ContinuousClock.Instant? = nil
) async throws -> PendingObservation {
  try await captureWindowSnapshot(
    w, menu: baseline.snapshot.menuBar != nil, root: .retained(baseline.snapshot.rootEntry),
    projection: baseline.snapshot.projection, manual: false, collectMarks: nil,
    baseline: baseline, deadline: deadline ?? observeScanDeadline([:]), waitPrefix: nil)
}

@MainActor private func captureWindowSnapshot(
  _ w: NativeWindow, menu: Bool, root source: WindowRoot, projection: AXProjection,
  manual: Bool, collectMarks: (([ScreenshotMark]) -> Void)?,
  baseline: (id: String, snapshot: WindowSnapshot)?, deadline: ContinuousClock.Instant,
  waitPrefix: [AXUIElement: AXBatch]?
) async throws -> PendingObservation {
  guard let wid = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
  let markOrigin: CGPoint?
  if collectMarks != nil {
    guard let frame = w.frame, frame.isMeasurable else {
      throw RPCError(.captureUnavailable, "Window has no measurable bounds for annotation.")
    }
    markOrigin = frame.origin
  } else {
    markOrigin = nil
  }
  let (base, menuRoot, entry) = try await AXWorker.run {
    let app = appAX(w.pid)
    let menuRoot = menu ? axElement(app, kAXMenuBarAttribute) : nil
    try baseline?.snapshot.validateDiffTarget(w, menuRoot: menuRoot)
    if menu && menuRoot == nil {
      throw RPCError(baseline == nil ? .targetNotFound : .targetChanged, "Menu bar unavailable.")
    }
    let entry: StoredElement?
    switch source {
    case .retained(let root): entry = root
    case .reference(let old, let ref):
      if baseline != nil {
        try old.validateDiffTarget(w, menuRoot: menuRoot)
        entry = try old.element(ref)
      } else {
        entry = try old.resolve(ref, w, access: .read)
        guard menu == (old.menuBar != nil) else {
          throw RPCError(.targetChanged, "Root scope changed.")
        }
      }
    }
    if let before = baseline?.snapshot {
      if let entry {
        guard entry.hasLiveProcess(hostPid: w.pid) else {
          throw RPCError(.targetChanged, "Root element process changed. Observe again.")
        }
        try before.validateMembership(entry.el, w)
      }
      guard before.projection == projection, CFEqual(before.root, entry?.el ?? menuRoot ?? w.el)
      else {
        throw RPCError(
          .invalidArgument, "Diff projection changed. Use the baseline filters, limits and root.")
      }
    }
    let base = Tree(
      projection: projection, focused: axElement(app, kAXFocusedUIElementAttribute),
      menu: menu, renderLines: baseline == nil, markWindow: markOrigin.map { (w.el, $0) }, hostPid: w.pid,
      deadline: deadline)
    return (base, menuRoot, entry)
  }
  let root = entry?.el ?? menuRoot ?? w.el
  let web = entry?.inWebArea ?? false
  let tree: Tree
  if let waitPrefix {
    // The predicate walk already handled lazy web activation. Project its cached
    // prefix and continue from the first node it didn't have to visit.
    var base = base
    base.cachedPrefix = waitPrefix
    tree = try await base.scanned(root: root, web: web)
  } else {
    var lazyWebWakeUntil: ContinuousClock.Instant?
    tree = try await base.collect(
      root: root, window: w, web: web, manual: manual,
      lazyWebWakeUntil: &lazyWebWakeUntil)
  }
  collectMarks?(tree.marks)
  let output = WindowProjection(tree)
  let menuRef = menuRoot.map(AXReference.init)
  guard let result = await AXWorker.run({
    windowObservation(
      w, wid: wid, tree: output, menuRoot: menuRef?.wrappedValue, entry: entry, baseline: baseline)
  }) else { throw CancellationError() }
  return result
}

func windowObservation(
  _ w: NativeWindow, wid: CGWindowID, tree: Tree, menuRoot: AXUIElement?, entry: StoredElement?,
  baseline: (id: String, snapshot: WindowSnapshot)?
) -> PendingObservation {
  windowObservation(
    w, wid: wid, tree: WindowProjection(tree), menuRoot: menuRoot, entry: entry, baseline: baseline)
}

private struct WindowProjection: Sendable {
  let records: [ObservedElement], lines: [String], projection: AXProjection, visitedCount: Int
  let focusedRef: String?, truncated: Bool, truncatedReasons: [TruncationReason]
  init(_ tree: Tree) {
    records = tree.records
    lines = tree.lines
    projection = tree.projection
    visitedCount = tree.visitedCount
    focusedRef = tree.focusedRef
    truncated = tree.truncated
    truncatedReasons = tree.truncatedReasons
  }
}

private func windowObservation(
  _ w: NativeWindow, wid: CGWindowID, tree: WindowProjection, menuRoot: AXUIElement?, entry: StoredElement?,
  baseline: (id: String, snapshot: WindowSnapshot)?
) -> PendingObservation {
  let windowMetadata = w.json
  let observed = WindowSnapshot(
    pid: w.pid, birthToken: w.birth, windowId: wid,
    windowDocument: w.document, windowFrame: w.frame,
    windowElement: w.el, menuBar: menuRoot,
    elements: Dictionary(uniqueKeysWithValues: tree.records.map { ($0.ref, $0.stored) }),
    root: entry?.el ?? menuRoot ?? w.el, projection: tree.projection,
    records: tree.records, truncated: tree.truncated, truncatedReasons: tree.truncatedReasons,
    rootEntry: entry, windowMetadata: windowMetadata)
  let header = AXText.singleLine(
    "\(w.app.localizedName ?? "App") pid=\(w.pid) windowId=\(wid) \((w.title ?? "").debugDescription)"
    + (w.document.map { " document=\($0.debugDescription)" } ?? ""))
  var result: Object = [
    "window": windowMetadata,
    "focusedRef": nullable(tree.focusedRef), "truncated": tree.truncated,
    "visitedCount": tree.visitedCount,
  ]
  if !tree.truncatedReasons.isEmpty {
    result["truncatedReasons"] = tree.truncatedReasons.map(\.rawValue)
  }
  if let baseline {
    let diff = observed.diff(from: baseline.snapshot, id: baseline.id)
    result["diff"] = diff.data
    result["text"] = header + "\n" + diff.text
  } else {
    result["elements"] = tree.records.map(\.record)
    result["text"] = ([header] + tree.lines).joined(separator: "\n")
  }
  return PendingObservation(fields: result, snapshot: .window(observed))
}

typealias TextSlice = (data: Object, text: String, section: String)

@MainActor func resolveWindowReferences(
  _ w: NativeWindow, prior: WindowSnapshot?,
  textRange: TextRangeRequest?, geometry: ObserveGeometry?
) async throws -> (textSlice: TextSlice?, crop: CGRect?) {
  guard textRange != nil || geometry?.retainedCropRef != nil else { return (nil, geometry?.cropRect) }
  guard let prior else { throw RPCError(.invalidArgument, "Window references require a snapshotId.") }
  return try await AXWorker.run {
    let slice = try textRange.map {
      try readTextSlice(
        $0.rootRef, range: CFRange(location: $0.location, length: $0.length), from: prior, in: w)
    }
    let crop = try geometry?.retainedCropRef.map { try prior.cropBounds($0, w) } ?? geometry?.cropRect
    return (slice, crop)
  }
}

extension LiveActionRef {
  // A crop observes the current tree. Never hold a read lease waiting for the
  // element to appear; incomplete scans still cannot prove absence or uniqueness.
  func cropMatch(in tree: Tree) throws -> StoredElement {
    var lookup = Lookup()
    guard let match = try lookup.candidate(for: self, in: tree, parentDocument: nil, document: nil)
    else { throw lookup.error }
    return match
  }

  @MainActor func cropBounds(
    in w: NativeWindow, manual: Bool, requestDeadline: DispatchTime?
  ) async throws -> CGRect {
    guard let id = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
    let deadline = try browserScanDeadline(from: requestDeadline) ?? observeScanDeadline([:])
    var lazyWebWakeUntil: ContinuousClock.Instant?
    var scan = try await Tree(
      projection: AXProjection([:], defaultFilteredDepth: true), focused: nil, menu: false,
      renderLines: false, markWindow: nil, hostPid: w.pid, liveRef: self, deadline: deadline
    ).collect(root: w.el, window: w, web: false, manual: manual, lazyWebWakeUntil: &lazyWebWakeUntil)
    if ContinuousClock.now >= deadline { scan.truncation.record(.timeout) }
    let entry = try cropMatch(in: scan)
    return try await AXWorker.run {
      let live = try Discovery().resolveWindow(["windowId": id, "pid": w.pid])
      guard sameOCRWindow(live, w) else {
        throw RPCError(.targetChanged, "Window, document or bounds changed while resolving cropRef.")
      }
      try WindowSnapshot.validateElement(
        entry, live, access: .allowDisabled, selector: self, deadline: deadline)
      let bounds = try entry.cropBounds(in: live)
      guard ContinuousClock.now < deadline else {
        throw RPCError(.actionFailed, "Timed out verifying cropRef bounds.")
      }
      return bounds
    }
  }
}

func readTextSlice(
  _ ref: String, range: CFRange, from prior: WindowSnapshot, in w: NativeWindow
) throws -> TextSlice {
  guard prior.menuBar == nil else {
    throw RPCError(.invalidArgument, "textRange cannot use a menu bar snapshot.")
  }
  guard let wid = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
  let entry = try prior.resolve(ref, w, access: .read)
  guard !entry.secure && !isSecure(entry.el) else {
    throw RPCError(.permissionDenied, "Cannot read text range from a secure field.")
  }
  guard range.location >= 0, range.length >= 0 else {
    throw RPCError(.invalidArgument, "textRange location and length must be non-negative.")
  }
  let (end, overflow) = range.location.addingReportingOverflow(range.length)
  guard !overflow else {
    throw RPCError(.invalidArgument, "textRange location + length overflows.")
  }
  let charCount = axInt(entry.el, kAXNumberOfCharactersAttribute)
  if let count = charCount {
    guard range.location <= count && end <= count else {
      throw RPCError(
        .invalidArgument,
        "textRange \(range.location)..<\(end) is out of bounds for characterCount \(count).")
    }
  }
  var cfRange = range
  guard let rangeVal = AXValueCreate(.cfRange, &cfRange) else {
    throw RPCError(.invalidArgument, "Invalid textRange.")
  }
  var raw: CFTypeRef?
  let rc = AXUIElementCopyParameterizedAttributeValue(
    entry.el, kAXStringForRangeParameterizedAttribute as CFString, rangeVal, &raw)
  let text: String
  if rc == .success {
    guard let value = raw as? String else {
      throw RPCError(.actionFailed, "AXStringForRange did not return a string.")
    }
    text = value
  } else if rc == .noValue && range.length == 0 && charCount != nil {
    text = ""
  } else {
    let code: ErrorCode
    switch rc {
    case .apiDisabled: code = .permissionDenied
    case .attributeUnsupported, .parameterizedAttributeUnsupported, .notImplemented:
      code = .unsupportedAction
    case .cannotComplete: code = .unknownOutcome
    default: code = .actionFailed
    }
    throw RPCError(code, "AXStringForRange returned AX error \(rc.rawValue).")
  }
  let selectedRange = axRange(entry.el, kAXSelectedTextRangeAttribute)
  let data: Object = [
    "text": text,
    "range": ["location": range.location, "length": range.length],
    "characterCount": nullable(charCount),
    "selectedRange": nullable(
      selectedRange.map { ["location": $0.location, "length": $0.length] }),
  ]
  let header =
    "\(w.app.localizedName ?? "App") pid=\(w.pid) windowId=\(wid) \((w.title ?? "").debugDescription)"
    + (w.document.map { " document=\($0.debugDescription)" } ?? "")
  var meta = ["[\(ref)] \(entry.role)", "slice=\(range.location)..\(end)"]
  if let charCount { meta.append("chars=\(charCount)") }
  if let sel = selectedRange {
    meta.append(
      sel.length == 0 ? "caret=\(sel.location)" : "sel=\(sel.location)..\(sel.location + sel.length)"
    )
  }
  let section = meta.joined(separator: " ") + "\n" + text
  return (data, header + "\n" + section, section)
}

struct ObserveGeometry {
  enum CropRef {
    case retained(String)
    case live(LiveActionRef, manual: Bool)
  }
  let cropRef: CropRef?, cropRect: CGRect?, annotate: Bool
  var retainedCropRef: String? {
    if case .retained(let ref) = cropRef { return ref }
    return nil
  }

  init(_ p: Object) throws {
    cropRef = try p["cropRef"].map { raw in
      if let selector = raw as? Object {
        // A requested AX projection already enables manual AX before capture.
        let manual = try !p.flag("includeAx", true) && p.flag("enableManualAX")
        return .live(try LiveActionRef(cropRef: selector), manual: manual)
      }
      return .retained(try p.string("cropRef"))
    }
    cropRect = try p["cropRect"].map { raw in
      guard let rect = raw as? Object, rect.count == 4 else {
        throw RPCError(.invalidArgument, "cropRect requires x, y, width and height.")
      }
      let width = try rect.number("width")
      let height = try rect.number("height")
      guard width > 0, height > 0 else {
        throw RPCError(.invalidArgument, "cropRect width and height must be positive.")
      }
      return try CGRect(x: rect.number("x"), y: rect.number("y"), width: width, height: height)
    }
    annotate = try p.flag("annotate")
    guard cropRef == nil || cropRect == nil else {
      throw RPCError(.invalidArgument, "Pass only one of cropRef or cropRect.")
    }
    let scope = p["scope"] as? String
    if scope == "menubar" || scope.flatMap(SurfaceScope.init(rawValue:)) != nil,
      cropRef != nil || cropRect != nil || annotate
    {
      throw RPCError(
        .invalidArgument,
        "Menu bar and non-window surface scopes do not support image geometry.")
    }
    if scope == "display" || p["displayId"] != nil, cropRef != nil || annotate {
      throw RPCError(.invalidArgument, "cropRef and annotate: true require a window target.")
    }
    if let cropRef = retainedCropRef {
      guard !cropRef.isEmpty, let id = p["snapshotId"] as? String, !id.isEmpty else {
        throw RPCError(
          .invalidArgument, "cropRef and a previous window snapshotId must be nonempty.")
      }
    }
    if annotate, try !p.flag("includeAx", true) {
      throw RPCError(.invalidArgument, "annotate: true requires includeAx: true.")
    }
  }
}

struct TextRangeRequest {
  let rootRef: String, snapshotId: String, location: Int, length: Int

  init?(_ p: Object) throws {
    guard let raw = p["textRange"] else { return nil }
    let scope = try p["scope"] == nil ? "window" : p.string("scope")
    guard scope == "window", p["displayId"] == nil else {
      throw RPCError(.invalidArgument, "textRange requires window scope without displayId.")
    }
    guard let rootRef = p["rootRef"] as? String, !rootRef.isEmpty,
      let snapshotId = p["snapshotId"] as? String, !snapshotId.isEmpty
    else {
      throw RPCError(.invalidArgument, "textRange requires non-empty rootRef and snapshotId.")
    }
    guard let obj = raw as? Object, obj.count == 2 else {
      throw RPCError(.invalidArgument, "textRange requires location and length.")
    }
    let location = try obj.integer("location", as: Int.self)
    let length = try obj.integer("length", as: Int.self)
    guard location >= 0, length >= 0 else {
      throw RPCError(.invalidArgument, "textRange location and length must be non-negative.")
    }
    let (_, overflow) = location.addingReportingOverflow(length)
    guard !overflow else {
      throw RPCError(.invalidArgument, "textRange location + length overflows.")
    }
    self.rootRef = rootRef
    self.snapshotId = snapshotId
    self.location = location
    self.length = length
  }
}

@MainActor func diffBaseline(_ p: Object, _ store: SnapshotStore) throws -> (
  id: String, snapshot: WindowSnapshot
)? {
  guard p["diffFromSnapshotId"] != nil else { return nil }
  let id = try p.string("diffFromSnapshotId")
  let scope = try p["scope"] == nil ? "window" : p.string("scope")
  guard scope == "window" || scope == "menubar", p["displayId"] == nil,
    try p.flag("includeAx", true)
  else {
    throw RPCError(
      .invalidArgument, "diffFromSnapshotId requires a window or menu bar AX observation.")
  }
  return (id, try store.get(id).requireWindow())
}

let allowedObserveOptionKeys: Set<String> = [
  "compact", "interactiveOnly", "includeBounds", "query", "role", "matchMode",
  "rootRef", "snapshotId", "textRange", "diffFromSnapshotId", "maxDepth", "maxElements",
  "enableManualAX", "includeBrowserMetadata", "cropRef", "cropRect", "annotate",
]

private let nonAxObserveOptionKeys: Set<String> = [
  "includeBrowserMetadata", "cropRef", "cropRect", "annotate", "snapshotId",
]

let axObserveOptionKeys: Set<String> = allowedObserveOptionKeys.subtracting(
  nonAxObserveOptionKeys)

private let topLevelScreenshotKeys = [
  "screenshotFormat", "screenshotQuality", "maxImageDimension", "saveImagePath", "showsCursor",
]

struct ActObservePlan {
  let options: Object
  let observeAfter: Bool
  let capture: CaptureRequest
  let includeBrowserMetadata: Bool
  let enableManualAX: Bool
  let annotate: Bool
  var captureAfter: Bool { observeAfter || capture.requested || includeBrowserMetadata }
  var referencesRetainedSnapshot: Bool {
    options["diffFromSnapshotId"] != nil || usesWindowReferences(options)
  }

  init(_ p: Object) throws {
    let parsedOptions: Object
    if let raw = p["observeOptions"] {
      guard let obj = raw as? Object else {
        throw RPCError(.invalidArgument, "observeOptions must be an object.")
      }
      let disallowed = Set(obj.keys).subtracting(allowedObserveOptionKeys)
      guard disallowed.isEmpty else {
        let names = disallowed.sorted().joined(separator: ", ")
        throw RPCError(.invalidArgument, "Unsupported observeOptions field(s): \(names).")
      }
      parsedOptions = obj
    } else {
      parsedOptions = [:]
    }
    let annotateOpt = try parsedOptions.flag("annotate")
    let browserOpt = try parsedOptions.flag("includeBrowserMetadata")
    let manualAXOpt = try parsedOptions.flag("enableManualAX")
    let hasAx = axObserveOptionKeys.contains(where: { parsedOptions[$0] != nil }) || annotateOpt
    let explicitObserveAfter = p["observeAfter"] != nil ? try p.flag("observeAfter") : nil
    if hasAx && explicitObserveAfter == false {
      throw RPCError(
        .invalidArgument,
        "observeOptions AX options cannot be combined with observeAfter: false.")
    }
    options = parsedOptions
    annotate = annotateOpt
    includeBrowserMetadata = browserOpt
    enableManualAX = manualAXOpt
    observeAfter = explicitObserveAfter ?? hasAx
    capture = try CaptureRequest(p, afterAction: parsedOptions)
  }

  func targetsDisplay(_ target: Object) -> Bool {
    target["displayId"] != nil && target["windowId"] == nil && target["pid"] == nil
      && target["app"] == nil && target["snapshotId"] == nil
  }

  func buildObserveParams(
    topParams p: Object, target: Object, surface: SurfaceSnapshot?, priorWindow: WindowSnapshot?
  ) -> Object {
    var obs = options
    if obs["snapshotId"] == nil, usesWindowReferences(obs),
      let topSnapshotId = p["snapshotId"]
    {
      obs["snapshotId"] = topSnapshotId
    }
    if let surface {
      obs["scope"] = surface.scope.rawValue
      if let pid = p["pid"] { obs["pid"] = pid }
      if let app = p["app"] { obs["app"] = app }
    } else if targetsDisplay(target) {
      obs["scope"] = "display"
      obs["displayId"] = target["displayId"]
    } else {
      obs["scope"] = priorWindow?.menuBar != nil ? "menubar" : "window"
      if let wid = target["windowId"] {
        obs["windowId"] = wid
      } else {
        obs["windowTitle"] = target["windowTitle"]
        obs["windowTitleMatchMode"] = target["windowTitleMatchMode"]
      }
      if let pid = target["pid"] { obs["pid"] = pid }
      if let app = target["app"] { obs["app"] = app }
    }
    for key in topLevelScreenshotKeys {
      if let value = p[key] { obs[key] = value }
    }
    obs["includeAx"] = observeAfter && obs["displayId"] == nil
    obs["screenshot"] = capture.image
    obs["ocr"] = p["ocrAfter"] ?? false
    return obs
  }

  @MainActor func validatePreDispatch(
    topParams p: Object, target: Object, surface: SurfaceSnapshot?, priorWindow: WindowSnapshot?,
    pinned: NativeWindow? = nil, store: SnapshotStore
  ) throws {
    if let surface {
      if options["cropRef"] != nil || options["cropRect"] != nil || annotate
        || options["diffFromSnapshotId"] != nil || includeBrowserMetadata
        || options["textRange"] != nil || options["rootRef"] != nil
        || enableManualAX
      {
        throw RPCError(
          .invalidArgument,
          "Surface scope \"\(surface.scope.rawValue)\" does not support window-only observeOptions."
        )
      }
    }
    guard captureAfter || !options.isEmpty else { return }
    let obs = buildObserveParams(
      topParams: p, target: target, surface: surface, priorWindow: priorWindow)
    if obs["snapshotId"] != nil { _ = try obs.string("snapshotId") }
    let geometry = try ObserveGeometry(obs)
    if let surface {
      try validateSurfaceObserveArgs(surface.scope, obs)
      _ = try AXProjection(obs)
      return
    }
    let scope = obs["scope"] as? String ?? "window"
    if scope == "display" { _ = try obs.integer("displayId", as: CGDirectDisplayID.self) }
    if includeBrowserMetadata && scope != "window" {
      throw RPCError(
        .invalidArgument, "includeBrowserMetadata requires window scope without displayId.")
    }
    let textRange = try TextRangeRequest(obs)
    let baseline = try diffBaseline(obs, store)
    let projection = try AXProjection(obs)
    var rootEntry: StoredElement?
    if let textRange {
      let prior = try store.get(textRange.snapshotId).requireWindow()
      guard prior.menuBar == nil else {
        throw RPCError(.invalidArgument, "textRange cannot use a menu bar snapshot.")
      }
      let entry: StoredElement
      if let pinned {
        entry = try prior.resolve(textRange.rootRef, pinned, access: .read)
      } else {
        try prior.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
        entry = try prior.element(textRange.rootRef)
      }
      guard !entry.secure else {
        throw RPCError(.permissionDenied, "Cannot read text range from a secure field.")
      }
      // Do not check AXNumberOfCharacters before dispatch: the batch itself may populate or
      // lengthen the text field (e.g., set_value/type/paste/load) before post-action readTextSlice.
    }
    if obs["rootRef"] != nil {
      let rootRef = try obs.string("rootRef")
      guard !rootRef.isEmpty else {
        throw RPCError(.invalidArgument, "observeOptions.rootRef must be non-empty.")
      }
      let snapId = try obs.string("snapshotId")
      guard !snapId.isEmpty else {
        throw RPCError(.invalidArgument, "observeOptions.rootRef requires a non-empty snapshotId.")
      }
      let prior = try store.get(snapId).requireWindow()
      guard (scope == "menubar") == (prior.menuBar != nil) else {
        throw RPCError(.targetChanged, "Root scope changed.")
      }
      if let pinned {
        if baseline != nil {
          let menuRoot =
            scope == "menubar" ? axElement(appAX(pinned.pid), kAXMenuBarAttribute) : nil
          try prior.validateDiffTarget(pinned, menuRoot: menuRoot)
          let entry = try prior.element(rootRef)
          guard entry.hasLiveProcess(hostPid: pinned.pid) else {
            throw RPCError(.targetChanged, "Root element process changed. Observe again.")
          }
          try prior.validateMembership(entry.el, pinned)
          rootEntry = entry
        } else {
          rootEntry = try prior.resolve(rootRef, pinned, access: .read)
        }
      } else {
        try prior.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
        rootEntry = try prior.element(rootRef)
      }
    }
    if let cropRef = geometry.retainedCropRef {
      let prior = try store.get(obs.string("snapshotId")).requireWindow()
      guard prior.menuBar == nil else {
        throw RPCError(.invalidArgument, "cropRef cannot use a menu bar snapshot.")
      }
      if let pinned {
        try prior.validateCropRefPreDispatch(cropRef, pinned)
      } else {
        try prior.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
        _ = try prior.element(cropRef)
      }
    }
    if let baseline {
      try baseline.snapshot.validatePreDispatchDiff(
        projection, menuBarScope: scope == "menubar", expectedRoot: rootEntry?.el,
        target: target, priorWindow: priorWindow, pinned: pinned)
    }
  }

  @MainActor func preflightLiveWindow(
    topParams p: Object,
    actions: [(String, Object)],
    preflightTarget: Object,
    target: inout Object,
    pinned: inout NativeWindow?,
    surface: SurfaceSnapshot?,
    priorWindow: WindowSnapshot?,
    store: SnapshotStore,
    resolveWindow: (Object) throws -> NativeWindow = { try Discovery().resolveWindow($0) }
  ) throws {
    try validatePreDispatch(
      topParams: p, target: preflightTarget, surface: surface, priorWindow: priorWindow,
      pinned: pinned, store: store)
    let deferForLaunch =
      GlobalAction.launchesBeforeWindowAction(actions) && target["windowId"] == nil
      && priorWindow == nil
    guard pinned == nil, surface == nil, !deferForLaunch, referencesRetainedSnapshot,
      preflightTarget["windowId"] != nil || preflightTarget["pid"] != nil
        || preflightTarget["app"] != nil
    else { return }
    let seededByOpenURL = target["windowId"] == nil && preflightTarget["windowId"] != nil
    let live = try resolveWindow(preflightTarget)
    try validatePreDispatch(
      topParams: p, target: preflightTarget, surface: nil, priorWindow: nil, pinned: live,
      store: store)
    if !seededByOpenURL {
      pinned = live
      target["windowId"] = live.id
      target["pid"] = live.pid
    }
  }
}
