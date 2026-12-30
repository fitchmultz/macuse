import AppKit
import os

extension NativeObservationTest {
  static func printObserveOptionKeys() throws {
    let payload = try JSONSerialization.data(withJSONObject: [
      "allowed": allowedObserveOptionKeys.sorted(),
      "ax": axObserveOptionKeys.sorted(),
    ])
    print("OBSERVE_OPTION_KEYS=" + String(decoding: payload, as: UTF8.self))
  }

  static func checkReadActionSnapshots(_ window: WindowSnapshot) throws {
    let store = SnapshotStore()
    let source = store.retain(.window(window))
    let root = store.retain(.window(window))
    let baseline = store.retain(.window(window))
    let unrelated = store.retain(.window(window))
    let params: Object = [
      "snapshotId": source,
      "actions": [["type": "read_text", "ref": "e1"], ["type": "read_rows"]],
      "observeOptions": ["snapshotId": root, "rootRef": "e1", "diffFromSnapshotId": baseline],
    ]
    let plan = try ActObservePlan(params)
    let inputs = store.actionInputs(for: RPCRequest("act", params), observeOptions: plan.options)
    let write = RPCRequest("act", ["action": "press", "snapshotId": source])
    try require(store.actionInputs(for: write, observeOptions: [:]) === store)
    // Simulate the next page of observations arriving while the batch is suspended.
    for _ in 0..<64 { _ = store.retain(.window(window)) }
    try expectRPCError(.staleSnapshot, "evicted session input") { _ = try store.get(source) }
    try expectRPCError(.staleSnapshot, "unrelated input") { _ = try inputs.get(unrelated) }
    _ = try inputs.get(source).requireWindow().element("e1")
    _ = try inputs.get(root).requireWindow().element("e1")
    let diff = try diffBaseline(plan.options, inputs)
    try require(diff?.id == baseline)
  }

