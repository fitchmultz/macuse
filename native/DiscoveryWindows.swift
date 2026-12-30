import AppKit
import ApplicationServices
import os

typealias WindowTitleMatch = @Sendable (String?) -> Bool

// A title selects an initial window. Once pinned, edits and navigation may change it.
func windowTitleSelector(_ target: Object) throws -> WindowTitleMatch? {
  guard target["windowId"] == nil, target["windowTitle"] != nil else { return nil }
  let title = try target.string("windowTitle")
  guard !title.isEmpty else { throw RPCError(.invalidArgument, "windowTitle must not be empty.") }
  let mode = try TextMatchMode(target["windowTitleMatchMode"] ?? "exact")
  return { matchesText([$0], query: title, mode: mode, caseSensitive: true) }
}

private let surfaceRoles: Set<String> = [kAXWindowRole, kAXSheetRole, kAXPopoverRole]

struct WindowDiscoveryTimeout: LocalizedError {
  var partial: [NativeWindow] = []
  var errorDescription: String? { "Window discovery timed out." }
}

struct WindowDiscoveryDeadlineExceeded: Error {}

// Popovers can hang from controls deep in the view hierarchy. Scan only while
// WindowServer still has unaccounted-for windows, without a tree preview limit.
func scanNestedSurfaces(
  windows: [AXUIElement], statusItems: [AXUIElement], unmatched: Set<CGWindowID>,
  deadline: ContinuousClock.Instant?, check: () throws -> Void = Task.checkCancellation,
  role: (AXUIElement) throws -> String?, children: (AXUIElement) throws -> [AXUIElement],
  add: (AXUIElement, String, AXUIElement?) throws -> CGWindowID?
) throws -> Bool {
  let deadline = deadline ?? .now + .milliseconds(AXWalkDefaults.observeScanBudgetMs)
  var remaining = unmatched
  let skipRoles: Set<String> = ["AXWebArea", kAXMenuBarRole, kAXTableRole, kAXOutlineRole]
  var visited = Set<AXUIElement>()
  var queue: [(AXUIElement, AXUIElement?)] = []
  for window in windows where visited.insert(window).inserted { queue.append((window, window)) }
  for item in statusItems where visited.insert(item).inserted { queue.append((item, nil)) }
  let roots = queue.count
  var head = 0
  while head < queue.count && !remaining.isEmpty {
    try check()
    guard ContinuousClock.now < deadline else { return false }
    let (node, owner) = queue[head]
    head += 1
    let nodeRole = try role(node)
    if head > roots, let nodeRole {
      if surfaceRoles.contains(nodeRole), let id = try add(node, nodeRole, owner) {
        remaining.remove(id)
        if remaining.isEmpty { return true }
      }
      if skipRoles.contains(nodeRole) { continue }
    }
    let nextOwner = nodeRole == kAXWindowRole ? node : owner
    for child in try children(node) {
      try check()
      guard ContinuousClock.now < deadline else { return false }
      if visited.insert(child).inserted { queue.append((child, nextOwner)) }
    }
  }
  return true
}

extension Discovery {
  func windows(for targets: [NativeApp], includeOffSpace: Bool = false, targeted: Bool = false)
    -> [Result<[NativeWindow], Error>]
  {
    let cancelled = AXWorker.cancellationCheck
    @Sendable func inventory(_ app: NativeApp) -> Result<[NativeWindow], Error> {
      Result {
        try windows(app, retained: includeOffSpace ? .listing : nil, targeted: targeted) {
          if cancelled() { throw CancellationError() }
        }
      }
    }
    guard targets.count > 1 else { return targets.map(inventory) }
    let cgPids = Set(cg.map(\.pid))
    // A worker can finish in any order. Keep failures alongside their original PID.
    let results = OSAllocatedUnfairLock(
      initialState: [Result<[NativeWindow], Error>](repeating: .success([]), count: targets.count))
    DispatchQueue.concurrentPerform(iterations: targets.count) { i in
      let app = targets[i]
      if !targeted,
        app.running?.activationPolicy != .regular && !cgPids.contains(app.processIdentifier)
      {
        return
      }
      let result = inventory(app)
      results.withLock { $0[i] = result }
    }
    return results.withLock { $0 }
  }

