import AppKit

private func sameOCRIdentity(_ live: NativeWindow, _ pinned: NativeWindow) -> Bool {
  sameWindow(live, pinned) && live.document == pinned.document && live.parentEl == pinned.parentEl
}

private func sameOCRTarget(_ live: NativeWindow, _ pinned: NativeWindow) -> Bool {
  sameOCRIdentity(live, pinned) && live.frame == pinned.frame
}

func sameOCRWindow(_ live: NativeWindow, _ pinned: NativeWindow) -> Bool {
  sameOCRTarget(live, pinned) && live.cg?.frame == pinned.cg?.frame
}

// Only acquisition can discard an animated frame. A resolved pointer must
// still match both sets of bounds exactly, including after raising a window.
struct OCRFrameChanged: Error {}

func validateOCRFrame(_ live: NativeWindow, _ pinned: NativeWindow) throws {
  if sameOCRTarget(live, pinned) {
    if live.cg?.frame == pinned.cg?.frame { return }
    if let previous = pinned.cg, let current = live.cg,
      previous.onScreen, current.onScreen, previous.alpha > 0, current.alpha > 0,
      previous.sharingState == current.sharingState
    {
      throw OCRFrameChanged()
    }
  }
  throw RPCError(.targetChanged, "Window, document or bounds changed during OCR.")
}

struct OCRPin {
  let parent, window: NativeWindow

  func validate(parent: NativeWindow, window: NativeWindow, allowMovement: Bool = false) throws {
    let matches = allowMovement ? sameOCRIdentity : sameOCRTarget
    guard matches(parent, self.parent), matches(window, self.window) else {
      throw RPCError(.targetChanged, "Window, document or bounds changed between OCR attempts.")
    }
  }
}

struct VisualPointer {
  let match: OCRMatch
  let parent: NativeWindow, window: NativeWindow, childRole: String?

  func coordinates(_ action: Object) -> Object {
    var result = action
    result.removeValue(forKey: "ref")
    result["x"] = match.frame.midX
    result["y"] = match.frame.midY
    return result
  }

  func validate(
    resolve: (Object, String?) throws -> NativeWindow = {
      try Discovery().resolveWindow($0, childRole: $1)
    }
  ) throws {
    guard let id = parent.id else { throw RPCError(.targetChanged, "Missing OCR window identity.") }
    let target: Object = ["pid": parent.pid, "windowId": id]
    let base = try resolve(target, nil)
    guard sameWindow(base, parent), base.document == parent.document else {
      throw RPCError(.targetChanged, "Parent window or document changed during OCR.")
    }
    let current = try childRole == nil ? base : resolve(target, childRole)
    guard sameOCRWindow(current, window) else {
      throw RPCError(.targetChanged, "OCR target or window bounds changed before input.")
    }
  }
}

enum ElementAccess {
  case read, allowDisabled, requireEnabled

  init(_ kind: String) {
    self = isReadAction(kind) ? .read : (kind == "hover" ? .allowDisabled : .requireEnabled)
  }
}

func isAXTableRole(_ role: String) -> Bool {
  role == kAXTableRole || role == kAXOutlineRole
}

/// A single window action can identify its element at execution time instead of
/// using an earlier observation. The batch stays pinned to the parent window.
struct LiveActionRef {
  enum Query {
    case element(WaitPredicate)
    case outerTable
    case ocr(OCRQuery)
  }
  enum Match {
    case element(StoredElement)
    indirect case visual(VisualPointer)
  }
  let query: Query
  let childRole: String?
  let access: ElementAccess
  var enabledRequired: Bool { access == .requireEnabled }
  var within: AXWithin? {
    if case .element(let predicate) = query { return predicate.within }
    return nil
  }

