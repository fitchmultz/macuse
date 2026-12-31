import AppKit
import os

extension NativeObservationTest {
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
    for _ in 0..<64 { _ = store.retain(.window(window)) }
    try expectRPCError(.staleSnapshot, "evicted session input") { _ = try store.get(source) }
    try expectRPCError(.staleSnapshot, "unrelated input") { _ = try inputs.get(unrelated) }
    _ = try inputs.get(source).requireWindow().element("e1")
    _ = try inputs.get(root).requireWindow().element("e1")
    try require(try diffBaseline(plan.options, inputs)?.id == baseline)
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
    let normalEl = makeStoredElement(
      el: subEl, role: kAXTextFieldRole, hostPid: hostPid, remoteBirths: &remoteBirths)
    let secureEl = makeStoredElement(
      el: subEl, role: "AXSecureTextField", secure: true, hostPid: hostPid,
      remoteBirths: &remoteBirths)
    let otherEl = makeStoredElement(
      el: axB, role: kAXButtonRole, hostPid: remotePid, remoteBirths: &remoteBirths)
    let projection = try AXProjection([:])
    let defaultFrame = CGRect(x: 0, y: 0, width: 400, height: 300)

    func makeSnap(
      pid: pid_t = hostPid, birth: String = hostBirth, id: CGWindowID = 101,
      frame: CGRect = defaultFrame, windowEl: AXUIElement = axA, menuBar: AXUIElement? = nil,
      elements: [String: StoredElement] = ["e1": normalEl], root: AXUIElement? = nil
    ) -> WindowSnapshot {
      WindowSnapshot(
        pid: pid, birthToken: birth, windowId: id, windowDocument: nil, windowFrame: frame,
        windowElement: windowEl, menuBar: menuBar, elements: elements, root: root ?? windowEl,
        projection: projection, records: [], truncated: false, truncatedReasons: [])
    }

    let windowA = makeSnap(elements: ["e1": normalEl, "e2": secureEl])
    let windowAMenuBar = makeSnap(menuBar: subEl, root: subEl)
    let windowASubtree = makeSnap(root: subEl)
    let windowB = makeSnap(
      pid: remotePid, birth: remoteBirth, id: 202,
      frame: CGRect(x: 50, y: 50, width: 400, height: 300), windowEl: axB,
      elements: ["e1": otherEl])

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

    func validate(
      _ params: Object, target: Object = targetA, surface: SurfaceSnapshot? = nil,
      prior: WindowSnapshot? = nil, pinned: NativeWindow? = nil
    ) throws {
      try ActObservePlan(params).validatePreDispatch(
        topParams: params, target: target, surface: surface, priorWindow: prior, pinned: pinned,
        store: store)
    }

    // 1. Retained ref pre-dispatch validation (rootRef, cropRef, textRange).
    let range: Object = ["location": 0, "length": 5]
    for opts: Object in [
      ["rootRef": "e1"], ["cropRef": "e1"], ["rootRef": "e1", "textRange": range],
    ] {
      try validate(["snapshotId": snapA, "observeOptions": opts], prior: windowA)
    }
    let badRetained: [(String, Object, WindowSnapshot?, ErrorCode)] = [
      (
        "missing rootRef", ["snapshotId": snapA, "observeOptions": ["rootRef": "e999"]], windowA,
        .staleSnapshot
      ),
      (
        "missing cropRef", ["snapshotId": snapA, "observeOptions": ["cropRef": "e999"]], windowA,
        .staleSnapshot
      ),
      (
        "missing textRange rootRef",
        ["snapshotId": snapA, "observeOptions": ["rootRef": "e999", "textRange": range]], windowA,
        .staleSnapshot
      ),
      (
        "secure textRange rootRef",
        ["snapshotId": snapA, "observeOptions": ["rootRef": "e2", "textRange": range]], windowA,
        .permissionDenied
      ),
      (
        "menubar textRange snapshot",
        [
          "windowId": 101,
          "observeOptions": ["rootRef": "e1", "snapshotId": snapAMenuBar, "textRange": range],
        ], nil, .invalidArgument
      ),
    ]
    for (label, params, prior, expected) in badRetained {
      try expectRPCError(expected, label) { try validate(params, prior: prior) }
    }