  func windows(
    _ app: NativeApp, pinned: CGEntry? = nil, retained: WindowHandles.Lookup? = nil,
    targeted: Bool = true,
    check checkCancellation: () throws -> Void = Task.checkCancellation
  ) throws
    -> [NativeWindow]
  {
    var results = [NativeWindow]()
    do {
      let complete = try scanWindows(
        app, pinned: pinned, retained: retained, targeted: targeted,
        checkCancellation: checkCancellation, results: &results)
      guard complete else { throw WindowDiscoveryTimeout(partial: results) }
      return results
    } catch is WindowDiscoveryDeadlineExceeded {
      throw WindowDiscoveryTimeout(partial: results)
    }
  }

  private func scanWindows(
    _ app: NativeApp, pinned: CGEntry?, retained: WindowHandles.Lookup?, targeted: Bool,
    checkCancellation: () throws -> Void, results: inout [NativeWindow]
  ) throws -> Bool {
    func check() throws {
      try checkCancellation()
      if let deadline, ContinuousClock.now >= deadline {
        throw WindowDiscoveryDeadlineExceeded()
      }
    }
    func checked<T>(_ read: @autoclosure () -> T) throws -> T {
      try check()
      return read()
    }
    try check()
    let pid = app.processIdentifier
    let a = appAX(pid)
    let birth = try processBirthToken(pid: pid)
    let cachedDisplays = self.displays
    func readOptionalList(_ el: AXUIElement, _ key: String) throws -> [AXUIElement] {
      try check()
      let (rc, raw) = axResult(el, key)
      if rc == .attributeUnsupported || rc == .noValue { return [] }
      guard rc == .success, let items = checkedAXElements(raw) else { return [] }
      return items
    }
    // Reuse direct roles, but reread lists: AX can publish a sheet or child
    // between the initial inventory and the scan for unmatched windows.
    var directRoles = [AXUIElement: String]()
    func directRole(_ el: AXUIElement) throws -> String? {
      if let cached = directRoles[el] { return cached }
      let role = try checked(ax(el, kAXRoleAttribute)) as? String
      directRoles[el] = role
      return role
    }
    let childSurfaceRoles: Set<String> = [kAXSheetRole, kAXPopoverRole]
    let extrasChildRoles: Set<String> = [kAXWindowRole, kAXPopoverRole]

    struct Candidate {
      let el: AXUIElement
      let role: String?
      let id: CGWindowID?
      var parentEl: AXUIElement?
    }
    var candidates = [Candidate]()
    var indices = [AXUIElement: Int]()
    var windowIdsByElement = [AXUIElement: CGWindowID?]()
    func lookup(_ el: AXUIElement) throws -> CGWindowID? {
      if let cached = windowIdsByElement[el] { return cached }
      let id = try checked(axWindowId(for: el))
      windowIdsByElement.updateValue(id, forKey: el)
      return id
    }
    func addCandidate(_ el: AXUIElement, role: String? = nil, parentEl: AXUIElement? = nil) throws {
      try check()
      let safeParent = parentEl.flatMap { CFEqual($0, el) ? nil : $0 }
      if let idx = indices[el] {
        if candidates[idx].parentEl == nil, let safeParent {
          candidates[idx].parentEl = safeParent
        }
        return
      }
      indices[el] = candidates.count
      candidates.append(
        Candidate(
          el: el, role: role ?? (ax(el, kAXRoleAttribute) as? String),
          id: try lookup(el), parentEl: safeParent))
    }

    try check()
    if targeted { RetainedWindows.shared.watchCreations(a, pid: pid, birth: birth) }
    try check()
    let appWindows = try readAXElements(a, kAXWindowsAttribute)
    if let pinned {
      for el in appWindows where try lookup(el) == pinned.id {
        try addCandidate(el)
        if let i = indices[el], candidates[i].role == kAXWindowRole {
          let focused = try checked(axElement(a, kAXFocusedWindowAttribute))
          let window = try makeWindow(candidates[i], pinned.id, pinned, nil, focused)
          RetainedWindows.shared.remember(window)
          results.append(window)
          return true
        }
      }
    }
    for el in appWindows { try addCandidate(el) }
    try check()
    for el in try childrenAX(a) where indices[el] == nil {
      if let role = try directRole(el), surfaceRoles.contains(role) {
        try addCandidate(el, role: role)
      }
    }

    let entries = cg.filter { $0.pid == pid }
    let allCGIds = Set(entries.filter { $0.frame.width > 0 && $0.frame.height > 0 }.map(\.id))

    let topWindows = candidates.filter { $0.role == kAXWindowRole }.map(\.el)
    for win in topWindows {
      for sheet in try readOptionalList(win, "AXSheets") {
        try addCandidate(sheet, parentEl: win)
      }
    }

    var knownIds = Set(candidates.compactMap(\.id))
    let hasPotentialExtraSurfaces = !allCGIds.subtracting(knownIds).isEmpty
    if hasPotentialExtraSurfaces {
      for win in topWindows {
        for child in try readOptionalList(win, kAXChildrenAttribute) {
          if let role = try directRole(child),
            childSurfaceRoles.contains(role)
          {
            try addCandidate(child, role: role, parentEl: win)
          }
        }
      }
    }

    var statusItems = [AXUIElement]()
    if hasPotentialExtraSurfaces,
      let extrasRoot = try checked(axElement(a, kAXExtrasMenuBarAttribute)),
      let items = try? extrasItems(under: extrasRoot, check: check)
    {
      statusItems = items
      for item in items {
        for child in try readOptionalList(item, kAXChildrenAttribute) {
          if let role = try directRole(child),
            extrasChildRoles.contains(role)
          {
            try addCandidate(child, role: role)
          }
        }
      }
    }

    knownIds = Set(candidates.compactMap(\.id))
    for item in statusItems where indices[item] == nil {
      if let id = try lookup(item) { knownIds.insert(id) }
    }
    var unmatchedCG = Set(
      entries.filter { $0.onScreen && $0.frame.width > 0 && $0.frame.height > 0 }.map(\.id)
    ).subtracting(knownIds)

    if let pinned { unmatchedCG.formIntersection([pinned.id]) }
    var complete = true
    if !unmatchedCG.isEmpty {
      complete = try scanNestedSurfaces(
        windows: topWindows, statusItems: statusItems, unmatched: unmatchedCG,
        deadline: deadline, check: checkCancellation,
        role: { node in
          try indices[node].flatMap { candidates[$0].role } ?? directRoles[node]
            ?? checked(ax(node, kAXRoleAttribute)) as? String
        },
        children: { node in
          var children = try readOptionalList(node, kAXChildrenAttribute)
          if let index = indices[node], candidates[index].role == kAXWindowRole {
            children += try readOptionalList(node, "AXSheets")
          }
          return children
        },
        add: { node, role, owner in
          try addCandidate(node, role: role, parentEl: owner)
          return try lookup(node)
        })
    }
    try check()

    let knownWindows = candidates.filter { $0.role == kAXWindowRole }.map(\.el)
    for idx in candidates.indices
    where candidates[idx].parentEl == nil && childSurfaceRoles.contains(candidates[idx].role ?? "")
    {
      var cursor = try checked(axElement(candidates[idx].el, kAXParentAttribute))
      var seenParents = Set<AXUIElement>()
      while let node = cursor, seenParents.insert(node).inserted {
        if let match = knownWindows.first(where: { CFEqual($0, node) }) {
          candidates[idx].parentEl = match
          break
        }
        cursor = try checked(axElement(node, kAXParentAttribute))
      }
    }

    let ids = candidates.map(\.id)
    let fallback = ids.allSatisfy { $0 == nil }
    func makeWindow(
      _ cand: Candidate, _ id: CGWindowID?, _ entry: CGEntry?, _ parentWindowId: CGWindowID?,
      _ focused: AXUIElement?, frame: CGRect? = nil
    ) throws -> NativeWindow {
      try check()
      var keys = [
        kAXSubroleAttribute, kAXTitleAttribute, kAXDocumentAttribute,
        kAXMinimizedAttribute, kAXMainAttribute, "AXFullScreen",
      ]
      if frame == nil { keys += [kAXPositionAttribute, kAXSizeAttribute] }
      let values = AXBatch(cand.el, keys)
      if retained == .title, cand.role == kAXWindowRole {
        try values.checkSelectorMetadata(kAXTitleAttribute)
      }
      let resolvedFrame = frame ?? values.frame
      let placement = displayPlacement(for: resolvedFrame ?? entry?.frame, displays: cachedDisplays)
      return NativeWindow(
        app: app, birth: birth, el: cand.el, id: id, cg: entry, role: cand.role,
        title: values[kAXTitleAttribute] as? String,
        document: values[kAXDocumentAttribute] as? String, frame: resolvedFrame,
        minimized: values[kAXMinimizedAttribute] as? Bool ?? false,
        focused: focused.map { CFEqual($0, cand.el) } ?? false,
        main: values[kAXMainAttribute] as? Bool ?? false,
        parentWindowId: parentWindowId, parentEl: cand.parentEl,
        subrole: values[kAXSubroleAttribute] as? String,
        fullScreen: values["AXFullScreen"] as? Bool,
        displayId: placement.displayId,
        isOnDisplay: placement.isOnDisplay)
    }
    let frames = try candidates.map { candidate -> CGRect? in
      guard fallback else { return nil }
      try check()
      return AXBatch(candidate.el, [kAXPositionAttribute, kAXSizeAttribute]).frame
    }
    var resolvedIds = [CGWindowID?](repeating: nil, count: candidates.count)
    for index in candidates.indices {
      var id = ids[index]
      if fallback, candidates[index].role == kAXWindowRole, let frame = frames[index],
        frames.filter({ $0 == frame }).count == 1
      {
        let matching = entries.filter { $0.layer == 0 && $0.frame == frame }
        if matching.count == 1 { id = matching[0].id }
      }
      resolvedIds[index] = id
    }
    let windowIds = Set(
      candidates.indices.compactMap { i -> CGWindowID? in
        candidates[i].role == kAXWindowRole ? resolvedIds[i] : nil
      })

    let focused = try checked(axElement(a, kAXFocusedWindowAttribute))
    for (index, cand) in candidates.enumerated() {
      try check()
      let id = resolvedIds[index]
      if let pinned, id != pinned.id { continue }
      let parentWindowId = cand.parentEl.flatMap { indices[$0] }.flatMap { resolvedIds[$0] }
      if let role = cand.role, childSurfaceRoles.contains(role) {
        guard let id else { continue }
        if let parentWindowId, id == parentWindowId { continue }
        if windowIds.contains(id) { continue }
      }
      results.append(
        try makeWindow(
          cand, id, entries.first { $0.id == id }, parentWindowId, focused,
          frame: frames[index]))
    }
    // A frame-only match cannot establish the identity of overlapping tabs.
    if !fallback {
      for window in results {
        try check()
        RetainedWindows.shared.remember(window)
      }
    }
    if retained != nil || (pinned != nil && results.isEmpty),
      let handles = RetainedWindows.shared.handles(pid)
    {
      let missing = try handles.missing(
        from: results, entries: pinned.map { [$0] } ?? entries, birth: birth, lookup: retained
      ) { el in
        try check()
        return try RetainedWindows.shared.identify(el, in: handles)
      }
      for (el, entry) in missing {
        let cand = Candidate(el: el, role: kAXWindowRole, id: entry.id)
        let window = try makeWindow(cand, entry.id, entry, nil, focused)
        guard RetainedWindows.shared.handles(pid)?.refs[entry.id]?.wrappedValue == el,
          try processBirthToken(pid: pid) == birth
        else { continue }
        results.append(window)
      }
    }
    // Listing can show already discovered windows, but selection cannot infer
    // uniqueness or absence from a partial scan.
    return complete
  }