  init?(_ action: Object) throws {
    let kind = try action.string("type")
    if kind != "drag", action["fromRef"] is Object || action["toRef"] is Object {
      throw RPCError(.invalidArgument, "fromRef and toRef are only supported for drag.")
    }
    access = ElementAccess(kind)
    if action["ref"] == nil, kind == "read_rows" || kind == "select_rows" {
      query = .outerTable
      childRole = nil
      return
    }
    guard var ref = action["ref"] as? Object else { return nil }
    childRole = try ref["childRole"].map { _ in try ref.string("childRole") }
    if let childRole, childRole != kAXSheetRole && childRole != kAXPopoverRole {
      throw RPCError(.invalidArgument, "ref.childRole must be AXSheet or AXPopover.")
    }
    if ref["ocr"] != nil {
      guard ["click", "hover", "mouse_down", "mouse_up", "scroll"].contains(kind),
        action["x"] == nil, action["y"] == nil,
        ref.keys.allSatisfy({
          ["ocr", "matchMode", "childRole", "sameRowAs", "sameColumnAs"].contains($0)
        })
      else {
        throw RPCError(
          .invalidArgument,
          "Use a nonempty ref.ocr instead of AX labels or coordinates on a window click, hover, mouse_down, mouse_up or scroll."
        )
      }
      query = .ocr(try OCRQuery(ref))
      return
    }
    if ref["within"] != nil && (action["x"] != nil || action["y"] != nil) {
      throw RPCError(.invalidArgument, "Use a scoped ref instead of coordinates.")
    }
    guard kind != "drag" else {
      throw RPCError(.invalidArgument, "A live ref needs role or text on a single-element action.")
    }
    ref.removeValue(forKey: "childRole")
    query = .element(try Self.axPredicate(ref))
  }

  init(cropRef: Object) throws {
    childRole = nil
    access = .allowDisabled
    query = .element(try Self.axPredicate(cropRef))
  }

  private static func axPredicate(_ fields: Object) throws -> WaitPredicate {
    var ref = fields
    guard ref.keys.allSatisfy({ ["text", "role", "matchMode", "within"].contains($0) }),
      ref["role"] != nil || ref["text"] != nil
    else {
      throw RPCError(
        .invalidArgument, "A live AX ref needs role or text, with optional matchMode and within.")
    }
    for key in ["role", "text"] where ref[key] != nil {
      guard try !ref.string(key).isEmpty else {
        throw RPCError(.invalidArgument, "ref.\(key) must not be empty.")
      }
    }
    if ref["text"] != nil && ref["matchMode"] == nil { ref["matchMode"] = "exact" }
    return try WaitPredicate(ref, kind: "element_present")
  }

  private func sameDocument(_ current: NativeWindow, _ original: NativeWindow) -> Bool {
    if case .ocr = query { return current.document == original.document }
    return original.document == nil || current.document == original.document
  }

  func matches(_ attrs: inout AXBatch) throws -> Bool {
    guard let role = try attrs.checked(kAXRoleAttribute) as? String else { return false }
    switch query {
    case .element(let predicate): guard predicate.accepts(role: role) else { return false }
    case .outerTable: guard isAXTableRole(role) else { return false }
    case .ocr: return false
    }
    if case .element(let predicate) = query, let text = predicate.text {
      guard
        try matchesText(
          attrs.selectorText(), query: text, mode: predicate.matchMode, caseSensitive: true)
      else { return false }
    } else {
      try attrs.checkSelectorMetadata(kAXSubroleAttribute)
    }
    attrs.read([kAXEnabledAttribute])
    _ = try attrs.checked(kAXEnabledAttribute)
    return true
  }

  func recheck(
    _ attrs: inout AXBatch, root: AXUIElement? = nil, deadline: ContinuousClock.Instant? = nil,
    readAttributes: @escaping (AXUIElement, [String]) -> AXBatch = AXBatch.init
  ) throws {
    // Only the candidate is replaceable. Let the existing lookup loop repeat
    // the entire uniqueness scan; window and snapshot checks remain terminal.
    do {
      if try matches(&attrs), !enabledRequired || attrs[kAXEnabledAttribute] as? Bool != false {
        if let within {
          guard let root else { throw RPCError(.targetChanged, "Missing scope root.") }
          var scan = AXScopeScan(root: root, deadline: deadline, readAttributes: readAttributes)
          guard try scan.matches(within, element: attrs.el) else {
            throw RPCError(.targetNotFound, "Enclosing element changed during lookup.")
          }
        }
        return
      }
    } catch let error as RPCError where error.axError == .invalidUIElement {}
    throw RPCError(.targetNotFound, "Matching element changed or became unavailable.")
  }

