import AppKit
import ApplicationServices

extension Tree {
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
      if snapshot.menuBar != nil, try !checkMenuRoot(snapshot.pid, kAXMenuBarAttribute) {
        return false
      }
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
      var scan = AXScopeScan(
        root: root, deadline: deadline, now: now, readAttributes: readAttributes)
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
