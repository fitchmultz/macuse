import AppKit
import ApplicationServices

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
    var result =
      try p.flag("includeAx", true)
      ? observation.withAXText()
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
      let needValue =
        record["value"] == nil && !item.stored.secure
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
              guard try scopeScan?.matches(within, element: item.stored.el) == true else {
                continue
              }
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
        let attrs = AXBatch(
          el, AXBatch.labels + [kAXSubroleAttribute] + (bounds ? AXBatch.geometry : []))
        recordSurfaceLabelFailures(
          attrs, keys: AXBatch.textLabels, truncation: &truncation)
        let title = attrs[kAXTitleAttribute] as? String
        let description = attrs.description
        let identifier = attrs[kAXIdentifierAttribute] as? String
        let subrole = attrs[kAXSubroleAttribute] as? String
        if !filter.matches(
          role: role,
          candidates: [
            title, description, identifier, role, subrole, owner.appName, owner.bundleId,
          ])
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
            el: el, role: role, enabled: enabled, secure: isSecureAXRole(role, subrole),
            inWebArea: false,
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
