import AppKit

/// A single window action can identify its element at execution time instead of
/// using an earlier observation. The batch stays pinned to the parent window.
struct LiveActionRef {
  let predicate: WaitPredicate
  let childRole: String?
  let enabledRequired: Bool

  init?(_ action: Object) throws {
    guard var ref = action["ref"] as? Object else { return nil }
    let kind = try action.string("type")
    guard kind != "select_rows", kind != "drag",
      ref.keys.allSatisfy({ ["text", "role", "matchMode", "childRole"].contains($0) }),
      ref["role"] != nil || ref["text"] != nil
    else { throw RPCError(.invalidArgument, "A live ref needs role or text on a single-element action.") }
    for key in ["role", "text"] where ref[key] != nil {
      guard try !ref.string(key).isEmpty else {
        throw RPCError(.invalidArgument, "ref.\(key) must not be empty.")
      }
    }
    childRole = try ref["childRole"].map { _ in try ref.string("childRole") }
    if let childRole, childRole != kAXSheetRole && childRole != kAXPopoverRole {
      throw RPCError(.invalidArgument, "ref.childRole must be AXSheet or AXPopover.")
    }
    if ref["text"] != nil && ref["matchMode"] == nil { ref["matchMode"] = "exact" }
    predicate = try WaitPredicate(ref, kind: "element_present")
    enabledRequired = kind != "hover"
  }

  func matches(_ attrs: inout AXBatch) throws -> Bool {
    guard let role = try attrs.checked(kAXRoleAttribute) as? String, predicate.accepts(role: role)
    else { return false }
    try attrs.checkSelectorMetadata(kAXSubroleAttribute)
    if predicate.text != nil {
      let readValue = attrs.canReadValue
      var keys = AXBatch.textLabels
      if readValue { keys.append(kAXValueAttribute) }
      attrs.read(keys)
      for key in AXBatch.textLabels { try attrs.checkSelectorMetadata(key) }
      if readValue { _ = try attrs.checked(kAXValueAttribute) }
      guard predicate.matches(
        title: attrs[kAXTitleAttribute] as? String, desc: attrs.description,
        id: attrs[kAXIdentifierAttribute] as? String, value: readValue ? attrs.scalar : nil,
        enabled: nil)
      else { return false }
    }
    attrs.read([kAXEnabledAttribute])
    _ = try attrs.checked(kAXEnabledAttribute)
    return true
  }

  func recheck(_ attrs: inout AXBatch) throws {
    // Only the candidate is replaceable. Let the existing lookup loop repeat
    // the entire uniqueness scan; window and snapshot checks remain terminal.
    do {
      if try matches(&attrs), !enabledRequired || attrs[kAXEnabledAttribute] as? Bool != false {
        return
      }
    } catch let error as RPCError where error.axError == .invalidUIElement {}
    throw RPCError(.targetNotFound, "Matching element changed or became unavailable.")
  }

  func uniqueMatch(in tree: Tree) throws -> StoredElement? {
    guard tree.liveMatches.count < 2 else {
      throw RPCError(.ambiguousTarget, "Multiple elements match the live ref. Narrow role or text, or use a snapshot ref.")
    }
    if tree.truncatedReasons.contains(where: { $0 != .axError && $0 != .timeout }) {
      throw RPCError(.actionFailed, "Incomplete AX tree; cannot verify a unique live ref.",
        ["truncatedReasons": tree.truncation.rawValues, "visitedCount": tree.visitedCount])
    }
    guard !tree.truncated, !tree.lazyWebPending, let match = tree.liveMatches.first,
      !enabledRequired || match.enabled != false
    else { return nil }
    return match
  }

