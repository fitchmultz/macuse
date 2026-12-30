import AppKit
import ApplicationServices

func focusedDialogWindowId(in app: AXUIElement, excluding window: NativeWindow) -> CGWindowID? {
  // AXFocusedWindow may still name the parent while its sheet owns the focused field.
  let top = axElement(app, kAXFocusedUIElementAttribute).flatMap {
    axElement($0, kAXTopLevelUIElementAttribute)
  }
  for element in [top, axElement(app, kAXFocusedWindowAttribute)].compactMap({ $0 }) {
    guard element != window.el, let id = axWindowId(for: element), id != window.id else { continue }
    if ax(element, kAXRoleAttribute) as? String == kAXSheetRole { return id }
    let subrole = ax(element, kAXSubroleAttribute) as? String
    if subrole == kAXDialogSubrole || subrole == kAXSystemDialogSubrole
      || ax(element, kAXModalAttribute) as? Bool == true
    {
      return id
    }
  }
  return nil
}

extension CGRect {
  var isMeasurable: Bool {
    origin.x.isFinite && origin.y.isFinite && size.width.isFinite && size.height.isFinite
      && size.width > 0 && size.height > 0
  }
  func measuredRelative(to origin: CGPoint) -> CGRect? {
    guard isMeasurable else { return nil }
    let local = offsetBy(dx: -origin.x, dy: -origin.y)
    return local.isMeasurable ? local : nil
  }
}

private enum WindowRoot {
  case reference(WindowSnapshot, String)
  case retained(StoredElement?)
}

func usesWindowReferences(_ p: Object) -> Bool {
  p["rootRef"] != nil || p["cropRef"] is String || p["textRange"] != nil
}

// Pin the shared root/text/crop source before window discovery can suspend and evict it.
@MainActor func windowReferenceSnapshot(
  _ p: Object, _ store: SnapshotStore, baseline: (id: String, snapshot: WindowSnapshot)?
) throws -> WindowSnapshot? {
  guard usesWindowReferences(p) else { return nil }
  let id = try p.string("snapshotId")
  if let baseline, baseline.id == id { return baseline.snapshot }
  return try store.get(id).requireWindow()
}

@MainActor func snapshot(
  _ p: Object, _ w: NativeWindow, prior: WindowSnapshot? = nil,
  collectMarks: (([ScreenshotMark]) -> Void)? = nil,
  baseline: (id: String, snapshot: WindowSnapshot)? = nil,
  deadline: ContinuousClock.Instant? = nil, waitPrefix: [AXUIElement: AXBatch]? = nil
) async throws -> PendingObservation {
  let root: WindowRoot
  if p["rootRef"] != nil {
    guard let prior else { throw RPCError(.invalidArgument, "rootRef requires a snapshotId.") }
    root = try .reference(prior, p.string("rootRef"))
  } else {
    root = .retained(nil)
  }
  return try await captureWindowSnapshot(
    w, menu: p["scope"] as? String == "menubar", root: root, projection: AXProjection(p),
    manual: p.flag("enableManualAX"), collectMarks: collectMarks, baseline: baseline,
    deadline: deadline ?? observeScanDeadline(p), waitPrefix: waitPrefix)
}

@MainActor func captureWindowSnapshot(
  _ w: NativeWindow, projection: AXProjection, deadline: ContinuousClock.Instant? = nil
) async throws -> PendingObservation {
  try await captureWindowSnapshot(
    w, menu: false, root: .retained(nil), projection: projection, manual: false, collectMarks: nil,
    baseline: nil, deadline: deadline ?? observeScanDeadline([:]), waitPrefix: nil)
}

// A change probe uses the baseline's exact projection and subtree, even after the older
// snapshot that supplied its rootRef has expired. Retain only the winning observation.
@MainActor func captureWindowSnapshot(
  _ w: NativeWindow, matching baseline: (id: String, snapshot: WindowSnapshot),
  deadline: ContinuousClock.Instant? = nil
) async throws -> PendingObservation {
  try await captureWindowSnapshot(
    w, menu: baseline.snapshot.menuBar != nil, root: .retained(baseline.snapshot.rootEntry),
    projection: baseline.snapshot.projection, manual: false, collectMarks: nil,
    baseline: baseline, deadline: deadline ?? observeScanDeadline([:]), waitPrefix: nil)
}