  func uniqueMatch(in tree: Tree) throws -> StoredElement? {
    guard tree.liveMatches.count < 2 else {
      throw RPCError(
        .ambiguousTarget,
        "Multiple elements match the live ref. Narrow role or text, or use a snapshot ref.")
    }
    if tree.truncatedReasons.contains(where: { $0 != .axError && $0 != .timeout }) {
      throw RPCError(
        .actionFailed, "Incomplete AX tree; cannot verify a unique live ref.",
        ["truncatedReasons": tree.truncation.rawValues, "visitedCount": tree.visitedCount])
    }
    guard !tree.truncated, !tree.lazyWebPending, let match = tree.liveMatches.first,
      !enabledRequired || match.enabled != false
    else { return nil }
    return match
  }

  struct Lookup {
    private var scannedDocuments: (String?, String?)?
    var error = RPCError(.targetNotFound, "Window not ready.") {
      didSet { scannedDocuments = nil }
    }

    mutating func candidate(
      for ref: LiveActionRef, in tree: Tree, parentDocument: String?, document: String?
    ) throws -> StoredElement? {
      if let match = try ref.uniqueMatch(in: tree) {
        // Revalidation can finish after the deadline, superseding any earlier miss.
        error = RPCError(.targetNotFound, "Matching element was not verified in time.")
        return match
      }
      if tree.truncated || tree.lazyWebPending {
        // A deadline can interrupt the last refresh before it even reaches the root.
        // Keep only an uncontradicted diagnostic, never a candidate for dispatch.
        if tree.truncatedReasons == [.timeout], !tree.lazyWebPending,
          let scannedDocuments, scannedDocuments == (parentDocument, document),
          tree.liveMatches.isEmpty
            || (error.code == .unsupportedAction && tree.liveMatches.first?.enabled == false)
        {
          return nil
        }
        error = RPCError(
          .actionFailed, "Incomplete AX tree; cannot verify a unique match.",
          ["truncatedReasons": tree.truncation.rawValues, "visitedCount": tree.visitedCount])
      } else {
        error =
          tree.liveMatches.isEmpty
          ? RPCError(.targetNotFound, "No matching element.")
          : RPCError(.unsupportedAction, "Matching element is disabled.")
        scannedDocuments = (parentDocument, document)
      }
      return nil
    }
  }