  func cgOnlyWindows(
    apps: [NativeApp], existingWindowIds: Set<CGWindowID>, includeOffSpace: Bool
  ) -> [Object] {
    let appsByPid = Dictionary(
      apps.map { ($0.processIdentifier, $0) }, uniquingKeysWith: { first, _ in first })
    let cachedDisplays = self.displays
    let frontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    var birthTokens = [pid_t: String?]()
    var records = [Object]()
    for entry in cg {
      guard !existingWindowIds.contains(entry.id),
        entry.layer == 0,
        entry.frame.isMeasurable,
        entry.alpha > 0,
        let app = appsByPid[entry.pid]
      else { continue }
      // AXWindows may omit a visible window even when the rest of the app is accessible.
      // Keep the stricter opt-in filter for ordered-out windows and backing stores.
      if !entry.onScreen {
        guard includeOffSpace, (entry.storeType ?? 0) != 0, entry.windowTitle != nil else {
          continue
        }
      }
      let birth: String?
      if let cached = birthTokens[entry.pid] {
        birth = cached
      } else {
        let token = try? processBirthToken(pid: entry.pid)
        birthTokens[entry.pid] = token
        birth = token
      }
      records.append(
        entry.windowJSON(
          app: app, birth: birth, displays: cachedDisplays, frontmostPid: frontmostPid))
    }
    return records
  }