@MainActor private func captureWindowSnapshot(
  _ w: NativeWindow, menu: Bool, root source: WindowRoot, projection: AXProjection,
  manual: Bool, collectMarks: (([ScreenshotMark]) -> Void)?,
  baseline: (id: String, snapshot: WindowSnapshot)?, deadline: ContinuousClock.Instant,
  waitPrefix: [AXUIElement: AXBatch]?
) async throws -> PendingObservation {
  guard let wid = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
  let markOrigin: CGPoint?
  if collectMarks != nil {
    guard let frame = w.frame, frame.isMeasurable else {
      throw RPCError(.captureUnavailable, "Window has no measurable bounds for annotation.")
    }
    markOrigin = frame.origin
  } else {
    markOrigin = nil
  }
  let (base, menuRoot, entry) = try await AXWorker.run {
    let app = appAX(w.pid)
    let menuRoot = menu ? axElement(app, kAXMenuBarAttribute) : nil
    try baseline?.snapshot.validateDiffTarget(w, menuRoot: menuRoot)
    if menu && menuRoot == nil {
      throw RPCError(baseline == nil ? .targetNotFound : .targetChanged, "Menu bar unavailable.")
    }
    let entry: StoredElement?
    switch source {
    case .retained(let root): entry = root
    case .reference(let old, let ref):
      if baseline != nil {
        try old.validateDiffTarget(w, menuRoot: menuRoot)
        entry = try old.element(ref)
      } else {
        entry = try old.resolve(ref, w, access: .read)
        guard menu == (old.menuBar != nil) else {
          throw RPCError(.targetChanged, "Root scope changed.")
        }
      }
    }
    if let before = baseline?.snapshot {
      if let entry {
        guard entry.hasLiveProcess(hostPid: w.pid) else {
          throw RPCError(.targetChanged, "Root element process changed. Observe again.")
        }
        try before.validateMembership(entry.el, w)
      }
      guard before.projection == projection, CFEqual(before.root, entry?.el ?? menuRoot ?? w.el)
      else {
        throw RPCError(
          .invalidArgument, "Diff projection changed. Use the baseline filters, limits and root.")
      }
    }
    let base = Tree(
      projection: projection, focused: axElement(app, kAXFocusedUIElementAttribute),
      menu: menu, renderLines: baseline == nil, markWindow: markOrigin.map { (w.el, $0) },
      hostPid: w.pid,
      deadline: deadline)
    return (base, menuRoot, entry)
  }
  let root = entry?.el ?? menuRoot ?? w.el
  let web = entry?.inWebArea ?? false
  let tree: Tree
  if let waitPrefix {
    // The predicate walk already handled lazy web activation. Project its cached
    // prefix and continue from the first node it didn't have to visit.
    var base = base
    base.cachedPrefix = waitPrefix
    tree = try await base.scanned(root: root, web: web)
  } else {
    var lazyWebWakeUntil: ContinuousClock.Instant?
    tree = try await base.collect(
      root: root, window: w, web: web, manual: manual,
      lazyWebWakeUntil: &lazyWebWakeUntil)
  }
  collectMarks?(tree.marks)
  let output = WindowProjection(tree)
  let menuRef = menuRoot.map(AXReference.init)
  guard
    let result = await AXWorker.run({
      windowObservation(
        w, wid: wid, tree: output, menuRoot: menuRef?.wrappedValue, entry: entry, baseline: baseline
      )
    })
  else { throw CancellationError() }
  return result
}

func windowObservation(
  _ w: NativeWindow, wid: CGWindowID, tree: Tree, menuRoot: AXUIElement?, entry: StoredElement?,
  baseline: (id: String, snapshot: WindowSnapshot)?
) -> PendingObservation {
  windowObservation(
    w, wid: wid, tree: WindowProjection(tree), menuRoot: menuRoot, entry: entry, baseline: baseline)
}

private struct WindowProjection: Sendable {
  let records: [ObservedElement], lines: [String], projection: AXProjection, visitedCount: Int
  let focusedRef: String?, truncated: Bool, truncatedReasons: [TruncationReason]
  init(_ tree: Tree) {
    records = tree.records
    lines = tree.lines
    projection = tree.projection
    visitedCount = tree.visitedCount
    focusedRef = tree.focusedRef
    truncated = tree.truncated
    truncatedReasons = tree.truncatedReasons
  }
}