  @MainActor func resolve(
    target: Object, pinned: NativeWindow?, prior: WindowSnapshot?,
    deadline: ContinuousClock.Instant,
    resolveWindow: @escaping @Sendable (Object, String?) throws -> NativeWindow = {
      try Discovery().resolveWindow($0, childRole: $1)
    },
    ocrLookup: (@MainActor (NativeWindow, NativeWindow, OCRQuery) async throws -> OCRMatch?)? = nil
  ) async throws -> (parent: NativeWindow, window: NativeWindow, match: Match) {
    let wake = AXWake()
    defer { wake.invalidate() }
    var params = target
    var parent = pinned
    var child: NativeWindow?
    var pinDocument = false
    var retryPin: OCRPin?
    var lazyWebWakeUntil: ContinuousClock.Instant?
    var lookup = Lookup()
    let projection = try AXProjection([:], defaultFilteredDepth: true)
    while ContinuousClock.now < deadline {
      try Task.checkCancellation()
      let revision = wake.revision
      do {
        let base = try await AXWorker.run { [params = JSONPayload(params)] in
          try resolveWindow(params.object, nil)
        }
        if let parent, !sameWindow(base, parent) || (pinDocument && !sameDocument(base, parent)) {
          throw RPCError(.targetChanged, "Target window changed while resolving the live ref.")
        }
        try prior?.validate(base)
        parent = base
        params["pid"] = base.pid
        params["windowId"] = base.id
        let window: NativeWindow
        if let childRole {
          window = try await AXWorker.run { [params = JSONPayload(params)] in
            try resolveWindow(params.object, childRole)
          }
          guard window.parentEl == base.el, window.birth == base.birth,
            child.map({ sameWindow($0, window) && sameDocument(window, $0) }) ?? true
          else { throw RPCError(.targetChanged, "Attached \(childRole) changed.") }
          child = window
        } else {
          window = base
        }
        if case .ocr(let query) = query {
          try retryPin?.validate(parent: base, window: window)
          pinDocument = true
          lookup.error = RPCError(
            .targetNotFound, "The window image lookup did not finish in time.")
          let match: OCRMatch?
          do {
            guard
              let reading = try await withCaptureDeadline(
                deadline,
                {
                  if let ocrLookup { return try await ocrLookup(base, window, query) }
                  let page = try await ocrPage(in: window)
                  return try await ScreenshotRaster.process { try page.uniqueMatch(query) }
                })
            else { break }
            match = reading
          } catch is OCRFrameChanged {
            retryPin = OCRPin(parent: base, window: window)
            lookup.error = RPCError(.targetChanged, "Window bounds did not settle during OCR.")
            continue
          }
          try Task.checkCancellation()
          guard let match else {
            // The frame was valid but unmatched. The next lookup can follow movement.
            retryPin = nil
            lookup.error = RPCError(.targetNotFound, "No matching text in the window image.")
            continue  // Pixel changes don't require an AX notification.
          }
          guard ContinuousClock.now < deadline else { break }
          let visual = VisualPointer(
            match: match, parent: base, window: window, childRole: childRole)
          return (base, window, .visual(visual))
        }
        let tree = try await Tree(
          projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
          hostPid: window.pid, liveRef: self, deadline: deadline
        ).collect(
          root: window.el, window: window, web: false, manual: false,
          lazyWebWakeUntil: &lazyWebWakeUntil)
        if let match = try lookup.candidate(
          for: self, in: tree, parentDocument: base.document, document: window.document)
        {
          pinDocument = true
          // Reads may suspend for AX IPC. Check the current window and the actual
          // element again: virtualized rows can reuse a handle with a new label.
          let live = try await AXWorker.run { [params = JSONPayload(params)] in
            let current = try resolveWindow(params.object, childRole)
            guard sameWindow(current, window), sameDocument(current, window),
              childRole == nil || current.parentEl == base.el
            else { throw RPCError(.targetChanged, "Window changed during live ref lookup.") }
            try WindowSnapshot.validateElement(
              match, current, access: access, selector: self, deadline: deadline)
            return current
          }
          try Task.checkCancellation()
          guard ContinuousClock.now < deadline else { break }
          return (childRole == nil ? live : base, live, .element(match))
        }
      } catch let error as RPCError
        where error.code == .targetNotFound || error.isTransientAXReadFailure
      {
        lookup.error = error
      }
      try Task.checkCancellation()
      var watchPID = parent?.pid
      if watchPID == nil, params["pid"] != nil { watchPID = try params.integer("pid") }
      if let pid = watchPID, !processExists(pid) {
        throw RPCError(.targetNotFound, "PID does not exist.")
      }
      guard ContinuousClock.now < deadline else { break }
      // The action already owns the mutation lease. Only wait for AX events;
      // re-entering the read barrier here would wait on this very action.
      if watchPID == nil, params["app"] != nil {
        watchPID = try? await AXWorker.run { [params = JSONPayload(params)] in
          try Discovery().resolveApp(params.object).processIdentifier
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
    let lastError = lookup.error
    throw RPCError(
      lastError.code, "Timed out resolving live ref. \(lastError.message)", lastError.details)
  }
}
