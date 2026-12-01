import AppKit
import ApplicationServices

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
  [kAXRoleAttribute, kAXSubroleAttribute].contains { ax(el, $0) as? String == "AXSecureTextField" }
}
func axScalar(_ el: AXUIElement) -> Any? {
  guard !isSecure(el), let v = ax(el, kAXValueAttribute) else { return nil }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n }
  return nil
}
func submenu(of item: AXUIElement) throws -> AXUIElement? {
  try childrenAX(item).first { try readAX($0, kAXRoleAttribute) as? String == kAXMenuRole }
}
func resolveMenuCommand(path: [String], pid: pid_t) throws -> (
  el: AXUIElement, matchedPath: [String]
) {
  guard path.count >= 2 else { throw RPCError(.invalidArgument, "Specify a menu and command.") }
  guard let root = try readAX(appAX(pid), kAXMenuBarAttribute),
    CFGetTypeID(root) == AXUIElementGetTypeID()
  else { throw RPCError(.targetNotFound, "Menu bar unavailable for pid \(pid).") }
  func ellipsis(_ title: String) -> String {
    title.hasSuffix("...") ? String(title.dropLast(3)) + "…" : title
  }
  var el = (root as! AXUIElement)
  var matched = [String]()
  for (index, segment) in path.enumerated() {
    let role = index == 0 ? kAXMenuBarItemRole : kAXMenuItemRole
    let container = try index == 0 ? el : submenu(of: el)
    var titles = [(el: AXUIElement, title: String)]()
    for child in try container.map(childrenAX) ?? [] {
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
  let el: AXUIElement, role: String, enabled: Bool?, secure: Bool, inWebArea: Bool
}
extension CGRect {
  fileprivate var isMeasurable: Bool {
    origin.x.isFinite && origin.y.isFinite && size.width.isFinite && size.height.isFinite
      && size.width > 0 && size.height > 0
  }
  fileprivate func measuredRelative(to origin: CGPoint) -> CGRect? {
    guard isMeasurable else { return nil }
    let local = offsetBy(dx: -origin.x, dy: -origin.y)
    return local.isMeasurable ? local : nil
  }
}
private struct AXProjection: Equatable {
  let compact: Bool, interactiveOnly: Bool, includeBounds: Bool, query: String?, maxDepth: Int,
    maxElements: Int

  init(_ p: Object) throws {
    self.compact = try p.flag("compact", true)
    self.interactiveOnly = try p.flag("interactiveOnly")
    self.includeBounds = try p.flag("includeBounds")
    self.query = p["query"] as? String
    let (maxDepth, maxElements) = try axWalkLimits(p)
    self.maxDepth = maxDepth
    self.maxElements = maxElements
  }
}
private struct ObservedElement {
  let ref: String, stored: StoredElement, fields: Object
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
  let windowElement: AXUIElement, menuBar: AXUIElement?, elements: [String: StoredElement]
  fileprivate let root: AXUIElement, projection: AXProjection, records: [ObservedElement],
    truncated: Bool

  private func pins(_ w: NativeWindow) -> Bool {
    w.pid == pid && w.birth == birthToken && w.id == windowId && CFEqual(w.el, windowElement)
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
  fileprivate func diff(from baseline: Self, id: String) -> (data: Object, text: String) {
    let previous = Dictionary(uniqueKeysWithValues: baseline.records.map { ($0.stored.el, $0) })
    let current = Set(records.map { $0.stored.el })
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
    let removed = baseline.records.filter { !current.contains($0.stored.el) }.map(\.record)
    var lines = [
      "AX diff: \(added.count) added, \(removed.count) removed, \(changed.count) changed"
    ]
    if !changedRefs.isEmpty { lines.append("Changed refs: " + changedRefs.joined(separator: ", ")) }
    if baseline.truncated { lines.append("Baseline AX snapshot was truncated.") }
    if truncated { lines.append("New AX snapshot was truncated.") }
    return (
      [
        "fromSnapshotId": id, "baselineTruncated": baseline.truncated,
        "added": added, "removed": removed, "changed": changed,
      ], lines.joined(separator: "\n")
    )
  }
  fileprivate func element(_ ref: String) throws -> StoredElement {
    guard let e = elements[ref] else {
      throw RPCError(.staleSnapshot, "Unknown element reference \(ref).")
    }
    return e
  }
  fileprivate func validateMembership(_ el: AXUIElement, _ w: NativeWindow) throws {
    let belongs: Bool
    if let menuBar {
      guard let live = axElement(appAX(w.pid), kAXMenuBarAttribute), CFEqual(live, menuBar) else {
        throw RPCError(.targetChanged, "Menu bar changed.")
      }
      belongs = isDescendant(el, of: live)
    } else if CFEqual(el, w.el) {
      belongs = true
    } else if let owner = axElement(el, kAXWindowAttribute) {
      belongs = CFEqual(owner, w.el)
    } else {
      belongs = isDescendant(el, of: w.el)
    }
    guard belongs else {
      throw RPCError(.targetChanged, "Element no longer belongs to the observed target.")
    }
  }
  func resolve(_ ref: String, _ w: NativeWindow, enabledRequired: Bool = true) throws
    -> StoredElement
  {
    try validate(w)
    let e = try element(ref)
    var pid: pid_t = 0
    guard AXUIElementGetPid(e.el, &pid) == .success, pid == w.pid,
      ax(e.el, kAXRoleAttribute) as? String == e.role,
      ax(e.el, kAXEnabledAttribute) as? Bool == e.enabled, isSecure(e.el) == e.secure
    else { throw RPCError(.targetChanged, "Element role, security or enabled state changed.") }
    try validateMembership(e.el, w)
    if enabledRequired && e.enabled == false {
      throw RPCError(.unsupportedAction, "Element is disabled.")
    }
    return e
  }
  func cropBounds(_ ref: String, _ w: NativeWindow) throws -> CGRect {
    guard menuBar == nil else {
      throw RPCError(.invalidArgument, "cropRef cannot use a menu bar snapshot.")
    }
    let entry = try resolve(ref, w, enabledRequired: false)
    guard windowFrame == w.frame else {
      throw RPCError(
        .targetChanged, "Window frame changed since the cropRef snapshot. Observe again.")
    }
    guard let frame = w.frame, frame.isMeasurable,
      let crop = axFrame(entry.el)?.measuredRelative(to: frame.origin)
    else { throw RPCError(.captureUnavailable, "Window or cropRef has no measurable bounds.") }
    return crop
  }
}
private func isDescendant(_ el: AXUIElement, of root: AXUIElement) -> Bool {
  var cursor: AXUIElement? = el
  var seen = Set<AXUIElement>()
  while let node = cursor, seen.insert(node).inserted {
    if CFEqual(node, root) { return true }
    cursor = axElement(node, kAXParentAttribute)
  }
  return false
}
struct Extra {
  let owner: ExtrasOwner, stored: StoredElement, subrole: String?
}
struct ExtrasSnapshot {
  let elements: [String: Extra]

  func resolveExtra(_ ref: String, pidFilter: pid_t?) throws -> Extra {
    guard let extra = elements[ref] else {
      throw RPCError(.staleSnapshot, "Unknown extras ref \(ref).")
    }
    let owner = extra.owner
    let entry = extra.stored
    guard pidFilter == nil || pidFilter == owner.pid else {
      throw RPCError(.targetChanged, "Extras item belongs to a different process.")
    }
    guard let app = NSRunningApplication(processIdentifier: owner.pid), !app.isTerminated,
      (try? processBirthToken(pid: owner.pid)) == owner.birth,
      let root = axElement(appAX(owner.pid), kAXExtrasMenuBarAttribute), CFEqual(root, owner.root),
      try extrasItems(under: root).contains(where: { CFEqual($0, entry.el) })
    else { throw RPCError(.targetChanged, "Extras item or its owner changed. Observe again.") }
    var pid: pid_t = 0
    guard AXUIElementGetPid(entry.el, &pid) == .success, pid == owner.pid,
      try readAX(entry.el, kAXRoleAttribute) as? String == entry.role,
      try readAX(entry.el, kAXSubroleAttribute) as? String == extra.subrole,
      try readAX(entry.el, kAXEnabledAttribute) as? Bool == entry.enabled,
      isSecure(entry.el) == entry.secure
    else { throw RPCError(.targetChanged, "Extras element identity or state changed.") }
    guard entry.enabled != false else {
      throw RPCError(.unsupportedAction, "Extras item is disabled.")
    }
    return extra
  }
}
enum Snapshot {
  case window(WindowSnapshot)
  case extras(ExtrasSnapshot)

  func requireWindow() throws -> WindowSnapshot {
    guard case .window(let w) = self else {
      throw RPCError(.invalidArgument, "Window operation cannot use an extras snapshot.")
    }
    return w
  }
}
final class SnapshotStore {
  private var snapshots: [(id: String, target: Snapshot)] = []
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
    if snapshots.count > 16 { snapshots.removeFirst() }
    return id
  }
  func clear() -> Int {
    let count = snapshots.count
    snapshots.removeAll()
    return count
  }
}
struct WaitPredicate {
  let kind: String, role: String?, title: String?, text: String?, value: Any?, ref: AXUIElement?

  init(_ condition: Object, kind: String, ref: AXUIElement?) throws {
    self.kind = kind
    self.ref = ref
    role = try condition["role"].map { _ in try condition.string("role") }
    title = try condition["title"].map { _ in try condition.string("title") }
    text = condition["text"] as? String
    value = condition["value"]
    if kind == "element_value", value == nil {
      throw RPCError(.invalidArgument, "element_value needs value.")
    }
  }

  func accepts(_ el: AXUIElement, role: String) -> Bool {
    (self.role == nil || self.role == role) && (ref.map { CFEqual($0, el) } ?? true)
  }

  func matches(title: String?, desc: String?, id: String?, value: Any?, enabled: Bool?) -> Bool {
    if let wanted = self.title, wanted != title { return false }
    if let text,
      ![title, desc, id, value as? String].contains(where: { $0?.contains(text) == true })
    {
      return false
    }
    if kind == "element_value", let expected = self.value { return sameValue(expected, value) }
    return kind != "element_enabled" || enabled == true
  }
}

private struct Tree {
  let projection: AXProjection, focused: AXUIElement?, menu: Bool, renderLines: Bool
  let markWindow: (root: AXUIElement, origin: CGPoint)?
  var predicate: WaitPredicate?
  private(set) var projectedCount = 0
  var records = [ObservedElement](), lines = [String](), seen = Set<AXUIElement>(),
    marks = [ScreenshotMark]()
  var focusedRef: String?, truncated = false, emptyWebArea = false
  private var stopped: Bool { predicate != nil && !records.isEmpty }
  mutating func walk(_ el: AXUIElement, depth: Int, indent: Int, web: Bool) {
    guard !stopped else { return }
    let visitLimit = max(projection.maxElements * 12, 8000)
    guard projectedCount < projection.maxElements, seen.count < visitLimit else {
      truncated = true
      return
    }
    guard seen.insert(el).inserted else { return }
    AXUIElementSetMessagingTimeout(el, 2)
    guard let role = ax(el, kAXRoleAttribute) as? String else {
      truncated = true
      return
    }
    var rawChildren: CFTypeRef?
    let rc = AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &rawChildren)
    if rc != .success && rc != .noValue && rc != .attributeUnsupported { truncated = true }
    let children = rawChildren as? [AXUIElement] ?? []
    let inWeb = web || role == "AXWebArea"
    if role == "AXWebArea" && children.isEmpty { emptyWebArea = true }
    let visible = project(el, role: role, inWeb: inWeb, childCount: children.count, indent: indent)
    if stopped { return }
    if depth == projection.maxDepth {
      if !children.isEmpty { truncated = true }
      return
    }
    for child in children {
      if stopped { break }
      if projectedCount >= projection.maxElements || seen.count >= visitLimit {
        truncated = true
        break
      }
      walk(child, depth: depth + 1, indent: indent + (visible ? 1 : 0), web: inWeb)
    }
  }

  private mutating func project(
    _ el: AXUIElement, role: String, inWeb: Bool, childCount: Int,
    indent: Int
  ) -> Bool {
    // The wait projection counts every valid role, just like a non-compact snapshot.
    if let predicate {
      projectedCount += 1
      if !predicate.accepts(el, role: role) { return true }
    }
    let title = ax(el, kAXTitleAttribute) as? String
    let desc = ax(el, kAXDescriptionAttribute) as? String
    let id = ax(el, kAXIdentifierAttribute) as? String
    let secure = isSecure(el)
    let value = secure ? nil : axScalar(el)
    let enabled = ax(el, kAXEnabledAttribute) as? Bool
    if let predicate,
      !predicate.matches(
        title: title, desc: desc, id: id,
        value: value, enabled: enabled)
    {
      return true
    }
    let actions = actionNames(el)
    let settable = !secure && isSettable(el, kAXValueAttribute)
    let isFocused =
      focused.map { CFEqual($0, el) } == true || ax(el, kAXFocusedAttribute) as? Bool == true
    let interactive =
      !actions.isEmpty || settable || secure || isSettable(el, kAXFocusedAttribute)
      || [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXLink", "AXTab",
        "AXMenuItem", "AXSlider", "AXPopUpButton", "AXComboBox",
      ].contains(role)
    let anonymous = [title, desc, id].allSatisfy { $0?.isEmpty != false } && value == nil
    let wrapper =
      projection.compact && childCount == 1 && anonymous && !interactive && !isFocused
      && ["AXGroup", "AXSplitGroup", "AXScrollArea"].contains(role)
    let strings = [title, desc, id, role, value.map { String(describing: $0) }].compactMap { $0 }
    let visible =
      !wrapper && (!projection.interactiveOnly || interactive)
      && (projection.query.map { q in strings.contains { $0.localizedCaseInsensitiveContains(q) } }
        ?? true)
    if visible {
      if predicate == nil { projectedCount += 1 }
      let ref = "e\(records.count + 1)"
      let markOrigin: CGPoint? =
        interactive ? markWindow.flatMap { CFEqual(el, $0.root) ? nil : $0.origin } : nil
      let frame = projection.includeBounds || markOrigin != nil ? axFrame(el) : nil
      if let markOrigin, let bounds = frame?.measuredRelative(to: markOrigin) {
        marks.append(ScreenshotMark(ref: ref, frame: bounds))
      }
      let stored = StoredElement(
        el: el, role: role, enabled: enabled, secure: secure, inWebArea: inWeb)
      var item: Object = [
        "role": role, "actions": actions, "settable": settable, "secure": secure,
        "inWebArea": inWeb, "enabled": nullable(enabled),
      ]
      item["title"] = title
      item["description"] = desc
      item["identifier"] = id
      item["value"] = value
      if projection.includeBounds { item["frame"] = frame?.json }
      if menu && role == kAXMenuItemRole {
        item["cmdChar"] = ax(el, kAXMenuItemCmdCharAttribute) as? String
        item["cmdModifiers"] = ax(el, kAXMenuItemCmdModifiersAttribute) as? NSNumber
        item["cmdVirtualKey"] = ax(el, kAXMenuItemCmdVirtualKeyAttribute) as? NSNumber
        item["cmdGlyph"] = ax(el, kAXMenuItemCmdGlyphAttribute) as? NSNumber
      }
      records.append(ObservedElement(ref: ref, stored: stored, fields: item))
      if isFocused { focusedRef = ref }
      if renderLines {
        var parts = ["[\(ref)] \(role)"]
        if let label = title.flatMap({ $0.isEmpty ? nil : $0 }) ?? desc {
          parts.append(label.debugDescription)
        }
        if let value { parts.append("value=" + String(describing: value).debugDescription) }
        let flags = actions + (settable ? ["settable"] : []) + (secure ? ["secure"] : [])
        if !flags.isEmpty { parts.append("(" + flags.joined(separator: ", ") + ")") }
        if projection.includeBounds, let frame { parts.append("bounds=\(frame)") }
        lines.append(String(repeating: "  ", count: indent) + parts.joined(separator: " "))
      }
    }
    return visible
  }
}
extension Tree {
  fileprivate func collect(root: AXUIElement, window: NativeWindow, web: Bool, manual: Bool) -> Self
  {
    func enable() {
      _ = AXUIElementSetAttributeValue(
        appAX(window.pid), "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    if manual { enable() }
    var tree = self
    tree.walk(root, depth: 0, indent: 0, web: web)
    if !manual && tree.emptyWebArea,
      let frameworks = window.app.bundleURL?.appendingPathComponent("Contents/Frameworks"),
      (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path))?.contains(where: {
        $0.contains("Chromium") || $0.contains("Electron") || $0.contains("Chrome Framework")
      }) == true
    {
      enable()
      tree = self
      tree.walk(root, depth: 0, indent: 0, web: web)
    }
    return tree
  }
}

func waitMatch(_ predicate: WaitPredicate, in w: NativeWindow) throws -> (
  fields: Object?, el: AXUIElement?, truncated: Bool
) {
  let tree = try Tree(
    projection: AXProjection(["compact": false]), focused: nil, menu: false,
    renderLines: false, markWindow: nil, predicate: predicate
  )
  .collect(root: w.el, window: w, web: false, manual: false)
  let first = tree.records.first
  return (first?.fields, first?.stored.el, tree.truncated)
}

func extrasSnapshot(_ p: Object, _ store: SnapshotStore) throws -> Object {
  guard p["windowId"] == nil, p["displayId"] == nil, try !p.flag("screenshot"), try !p.flag("ocr")
  else {
    throw RPCError(
      .invalidArgument, "Extras observations cannot target a window, display, screenshot or OCR.")
  }
  try requireAX()
  let limit = try p.int("maxElements", 600)
  let bounds = try p.flag("includeBounds")
  guard (1...2000).contains(limit) else {
    throw RPCError(.invalidArgument, "maxElements must be 1...2000.")
  }
  let query = p["query"] as? String
  var (owners, unavailable) = try Discovery().extrasOwners(p)
  var records = [Object]()
  var refs = [String: Extra]()
  var lines = ["Extras"]
  var truncated = false
  inventory: for owner in owners {
    do {
      for el in try extrasItems(under: owner.root) {
        let role = kAXMenuBarItemRole
        let title = try readAX(el, kAXTitleAttribute) as? String
        let description = try readAX(el, kAXDescriptionAttribute) as? String
        let identifier = try readAX(el, kAXIdentifierAttribute) as? String
        let subrole = try readAX(el, kAXSubroleAttribute) as? String
        if let query,
          ![title, description, identifier, role, subrole, owner.appName, owner.bundleId]
            .contains(where: { $0?.localizedCaseInsensitiveContains(query) == true })
        {
          continue
        }
        guard records.count < limit else {
          truncated = true
          break inventory
        }
        let enabled = try readAX(el, kAXEnabledAttribute) as? Bool
        let actions = actionNames(el)
        let ref = "e\(records.count + 1)"
        refs[ref] = Extra(
          owner: owner,
          stored: StoredElement(
            el: el, role: role, enabled: enabled, secure: isSecure(el), inWebArea: false),
          subrole: subrole)
        var record: Object = [
          "ref": ref, "pid": owner.pid, "bundleId": nullable(owner.bundleId),
          "appName": nullable(owner.appName),
          "role": role, "subrole": nullable(subrole), "title": nullable(title),
          "description": nullable(description),
          "identifier": nullable(identifier), "enabled": nullable(enabled), "actions": actions,
        ]
        if bounds { record["frame"] = axFrame(el)?.json }
        records.append(record)
        let label = [title, description, identifier].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        lines.append(
          "[\(ref)] \(owner.appName ?? role) pid=\(owner.pid) \(label.debugDescription) (\(actions.joined(separator: ", ")))"
        )
      }
    } catch let error as RPCError {
      unavailable.append(["pid": owner.pid, "error": error.json])
    }
  }
  let id = store.retain(.extras(ExtrasSnapshot(elements: refs)))
  var result: Object = [
    "scope": "extras", "snapshotId": id, "elements": records,
    "text": lines.joined(separator: "\n"), "truncated": truncated,
  ]
  if !unavailable.isEmpty { result["unavailable"] = unavailable }
  return result
}

func axWalkLimits(_ p: Object) throws -> (maxDepth: Int, maxElements: Int) {
  let maxDepth = try p.int("maxDepth", 24)
  let maxElements = try p.int("maxElements", 600)
  guard maxDepth >= 0, (1...2000).contains(maxElements) else {
    throw RPCError(
      .invalidArgument, "maxDepth must be nonnegative and maxElements must be 1...2000.")
  }
  return (maxDepth, maxElements)
}
func snapshot(
  _ p: Object, _ w: NativeWindow, _ store: SnapshotStore,
  collectMarks: (([ScreenshotMark]) -> Void)? = nil,
  baseline: (id: String, snapshot: WindowSnapshot)? = nil
) throws -> Object {
  guard let wid = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
  let app = appAX(w.pid)
  let menu = p["scope"] as? String == "menubar"
  let menuRoot = menu ? axElement(app, kAXMenuBarAttribute) : nil
  try baseline?.snapshot.validateDiffTarget(w, menuRoot: menuRoot)
  if menu && menuRoot == nil {
    throw RPCError(baseline == nil ? .targetNotFound : .targetChanged, "Menu bar unavailable.")
  }
  var root = menuRoot ?? w.el
  var web = false
  if p["rootRef"] != nil {
    let old = try store.get(p.string("snapshotId")).requireWindow()
    let ref = try p.string("rootRef")
    let entry: StoredElement
    if baseline != nil {
      try old.validateDiffTarget(w, menuRoot: menuRoot)
      entry = try old.element(ref)
      try old.validateMembership(entry.el, w)
    } else {
      entry = try old.resolve(ref, w, enabledRequired: false)
      guard menu == (old.menuBar != nil) else {
        throw RPCError(.targetChanged, "Root scope changed.")
      }
    }
    root = entry.el
    web = entry.inWebArea
  }
  let markWindow: (root: AXUIElement, origin: CGPoint)?
  if collectMarks != nil {
    guard let frame = w.frame, frame.isMeasurable else {
      throw RPCError(.captureUnavailable, "Window has no measurable bounds for annotation.")
    }
    markWindow = (w.el, frame.origin)
  } else {
    markWindow = nil
  }
  let projection = try AXProjection(p)
  if let before = baseline?.snapshot,
    before.projection != projection || !CFEqual(before.root, root)
  {
    throw RPCError(
      .invalidArgument, "Diff projection changed. Use the baseline filters, limits and root.")
  }
  let base = Tree(
    projection: projection, focused: axElement(app, kAXFocusedUIElementAttribute),
    menu: menu, renderLines: baseline == nil, markWindow: markWindow)
  let tree = try base.collect(root: root, window: w, web: web, manual: p.flag("enableManualAX"))
  let observed = WindowSnapshot(
    pid: w.pid, birthToken: w.birth, windowId: wid,
    windowDocument: w.document, windowFrame: w.frame,
    windowElement: w.el, menuBar: menuRoot,
    elements: Dictionary(uniqueKeysWithValues: tree.records.map { ($0.ref, $0.stored) }),
    root: root, projection: projection, records: tree.records, truncated: tree.truncated)
  let id = store.retain(.window(observed))
  collectMarks?(tree.marks)
  let header =
    "\(w.app.localizedName ?? "App") pid=\(w.pid) windowId=\(wid) \((w.title ?? "").debugDescription)"
    + (w.document.map { " document=\($0.debugDescription)" } ?? "")
  var result: Object = [
    "window": w.json, "snapshotId": id,
    "focusedRef": nullable(tree.focusedRef), "truncated": tree.truncated,
  ]
  if let baseline {
    let diff = observed.diff(from: baseline.snapshot, id: baseline.id)
    result["diff"] = diff.data
    result["text"] = header + "\n" + diff.text
  } else {
    result["elements"] = tree.records.map(\.record)
    result["text"] = ([header] + tree.lines).joined(separator: "\n")
  }
  return result
}