    // 2. Cross-window diffFromSnapshotId, rootRef, cropRef, moved pin, and launch_app deferral.
    let movedPin = makeWindow(
      pid: hostPid, birth: hostBirth, el: axA, id: 101, title: "A",
      frame: CGRect(x: 12, y: 24, width: 400, height: 300))
    let crossWindowCases: [(String, Object, Object, WindowSnapshot?, NativeWindow?, ErrorCode)] = [
      (
        "cross-window diff via windowId",
        ["windowId": 202, "observeOptions": ["diffFromSnapshotId": snapA]], ["windowId": 202], nil,
        nil, .targetChanged
      ),
      (
        "cross-window diff via pid",
        ["pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapA]], ["pid": remotePid],
        nil, nil, .targetChanged
      ),
      (
        "cross-window diff via priorWindow",
        ["snapshotId": snapB, "observeOptions": ["diffFromSnapshotId": snapA]], targetB, windowB,
        nil, .targetChanged
      ),
      (
        "cross-window cropRef",
        ["windowId": 202, "observeOptions": ["cropRef": "e1", "snapshotId": snapA]], targetB, nil,
        nil, .targetChanged
      ),
      (
        "moved window cropRef",
        ["windowId": 101, "observeOptions": ["cropRef": "e1", "snapshotId": snapA]], targetA, nil,
        movedPin, .targetChanged
      ),
      (
        "cross-window rootRef",
        ["windowId": 202, "observeOptions": ["rootRef": "e1", "snapshotId": snapA]], targetB, nil,
        nil, .targetChanged
      ),
      (
        "diff root mismatch",
        ["windowId": 101, "observeOptions": ["diffFromSnapshotId": snapASubtree]], targetA, nil,
        nil, .invalidArgument
      ),
    ]
    for (label, params, target, prior, pinned, expected) in crossWindowCases {
      try expectRPCError(expected, label) {
        try validate(params, target: target, prior: prior, pinned: pinned)
      }
    }
    try validate([
      "windowId": 101,
      "observeOptions": ["diffFromSnapshotId": snapASubtree, "rootRef": "e1", "snapshotId": snapA],
    ])
    try validate(["observeOptions": ["diffFromSnapshotId": snapA]], target: [:])

    // Same-process element (appEl) pinned to a distinct window (subEl) must fail membership.
    let appEl = AXUIElementCreateApplication(hostPid)
    let detachedEl = makeStoredElement(
      el: appEl, role: kAXApplicationRole, enabled: nil, hostPid: hostPid,
      remoteBirths: &remoteBirths)
    let snapDetached = store.retain(
      .window(makeSnap(id: 103, windowEl: subEl, elements: ["e1": detachedEl], root: subEl)))
    let snapDetachedSub = store.retain(
      .window(makeSnap(id: 103, windowEl: subEl, elements: ["e1": detachedEl], root: appEl)))
    let targetDetached: Object = ["windowId": 103, "pid": hostPid]
    let detachedPin = makeWindow(
      pid: hostPid, birth: hostBirth, el: subEl, id: 103, title: "Detached", frame: defaultFrame)
    let axTrusted =
      AXIsProcessTrusted() && (ax(appEl, kAXRoleAttribute) as? String == kAXApplicationRole)
    let membershipCases: [(String, Object, Bool)] = [
      (
        "diff rootRef",
        ["diffFromSnapshotId": snapDetachedSub, "rootRef": "e1", "snapshotId": snapDetached], true
      ),
      ("rootRef", ["rootRef": "e1", "snapshotId": snapDetached], axTrusted),
      ("textRange", ["rootRef": "e1", "snapshotId": snapDetached, "textRange": range], axTrusted),
      ("cropRef", ["cropRef": "e1", "snapshotId": snapDetached], axTrusted),
    ]
    for (label, opts, requireExactMessage) in membershipCases {
      do {
        try validate(
          ["windowId": 103, "observeOptions": opts], target: targetDetached, pinned: detachedPin)
        throw TestFailure("Expected target_changed membership rejection for \(label)")
      } catch let error as RPCError {
        try require(error.code == .targetChanged, "\(label): got \(error.code.rawValue)")
        if requireExactMessage {
          try require(error.message.contains("no longer belongs to the observed target"))
        }
      }
    }
    if axTrusted {
      // Zero-bounds live cropRef passes preflight but fails capture-time cropBounds().
      let windowAppRoot = makeSnap(id: 104, windowEl: appEl, elements: ["e1": detachedEl])
      let snapAppRoot = store.retain(.window(windowAppRoot))
      let appPin = makeWindow(
        pid: hostPid, birth: hostBirth, el: appEl, id: 104, title: "AppRoot", frame: defaultFrame)
      try validate(
        ["windowId": 104, "observeOptions": ["cropRef": "e1", "snapshotId": snapAppRoot]],
        target: ["windowId": 104, "pid": hostPid], pinned: appPin)
      try expectRPCError(.captureUnavailable, "zero-bounds cropBounds at capture time") {
        _ = try windowAppRoot.cropBounds("e1", appPin)
      }
    }

    // 2b. observeOptions role/matchMode validation (window, diff projection, surface, display).
    let validFilter: Object = [
      "windowId": 101,
      "observeOptions": ["role": "AXButton", "query": "Save", "matchMode": "prefix"],
    ]
    try require(try ActObservePlan(validFilter).observeAfter)
    try validate(validFilter)
    for badOpts: Object in [["role": "AXButton"], ["matchMode": "exact"]] {
      try expectInvalidArg(
        { _ = try ActObservePlan(["observeAfter": false, "observeOptions": badOpts]) },
        "observeOptions with observeAfter false")
    }
    let surface = SurfaceSnapshot(scope: .menus, elements: [:], owners: [])
    try validate(
      ["observeOptions": ["role": "AXMenuItem", "query": "Copy", "matchMode": "exact"]],
      target: [:], surface: surface)
    for badOpts: Object in [
      ["role": ""], ["matchMode": "regex"],
      ["diffFromSnapshotId": snapA, "role": "AXButton"],
      ["diffFromSnapshotId": snapA, "matchMode": "exact"],
    ] {
      try expectInvalidArg(
        { try validate(["windowId": 101, "observeOptions": badOpts]) },
        "invalid window observeOptions \(badOpts)")
    }
    for badOpts: Object in [["role": ""], ["matchMode": "regex"]] {
      try expectInvalidArg(
        { try validate(["observeOptions": badOpts], target: [:], surface: surface) },
        "invalid surface observeOptions \(badOpts)")
    }
    // Display-scoped screenshotAfter / ocrAfter / cropRect planning.
    for option in ["screenshotAfter", "ocrAfter"] {
      let p: Object = ["displayId": 42, option: true]
      let plan = try ActObservePlan(p)
      let obs = plan.buildObserveParams(topParams: p, target: p, surface: nil, priorWindow: nil)
      try require(
        obs["scope"] as? String == "display" && obs["displayId"] as? Int == 42
          && obs["includeAx"] as? Bool == false)
      let pinned = plan.buildObserveParams(
        topParams: p, target: ["displayId": 42, "windowId": 1], surface: nil, priorWindow: nil)
      try require(pinned["scope"] as? String == "window" && pinned["displayId"] == nil)
    }
    let crop = ["cropRect": ["x": 10, "y": 20, "width": 300, "height": 100]]
    for screenshot in [false, true] {
      let p: Object = [
        "displayId": 42, "ocrAfter": "text", "observeOptions": crop, "screenshotAfter": screenshot,
      ]
      let plan = try ActObservePlan(p)
      let obs = plan.buildObserveParams(topParams: p, target: p, surface: nil, priorWindow: nil)
      try require(
        plan.captureAfter && obs["scope"] as? String == "display" && obs["ocr"] as? String == "text"
          && obs["screenshot"] as? Bool == screenshot && obs["includeAx"] as? Bool == false
          && obs["cropRect"] != nil)
    }

    // 3. Explicit target vs top-level snapshotId conflicts.
    for (target, expected): (Object, ErrorCode) in [
      (["windowId": 202], .targetChanged),
      (["pid": remotePid], .targetChanged),
      (["windowId": 101, "pid": remotePid], .targetChanged),
      (["windowId": "bad"], .invalidArgument),
    ] {
      try expectRPCError(expected, "explicit target \(target)") {
        try windowA.validateExplicitTarget(target)
      }
    }
    try windowA.validateExplicitTarget(["windowId": 101, "pid": hostPid])
    try windowA.validateExplicitTarget([:])

    // 4. Action-level open_url.windowId folds into preflight without pinning earlier steps.
    let liveWindowB = makeWindow(
      pid: remotePid, birth: remoteBirth, el: windowB.windowElement, id: 202, title: "B",
      frame: CGRect(x: 50, y: 50, width: 400, height: 300))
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
      try expectInvalidArg(
        {
          _ = try GlobalAction.preflightTarget(
            for: [down, up, pinnedURL], baseTarget: [:], store: store)
        },
        "later open_url cannot target earlier live ref")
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
    try require(dispatchPinned == nil && dispatchTarget["windowId"] == nil)
    try expectRPCError(.ambiguousTarget, "earlier scroll still sees ambiguous target") {
      _ = try twoWindowResolve(dispatchTarget)
    }

    var explicitTarget: Object = ["windowId": CGWindowID(202), "pid": remotePid]
    var explicitPinned: NativeWindow?
    let explicitParams: Object = [
      "windowId": 202, "pid": remotePid, "observeOptions": ["diffFromSnapshotId": snapB],
    ]
    try ActObservePlan(explicitParams).preflightLiveWindow(
      topParams: explicitParams, actions: [("scroll", ["type": "scroll"])],
      preflightTarget: explicitTarget, target: &explicitTarget, pinned: &explicitPinned,
      surface: nil, priorWindow: nil, store: store, resolveWindow: twoWindowResolve)
    try require(explicitPinned?.id == 202)
    try expectRPCError(.targetChanged, "open_url.windowId vs wrong-window diff baseline") {
      let p: Object = ["observeOptions": ["diffFromSnapshotId": snapA]]
      var wrongTarget: Object = ["pid": remotePid]
      var wrongPinned: NativeWindow?
      try ActObservePlan(p).preflightLiveWindow(
        topParams: p, actions: mixedActions, preflightTarget: foldedTarget, target: &wrongTarget,
        pinned: &wrongPinned, surface: nil, priorWindow: nil, store: store,
        resolveWindow: twoWindowResolve)
    }
    try expectInvalidArg(
      {
        _ = try GlobalAction.preflightTarget(
          for: [("open_url", ["type": "open_url", "url": "https://example.com", "windowId": 202])],
          baseTarget: ["windowId": 101], store: store)
      }, "conflicting open_url.windowId vs batch windowId")

    // 5. Later launch_app keeps preflight; leading launch_app defers; post-action drops title.
    try expectRPCError(.targetChanged, "scroll then launch_app rejects moved cropRef") {
      let p: Object = ["windowId": 101, "observeOptions": ["cropRef": "e1", "snapshotId": snapA]]
      var t: Object = ["windowId": CGWindowID(101), "pid": hostPid]
      var pin: NativeWindow?
      let acts: [(String, Object)] = [
        ("scroll", ["type": "scroll", "x": 10, "y": 10, "deltaY": -20]),
        ("launch_app", ["type": "launch_app", "app": "Calculator"]),
      ]
      try ActObservePlan(p).preflightLiveWindow(
        topParams: p, actions: acts, preflightTarget: t, target: &t, pinned: &pin, surface: nil,
        priorWindow: nil, store: store, resolveWindow: { _ in movedPin })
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
      preflightTarget: appOnlyTarget, target: &appOnlyTarget, pinned: &appOnlyPinned, surface: nil,
      priorWindow: nil, store: store,
      resolveWindow: { _ in
        launchResolveCalls += 1
        return movedPin
      })
    try require(launchResolveCalls == 0 && appOnlyPinned == nil)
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
        && unpinned["windowTitleMatchMode"] as? String == "prefix")
    launched["windowId"] = 101
    let selected = plan.buildObserveParams(
      topParams: titled, target: launched, surface: nil, priorWindow: nil)
    try require(
      selected["windowId"] as? Int == 101 && selected["windowTitle"] == nil
        && selected["windowTitleMatchMode"] == nil)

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
    let storedA = makeStoredElement(
      el: itemEl, role: kAXDockItemRole, hostPid: hostPid, remoteBirths: &remoteBirths)
    let storedB = makeStoredElement(
      el: rootB, role: kAXMenuBarItemRole, hostPid: remotePid, remoteBirths: &remoteBirths)

