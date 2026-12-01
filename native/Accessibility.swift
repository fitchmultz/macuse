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
struct StoredElement {
  let el: AXUIElement, role: String, enabled: Bool?, secure: Bool, inWebArea: Bool
}
struct Snapshot {
  let snapshotId: String, pid: pid_t, birthToken: String, windowId: CGWindowID,
    windowDocument: String?, windowFrame: CGRect?
  let windowElement: AXUIElement, menuBar: AXUIElement?, elements: [String: StoredElement]
  func validate(_ w: NativeWindow) throws {
    guard w.pid == pid, w.birth == birthToken, w.id == windowId, CFEqual(w.el, windowElement),
      windowDocument == nil || w.document == windowDocument
    else {
      throw RPCError(
        .targetChanged, "Snapshot window, document or process identity changed. Observe again.")
    }
  }
  func resolve(_ ref: String, _ w: NativeWindow, enabledRequired: Bool = true) throws
    -> StoredElement
  {
    try validate(w)
    guard let e = elements[ref] else {
      throw RPCError(.staleSnapshot, "Unknown element reference \(ref).")
    }
    var pid: pid_t = 0
    guard AXUIElementGetPid(e.el, &pid) == .success, pid == w.pid,
      ax(e.el, kAXRoleAttribute) as? String == e.role,
      ax(e.el, kAXEnabledAttribute) as? Bool == e.enabled, isSecure(e.el) == e.secure
    else { throw RPCError(.targetChanged, "Element role, security or enabled state changed.") }
    let belongs: Bool
    if let menuBar {
      guard let live = axElement(appAX(pid), kAXMenuBarAttribute), CFEqual(live, menuBar) else {
        throw RPCError(.targetChanged, "Menu bar changed.")
      }
      belongs = isDescendant(e.el, of: live)
    } else if CFEqual(e.el, w.el) {
      belongs = true
    } else if let owner = axElement(e.el, kAXWindowAttribute) {
      belongs = CFEqual(owner, w.el)
    } else {
      belongs = isDescendant(e.el, of: w.el)
    }
    guard belongs else {
      throw RPCError(.targetChanged, "Element no longer belongs to the observed target.")
    }
    if enabledRequired && e.enabled == false {
      throw RPCError(.unsupportedAction, "Element is disabled.")
    }
    return e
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
final class SnapshotStore {
  private var snapshots: [Snapshot] = []
  func get(_ id: String) throws -> Snapshot {
    guard let s = snapshots.first(where: { $0.snapshotId == id }) else {
      throw RPCError(.staleSnapshot, "Snapshot expired or unknown. Observe again.")
    }
    return s
  }
  func retain(_ snapshot: Snapshot) {
    snapshots.append(snapshot)
    // Bound retained AXUIElement IPC handles in long sessions while keeping recent multi-window snapshots alive.
    if snapshots.count > 16 { snapshots.removeFirst() }
  }
  func clear() -> Int {
    let count = snapshots.count
    snapshots.removeAll()
    return count
  }
}
private struct Tree {
  let compact: Bool, interactiveOnly: Bool, includeBounds: Bool, query: String?, maxDepth: Int,
    maxElements: Int, focused: AXUIElement?
  var records = [Object](), refs = [String: StoredElement](), lines = [String](),
    seen = Set<AXUIElement>()
  var focusedRef: String?, truncated = false, emptyWebArea = false
  mutating func walk(_ el: AXUIElement, depth: Int, indent: Int, web: Bool) {
    let visitLimit = max(maxElements * 12, 8000)
    guard refs.count < maxElements, seen.count < visitLimit else {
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
    let title = ax(el, kAXTitleAttribute) as? String
    let desc = ax(el, kAXDescriptionAttribute) as? String
    let id = ax(el, kAXIdentifierAttribute) as? String
    let secure = isSecure(el)
    let value = secure ? nil : axScalar(el)
    let actions = actionNames(el)
    let settable = !secure && isSettable(el, kAXValueAttribute)
    let enabled = ax(el, kAXEnabledAttribute) as? Bool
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
      compact && children.count == 1 && anonymous && !interactive && !isFocused
      && ["AXGroup", "AXSplitGroup", "AXScrollArea"].contains(role)
    let strings = [title, desc, id, role, value.map { String(describing: $0) }].compactMap { $0 }
    let visible =
      !wrapper && (!interactiveOnly || interactive)
      && (query.map { q in strings.contains { $0.localizedCaseInsensitiveContains(q) } } ?? true)
    if visible {
      let ref = "e\(refs.count + 1)"
      let frame = includeBounds ? axFrame(el) : nil
      refs[ref] = StoredElement(
        el: el, role: role, enabled: enabled, secure: secure, inWebArea: inWeb)
      var item: Object = [
        "ref": ref, "role": role, "actions": actions, "settable": settable, "secure": secure,
        "inWebArea": inWeb, "enabled": nullable(enabled),
      ]
      item["title"] = title
      item["description"] = desc
      item["identifier"] = id
      item["value"] = value
      item["frame"] = frame?.json
      records.append(item)
      if isFocused { focusedRef = ref }
      var parts = ["[\(ref)] \(role)"]
      if let label = title.flatMap({ $0.isEmpty ? nil : $0 }) ?? desc {
        parts.append(label.debugDescription)
      }
      if let value { parts.append("value=" + String(describing: value).debugDescription) }
      let flags = actions + (settable ? ["settable"] : []) + (secure ? ["secure"] : [])
      if !flags.isEmpty { parts.append("(" + flags.joined(separator: ", ") + ")") }
      if let frame { parts.append("bounds=\(frame)") }
      lines.append(String(repeating: "  ", count: indent) + parts.joined(separator: " "))
    }
    if depth == maxDepth {
      if !children.isEmpty { truncated = true }
      return
    }
    for child in children {
      if refs.count >= maxElements || seen.count >= visitLimit {
        truncated = true
        break
      }
      walk(child, depth: depth + 1, indent: indent + (visible ? 1 : 0), web: inWeb)
    }
  }
}
func snapshot(_ p: Object, _ w: NativeWindow, _ store: SnapshotStore) throws -> Object {
  guard let wid = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
  let app = appAX(w.pid)
  let menu = p["scope"] as? String == "menubar"
  let menuRoot = menu ? axElement(app, kAXMenuBarAttribute) : nil
  if menu && menuRoot == nil { throw RPCError(.targetNotFound, "Menu bar unavailable.") }
  var root = menuRoot ?? w.el
  var web = false
  if p["rootRef"] != nil {
    let old = try store.get(p.string("snapshotId"))
    let entry = try old.resolve(p.string("rootRef"), w, enabledRequired: false)
    guard menu == (old.menuBar != nil) else {
      throw RPCError(.targetChanged, "Root scope changed.")
    }
    root = entry.el
    web = entry.inWebArea
  }
  let maxDepth = try p.int("maxDepth", 24)
  let limit = try p.int("maxElements", 600)
  guard maxDepth >= 0, (1...2000).contains(limit) else {
    throw RPCError(
      .invalidArgument, "maxDepth must be nonnegative and maxElements must be 1...2000.")
  }
  let base = try Tree(
    compact: p.flag("compact", true), interactiveOnly: p.flag("interactiveOnly"),
    includeBounds: p.flag("includeBounds"), query: p["query"] as? String,
    maxDepth: maxDepth, maxElements: limit, focused: axElement(app, kAXFocusedUIElementAttribute))
  func enable() {
    _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  }
  let manual = try p.flag("enableManualAX")
  if manual { enable() }
  var tree = base
  tree.walk(root, depth: 0, indent: 0, web: web)
  let frameworks = w.app.bundleURL?.appendingPathComponent("Contents/Frameworks")
  if !manual && tree.emptyWebArea, let frameworks,
    (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path))?.contains(where: {
      $0.contains("Chromium") || $0.contains("Electron") || $0.contains("Chrome Framework")
    }) == true
  {
    enable()
    tree = base
    tree.walk(root, depth: 0, indent: 0, web: web)
  }
  let id = UUID().uuidString
  store.retain(
    Snapshot(
      snapshotId: id, pid: w.pid, birthToken: w.birth, windowId: wid,
      windowDocument: w.document, windowFrame: w.frame,
      windowElement: w.el, menuBar: menuRoot, elements: tree.refs))
  let header =
    "\(w.app.localizedName ?? "App") pid=\(w.pid) windowId=\(wid) \((w.title ?? "").debugDescription)"
    + (w.document.map { " document=\($0.debugDescription)" } ?? "")
  return [
    "window": w.json, "snapshotId": id, "elements": tree.records,
    "focusedRef": nullable(tree.focusedRef), "truncated": tree.truncated,
    "text": ([header] + tree.lines).joined(separator: "\n"),
  ]
}