  func pinnedWindow(_ id: CGWindowID, lookup: (CGWindowID) -> CGEntry? = CGEntry.pinned) -> CGEntry?
  {
    // A single-window query can miss ordered-out windows. Keep the full entry for AX matching.
    lookup(id) ?? cg.first { $0.id == id }
  }

  private func windowOwner(_ p: Object, entry: CGEntry) throws -> NativeApp {
    if p["pid"] != nil, try p.integer("pid", as: pid_t.self) != entry.pid {
      throw RPCError(.targetChanged, "Window belongs to another PID.")
    }
    guard p["app"] != nil else { return NativeApp(pid: entry.pid) }
    var pinned = p
    pinned["pid"] = entry.pid
    return try resolveApp(pinned)
  }

  // Only explicit, image-only requests can use WindowServer identity without AX.
  func resolveCaptureWindow(_ p: Object) throws -> (window: CaptureWindow, json: Object) {
    guard p["windowId"] != nil, let entry = try pinnedWindow(p.integer("windowId")) else {
      let window = try resolveWindow(p)
      return try (CaptureWindow(window), window.json)
    }
    return try captureWindow(p, entry: entry) { app in
      guard AXIsProcessTrusted() else { return [] }
      return try windows(app, pinned: entry)
    }
  }

  func captureWindow(
    _ p: Object, entry: CGEntry, axWindows: (NativeApp) throws -> [NativeWindow]
  ) throws -> (window: CaptureWindow, json: Object) {
    let app = try windowOwner(p, entry: entry)
    let matches: [NativeWindow]
    do {
      matches = try axWindows(app).filter { $0.id == entry.id }
    } catch let error as RPCError where error.axError != nil {
      matches = []
    }
    guard matches.count <= 1 else {
      throw RPCError(
        .ambiguousTarget, "Multiple windows match. Specify windowId.", matches.map(\.candidate))
    }
    if let window = matches.first { return try (CaptureWindow(window), window.json) }
    let placement = displayPlacement(for: entry.frame, displays: displays)
    guard let display = placement.displayId, entry.onScreen, entry.alpha > 0,
      app.running?.isHidden != true
    else { throw RPCError(.captureUnavailable, "Window is not visible on an active display.") }
    let birth = try processBirthToken(pid: entry.pid)
    return (
      CaptureWindow(entry, birth: birth, displayId: display),
      entry.windowJSON(app: app, birth: birth, displays: displays)
    )
  }