    // Deduplicates shared owner across items and includes owner.root + appAX(pid).
    let dock = SurfaceSnapshot(
      scope: .dock,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
      ],
      owners: [ownerA])
    let dockTargets = try dock.settleWatchTargets(filterParams: [:])
    try require(
      dockTargets.count == 1 && dockTargets[0].pid == hostPid && dockTargets[0].elements.count == 2
        && CFEqual(dockTargets[0].elements[0], rootA)
        && CFEqual(dockTargets[0].elements[1], appAX(hostPid)))

    let actionElements = ownerA.watchElements(element: itemEl)
    try require(
      actionElements.count == 3 && CFEqual(actionElements[0], rootA)
        && CFEqual(actionElements[1], itemEl) && CFEqual(actionElements[2], appAX(hostPid)))

    // Multi-owner extras snapshot respects filters and drops stale-birth owners.
    let extras = SurfaceSnapshot(
      scope: .extras,
      elements: [
        "e1": SurfaceItem(owner: ownerA, stored: storedA, subrole: nil),
        "e2": SurfaceItem(owner: ownerB, stored: storedB, subrole: nil),
      ],
      owners: [ownerA, ownerB])
    try require(try extras.settleWatchTargets(filterParams: [:]).count == 2)
    let filtered = try extras.settleWatchTargets(filterParams: ["pid": hostPid])
    try require(filtered.count == 1 && filtered[0].pid == hostPid)
    let staleOwner = SurfaceOwner(
      pid: hostPid, birth: "stale-birth-token", bundleId: "com.example.stale", appName: "Stale",
      root: rootA)
    try require(
      try SurfaceSnapshot(scope: .extras, elements: [:], owners: [staleOwner])
        .settleWatchTargets(filterParams: [:]).isEmpty)
    for invalid: Object in [["pid": "bad"], ["app": ""]] {
      try expectInvalidArg(
        { _ = try extras.settleWatchTargets(filterParams: invalid) }, "invalid filter \(invalid)")
    }

    // Retained owners on empty-elements surface snapshot still arm watches.
    let ncTargets = try SurfaceSnapshot(scope: .notifications, elements: [:], owners: [ownerA])
      .settleWatchTargets(filterParams: [:])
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
    let ambiguous = [
      CloseSheetButton(id: 1, title: "Close"),
      CloseSheetButton(id: 2, title: "Leave"),
    ]
    for (role, list, complete, cancelId, expected) in [
      (kAXSheetRole, buttons, true, 1 as Int?, 2 as Int?),
      (kAXSheetRole, buttons, false, 1, nil),
      (kAXPopoverRole, buttons, true, 1, nil),
      (kAXSheetRole, ambiguous, true, nil, nil),
    ] {
      try require(
        selectCloseSheetConfirmation(
          sheetRole: role, buttons: list, complete: complete, cancelId: cancelId) == expected)
    }
  }

  static func checkRemoteViewDiagnostics() throws {
    try require(
      remoteViewDescription(role: kAXWindowRole, pid: 42)
        == "Window containing a remote/out-of-process view (pid 42)")
    for role in [kAXSheetRole, kAXPopoverRole] {
      try require(
        remoteViewDescription(role: role, pid: 42) == "Out-of-process XPC sheet (remote pid 42)")
    }
    print("Passed remote sheet and window diagnostics")
  }

  static func checkElementProcessPins() throws {
    let hostPid = getpid()
    let remoteProcess = try ManagedTestProcess.spawnSleeper()
    defer { remoteProcess.terminateAndWait() }
    let remotePid = remoteProcess.process.processIdentifier
    var remoteBirths = [pid_t: String?]()
    let host = makeStoredElement(
      el: AXUIElementCreateApplication(hostPid), role: kAXApplicationRole, enabled: nil,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    try require(host.pid == hostPid && host.birthToken == nil && remoteBirths.isEmpty)
    let remote = makeStoredElement(
      el: AXUIElementCreateApplication(remotePid), role: kAXApplicationRole, enabled: nil,
      hostPid: hostPid, remoteBirths: &remoteBirths)
    let birth = try processBirthToken(pid: remotePid)
    try require(remote.pid == remotePid && remote.birthToken == birth)
    try require(remoteBirths.keys.count == 1 && (remoteBirths[remotePid] ?? nil) == birth)
    print("Passed offline AX process pins: actual element PID and remote-only birth token")
  }
}
