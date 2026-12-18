import AppKit

struct DragDestination {
  let snapshot: WindowSnapshot?
  let id: CGWindowID?

  init(_ action: Object, store: SnapshotStore) throws {
    snapshot = try action["toSnapshotId"].map { _ in
      try store.get(action.string("toSnapshotId")).requireWindow()
    }
    id = try action["toWindowId"].map { _ in try action.integer("toWindowId") } ?? snapshot?.windowId
    if let id { try snapshot?.validateExplicitTarget(["windowId": id]) }
  }
}

/// Preflight both selectors before an earlier action in the batch can run.
struct LiveDrag {
  struct Endpoint {
    let selector: LiveActionRef?
    let element: StoredElement?
    var isVisual: Bool {
      if case .ocr = selector?.query { return true }
      return false
    }

    init(_ action: Object, _ prefix: String, snapshot: WindowSnapshot?) throws {
      let key = prefix + "Ref"
      if let ref = action[key] as? Object {
        guard action[prefix + "X"] == nil, action[prefix + "Y"] == nil else {
          throw RPCError(.invalidArgument, "Use a live \(key) instead of coordinates.")
        }
        selector = try LiveActionRef(["type": "mouse_down", "ref": ref])
        element = nil
      } else {
        selector = nil
        if action[key] != nil {
          let ref = try action.string(key)
          guard let snapshot else { throw RPCError(.staleSnapshot, "\(key) requires a snapshot.") }
          element = try snapshot.element(ref)
        } else {
          _ = try action.number(prefix + "X")
          _ = try action.number(prefix + "Y")
          element = nil
        }
      }
    }
  }

  let from, to: Endpoint
  let prior: WindowSnapshot?
  let destination: DragDestination

  static func usesLiveRef(_ action: Object) -> Bool {
    action["fromRef"] is Object || action["toRef"] is Object
  }

  init(_ action: Object, prior: WindowSnapshot?, store: SnapshotStore) throws {
    self.prior = prior
    destination = try DragDestination(action, store: store)
    guard prior?.menuBar == nil, destination.snapshot?.menuBar == nil else {
      throw RPCError(.invalidArgument, "Live drag refs require window snapshots.")
    }
    from = try Endpoint(action, "from", snapshot: prior)
    to = try Endpoint(action, "to", snapshot: destination.snapshot ?? prior)
    if to.element != nil, destination.snapshot == nil, let id = destination.id {
      try prior?.validateExplicitTarget(["windowId": id])
    }
  }

  /// A miss discards *both* points. Even across windows, never keep the first
  /// match while polling for the other. Vision's word boxes are lazy.
  @MainActor static func visualPair(
    from: NativeWindow, query: OCRQuery, to: NativeWindow, destination: OCRQuery,
    deadline: ContinuousClock.Instant,
    checkPresentation: @MainActor (NativeWindow) async throws -> Void = { try await checkOCRPresentation($0) },
    capture: @MainActor (NativeWindow) async throws -> OCRPage = { try await ocrPage(in: $0) }
  ) async throws -> (from: OCRMatch, to: OCRMatch)? {
    let page = try await capture(from)
    try Task.checkCancellation()
    guard ContinuousClock.now < deadline else { return nil }
    let other: OCRPage
    if sameWindow(from, to) {
      try validateOCRFrame(to, from)
      other = page
    } else {
      other = try await capture(to)
      // The source can animate while Vision reads the other window.
      try await checkPresentation(from)
    }
    return try await ScreenshotRaster.process {
      let first = try page.uniqueMatch(query)
      let last = try other.uniqueMatch(destination)
      guard let first, let last else { return nil }
      return (first, last)
    }
  }