  struct WindowInventory {
    let targets: [NativeApp], windows: [Result<[NativeWindow], Error>]
    let pinned: CGEntry?
  }

  func windowInventory(_ p: Object, includeChildren: Bool, hasParentMatcher: Bool) throws
    -> WindowInventory
  {
    try requireAX()
    let id: CGWindowID? = try p["windowId"] == nil ? nil : p.integer("windowId")
    let targets: [NativeApp]
    let pinned = id.flatMap { pinnedWindow($0) }
    if let pinned {
      targets = [try windowOwner(p, entry: pinned)]
    } else if p["pid"] != nil || p["app"] != nil {
      targets = [try resolveApp(p)]
    } else if id != nil {
      targets = apps
      if !includeChildren, !cg.isEmpty {
        throw RPCError(.targetNotFound, "No matching window. Use list to inspect windows.")
      }
    } else {
      throw RPCError(.invalidArgument, "Specify windowId, pid, or app.")
    }
    let inventories =
      targets.count == 1
      ? [
        Result {
          try windows(
            targets[0], pinned: includeChildren ? nil : pinned,
            retained: .target(
              id: id, hasTitle: p["windowTitle"] != nil || hasParentMatcher,
              includeChildren: includeChildren),
            targeted: pinned != nil || p["pid"] != nil || p["app"] != nil)
        }
      ]
      : windows(for: targets)
    return WindowInventory(targets: targets, windows: inventories, pinned: pinned)
  }