private func windowObservation(
  _ w: NativeWindow, wid: CGWindowID, tree: WindowProjection, menuRoot: AXUIElement?,
  entry: StoredElement?,
  baseline: (id: String, snapshot: WindowSnapshot)?
) -> PendingObservation {
  let windowMetadata = w.json
  let observed = WindowSnapshot(
    pid: w.pid, birthToken: w.birth, windowId: wid,
    windowDocument: w.document, windowFrame: w.frame,
    windowElement: w.el, menuBar: menuRoot,
    elements: Dictionary(uniqueKeysWithValues: tree.records.map { ($0.ref, $0.stored) }),
    root: entry?.el ?? menuRoot ?? w.el, projection: tree.projection,
    records: tree.records, truncated: tree.truncated, truncatedReasons: tree.truncatedReasons,
    rootEntry: entry, windowMetadata: windowMetadata)
  let header = AXText.singleLine(
    "\(w.app.localizedName ?? "App") pid=\(w.pid) windowId=\(wid) \((w.title ?? "").debugDescription)"
      + (w.document.map { " document=\($0.debugDescription)" } ?? ""))
  var result: Object = [
    "window": windowMetadata,
    "focusedRef": nullable(tree.focusedRef), "truncated": tree.truncated,
    "visitedCount": tree.visitedCount,
  ]
  if !tree.truncatedReasons.isEmpty {
    result["truncatedReasons"] = tree.truncatedReasons.map(\.rawValue)
  }
  if let baseline {
    let diff = observed.diff(from: baseline.snapshot, id: baseline.id)
    result["diff"] = diff.data
    result["text"] = header + "\n" + diff.text
  } else {
    result["elements"] = tree.records.map(\.record)
    result["text"] = ([header] + tree.lines).joined(separator: "\n")
  }
  return PendingObservation(fields: result, snapshot: .window(observed))
}

typealias TextSlice = (data: Object, text: String, section: String)

@MainActor func resolveWindowReferences(
  _ w: NativeWindow, prior: WindowSnapshot?,
  textRange: TextRangeRequest?, geometry: ObserveGeometry?
) async throws -> (textSlice: TextSlice?, crop: CGRect?) {
  guard textRange != nil || geometry?.retainedCropRef != nil else {
    return (nil, geometry?.cropRect)
  }
  guard let prior else {
    throw RPCError(.invalidArgument, "Window references require a snapshotId.")
  }
  return try await AXWorker.run {
    let slice = try textRange.map {
      try readTextSlice(
        $0.rootRef, range: CFRange(location: $0.location, length: $0.length), from: prior, in: w)
    }
    let crop =
      try geometry?.retainedCropRef.map { try prior.cropBounds($0, w) } ?? geometry?.cropRect
    return (slice, crop)
  }
}

extension LiveActionRef {
  // A crop observes the current tree. Never hold a read lease waiting for the
  // element to appear; incomplete scans still cannot prove absence or uniqueness.
  func cropMatch(in tree: Tree) throws -> StoredElement {
    var lookup = Lookup()
    guard let match = try lookup.candidate(for: self, in: tree, parentDocument: nil, document: nil)
    else { throw lookup.error }
    return match
  }

  @MainActor func cropBounds(
    in w: NativeWindow, manual: Bool, requestDeadline: DispatchTime?
  ) async throws -> CGRect {
    guard let id = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
    let deadline = try browserScanDeadline(from: requestDeadline) ?? observeScanDeadline([:])
    var lazyWebWakeUntil: ContinuousClock.Instant?
    var scan = try await Tree(
      projection: AXProjection([:], defaultFilteredDepth: true), focused: nil, menu: false,
      renderLines: false, markWindow: nil, hostPid: w.pid, liveRef: self, deadline: deadline
    ).collect(
      root: w.el, window: w, web: false, manual: manual, lazyWebWakeUntil: &lazyWebWakeUntil)
    if ContinuousClock.now >= deadline { scan.truncation.record(.timeout) }
    let entry = try cropMatch(in: scan)
    return try await AXWorker.run {
      let live = try Discovery().resolveWindow(["windowId": id, "pid": w.pid])
      guard sameOCRWindow(live, w) else {
        throw RPCError(
          .targetChanged, "Window, document or bounds changed while resolving cropRef.")
      }
      try WindowSnapshot.validateElement(
        entry, live, access: .allowDisabled, selector: self, deadline: deadline)
      let bounds = try entry.cropBounds(in: live)
      guard ContinuousClock.now < deadline else {
        throw RPCError(.actionFailed, "Timed out verifying cropRef bounds.")
      }
      return bounds
    }
  }
}

