import AppKit

private func childWindowWatches(pid: pid_t, parent: AXUIElement?, child: AXUIElement?) -> [AXWatch] {
  let notifications = [
    kAXSheetCreatedNotification, kAXWindowCreatedNotification,
    kAXCreatedNotification, kAXUIElementDestroyedNotification,
  ]
  return AXWatch.on(pid, appAX(pid), notifications)
    + [parent, child].compactMap { $0 }.flatMap { AXWatch.on(axPid($0) ?? pid, $0, notifications) }
}

private func waitWatches(_ kind: String, pid: pid_t, window: NativeWindow?, ref: AXUIElement?)
  -> [AXWatch]
{
  let app = appAX(pid)
  guard let window else {
    return AXWatch.on(
      pid, app, [kAXWindowCreatedNotification, kAXWindowDeminiaturizedNotification])
  }
  let windowPid = axPid(window.el) ?? pid
  switch kind {
  case "window_absent": return AXWatch.on(windowPid, window.el, [kAXUIElementDestroyedNotification])
  case "title_contains": return AXWatch.on(windowPid, window.el, [kAXTitleChangedNotification])
  case "document_contains":
    return AXWatch.on(
      windowPid, window.el,
      [kAXTitleChangedNotification, kAXValueChangedNotification, kAXLayoutChangedNotification])
  default:
    // App registrations also receive notifications from descendants that don't exist yet.
    return AXWatch.on(pid, app, treeChanges)
      + (ref.map { AXWatch.on(axPid($0) ?? pid, $0, treeChanges) } ?? [])
  }
}
private struct WaitProbe {
  var observation: Object = [:]
  var matched = false
  var watches: [AXWatch] = []
  var watchLifecycle = false
  var pid: pid_t?

  mutating func record(_ match: WaitMatch, kind: String) {
    observation["element"] = nullable(match.fields)
    matched = kind == "element_absent" ? match.el == nil && !match.truncated : match.el != nil
    if let visitedCount = match.visitedCount {
      observation["visitedCount"] = visitedCount
    }
    if match.el == nil && match.truncated {
      observation["truncated"] = true
      if !match.truncatedReasons.isEmpty {
        observation["truncatedReasons"] = match.truncatedReasons.map(\.rawValue)
      }
    }
  }

  mutating func attach(_ fresh: Object, element: AXUIElement?, store: SnapshotStore) throws {
    observation.merge(fresh) { _, new in new }
    guard let element, let id = fresh["snapshotId"] as? String,
      let records = fresh["elements"] as? [Object]
    else { return }
    let snapshot = try store.get(id)
    for record in records {
      guard let ref = record["ref"] as? String else { continue }
      let actual: AXUIElement?
      switch snapshot {
      case .window(let s): actual = s.elements[ref]?.el
      case .surface(let s): actual = s.elements[ref]?.stored.el
      }
      if let actual, CFEqual(actual, element) {
        observation["element"] = record
        return
      }
    }
  }
}

private func surfaceWaitProbe(
  _ scope: SurfaceScope, target: Object, predicate: WaitPredicate,
  expected: WaitRef?, store: SnapshotStore, deadline: ContinuousClock.Instant?
) throws -> WaitProbe {
  var probe = WaitProbe(observation: ["scope": scope.rawValue])
  let kind = predicate.kind
  var scan: SurfaceObservation?
  var params = target
  params["compact"] = false
  params.removeValue(forKey: "timeoutMs")
  let match: WaitMatch
  if case .surface(_, let item) = expected, let expected {
    let filter: pid_t? = try target["pid"] == nil ? nil : target.integer("pid")
    match = try expected.evaluate(predicate, pidFilter: filter)
    probe.pid = item.owner.pid
    if scope == .extras || scope == .menus {
      params["pid"] = item.owner.pid
      if params["app"] != nil { _ = try Discovery().resolveApp(params) }
    }
  } else {
    do {
      let fresh = try scanSurface(scope, params, deadline: deadline)
      match = fresh.match(predicate, deadline: deadline)
      scan = fresh
    } catch let e as RPCError where e.code == .targetNotFound {
      probe.watchLifecycle = true
      probe.pid = params["pid"] as? pid_t
      return probe
    }
  }
  probe.record(match, kind: kind)
  if probe.matched {
    if try params.flag("includeAx", true) {
      do {
        var fresh = try (scan ?? scanSurface(scope, params)).retain(in: store)
        fresh["axText"] = fresh.removeValue(forKey: "text")
        try probe.attach(fresh, element: match.el, store: store)
      } catch { probe.observation["error"] = errorFor(error).json }
    }
    return probe
  }
  if probe.pid == nil {
    let discovery = Discovery()
    switch scope {
    case .dock: probe.pid = try? discovery.dockApp().processIdentifier
    case .notifications: probe.pid = try? discovery.notificationCenterApp().processIdentifier
    case .extras, .menus:
      if params["app"] != nil || params["pid"] != nil {
        probe.pid = try? discovery.resolveApp(params).processIdentifier
      } else {
        probe.pid = NSWorkspace.shared.frontmostApplication?.processIdentifier
      }
    }
  }
  if let pid = probe.pid {
    probe.watches = AXWatch.on(
      pid, appAX(pid), treeChanges + [kAXMenuOpenedNotification, kAXMenuClosedNotification])
    if let expected {
      probe.watches += AXWatch.on(axPid(expected.element) ?? pid, expected.element, treeChanges)
    }
  } else {
    probe.watchLifecycle = true
  }
  return probe
}