  @MainActor func resolve(
    target: Object, pinned: NativeWindow?, deadline: ContinuousClock.Instant
  ) async throws -> ResolvedDrag {
    let source, end: ResolvedDrag.Endpoint
    let id = destination.id
    let otherSnapshot = destination.snapshot ?? (id == nil ? prior : nil)
    func params(_ base: NativeWindow?, destination: Bool) -> Object {
      if destination, let id { return ["windowId": id] }
      if let base, let wid = base.id { return ["pid": base.pid, "windowId": wid] }
      return target
    }
    func lookup(_ endpoint: Endpoint, destination: Bool, after other: NativeWindow? = nil)
      async throws -> ResolvedDrag.Endpoint
    {
      let shared = id == nil ? other : nil
      let pin = shared ?? (destination && id != nil ? nil : pinned)
      let args = params(shared, destination: destination)
      if let selector = endpoint.selector {
        let hit = try await selector.resolve(
          target: args, pinned: pin, prior: destination ? otherSnapshot : prior, deadline: deadline)
        return ResolvedDrag.Endpoint(hit, selector)
      }
      if let shared { return ResolvedDrag.Endpoint(shared, endpoint.element) }
      let base = try await AXWorker.run { try Discovery().resolveWindow(args) }
      if let pin, !sameWindow(base, pin) {
        throw RPCError(.targetChanged, "Drag window changed during batch.")
      }
      return ResolvedDrag.Endpoint(base, endpoint.element)
    }

    if let ref = from.selector, case .ocr = ref.query,
      let other = to.selector, case .ocr(let second) = other.query
    {
      var paired: ResolvedDrag.Endpoint?
      var destinationPin: OCRPin?
      func lookupPair(_ base: NativeWindow, _ window: NativeWindow, _ query: OCRQuery) async throws -> OCRMatch? {
        if (id == nil || id == base.id), ref.childRole == other.childRole {
          try otherSnapshot?.validate(base)
          guard let pair = try await Self.visualPair(
            from: window, query: query, to: window, destination: second, deadline: deadline)
          else { return nil }
          let visual = VisualPointer(match: pair.to, parent: base, window: window, childRole: other.childRole)
          paired = ResolvedDrag.Endpoint((base, window, .visual(visual)), other)
          return pair.from
        }
        var first: OCRMatch?
        // Only the outer lookup retries presentation changes. Otherwise the
        // nested loop would keep recapturing against the old source frame.
        let result = try await other.resolve(
          target: params(base, destination: true), pinned: destinationPin?.parent ?? (id == nil ? base : nil),
          prior: otherSnapshot, deadline: deadline, retryOCRFrame: false
        ) { parent, otherWindow, second in
          if let pin = destinationPin {
            try pin.validate(parent: parent, window: otherWindow)
          } else {
            destinationPin = OCRPin(parent: parent, window: otherWindow)
          }
          let pair = try await Self.visualPair(
            from: window, query: query, to: otherWindow, destination: second, deadline: deadline)
          first = pair?.from
          return pair?.to
        }
        paired = ResolvedDrag.Endpoint(result, other)
        return first
      }
      let hit = try await ref.resolve(
        target: target, pinned: pinned, prior: prior, deadline: deadline, ocrLookup: lookupPair)
      guard let paired else { throw RPCError(.targetNotFound, "Missing OCR drag destination.") }
      source = ResolvedDrag.Endpoint(hit, ref)
      end = paired
    } else if to.selector != nil && (from.selector == nil || from.isVisual) {
      // Wait for AX before taking the image. Neither endpoint's AX bounds are
      // read until both lookups have finished, and both handles are rechecked.
      end = try await lookup(to, destination: true)
      source = try await lookup(from, destination: false, after: end.parent)
    } else {
      source = try await lookup(from, destination: false)
      end = try await lookup(to, destination: true, after: source.parent)
    }
    try prior?.validate(source.parent)
    try otherSnapshot?.validate(end.parent)
    if let prior, prior.windowFrame != source.parent.frame {
      throw RPCError(.targetChanged, "Window frame changed since snapshot.")
    }
    if let otherSnapshot, otherSnapshot.windowFrame != end.parent.frame {
      throw RPCError(.targetChanged, "Destination frame changed since snapshot.")
    }
    return ResolvedDrag(from: source, to: end, explicitDestination: id != nil, deadline: deadline)
  }
}

struct ResolvedDrag {
  struct Endpoint {
    let parent, window: NativeWindow
    let selector: LiveActionRef?
    let element: StoredElement?
    let visual: VisualPointer?

    init(_ hit: (NativeWindow, NativeWindow, LiveActionRef.Match), _ ref: LiveActionRef) {
      (parent, window, selector) = (hit.0, hit.1, ref)
      switch hit.2 {
      case .visual(let pointer): (element, visual) = (nil, pointer)
      case .element(let entry): (element, visual) = (entry, nil)
      }
    }

    init(_ base: NativeWindow, _ entry: StoredElement?) {
      (parent, window, selector, element, visual) = (base, base, nil, entry, nil)
    }

    func validate(_ point: CGPoint, deadline: ContinuousClock.Instant) throws {
      if let visual { return try visual.validate() }
      var target: Object = ["pid": parent.pid]
      target["windowId"] = parent.id
      let base = try Discovery().resolveWindow(target)
      guard sameWindow(base, parent), parent.document == nil || base.document == parent.document else {
        throw RPCError(.targetChanged, "Drag window or document changed before input.")
      }
      let live = try selector?.childRole == nil
        ? base : Discovery().resolveWindow(target, childRole: selector?.childRole)
      guard sameWindow(live, window), live.parentEl == window.parentEl, live.frame == window.frame,
        window.document == nil || live.document == window.document
      else { throw RPCError(.targetChanged, "Drag target changed before input.") }
      if let element {
        try WindowSnapshot.validateElement(
          element, live, enabledRequired: true, selector: selector, deadline: deadline)
        guard let bounds = axFrame(element.el), !bounds.isEmpty,
          point == CGPoint(x: bounds.midX, y: bounds.midY)
        else { throw RPCError(.targetChanged, "Drag element moved before input.") }
      }
    }
  }
  let from, to: Endpoint
  let explicitDestination: Bool
  let deadline: ContinuousClock.Instant

  func validate(from start: CGPoint, to end: CGPoint) throws {
    try from.validate(start, deadline: deadline)
    if from.visual != nil, to.visual != nil, sameOCRWindow(from.parent, to.parent),
      sameOCRWindow(from.window, to.window) { return }
    try to.validate(end, deadline: deadline)
  }
}