func readTextSlice(
  _ ref: String, range: CFRange, from prior: WindowSnapshot, in w: NativeWindow
) throws -> TextSlice {
  guard prior.menuBar == nil else {
    throw RPCError(.invalidArgument, "textRange cannot use a menu bar snapshot.")
  }
  guard let wid = w.id else { throw RPCError(.targetChanged, "No verified window ID.") }
  let entry = try prior.resolve(ref, w, access: .read)
  guard !entry.secure && !isSecure(entry.el) else {
    throw RPCError(.permissionDenied, "Cannot read text range from a secure field.")
  }
  guard range.location >= 0, range.length >= 0 else {
    throw RPCError(.invalidArgument, "textRange location and length must be non-negative.")
  }
  let (end, overflow) = range.location.addingReportingOverflow(range.length)
  guard !overflow else {
    throw RPCError(.invalidArgument, "textRange location + length overflows.")
  }
  let charCount = axInt(entry.el, kAXNumberOfCharactersAttribute)
  if let count = charCount {
    guard range.location <= count && end <= count else {
      throw RPCError(
        .invalidArgument,
        "textRange \(range.location)..<\(end) is out of bounds for characterCount \(count).")
    }
  }
  var cfRange = range
  guard let rangeVal = AXValueCreate(.cfRange, &cfRange) else {
    throw RPCError(.invalidArgument, "Invalid textRange.")
  }
  var raw: CFTypeRef?
  let rc = AXUIElementCopyParameterizedAttributeValue(
    entry.el, kAXStringForRangeParameterizedAttribute as CFString, rangeVal, &raw)
  let text: String
  if rc == .success {
    guard let value = raw as? String else {
      throw RPCError(.actionFailed, "AXStringForRange did not return a string.")
    }
    text = value
  } else if rc == .noValue && range.length == 0 && charCount != nil {
    text = ""
  } else {
    let code: ErrorCode
    switch rc {
    case .apiDisabled: code = .permissionDenied
    case .attributeUnsupported, .parameterizedAttributeUnsupported, .notImplemented:
      code = .unsupportedAction
    case .cannotComplete: code = .unknownOutcome
    default: code = .actionFailed
    }
    throw RPCError(code, "AXStringForRange returned AX error \(rc.rawValue).")
  }
  let selectedRange = axRange(entry.el, kAXSelectedTextRangeAttribute)
  let data: Object = [
    "text": text,
    "range": ["location": range.location, "length": range.length],
    "characterCount": nullable(charCount),
    "selectedRange": nullable(
      selectedRange.map { ["location": $0.location, "length": $0.length] }),
  ]
  let header =
    "\(w.app.localizedName ?? "App") pid=\(w.pid) windowId=\(wid) \((w.title ?? "").debugDescription)"
    + (w.document.map { " document=\($0.debugDescription)" } ?? "")
  var meta = ["[\(ref)] \(entry.role)", "slice=\(range.location)..\(end)"]
  if let charCount { meta.append("chars=\(charCount)") }
  if let sel = selectedRange {
    meta.append(
      sel.length == 0
        ? "caret=\(sel.location)" : "sel=\(sel.location)..\(sel.location + sel.length)"
    )
  }
  let section = meta.joined(separator: " ") + "\n" + text
  return (data, header + "\n" + section, section)
}

struct ObserveGeometry {
  enum CropRef {
    case retained(String)
    case live(LiveActionRef, manual: Bool)
  }
  let cropRef: CropRef?, cropRect: CGRect?, annotate: Bool
  var retainedCropRef: String? {
    if case .retained(let ref) = cropRef { return ref }
    return nil
  }

