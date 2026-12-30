import AppKit
import ApplicationServices

private let nonAxObserveOptionKeys: Set<String> = [
  "includeBrowserMetadata", "cropRef", "cropRect", "annotate", "snapshotId",
]

let axObserveOptionKeys: Set<String> = allowedObserveOptionKeys.subtracting(
  nonAxObserveOptionKeys)

private let topLevelScreenshotKeys = [
  "screenshotFormat", "screenshotQuality", "maxImageDimension", "saveImagePath", "showsCursor",
]

struct ActObservePlan {
  let options: Object
  let observeAfter: Bool
  let capture: CaptureRequest
  let includeBrowserMetadata: Bool
  let enableManualAX: Bool
  let annotate: Bool
  var captureAfter: Bool { observeAfter || capture.requested || includeBrowserMetadata }
  var referencesRetainedSnapshot: Bool {
    options["diffFromSnapshotId"] != nil || usesWindowReferences(options)
  }

  init(_ p: Object) throws {
    let parsedOptions: Object
    if let raw = p["observeOptions"] {
      guard let obj = raw as? Object else {
        throw RPCError(.invalidArgument, "observeOptions must be an object.")
      }
      let disallowed = Set(obj.keys).subtracting(allowedObserveOptionKeys)
      guard disallowed.isEmpty else {
        let names = disallowed.sorted().joined(separator: ", ")
        throw RPCError(.invalidArgument, "Unsupported observeOptions field(s): \(names).")
      }
      parsedOptions = obj
    } else {
      parsedOptions = [:]
    }
    let annotateOpt = try parsedOptions.flag("annotate")
    let browserOpt = try parsedOptions.flag("includeBrowserMetadata")
    let manualAXOpt = try parsedOptions.flag("enableManualAX")
    let hasAx = axObserveOptionKeys.contains(where: { parsedOptions[$0] != nil }) || annotateOpt
    let explicitObserveAfter = p["observeAfter"] != nil ? try p.flag("observeAfter") : nil
    if hasAx && explicitObserveAfter == false {
      throw RPCError(
        .invalidArgument,
        "observeOptions AX options cannot be combined with observeAfter: false.")
    }
    options = parsedOptions
    annotate = annotateOpt
    includeBrowserMetadata = browserOpt
    enableManualAX = manualAXOpt
    observeAfter = explicitObserveAfter ?? hasAx
    capture = try CaptureRequest(p, afterAction: parsedOptions)
  }

  func targetsDisplay(_ target: Object) -> Bool {
    target["displayId"] != nil && target["windowId"] == nil && target["pid"] == nil
      && target["app"] == nil && target["snapshotId"] == nil
  }

  func buildObserveParams(
    topParams p: Object, target: Object, surface: SurfaceSnapshot?, priorWindow: WindowSnapshot?
  ) -> Object {
    var obs = options
    if obs["snapshotId"] == nil, usesWindowReferences(obs),
      let topSnapshotId = p["snapshotId"]
    {
      obs["snapshotId"] = topSnapshotId
    }
    if let surface {
      obs["scope"] = surface.scope.rawValue
      if let pid = p["pid"] { obs["pid"] = pid }
      if let app = p["app"] { obs["app"] = app }
    } else if targetsDisplay(target) {
      obs["scope"] = "display"
      obs["displayId"] = target["displayId"]
    } else {
      obs["scope"] = priorWindow?.menuBar != nil ? "menubar" : "window"
      if let wid = target["windowId"] {
        obs["windowId"] = wid
      } else {
        obs["windowTitle"] = target["windowTitle"]
        obs["windowTitleMatchMode"] = target["windowTitleMatchMode"]
      }
      if let pid = target["pid"] { obs["pid"] = pid }
      if let app = target["app"] { obs["app"] = app }
    }
    for key in topLevelScreenshotKeys {
      if let value = p[key] { obs[key] = value }
    }
    obs["includeAx"] = observeAfter && obs["displayId"] == nil
    obs["screenshot"] = capture.image
    obs["ocr"] = p["ocrAfter"] ?? false
    return obs
  }