@MainActor private func windowWaitProbe(
  target: inout Object, predicate: WaitPredicate,
  expected: WaitRef?, identity: inout NativeWindow?, store: SnapshotStore,
  deadline: ContinuousClock.Instant?
) async throws -> WaitProbe {
  let discovery = Discovery()
  let kind = predicate.kind
  let childRole =
    (kind == "window_present" || kind == "window_absent")
      && [kAXSheetRole, kAXPopoverRole].contains(predicate.role ?? "") ? predicate.role : nil
  let window: NativeWindow?
  do {
    window = try discovery.resolveWindow(target, childRole: childRole, title: predicate.title)
  } catch let error as RPCError where error.code == .targetNotFound { window = nil }
  var probe = WaitProbe(observation: ["window": nullable(window?.json)])
  if childRole == nil, let w = window {
    if let identity, !sameWindow(w, identity) {
      throw RPCError(.targetChanged, "Window identity changed while waiting.")
    }
    identity = w
    target["windowId"] = w.id
    target["pid"] = w.pid
  }
  var matchedAx: AXUIElement?
  switch kind {
  case "window_present": probe.matched = window != nil
  case "window_absent": probe.matched = window == nil
  case "title_contains", "document_contains":
    guard let text = predicate.text else {
      throw RPCError(.invalidArgument, "Expected condition text.")
    }
    probe.matched =
      (kind == "title_contains" ? window?.title : window?.document)?.contains(text) == true
  case "element_present", "element_absent", "element_value", "element_enabled":
    if let window {
      let match =
        try expected?.evaluate(predicate, window: window)
        ?? waitMatch(predicate, in: window, deadline: deadline)
      probe.record(match, kind: kind)
      matchedAx = match.el
    }
  default: throw RPCError(.invalidArgument, "Unknown wait condition \(kind).")
  }
  if probe.matched {
    if let window,
      try target.flag("includeAx", true) || target.flag("screenshot") || target.flag("ocr")
    {
      do {
        var observeTarget = target
        observeTarget.removeValue(forKey: "timeoutMs")
        if childRole != nil {
          observeTarget["windowId"] = window.id
          observeTarget["pid"] = window.pid
        }
        try probe.attach(
          await observe(observeTarget, store, pinned: window), element: matchedAx, store: store)
      } catch { probe.observation["error"] = errorFor(error).json }
    }
    return probe
  }
  if childRole != nil {
    let parent = window == nil ? try? discovery.resolveWindow(target) : nil
    probe.pid = window?.pid ?? parent?.pid ?? (try? discovery.resolveApp(target))?.processIdentifier
    if let pid = probe.pid {
      probe.watches = childWindowWatches(
        pid: pid, parent: window?.parentEl ?? parent?.el, child: window?.el)
    }
  } else {
    probe.pid = window?.pid ?? (try? discovery.resolveApp(target))?.processIdentifier
    if let pid = probe.pid {
      probe.watches = waitWatches(kind, pid: pid, window: window, ref: expected?.element)
    }
  }
  probe.watchLifecycle = probe.pid == nil || kind == "window_absent"
  return probe
}