  init(_ p: Object) throws {
    cropRef = try p["cropRef"].map { raw in
      if let selector = raw as? Object {
        // A requested AX projection already enables manual AX before capture.
        let manual = try !p.flag("includeAx", true) && p.flag("enableManualAX")
        return .live(try LiveActionRef(cropRef: selector), manual: manual)
      }
      return .retained(try p.string("cropRef"))
    }
    cropRect = try p["cropRect"].map { raw in
      guard let rect = raw as? Object, rect.count == 4 else {
        throw RPCError(.invalidArgument, "cropRect requires x, y, width and height.")
      }
      let width = try rect.number("width")
      let height = try rect.number("height")
      guard width > 0, height > 0 else {
        throw RPCError(.invalidArgument, "cropRect width and height must be positive.")
      }
      return try CGRect(x: rect.number("x"), y: rect.number("y"), width: width, height: height)
    }
    annotate = try p.flag("annotate")
    guard cropRef == nil || cropRect == nil else {
      throw RPCError(.invalidArgument, "Pass only one of cropRef or cropRect.")
    }
    let scope = p["scope"] as? String
    if scope == "menubar" || scope.flatMap(SurfaceScope.init(rawValue:)) != nil,
      cropRef != nil || cropRect != nil || annotate
    {
      throw RPCError(
        .invalidArgument,
        "Menu bar and non-window surface scopes do not support image geometry.")
    }
    if scope == "display" || p["displayId"] != nil, cropRef != nil || annotate {
      throw RPCError(.invalidArgument, "cropRef and annotate: true require a window target.")
    }
    if let cropRef = retainedCropRef {
      guard !cropRef.isEmpty, let id = p["snapshotId"] as? String, !id.isEmpty else {
        throw RPCError(
          .invalidArgument, "cropRef and a previous window snapshotId must be nonempty.")
      }
    }
    if annotate, try !p.flag("includeAx", true) {
      throw RPCError(.invalidArgument, "annotate: true requires includeAx: true.")
    }
  }
}

struct TextRangeRequest {
  let rootRef: String, snapshotId: String, location: Int, length: Int

  init?(_ p: Object) throws {
    guard let raw = p["textRange"] else { return nil }
    let scope = try p["scope"] == nil ? "window" : p.string("scope")
    guard scope == "window", p["displayId"] == nil else {
      throw RPCError(.invalidArgument, "textRange requires window scope without displayId.")
    }
    guard let rootRef = p["rootRef"] as? String, !rootRef.isEmpty,
      let snapshotId = p["snapshotId"] as? String, !snapshotId.isEmpty
    else {
      throw RPCError(.invalidArgument, "textRange requires non-empty rootRef and snapshotId.")
    }
    guard let obj = raw as? Object, obj.count == 2 else {
      throw RPCError(.invalidArgument, "textRange requires location and length.")
    }
    let location = try obj.integer("location", as: Int.self)
    let length = try obj.integer("length", as: Int.self)
    guard location >= 0, length >= 0 else {
      throw RPCError(.invalidArgument, "textRange location and length must be non-negative.")
    }
    let (_, overflow) = location.addingReportingOverflow(length)
    guard !overflow else {
      throw RPCError(.invalidArgument, "textRange location + length overflows.")
    }
    self.rootRef = rootRef
    self.snapshotId = snapshotId
    self.location = location
    self.length = length
  }
}

@MainActor func diffBaseline(_ p: Object, _ store: SnapshotStore) throws -> (
  id: String, snapshot: WindowSnapshot
)? {
  guard p["diffFromSnapshotId"] != nil else { return nil }
  let id = try p.string("diffFromSnapshotId")
  let scope = try p["scope"] == nil ? "window" : p.string("scope")
  guard scope == "window" || scope == "menubar", p["displayId"] == nil,
    try p.flag("includeAx", true)
  else {
    throw RPCError(
      .invalidArgument, "diffFromSnapshotId requires a window or menu bar AX observation.")
  }
  return (id, try store.get(id).requireWindow())
}

let allowedObserveOptionKeys: Set<String> = [
  "compact", "interactiveOnly", "includeBounds", "query", "role", "matchMode",
  "rootRef", "snapshotId", "textRange", "diffFromSnapshotId", "maxDepth", "maxElements",
  "enableManualAX", "includeBrowserMetadata", "cropRef", "cropRect", "annotate",
]