  static func checkPreDispatchActValidation() throws {
    let hostPid = getpid()
    let remote = try ManagedTestProcess.spawnSleeper()
    defer { remote.terminateAndWait() }
    let remotePid = remote.process.processIdentifier
    let hostBirth = try processBirthToken(pid: hostPid)
    let remoteBirth = try processBirthToken(pid: remotePid)
    let axA = AXUIElementCreateApplication(hostPid)
    let axB = AXUIElementCreateApplication(remotePid)
    let subEl = AXUIElementCreateSystemWide()
    try require(!CFEqual(axA, axB) && !CFEqual(axA, subEl) && !CFEqual(axB, subEl))

    var remoteBirths = [pid_t: String?]()
    let normalEl = StoredElement(
      el: subEl, role: kAXTextFieldRole, enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let secureEl = StoredElement(
      el: subEl, role: "AXSecureTextField", enabled: true, secure: true, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let otherEl = StoredElement(
      el: axB, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
      hostPid: remotePid, remoteBirths: &remoteBirths)
    let projection = try AXProjection([:])

    let windowA = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: nil,
      elements: ["e1": normalEl, "e2": secureEl], root: axA, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowAMenuBar = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: subEl,
      elements: ["e1": normalEl], root: subEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowASubtree = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 101, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: axA, menuBar: nil,
      elements: ["e1": normalEl], root: subEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowB = WindowSnapshot(
      pid: remotePid, birthToken: remoteBirth, windowId: 202, windowDocument: nil,
      windowFrame: CGRect(x: 50, y: 50, width: 400, height: 300), windowElement: axB, menuBar: nil,
      elements: ["e1": otherEl], root: axB, projection: projection, records: [], truncated: false,
      truncatedReasons: [])

    let store = SnapshotStore()
    let snapA = store.retain(.window(windowA))
    let snapAMenuBar = store.retain(.window(windowAMenuBar))
    let snapASubtree = store.retain(.window(windowASubtree))
    let snapB = store.retain(.window(windowB))
    let targetA: Object = ["windowId": 101, "pid": hostPid]
    let targetB: Object = ["windowId": 202, "pid": remotePid]
    try checkReadActionSnapshots(windowA)
    try checkRowActions(snapshot: windowA)
    try checkDragActions(snapshot: windowA, menu: windowAMenuBar, other: windowB)

    // 1. Retained ref validation pre-dispatch: rootRef, cropRef, textRange.
    try expectRPCError(.staleSnapshot, "missing rootRef") {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["rootRef": "e999"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["rootRef": "e1"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()
    try expectRPCError(.staleSnapshot, "missing cropRef") {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["cropRef": "e999"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try {
      let p: Object = ["snapshotId": snapA, "observeOptions": ["cropRef": "e1"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()
    try expectRPCError(.staleSnapshot, "missing textRange rootRef") {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e999", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try expectRPCError(.permissionDenied, "secure textRange rootRef") {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e2", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }
    try expectRPCError(.invalidArgument, "menubar textRange snapshot") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": [
          "rootRef": "e1", "snapshotId": snapAMenuBar, "textRange": ["location": 0, "length": 5],
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try {
      let p: Object = [
        "snapshotId": snapA,
        "observeOptions": ["rootRef": "e1", "textRange": ["location": 0, "length": 5]],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: windowA, store: store)
    }()

    // 2. Cross-window diffFromSnapshotId, rootRef, cropRef, and launch_app deferral.
    try expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via windowId") {
      let p: Object = ["windowId": 202, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["windowId": 202], surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via pid") {
      let p: Object = ["pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["pid": remotePid], surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window diffFromSnapshotId via priorWindow") {
      let p: Object = ["snapshotId": snapB, "observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: windowB, store: store)
    }
    try expectRPCError(.targetChanged, "cross-window cropRef") {
      let p: Object = [
        "windowId": 202, "observeOptions": ["cropRef": "e1", "snapshotId": snapA],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: nil, store: store)
    }
    let selfApp = NativeApp(pid: hostPid)
    let movedPin = NativeWindow(
      app: selfApp, birth: hostBirth, el: axA, id: 101, cg: nil, role: kAXWindowRole,
      title: "A", document: nil, frame: CGRect(x: 12, y: 24, width: 400, height: 300),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    try expectRPCError(.targetChanged, "moved window cropRef pre-dispatch") {
      let p: Object = ["windowId": 101, "observeOptions": ["cropRef": "e1", "snapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, pinned: movedPin,
        store: store)
    }
    try expectRPCError(.targetChanged, "cross-window rootRef") {
      let p: Object = [
        "windowId": 202, "observeOptions": ["rootRef": "e1", "snapshotId": snapA],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetB, surface: nil, priorWindow: nil, store: store)
    }
    // Same-process live element (appEl owned by hostPid) inside a snapshot pinned to a distinct
    // window element (subEl) passes hasLiveProcess and must fail specifically on membership.
    let appEl = AXUIElementCreateApplication(hostPid)
    let detachedSameProcess = StoredElement(
      el: appEl, role: kAXApplicationRole, enabled: nil, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let windowDetached = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 103, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: subEl, menuBar: nil,
      elements: ["e1": detachedSameProcess], root: subEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let windowDetachedSubtree = WindowSnapshot(
      pid: hostPid, birthToken: hostBirth, windowId: 103, windowDocument: nil,
      windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: subEl, menuBar: nil,
      elements: ["e1": detachedSameProcess], root: appEl, projection: projection, records: [],
      truncated: false, truncatedReasons: [])
    let snapDetached = store.retain(.window(windowDetached))
    let snapDetachedSubtree = store.retain(.window(windowDetachedSubtree))
    let targetDetached: Object = ["windowId": 103, "pid": hostPid]
    let detachedPin = NativeWindow(
      app: selfApp, birth: hostBirth, el: subEl, id: 103, cg: nil, role: kAXWindowRole,
      title: "Detached", document: nil, frame: CGRect(x: 0, y: 0, width: 400, height: 300),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    func expectMembershipRejected(
      _ label: String, requireExactMessage: Bool, _ block: () throws -> Void
    ) throws {
      do {
        try block()
        throw TestFailure("Expected target_changed membership rejection for \(label)")
      } catch let error as RPCError {
        try require(
          error.code == .targetChanged,
          "Expected target_changed for \(label), got \(error.code.rawValue)")
        if requireExactMessage {
          try require(
            error.message.contains("no longer belongs to the observed target"),
            "Expected membership rejection message for \(label), got: \(error.message)")
        }
      } catch {
        throw TestFailure("Expected RPCError for \(label), got \(error)")
      }
    }
    try expectMembershipRejected(
      "stale live diff rootRef membership pre-dispatch", requireExactMessage: true
    ) {
      let p: Object = [
        "windowId": 103,
        "observeOptions": [
          "diffFromSnapshotId": snapDetachedSubtree, "rootRef": "e1", "snapshotId": snapDetached,
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    // On trusted AX hosts, resolve reads live kAXApplicationRole on appEl and reaches validateMembership directly.
    let axTrusted =
      AXIsProcessTrusted() && (ax(appEl, kAXRoleAttribute) as? String == kAXApplicationRole)
    try expectMembershipRejected(
      "stale live rootRef membership pre-dispatch", requireExactMessage: axTrusted
    ) {
      let p: Object = [
        "windowId": 103, "observeOptions": ["rootRef": "e1", "snapshotId": snapDetached],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    try expectMembershipRejected(
      "stale live textRange rootRef membership pre-dispatch", requireExactMessage: axTrusted
    ) {
      let p: Object = [
        "windowId": 103,
        "observeOptions": [
          "rootRef": "e1", "snapshotId": snapDetached, "textRange": ["location": 0, "length": 5],
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    try expectMembershipRejected(
      "stale live cropRef membership pre-dispatch", requireExactMessage: axTrusted
    ) {
      let p: Object = [
        "windowId": 103, "observeOptions": ["cropRef": "e1", "snapshotId": snapDetached],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetDetached, surface: nil, priorWindow: nil, pinned: detachedPin,
        store: store)
    }
    if axTrusted {
      // Live preflight for cropRef allows a currently zero-bounds element (such as an off-viewport
      // web node before scroll_to_visible) while still rejecting missing bounds in cropBounds().
      let windowAppRoot = WindowSnapshot(
        pid: hostPid, birthToken: hostBirth, windowId: 104, windowDocument: nil,
        windowFrame: CGRect(x: 0, y: 0, width: 400, height: 300), windowElement: appEl,
        menuBar: nil, elements: ["e1": detachedSameProcess], root: appEl, projection: projection,
        records: [], truncated: false, truncatedReasons: [])
      let snapAppRoot = store.retain(.window(windowAppRoot))
      let appPin = NativeWindow(
        app: selfApp, birth: hostBirth, el: appEl, id: 104, cg: nil, role: kAXWindowRole,
        title: "AppRoot", document: nil, frame: CGRect(x: 0, y: 0, width: 400, height: 300),
        minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
      let p: Object = [
        "windowId": 104, "observeOptions": ["cropRef": "e1", "snapshotId": snapAppRoot],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: ["windowId": 104, "pid": hostPid], surface: nil, priorWindow: nil,
        pinned: appPin, store: store)
      try expectRPCError(.captureUnavailable, "zero-bounds cropBounds at capture time") {
        _ = try windowAppRoot.cropBounds("e1", appPin)
      }
    }
    try expectRPCError(.invalidArgument, "diffFromSnapshotId root mismatch") {
      let p: Object = ["windowId": 101, "observeOptions": ["diffFromSnapshotId": snapASubtree]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try {
      let p: Object = [
        "windowId": 101,
        "observeOptions": [
          "diffFromSnapshotId": snapASubtree, "rootRef": "e1", "snapshotId": snapA,
        ],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }()
    // Targetless launch_app keeps post-action target validation.
    try {
      let p: Object = ["observeOptions": ["diffFromSnapshotId": snapA]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: nil, priorWindow: nil, store: store)
    }()

    // 2b. observeOptions role and matchMode validation (window, diff projection, and surface).
    try {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["role": "AXButton", "query": "Save", "matchMode": "prefix"],
      ]
      let plan = try ActObservePlan(p)
      try require(plan.observeAfter)
      try plan.validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }()
    try expectRPCError(.invalidArgument, "observeOptions role with observeAfter false") {
      _ = try ActObservePlan(["observeAfter": false, "observeOptions": ["role": "AXButton"]])
    }
    try expectRPCError(.invalidArgument, "observeOptions matchMode with observeAfter false") {
      _ = try ActObservePlan(["observeAfter": false, "observeOptions": ["matchMode": "exact"]])
    }
    try expectRPCError(.invalidArgument, "observeOptions empty role") {
      let p: Object = ["windowId": 101, "observeOptions": ["role": ""]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "observeOptions invalid matchMode") {
      let p: Object = ["windowId": 101, "observeOptions": ["matchMode": "regex"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "observeOptions diffFromSnapshotId role mismatch") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["diffFromSnapshotId": snapA, "role": "AXButton"],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "observeOptions diffFromSnapshotId matchMode mismatch") {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["diffFromSnapshotId": snapA, "matchMode": "exact"],
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: targetA, surface: nil, priorWindow: nil, store: store)
    }
    let surface = SurfaceSnapshot(scope: .menus, elements: [:], owners: [])
    try {
      let p: Object = [
        "observeOptions": ["role": "AXMenuItem", "query": "Copy", "matchMode": "exact"]
      ]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }()
    try expectRPCError(.invalidArgument, "surface observeOptions empty role") {
      let p: Object = ["observeOptions": ["role": ""]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }
    try expectRPCError(.invalidArgument, "surface observeOptions invalid matchMode") {
      let p: Object = ["observeOptions": ["matchMode": "regex"]]
      try ActObservePlan(p).validatePreDispatch(
        topParams: p, target: [:], surface: surface, priorWindow: nil, store: store)
    }

    // 3. Conflicting top-level snapshotId vs explicit target windowId/pid.
    try expectRPCError(.targetChanged, "conflicting snapshotId + windowId") {
      try windowA.validateExplicitTarget(["windowId": 202])
    }
    try expectRPCError(.targetChanged, "conflicting snapshotId + pid") {
      try windowA.validateExplicitTarget(["pid": remotePid])
    }
    try expectRPCError(.targetChanged, "matching windowId + conflicting pid") {
      try windowA.validateExplicitTarget(["windowId": 101, "pid": remotePid])
    }
    try expectRPCError(.invalidArgument, "non-integer windowId with snapshotId") {
      try windowA.validateExplicitTarget(["windowId": "bad"])
    }
    try windowA.validateExplicitTarget(["windowId": 101, "pid": hostPid])
    try windowA.validateExplicitTarget([:])

    // 4. Action-level open_url.windowId folds into a separate preflight target without seeding
    //    dispatch target/pinning for earlier steps (e.g. scroll before open_url).
    let liveWindowB = NativeWindow(
      app: NativeApp(pid: remotePid), birth: remoteBirth, el: windowB.windowElement, id: 202,
      cg: nil,
      role: kAXWindowRole, title: "B", document: nil,
      frame: CGRect(x: 50, y: 50, width: 400, height: 300),
      minimized: false, focused: false, main: false, parentWindowId: nil, parentEl: nil)
    let twoWindowResolve: (Object) throws -> NativeWindow = { sel in
      if let wid = sel["windowId"] as? CGWindowID, wid == 202 { return liveWindowB }
      throw RPCError(.ambiguousTarget, "Multiple matching windows.")
    }
    var dispatchTarget: Object = ["pid": remotePid]
    var dispatchPinned: NativeWindow?
    let mixedActions: [(String, Object)] = [
      ("scroll", ["type": "scroll", "x": 10, "y": 10, "deltaY": -20]),
      ("open_url", ["type": "open_url", "url": "https://example.com", "windowId": 202]),
    ]
    let foldedTarget = try GlobalAction.preflightTarget(
      for: mixedActions, baseTarget: dispatchTarget, store: store
    ).target
    try require(foldedTarget["windowId"] as? CGWindowID == 202)
    let down: (String, Object) = ("mouse_down", ["x": 10, "y": 20])
    let pinnedURL = mixedActions[1]
    for ref in [["ocr": "Drop"], ["text": "Drop"]] {
      let up: (String, Object) = ("mouse_up", ["ref": ref])
      try expectRPCError(.invalidArgument, "a later open_url cannot target an earlier live ref") {
        _ = try GlobalAction.preflightTarget(
          for: [down, up, pinnedURL], baseTarget: [:], store: store)
      }
      let earlier = try GlobalAction.preflightTarget(
        for: [pinnedURL, up], baseTarget: [:], store: store
      ).target
      try require(earlier["windowId"] as? CGWindowID == 202)
      for target: Object in [
        ["windowId": 202], ["pid": remotePid], ["app": "Test"], ["snapshotId": snapB],
      ] {
        _ = try GlobalAction.preflightTarget(for: [up], baseTarget: target, store: store)
      }
    }
    _ = try GlobalAction.preflightTarget(
      for: [down, ("mouse_up", ["x": 10, "y": 20]), ("key", ["key": "escape"])],
      baseTarget: [:], store: store)
    let matchingBaselineParams: Object = [
      "pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapB],
    ]
    try ActObservePlan(matchingBaselineParams).preflightLiveWindow(
      topParams: matchingBaselineParams, actions: mixedActions, preflightTarget: foldedTarget,
      target: &dispatchTarget, pinned: &dispatchPinned, surface: nil, priorWindow: nil,
      store: store, resolveWindow: twoWindowResolve)
    try require(
      dispatchPinned == nil && dispatchTarget["windowId"] == nil,
      "open_url-seeded live preflight must not seed dispatch target or pin earlier steps")
    try expectRPCError(
      .ambiguousTarget, "earlier scroll still refuses ambiguous multi-window target"
    ) {
      _ = try twoWindowResolve(dispatchTarget)
    }
    // By contrast, an explicit batch windowId IS pinned by preflightLiveWindow.
    var explicitTarget: Object = ["windowId": CGWindowID(202), "pid": remotePid]
    var explicitPinned: NativeWindow?
    let explicitParams: Object = [
      "windowId": 202, "pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapB],
    ]
    try ActObservePlan(explicitParams).preflightLiveWindow(
      topParams: explicitParams, actions: [("scroll", ["type": "scroll"])],
      preflightTarget: explicitTarget,
      target: &explicitTarget, pinned: &explicitPinned, surface: nil, priorWindow: nil,
      store: store, resolveWindow: twoWindowResolve)
    try require(explicitPinned?.id == 202)

    try expectRPCError(
      .targetChanged, "action-level open_url.windowId vs wrong-window diff baseline"
    ) {
      let p: Object = ["observeOptions": ["diffFromSnapshotId": snapA]]
      var wrongTarget: Object = ["pid": remotePid]
      var wrongPinned: NativeWindow?
      try ActObservePlan(p).preflightLiveWindow(
        topParams: p, actions: mixedActions, preflightTarget: foldedTarget,
        target: &wrongTarget, pinned: &wrongPinned,
        surface: nil, priorWindow: nil, store: store,
        resolveWindow: twoWindowResolve)
    }
    // 5. A later launch_app must not bypass live preflight for an already-selected window,
    //    whereas a leading launch_app for an app-only batch still defers live resolution.
    try expectRPCError(.targetChanged, "scroll then launch_app rejects moved cropRef pre-dispatch")
    {
      let p: Object = [
        "windowId": 101,
        "observeOptions": ["cropRef": "e1", "snapshotId": snapA],
      ]
      var t: Object = ["windowId": CGWindowID(101), "pid": hostPid]
      var pin: NativeWindow?
      let acts: [(String, Object)] = [
        ("scroll", ["type": "scroll", "x": 10, "y": 10, "deltaY": -20]),
        ("launch_app", ["type": "launch_app", "app": "Calculator"]),
      ]
      try ActObservePlan(p).preflightLiveWindow(
        topParams: p, actions: acts, preflightTarget: t, target: &t, pinned: &pin,
        surface: nil, priorWindow: nil, store: store, resolveWindow: { _ in movedPin })
    }
    var launchResolveCalls = 0
    var appOnlyTarget: Object = ["app": "Calculator"]
    var appOnlyPinned: NativeWindow?
    let launchParams: Object = [
      "app": "Calculator", "observeOptions": ["diffFromSnapshotId": snapA],
    ]
    try ActObservePlan(launchParams).preflightLiveWindow(
      topParams: launchParams,
      actions: [("launch_app", ["type": "launch_app", "app": "Calculator"])],
      preflightTarget: appOnlyTarget, target: &appOnlyTarget, pinned: &appOnlyPinned,
      surface: nil, priorWindow: nil, store: store,
      resolveWindow: { _ in
        launchResolveCalls += 1
        return movedPin
      })
    try require(
      launchResolveCalls == 0 && appOnlyPinned == nil,
      "Leading launch_app on app-only batch must defer live window preflight")
    let titled: Object = [
      "app": "Fixture", "windowTitle": "Report", "windowTitleMatchMode": "prefix",
      "observeAfter": true,
    ]
    let plan = try ActObservePlan(titled)
    var launched = titled
    launched["pid"] = hostPid
    let unpinned = plan.buildObserveParams(
      topParams: titled, target: launched, surface: nil, priorWindow: nil)
    try require(
      unpinned["windowTitle"] as? String == "Report"
        && unpinned["windowTitleMatchMode"] as? String == "prefix",
      "A launch-only observation needs the original window selector")
    launched["windowId"] = 101
    let selected = plan.buildObserveParams(
      topParams: titled, target: launched, surface: nil, priorWindow: nil)
    try require(
      selected["windowId"] as? Int == 101 && selected["windowTitle"] == nil
        && selected["windowTitleMatchMode"] == nil,
      "Post-action observation must follow the selected window after its title changes")
    try expectRPCError(.invalidArgument, "conflicting open_url.windowId vs batch windowId") {
      _ = try GlobalAction.preflightTarget(
        for: [("open_url", ["type": "open_url", "url": "https://example.com", "windowId": 202])],
        baseTarget: ["windowId": 101], store: store)
    }
    print("Passed pre-dispatch act validation: refs, diff baseline identity, and snapshot target")
  }

  static func checkSurfaceSettleWatchArming() throws {
    let hostPid = getpid()
    let remote = try ManagedTestProcess.spawnSleeper()
    defer { remote.terminateAndWait() }
    let remotePid = remote.process.processIdentifier
    let hostBirth = try processBirthToken(pid: hostPid)
    let remoteBirth = try processBirthToken(pid: remotePid)
    let rootA = AXUIElementCreateSystemWide()
    let rootB = AXUIElementCreateApplication(remotePid)
    let itemEl = AXUIElementCreateApplication(hostPid)
    let ownerA = SurfaceOwner(
      pid: hostPid, birth: hostBirth, bundleId: "com.example.a", appName: "AppA", root: rootA)
    let ownerB = SurfaceOwner(
      pid: remotePid, birth: remoteBirth, bundleId: "com.example.b", appName: "AppB", root: rootB)
    var remoteBirths = [pid_t: String?]()
    let storedA = StoredElement(
      el: itemEl, role: kAXDockItemRole, enabled: true, secure: false, inWebArea: false,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let storedB = StoredElement(
      el: rootB, role: kAXMenuBarItemRole, enabled: true, secure: false, inWebArea: false,
      hostPid: remotePid, remoteBirths: &remoteBirths)

    // Deduplicates shared owner across multiple Dock items and includes owner.root + appAX(pid).
    let dock = SurfaceSnapshot(
      scope: .dock,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
      ],
      owners: [ownerA])
    let dockTargets = try dock.settleWatchTargets(filterParams: [:])
    try require(dockTargets.count == 1)
    try require(dockTargets[0].pid == hostPid && dockTargets[0].elements.count == 2)
    try require(CFEqual(dockTargets[0].elements[0], rootA))
    try require(CFEqual(dockTargets[0].elements[1], appAX(hostPid)))

    // Matches surface-action watch arming contract.
    let actionElements = ownerA.watchElements(element: itemEl)
    try require(actionElements.count == 3)
    try require(CFEqual(actionElements[0], rootA))
    try require(CFEqual(actionElements[1], itemEl))
    try require(CFEqual(actionElements[2], appAX(hostPid)))

    // Multi-owner extras snapshot arms all owners or respects pid filter.
    let extras = SurfaceSnapshot(
      scope: .extras,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerB, stored: storedB, subrole: nil),
      ],
      owners: [ownerA, ownerB])
    let allExtras = try extras.settleWatchTargets(filterParams: [:])
    try require(allExtras.count == 2)
    let filteredExtras = try extras.settleWatchTargets(filterParams: ["pid": hostPid])
    try require(filteredExtras.count == 1 && filteredExtras[0].pid == hostPid)
    // Stale-birth retained owner (simulating a recycled PID) must not arm settle watches.
    let staleOwner = SurfaceOwner(
      pid: hostPid, birth: "stale-birth-token", bundleId: "com.example.stale", appName: "Stale",
      root: rootA)
    let staleExtras = SurfaceSnapshot(scope: .extras, elements: [:], owners: [staleOwner])
    let staleTargets = try staleExtras.settleWatchTargets(filterParams: [:])
    try require(staleTargets.isEmpty, "Stale-birth surface owner must not arm settle watches")
    try expectRPCError(.invalidArgument, "invalid pid filter") {
      _ = try extras.settleWatchTargets(filterParams: ["pid": "bad"])
    }
    try expectRPCError(.invalidArgument, "empty app filter") {
      _ = try extras.settleWatchTargets(filterParams: ["app": ""])
    }

    // Retained owners on empty-elements surface snapshot still arm watches.
    let notifications = SurfaceSnapshot(scope: .notifications, elements: [:], owners: [ownerA])
    let ncTargets = try notifications.settleWatchTargets(filterParams: [:])
    try require(ncTargets.count == 1 && ncTargets[0].pid == hostPid)
    let watches = ncTargets.flatMap { entry in
      entry.elements.flatMap {
        AXWatch.on(axPid($0) ?? entry.pid, $0, [kAXLayoutChangedNotification])
      }
    }
    try require(watches.count == 2)
    print("Passed surface sleep settle watch arming")
  }

  static func checkCloseSheetConfirmation() throws {
    let buttons = [
      CloseSheetButton(id: 1, title: "Cancel"),
      CloseSheetButton(id: 2, title: "Close All"),
    ]
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole, buttons: buttons, complete: true, cancelId: 1) == 2)
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole, buttons: buttons, complete: false, cancelId: 1) == nil)
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXPopoverRole, buttons: buttons, complete: true, cancelId: 1) == nil)
    try require(
      selectCloseSheetConfirmation(
        sheetRole: kAXSheetRole,
        buttons: [
          CloseSheetButton(id: 1, title: "Close"), CloseSheetButton(id: 2, title: "Leave"),
        ],
        complete: true, cancelId: nil) == nil)
  }

  static func checkBrowserPageEvents() throws {
    try require(RPCRequest("browser_page", ["mutating": false]).isRead)
    for invalidOrMutating: Object in [
      [:], ["mutating": true], ["mutating": 0], ["mutating": "false"],
    ] {
      try require(!RPCRequest("browser_page", invalidOrMutating).isRead)
    }
    // Inspect the actual Apple Event descriptors without sending them.
    let target = NSAppleEventDescriptor(processIdentifier: getpid())
    let tab = NSAppleEventDescriptor(int32: 17)
    let script = "JSON.stringify({title:'🧭'})"
    let direct = NSHFSTypeCodeFromFileType("'----'")
    let chromium = BrowserFamily.chromium.pageEvent(target: target, tab: tab, script: script)
    try require(chromium.eventClass == NSHFSTypeCodeFromFileType("'CrSu'"))
    try require(chromium.eventID == NSHFSTypeCodeFromFileType("'ExJa'"))
    try require(chromium.paramDescriptor(forKeyword: direct)?.int32Value == 17)
    try require(
      chromium.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'JvSc'"))?.stringValue
        == script)
    let safari = BrowserFamily.safari.pageEvent(target: target, tab: tab, script: script)
    try require(safari.eventClass == NSHFSTypeCodeFromFileType("'sfri'"))
    try require(safari.eventID == NSHFSTypeCodeFromFileType("'dojs'"))
    try require(safari.paramDescriptor(forKeyword: direct)?.stringValue == script)
    try require(
      safari.paramDescriptor(forKeyword: NSHFSTypeCodeFromFileType("'dcnm'"))?.int32Value == 17)
    try require(
      BrowserFamily.safari.pagePermissionHint(8)?.contains("Show features for web developers")
        == true)
    try require(BrowserFamily.chromium.pagePermissionHint(8) == nil)
    try require(BrowserFamily.chromium.pagePermissionHint(12)?.contains("macuse_list") == true)
    try require(BrowserFamily.chromium.pagePermissionHint(13) != nil)
    for status in [-1728, -1719, -600] {
      try require(browserTargetError(status)?.code == .targetNotFound)
    }
    try require(
      browserTargetError(-1712) == nil, "A timeout is not proof that the target disappeared")
    try expectRPCError(.unknownOutcome, "missing page mutation reply") {
      _ = try browserPageReply(.null(), mutating: true)
    }
    try expectRPCError(.actionFailed, "missing page read reply") {
      _ = try browserPageReply(.null(), mutating: false)
    }
  }

  static func checkBrowserMetadata() async throws {
    try checkBrowserPageEvents()
    for (pid, expected): (pid_t, ErrorCode) in [
      (getpid(), .targetChanged), (Int32.max, .targetNotFound),
    ] {
      let (result, sent) = await browserWork { op in
        try op.checkTarget(pid: pid, birth: "stale", mutating: true)
      }
      try require(!sent)
      try expectRPCError(expected, "Browser identity changed before sending the event") {
        try result.get()
      }
    }
    let tinySnapshot = try axWalkLimits(["maxDepth": 1, "maxElements": 1])
    var scan = BrowserScan(maxDepth: tinySnapshot.maxDepth)
    for pid in 1...4000 {
      try require(scan.admit(AXUIElementCreateApplication(pid_t(pid)), depth: 24))
    }
    try require(scan.admit(AXUIElementCreateApplication(2), depth: 24))
    try require(!scan.truncated && scan.walked.isEmpty)
    scan.webAreaUrls = ["https://example.com/"]
    try require(scan.result(document: nil)["urlSource"] as? String == "AXURL")
    try require(!scan.admit(AXUIElementCreateApplication(4001), depth: 1))
    try require(scan.truncated && scan.result(document: nil)["url"] is NSNull)
    try require(
      scan.result(document: "https://example.com/")["urlSource"] as? String == "AXDocument")
    var expiredTabs = BrowserScan(maxDepth: 1, maxElements: 1, deadline: .now)
    expiredTabs.roleTabs = [AXUIElementCreateApplication(getpid())]
    let partial = expiredTabs.result(document: nil)
    try require(
      partial["truncated"] as? Bool == true && (partial["tabs"] as? [Object])?.isEmpty == true)

    let frame = CGRect(x: -1210, y: 88, width: 1024, height: 768)
    let target = BrowserWindowSignature(
      index: 2, bounds: frame, url: "https://example.com/", title: "Example")
    let firstOnScreen = BrowserWindowSignature(
      index: 1, bounds: frame, url: target.url, title: target.title)
    let moved = BrowserWindowSignature(
      index: 2, bounds: frame.offsetBy(dx: 8, dy: 0), url: target.url, title: target.title)
    let otherTab = BrowserWindowSignature(
      index: 2, bounds: frame, url: "https://other.example/", title: target.title)
    let renamed = BrowserWindowSignature(index: 2, bounds: frame, url: target.url, title: "Other")
    let rounded = BrowserWindowSignature(
      index: 2, bounds: frame.offsetBy(dx: 1, dy: -1), url: target.url, title: target.title)
    let match = try correlatedBrowserWindow(target, [otherTab, rounded])
    try require(match == 1)
    let differentIndex = try correlatedBrowserWindow(
      target, [firstOnScreen, moved, otherTab, renamed])
    try require(differentIndex == 0)
    do {
      _ = try correlatedBrowserWindow(target, [moved, otherTab, renamed])
      throw TestFailure("Changed bounds, URL or title must refuse correlation.")
    } catch let error as RPCError {
      try require(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(target, [target, rounded])
      throw TestFailure("An ambiguous browser window must refuse correlation.")
    } catch let error as RPCError {
      try require(error.code == .ambiguousTarget)
    }
    do {
      // The hidden scripting window can claim index 1 while the intended window is first only on-screen.
      _ = try correlatedBrowserWindow(firstOnScreen, [firstOnScreen, target])
      throw TestFailure(
        "Different scripting indices cannot disambiguate otherwise identical windows across Spaces."
      )
    } catch let error as RPCError {
      try require(error.code == .ambiguousTarget)
    }

    // Chromium AXTitle includes a browser/profile suffix while AppleScript pName and kCGWindowName use native NSWindow.title.
    let chromiumWithNative = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Google Chrome - Personal", nativeTitle: "Example")
    let chromiumWithoutNative = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Google Chrome - Personal", nativeTitle: nil)
    let nativeCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example")
    let axOnlyCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example - Google Chrome - Personal")
    let emptyCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "")
    let nativeMatch = try correlatedBrowserWindow(chromiumWithNative, [otherTab, nativeCandidate])
    try require(nativeMatch == 1)
    let fallbackMatch = try correlatedBrowserWindow(
      chromiumWithoutNative, [otherTab, nativeCandidate])
    try require(fallbackMatch == 1)
    // Audio-decorated NSWindow.title ("Example 🔊") with AXTitle ("Example - Audio playing - Google Chrome")
    // correlates via activeTabTitle when kCGWindowName is unavailable, and RTL/localized suffix works too.
    let chromiumAudioAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Example - Audio playing - Google Chrome", nativeTitle: nil)
    let audioCandidate = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url, title: "Example \u{1F50A}",
      activeTabTitle: "Example")
    let audioMatch = try correlatedBrowserWindow(chromiumAudioAX, [otherTab, audioCandidate])
    try require(audioMatch == 1)
    let chromiumRtlAX = BrowserWindowSignature(
      index: 2, bounds: frame, url: target.url,
      title: "Google Chrome - Example", nativeTitle: nil)
    let rtlMatch = try correlatedBrowserWindow(chromiumRtlAX, [otherTab, nativeCandidate])
    try require(rtlMatch == 1)
    // Browser scripting defaults to 4s without a deadline. With one, use the remaining
    // request-wide budget across multi-step batches. Consent prompts cap at 30s.
    let t0 = DispatchTime(uptimeNanoseconds: 10_000_000_000)
    try require(browserWorkBudgetMs(prompt: false, requestDeadline: nil, now: t0) == 4_000)
    try require(browserWorkBudgetMs(prompt: true, requestDeadline: nil, now: t0) == 30_000)
    let d2000 = requestWorkDeadline(2_000, now: t0)
    try require(browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0) == 1_500)
    // After 1,200 ms elapsed in an earlier step, only 300 ms remains on the request deadline.
    try require(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_200))
        == 300)
    // Once the request deadline is reached, refuse before dispatching browser work.
    try require(
      browserWorkBudgetMs(prompt: false, requestDeadline: d2000, now: t0 + .milliseconds(1_500))
        == nil)
    try require(
      browserWorkBudgetMs(
        prompt: false, requestDeadline: requestWorkDeadline(400, now: t0), now: t0)
        == 300)
    try require(
      browserWorkBudgetMs(
        prompt: false, requestDeadline: requestWorkDeadline(10_000, now: t0), now: t0) == 9_500)
    // AESendMessage takes 60 ticks per second; zero would disable its timeout.
    try require(browserTimeoutTicks(until: t0 - .milliseconds(1), now: t0) == 1)
    try require(browserTimeoutTicks(until: t0 + .milliseconds(1), now: t0) == 1)
    try require(browserTimeoutTicks(until: t0 + .milliseconds(999), now: t0) == 59)
    try require(browserTimeoutTicks(until: t0 + .milliseconds(1_250), now: t0) == 75)
    let distant = try requireValue(requestWorkDeadline((1 << 53) - 1, now: t0))
    try require(browserTimeoutTicks(until: distant, now: t0) == 1_106_804_643_822)
    let (expiredResult, expiredSent) = await browserWork(
      requestDeadline: DispatchTime.now() - .milliseconds(10)
    ) { _ in
      throw TestFailure("Expired request deadline must refuse before running browser work.")
    }
    try require(!expiredSent)
    if case .failure(let err as RPCError) = expiredResult {
      try require(err.code == .actionFailed)
    } else {
      throw TestFailure("Expected pre-dispatch actionFailed error for expired request deadline.")
    }
    try await checkBrowserCancellation()
    do {
      _ = try correlatedBrowserWindow(chromiumWithNative, [axOnlyCandidate])
      throw TestFailure(
        "When kCGWindowName is present, correlation must require exact native title equality.")
    } catch let error as RPCError {
      try require(error.code == .targetChanged)
    }
    do {
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [emptyCandidate, renamed])
      throw TestFailure(
        "Empty or mismatched native titles must not match a suffixed Chromium AXTitle.")
    } catch let error as RPCError {
      try require(error.code == .targetChanged)
    }
    do {
      let otherSpaceNative = BrowserWindowSignature(
        index: 1, bounds: frame, url: target.url, title: "Example")
      _ = try correlatedBrowserWindow(chromiumWithoutNative, [otherSpaceNative, nativeCandidate])
      throw TestFailure(
        "Suffixed Chromium AXTitle correlation must still reject ambiguous windows across Spaces.")
    } catch let error as RPCError {
      try require(error.code == .ambiguousTarget)
    }
    print("Passed offline browser scan and window correlation")
  }

  static func checkBrowserCancellation() async throws {
    // Hold the worker without touching a browser or invoking a permission prompt.
    for mutating in [false, true] {
      let release = DispatchSemaphore(value: 0)
      let (started, signal) = AsyncStream<BrowserOperation>.makeStream()
      let task = Task {
        await browserWork(prompt: !mutating) { operation in
          try operation.check(mutating: mutating)
          signal.yield(operation)
          signal.finish()
          guard release.wait(timeout: .now() + 3) == .success else {
            throw TestFailure("Browser cancellation did not release the caller")
          }
          try operation.check()
        }
      }
      defer {
        task.cancel()
        release.signal()
      }
      for await operation in started {
        if mutating {
          task.cancel()
          release.signal()
        } else {
          var position = CGPoint.zero
          var reads = [String]()
          do {
            _ = try axFrame(
              check: { try operation.check() },
              read: { key in
                reads.append(key)
                task.cancel()
                return AXValueCreate(.cgPoint, &position)
              })
            throw TestFailure("Cancelled browser scan continued")
          } catch is CancellationError {}
          try require(reads == [kAXPositionAttribute])
        }
        let (result, sent) = await task.value
        try require(sent == mutating)
        if mutating {
          try result.get()
        } else {
          release.signal()
          guard case .failure(is CancellationError) = result else {
            throw TestFailure("Expected the pending browser read to cancel")
          }
        }
      }
    }
  }

  static func checkRemoteViewDiagnostics() throws {
    try require(
      remoteViewDescription(role: kAXWindowRole, pid: 42)
        == "Window containing a remote/out-of-process view (pid 42)")
    for role in [kAXSheetRole, kAXPopoverRole] {
      try require(
        remoteViewDescription(role: role, pid: 42)
          == "Out-of-process XPC sheet (remote pid 42)")
    }
    print("Passed remote sheet and window diagnostics")
  }

  static func checkElementProcessPins() throws {
    let hostPid = getpid()
    let remoteProcess = try ManagedTestProcess.spawnSleeper()
    defer { remoteProcess.terminateAndWait() }
    let remotePid = remoteProcess.process.processIdentifier
    var remoteBirths = [pid_t: String?]()
    func store(_ pid: pid_t) -> StoredElement {
      StoredElement(
        el: AXUIElementCreateApplication(pid), role: kAXApplicationRole, enabled: nil,
        secure: false, inWebArea: false, hostPid: hostPid, remoteBirths: &remoteBirths)
    }
    let host = store(hostPid)
    try require(host.pid == hostPid && host.birthToken == nil && remoteBirths.isEmpty)
    let remote = store(remotePid)
    let birth = try processBirthToken(pid: remotePid)
    try require(remote.pid == remotePid && remote.birthToken == birth)
    try require(remoteBirths.keys.count == 1 && (remoteBirths[remotePid] ?? nil) == birth)
    print("Passed offline AX process pins: actual element PID and remote-only birth token")
  }

}
