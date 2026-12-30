import AppKit
import ApplicationServices
import os

func submenu(of item: AXUIElement) throws -> AXUIElement? {
  try childrenAX(item).first { try readAX($0, kAXRoleAttribute) as? String == kAXMenuRole }
}

func resolveMenuCommand(path: [String], pid: pid_t) throws -> (
  el: AXUIElement, matchedPath: [String]
) {
  try Task.checkCancellation()
  guard (1...AXWalkDefaults.maximumDepth).contains(path.count) else {
    throw RPCError(
      .invalidArgument, "A menu path requires 1...\(AXWalkDefaults.maximumDepth) entries.")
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
    let items = try? extrasItems(
      under: extrasRoot,
      check: {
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
    guard
      AXUIElementCopyElementAtPosition(
        appEl, Float(popup.frame.midX), Float(popup.frame.midY), &hit
      ) == .success
    else { continue }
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

func menusSnapshot(_ p: Object, deadline: ContinuousClock.Instant?) throws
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
    let menuAttrs = AXBatch(
      menuEl,
      AXBatch.labels + [kAXSubroleAttribute, kAXChildrenAttribute]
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
      let attrs = AXBatch(
        child,
        AXBatch.identity + AXBatch.labels + AXBatch.menuKeys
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
        (try? submenu(of: child))
        ?? axElement(child, kAXShownMenuUIElementAttribute).flatMap {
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
          String(repeating: "  ", count: indent + 1)
            + AXText.singleLine(parts.joined(separator: " ")))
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
  let popups = Dictionary(
    grouping: discovery.cg.filter {
      $0.onScreen && $0.layer == popupLevel && $0.frame.isMeasurable
    }, by: \.pid)
  let scans = OSAllocatedUnfairLock(
    initialState: [Result<[AXReference], Error>](repeating: .success([]), count: targets.count))
  DispatchQueue.concurrentPerform(iterations: targets.count) { i in
    let app = targets[i]
    let result = Result {
      try openMenus(
        for: app, popups: popups[app.processIdentifier] ?? [], deadline: deadline,
        isCancelled: isCancelled
      ).map(AXReference.init)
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