  func resolveWindow(
    _ p: Object, childRole: String? = nil, matchingTitle: WindowTitleMatch? = nil,
    inventory: WindowInventory? = nil
  ) throws -> NativeWindow {
    let found =
      try inventory
      ?? windowInventory(
        p, includeChildren: childRole != nil,
        hasParentMatcher: childRole == nil && matchingTitle != nil)
    let id: CGWindowID? = try p["windowId"] == nil ? nil : p.integer("windowId")
    return try selectWindow(
      found.windows, for: found.targets, id: id, pinned: found.pinned, childRole: childRole,
      includeMinimized: p["windowTitle"] != nil,
      matchingTitle: childRole == nil ? matchingTitle ?? windowTitleSelector(p) : matchingTitle)
  }

  func selectWindow(
    _ inventories: [Result<[NativeWindow], Error>], for targets: [NativeApp],
    id: CGWindowID?, pinned: CGEntry?, childRole: String?,
    includeMinimized: Bool, matchingTitle: WindowTitleMatch?
  ) throws -> NativeWindow {
    var matches = [NativeWindow]()
    var unavailable = [Object]()
    for (app, inventory) in zip(targets, inventories) {
      let found: [NativeWindow]
      do { found = try inventory.get() } catch let e as RPCError {
        if targets.count == 1 { throw e }
        if !isSilentSystemDaemon(app, axError: e.axError) {
          unavailable.append(["pid": app.processIdentifier, "error": e.json])
        }
        continue
      }
      matches += found.filter { w in
        if let childRole {
          return w.role == childRole && (id == nil || w.parentWindowId == id || w.id == id)
            && (matchingTitle?(w.title) ?? true)
        }
        if let id { return w.id == id }
        return w.role == kAXWindowRole && (includeMinimized || !w.minimized)
          && (matchingTitle?(w.title) ?? true)
      }
    }
    if matches.isEmpty && !unavailable.isEmpty {
      throw RPCError(
        .actionFailed, "WindowServer did not identify the owner and AX inventory was incomplete.",
        unavailable)
    }
    guard !matches.isEmpty else {
      if let id, childRole == nil, let entry = pinned,
        entry.layer == 0, !entry.onScreen
      {
        let app =
          targets.first(where: { $0.processIdentifier == entry.pid }) ?? NativeApp(pid: entry.pid)
        let isHidden = app.running?.isHidden ?? false
        let placement = displayPlacement(for: entry.frame, displays: displays)
        let vis = classifyWindowVisibility(
          minimized: false, isAppHidden: isHidden, cg: entry, frame: entry.frame,
          isOnDisplay: placement.isOnDisplay)
        throw RPCError(
          .targetNotFound,
          "Window #\(id) is not currently exposed via Accessibility (it may be closed/ordered-out, hidden, or on another Space).",
          ["windowId": id, "pid": entry.pid, "visibility": vis.rawValue])
      }
      throw RPCError(.targetNotFound, "No matching window. Use list to inspect windows.")
    }
    guard matches.count == 1 else {
      throw RPCError(
        .ambiguousTarget, "Multiple windows match. Specify windowId.", matches.map(\.candidate))
    }
    guard matches[0].id != nil else {
      throw RPCError(.targetChanged, "Cannot establish a unique native window identity.")
    }
    return matches[0]
  }
}