  @MainActor func validatePreDispatch(
    topParams p: Object, target: Object, surface: SurfaceSnapshot?, priorWindow: WindowSnapshot?,
    pinned: NativeWindow? = nil, store: SnapshotStore
  ) throws {
    if let surface {
      if options["cropRef"] != nil || options["cropRect"] != nil || annotate
        || options["diffFromSnapshotId"] != nil || includeBrowserMetadata
        || options["textRange"] != nil || options["rootRef"] != nil
        || enableManualAX
      {
        throw RPCError(
          .invalidArgument,
          "Surface scope \"\(surface.scope.rawValue)\" does not support window-only observeOptions."
        )
      }
    }
    guard captureAfter || !options.isEmpty else { return }
    let obs = buildObserveParams(
      topParams: p, target: target, surface: surface, priorWindow: priorWindow)
    if obs["snapshotId"] != nil { _ = try obs.string("snapshotId") }
    let geometry = try ObserveGeometry(obs)
    if let surface {
      try validateSurfaceObserveArgs(surface.scope, obs)
      _ = try AXProjection(obs)
      return
    }
    let scope = obs["scope"] as? String ?? "window"
    if scope == "display" { _ = try obs.integer("displayId", as: CGDirectDisplayID.self) }
    if includeBrowserMetadata && scope != "window" {
      throw RPCError(
        .invalidArgument, "includeBrowserMetadata requires window scope without displayId.")
    }
    let textRange = try TextRangeRequest(obs)
    let baseline = try diffBaseline(obs, store)
    let projection = try AXProjection(obs)
    var rootEntry: StoredElement?
    if let textRange {
      let prior = try store.get(textRange.snapshotId).requireWindow()
      guard prior.menuBar == nil else {
        throw RPCError(.invalidArgument, "textRange cannot use a menu bar snapshot.")
      }
      let entry: StoredElement
      if let pinned {
        entry = try prior.resolve(textRange.rootRef, pinned, access: .read)
      } else {
        try prior.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
        entry = try prior.element(textRange.rootRef)
      }
      guard !entry.secure else {
        throw RPCError(.permissionDenied, "Cannot read text range from a secure field.")
      }
      // Do not check AXNumberOfCharacters before dispatch: the batch itself may populate or
      // lengthen the text field (e.g., set_value/type/paste/load) before post-action readTextSlice.
    }
    if obs["rootRef"] != nil {
      let rootRef = try obs.string("rootRef")
      guard !rootRef.isEmpty else {
        throw RPCError(.invalidArgument, "observeOptions.rootRef must be non-empty.")
      }
      let snapId = try obs.string("snapshotId")
      guard !snapId.isEmpty else {
        throw RPCError(.invalidArgument, "observeOptions.rootRef requires a non-empty snapshotId.")
      }
      let prior = try store.get(snapId).requireWindow()
      guard (scope == "menubar") == (prior.menuBar != nil) else {
        throw RPCError(.targetChanged, "Root scope changed.")
      }
      if let pinned {
        if baseline != nil {
          let menuRoot =
            scope == "menubar" ? axElement(appAX(pinned.pid), kAXMenuBarAttribute) : nil
          try prior.validateDiffTarget(pinned, menuRoot: menuRoot)
          let entry = try prior.element(rootRef)
          guard entry.hasLiveProcess(hostPid: pinned.pid) else {
            throw RPCError(.targetChanged, "Root element process changed. Observe again.")
          }
          try prior.validateMembership(entry.el, pinned)
          rootEntry = entry
        } else {
          rootEntry = try prior.resolve(rootRef, pinned, access: .read)
        }
      } else {
        try prior.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
        rootEntry = try prior.element(rootRef)
      }
    }
    if let cropRef = geometry.retainedCropRef {
      let prior = try store.get(obs.string("snapshotId")).requireWindow()
      guard prior.menuBar == nil else {
        throw RPCError(.invalidArgument, "cropRef cannot use a menu bar snapshot.")
      }
      if let pinned {
        try prior.validateCropRefPreDispatch(cropRef, pinned)
      } else {
        try prior.validatePreDispatchTarget(target: target, priorWindow: priorWindow, pinned: nil)
        _ = try prior.element(cropRef)
      }
    }
    if let baseline {
      try baseline.snapshot.validatePreDispatchDiff(
        projection, menuBarScope: scope == "menubar", expectedRoot: rootEntry?.el,
        target: target, priorWindow: priorWindow, pinned: pinned)
    }
  }

  @MainActor func preflightLiveWindow(
    topParams p: Object,
    actions: [(String, Object)],
    preflightTarget: Object,
    target: inout Object,
    pinned: inout NativeWindow?,
    surface: SurfaceSnapshot?,
    priorWindow: WindowSnapshot?,
    store: SnapshotStore,
    resolveWindow: (Object) throws -> NativeWindow = { try Discovery().resolveWindow($0) }
  ) throws {
    try validatePreDispatch(
      topParams: p, target: preflightTarget, surface: surface, priorWindow: priorWindow,
      pinned: pinned, store: store)
    let deferForLaunch =
      GlobalAction.launchesBeforeWindowAction(actions) && target["windowId"] == nil
      && priorWindow == nil
    guard pinned == nil, surface == nil, !deferForLaunch, referencesRetainedSnapshot,
      preflightTarget["windowId"] != nil || preflightTarget["pid"] != nil
        || preflightTarget["app"] != nil
    else { return }
    let seededByOpenURL = target["windowId"] == nil && preflightTarget["windowId"] != nil
    let live = try resolveWindow(preflightTarget)
    try validatePreDispatch(
      topParams: p, target: preflightTarget, surface: nil, priorWindow: nil, pinned: live,
      store: store)
    if !seededByOpenURL {
      pinned = live
      target["windowId"] = live.id
      target["pid"] = live.pid
    }
  }
}