  @MainActor func resolve(
    target: Object, pinned: NativeWindow?, prior: WindowSnapshot?, deadline: ContinuousClock.Instant
  ) async throws -> (parent: NativeWindow, window: NativeWindow, element: StoredElement) {
    let wake = AXWake()
    defer { wake.invalidate() }
    var params = target
    var parent = pinned
    var child: NativeWindow?
    var matchedDocument: String?
    var lazyWebWakeUntil: ContinuousClock.Instant?
    var lastError = RPCError(.targetNotFound, "Window not ready.")
    let projection = try AXProjection([:], defaultFilteredDepth: true)
    while ContinuousClock.now < deadline {
      try Task.checkCancellation()
      let revision = wake.revision
      do {
        let base = try await AXWorker.run { [params] in try Discovery().resolveWindow(params) }
        if let parent, !sameWindow(base, parent)
          || (matchedDocument != nil && base.document != matchedDocument)
        {
          throw RPCError(.targetChanged, "Target window changed while resolving the live ref.")
        }
        try prior?.validate(base)
        parent = base
        params["pid"] = base.pid
        params["windowId"] = base.id
        let window: NativeWindow
        if let childRole {
          window = try await AXWorker.run { [params] in
            try Discovery().resolveWindow(params, childRole: childRole)
          }
          guard window.parentEl == base.el, window.birth == base.birth,
            child.map({ sameWindow($0, window) && ($0.document == nil || $0.document == window.document) })
              ?? true
          else { throw RPCError(.targetChanged, "Attached \(childRole) changed.") }
          child = window
        } else {
          window = base
        }
        let tree = try await Tree(
          projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
          hostPid: window.pid, liveRef: self, deadline: deadline
        ).collect(root: window.el, window: window, web: false, manual: false,
          lazyWebWakeUntil: &lazyWebWakeUntil)
        if let match = try uniqueMatch(in: tree) {
          matchedDocument = base.document
          // Reads may suspend for AX IPC. Check the current window and the actual
          // element again: virtualized rows can reuse a handle with a new label.
          let live = try await AXWorker.run { [params] in
            let current = try Discovery().resolveWindow(params, childRole: childRole)
            guard sameWindow(current, window),
              window.document == nil || current.document == window.document,
              childRole == nil || current.parentEl == base.el
            else { throw RPCError(.targetChanged, "Window changed during live ref lookup.") }
            try WindowSnapshot.validateElement(
              match, current, enabledRequired: enabledRequired, selector: self)
            return current
          }
          try Task.checkCancellation()
          guard ContinuousClock.now < deadline else { break }
          return (childRole == nil ? live : base, live, match)
        }
        if tree.truncated || tree.lazyWebPending {
          lastError = RPCError(.actionFailed, "Incomplete AX tree; cannot verify a unique match.",
            ["truncatedReasons": tree.truncation.rawValues, "visitedCount": tree.visitedCount])
        } else {
          lastError = tree.liveMatches.isEmpty
            ? RPCError(.targetNotFound, "No matching element.")
            : RPCError(.unsupportedAction, "Matching element is disabled.")
        }
      } catch let error as RPCError where error.code == .targetNotFound || error.isTransientAXReadFailure {
        lastError = error
      }
      try Task.checkCancellation()
      guard ContinuousClock.now < deadline else { break }
      // The action already owns the mutation lease. Only wait for AX events;
      // re-entering the read barrier here would wait on this very action.
      var watchPID = parent?.pid ?? (params["pid"] as? pid_t)
      if watchPID == nil, params["app"] != nil {
        watchPID = try? await AXWorker.run { [params] in
          try Discovery().resolveApp(params).processIdentifier
        }
      }
      if let pid = watchPID {
        let changes = AXWake.richTreeChanges + AXWake.windowLifecycleChanges
        var watches = AXWatch.on(pid, appAX(pid), changes)
        if let child { watches += AXWatch.on(axPid(child.el) ?? pid, child.el, changes) }
        if wake.setWatches(watches) { continue }  // Close the registration race.
      } else if wake.watchWorkspaceLifecycle(pid: nil) {
        continue
      }
      // AX has no enabled-change notification. Keep the normal wait polling fallback.
      try await wake.wait(after: revision, until: min(deadline, .now + .milliseconds(150)))
    }
    try Task.checkCancellation()
    throw RPCError(lastError.code, "Timed out resolving live ref. \(lastError.message)", lastError.details)
  }
}
