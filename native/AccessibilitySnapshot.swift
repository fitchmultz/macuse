import AppKit
import ApplicationServices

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
  init(refreshing previous: Self, role: String, enabled: Bool?, secure: Bool) {
    _el = previous._el
    pid = previous.pid
    birthToken = previous.birthToken
    inWebArea = previous.inWebArea
    self.role = role
    self.enabled = enabled
    self.secure = secure
  }

  func hasLiveProcess(hostPid: pid_t) -> Bool {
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
  func validateDiffTarget(_ w: NativeWindow, menuRoot: AXUIElement?) throws {
    // The same pinned window can navigate or move between observations.
    guard pins(w), menuBar == menuRoot else {
      throw RPCError(.targetChanged, "Diff window, process or menu bar changed. Observe again.")
    }
  }
  func validateExplicitTarget(
    _ target: Object,
    mismatchMessage: String =
      "Snapshot window, document or process identity changed. Observe again."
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
    mismatchMessage: String =
      "Snapshot window, document or process identity changed. Observe again."
  ) throws {
    if let pinned {
      guard pins(pinned) else { throw RPCError(.targetChanged, mismatchMessage) }
      return
    }
    if let priorWindow {
      guard
        priorWindow.pid == pid && priorWindow.birthToken == birthToken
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
      additionsUnknown
      ? "\(added.count) newly observed (baseline truncated)" : "\(added.count) added"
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
  func validateMembership(
    _ el: AXUIElement, _ w: NativeWindow,
    readAttributes: (AXUIElement, [String]) -> AXBatch = { AXBatch($0, $1) }
  ) throws {
    try Self.validateMembership(el, w, menuBar: menuBar, readAttributes: readAttributes)
  }
  static func validateMembership(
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
    _ e: StoredElement, _ w: NativeWindow, menuBar: AXUIElement? = nil,
    access: ElementAccess = .requireEnabled,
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
  func cropBounds(in w: NativeWindow) throws -> CGRect {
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

func membershipElement(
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

  func settleWatchTargets(filterParams p: Object) throws -> [(pid: pid_t, elements: [AXUIElement])]
  {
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

  func resolve(_ ref: String, pidFilter: pid_t?, access: ElementAccess = .requireEnabled) throws
    -> SurfaceItem
  {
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
  func validateMembership(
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
      request.params["snapshotId"], observeOptions["snapshotId"],
      observeOptions["diffFromSnapshotId"],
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