@MainActor func waitFor(_ p: Object, _ store: SnapshotStore) async throws -> Object {
  guard let condition = p["condition"] as? Object else {
    throw RPCError(.invalidArgument, "Expected condition object.")
  }
  let kind = try condition.string("kind")
  let predicate = try WaitPredicate(condition, kind: kind)
  let savePath = try p["saveImagePath"].map { _ in try p.string("saveImagePath") }
  if let savePath, savePath.isEmpty {
    throw RPCError(.invalidArgument, "saveImagePath must be non-empty.")
  }
  if kind == "window_absent",
    try p.flag("screenshot") || p.flag("ocr") || savePath != nil
  {
    throw RPCError(
      .invalidArgument,
      "condition.kind: \"window_absent\" does not support screenshot, ocr, or saveImagePath.")
  }
  let topId = try p["snapshotId"].map { _ in try p.string("snapshotId") }
  let refId = try condition["snapshotId"].map { _ in try condition.string("snapshotId") }
  var target = p
  if savePath != nil { target["screenshot"] = true }
  var scope = try p["scope"].map { _ in try p.string("scope") }
  var expected: WaitRef?
  var pinnedSnapshot: WindowSnapshot?
  for id in [topId, refId].compactMap({ $0 }) {
    let snapshot = try store.get(id)
    let snapshotScope: String
    switch snapshot {
    case .window(let s):
      snapshotScope = "window"
      if id == (refId ?? topId) { pinnedSnapshot = s }
    case .surface(let s): snapshotScope = s.scope.rawValue
    }
    guard scope == nil || scope == snapshotScope else {
      throw RPCError(.invalidArgument, "Wait scope does not match the snapshot scope.")
    }
    scope = snapshotScope
    if condition["ref"] != nil, id == (refId ?? topId) {
      expected = try WaitRef(snapshot: snapshot, ref: condition.string("ref"))
    }
  }
  guard condition["ref"] == nil || expected != nil else {
    throw RPCError(.invalidArgument, "A wait ref requires a snapshotId.")
  }
  let surface = scope.flatMap(SurfaceScope.init(rawValue:))
  if let surface {
    guard ["element_present", "element_absent", "element_enabled", "element_value"].contains(kind)
    else {
      throw RPCError(.invalidArgument, "Non-window scopes require an element condition.")
    }
    try validateSurfaceObserveArgs(surface, target)
    try requireAX()
  } else if scope != nil && scope != "window" {
    throw RPCError(.invalidArgument, "Unknown wait scope.")
  }
  if let s = pinnedSnapshot, target["windowId"] == nil {
    target["windowId"] = s.windowId
    if target["pid"] == nil { target["pid"] = s.pid }
  }
  let clock = ContinuousClock()
  let start = clock.now
  let timeout = try p.int("timeoutMs", 10_000)
  let interval = max(50, try p.int("intervalMs", 150))
  guard timeout >= 0 else { throw RPCError(.invalidArgument, "Negative timeout.") }
  let deadline = start.advanced(by: .milliseconds(timeout))
  let scanDeadline = timeout > 0 ? deadline : nil
  let wake = AXWake()
  defer { wake.invalidate() }
  var identity: NativeWindow?
  var nextEventProbe: ContinuousClock.Instant?
  while true {
    let revision = wake.revision
    var probe: WaitProbe
    if let surface {
      probe = try surfaceWaitProbe(
        surface, target: target, predicate: predicate, expected: expected, store: store,
        deadline: scanDeadline)
    } else {
      probe = try await windowWaitProbe(
        target: &target, predicate: predicate, expected: expected, identity: &identity,
        store: store, deadline: scanDeadline
      )
    }
    let now = clock.now
    if probe.matched || now >= deadline {
      let duration = start.duration(to: now).components
      let screenshot = probe.observation.removeValue(forKey: "screenshot")
      var result: Object = [
        "matched": probe.matched, "observation": probe.observation,
        "elapsedMs": duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000,
      ]
      result["screenshot"] = screenshot
      result["axText"] = probe.observation["axText"]
      if let error = probe.observation["error"] {
        result["isError"] = true
        result["error"] = error
      }
      return result
    }
    var added = wake.setWatches(probe.watches)
    if probe.watchLifecycle {
      if wake.watchWorkspaceLifecycle(pid: probe.pid ?? (target["pid"] as? pid_t)) { added = true }
    } else {
      wake.stopWatchingWorkspace()
    }
    if added { continue }  // Re-read state that may have changed during registration.
    try await wake.wait(
      after: revision, notBefore: nextEventProbe,
      until: min(deadline, now + .milliseconds(interval)))
    nextEventProbe = wake.revision != revision ? clock.now + .milliseconds(interval) : nil
  }
}
