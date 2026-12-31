import AppKit

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
    @MainActor static func checkWaitWinnerRefs() async throws {
      let pid = Int32.max
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: AXUIElementCreateApplication(pid - 1),
        id: 7, cg: nil, role: kAXWindowRole, title: nil, document: nil, frame: nil,
        minimized: false,
        focused: false, main: true, parentWindowId: nil, parentEl: nil)
      let store = SnapshotStore()
      let condition = try ParsedWaitCondition([
        "kind": "element_present", "role": kAXButtonRole, "title": "Run",
      ])
      let branches = condition.branches.map { ResolvedWaitBranch(parsed: $0, expected: nil) }
      let preview = try AXProjection([:])
      let search = try AXProjection(["compact": false], defaultFilteredDepth: true)
      func check(depth: Int, count: Int, reason: TruncationReason?, includeAx: Bool = true)
        async throws
      {
        let button = AXUIElementCreateApplication(pid)
        let nodes = (1..<count).map { AXUIElementCreateApplication(pid - pid_t($0)) } + [button]
        var attrs = [AXUIElement: AXBatch]()
        for (index, node) in nodes.enumerated() {
          let children: [AXUIElement] =
            index >= depth
            ? []
            : index == depth - 1 ? Array(nodes[depth...]) : [nodes[index + 1]]
          let role =
            node == button ? kAXButtonRole : (index == 1 && depth > 1 ? "AXWebArea" : kAXGroupRole)
          var batch = AXBatch(node, [])
          batch.merge(
            AXBatch.identity + [kAXChildrenAttribute] + AXBatch.labels
              + [kAXValueAttribute, kAXFocusedAttribute],
            [
              role as CFString, NSNull(), children as CFArray,
              (node == button ? "Run" : "Group") as CFString, NSNull(), NSNull(), NSNull(),
              kCFBooleanTrue, NSNull(), kCFBooleanFalse,
            ])
          attrs[node] = batch
        }
        var target: Object = ["windowId": 7, "includeAx": includeAx]
        var state = WindowWaitState()
        var probe = try await windowWaitProbe(
          target: &target, branches: branches, state: &state, deadline: nil,
          resolveWindow: { _, _, _ in window },
          scanTree: { predicates, _, _, _ in
            var tree = Tree(
              projection: search, focused: nil, menu: false, renderLines: false,
              markWindow: nil, hostPid: window.pid, waitPredicates: predicates)
            tree.cachedPrefix = attrs
            tree.waitPrefix = [:]
            tree.walk(window.el, depth: 0, indent: 0, web: false)
            return tree.multiWaitResult()
          })
        try require(probe.matched)
        if !includeAx {
          try require(probe.postMatch == nil && probe.observation["snapshotId"] == nil)
          try require((probe.observation["element"] as? Object)?["ref"] == nil)
          return
        }
        guard case .window(_, _, _, let element) = probe.postMatch else {
          throw RPCError(.actionFailed, "Missing matched window")
        }
        var tree = Tree(
          projection: preview, focused: nil, menu: false, renderLines: false,
          markWindow: nil, hostPid: window.pid)
        tree.cachedPrefix = try requireValue(probe.waitPrefix)
        tree.walk(window.el, depth: 0, indent: 0, web: false)
        try require(tree.truncatedReasons == [reason].compactMap { $0 })
        let pending = windowObservation(
          window, wid: 7, tree: tree, menuRoot: nil, entry: nil, baseline: nil)
        try probe.attach(pending, element: element, store: store)
        let snapshot = try store.get(probe.observation.string("snapshotId")).requireWindow()
        let returned = try requireValue(probe.observation["element"] as? Object)
        try require(returned["title"] as? String == "Run")
        guard let ref = returned["ref"] as? String, let stored = snapshot.elements[ref],
          stored.el == button
        else {
          throw RPCError(
            .actionFailed, "Winner missing from snapshot at depth \(depth), count \(count)")
        }
        try stored.validateState(
          requireValue(attrs[button]), hostPid: snapshot.pid, access: .requireEnabled)
        try require(stored.inWebArea == (depth > 1))
        try require(snapshot.records.count == tree.records.count)
        try require(snapshot.elements.count == tree.records.count + (reason == nil ? 0 : 1))
        try require(tree.records.allSatisfy { snapshot.elements[$0.ref]?.el == $0.stored.el })
      }
      try await check(depth: preview.maxDepth, count: preview.maxDepth + 1, reason: nil)
      try await check(depth: preview.maxDepth + 1, count: preview.maxDepth + 2, reason: .maxDepth)
      try await check(depth: 1, count: preview.maxElements, reason: nil)
      try await check(depth: 1, count: preview.maxElements + 1, reason: .maxElements)
      try await check(depth: 1, count: 2, reason: nil, includeAx: false)
    }

    static func checkScopedElements() throws {
      let root = AXUIElementCreateApplication(0)
      let production = AXUIElementCreateApplication(1)
      let staging = AXUIElementCreateApplication(2)
      let first = AXUIElementCreateApplication(3)
      let second = AXUIElementCreateApplication(4)
      let cell = AXUIElementCreateApplication(5)
      let label = AXUIElementCreateApplication(6)
      func node(
        _ el: AXUIElement, _ role: String, _ parent: AXUIElement?, _ children: [AXUIElement] = [],
        title: String = "", value: String = ""
      ) -> AXBatch {
        var attrs = AXBatch(el, [])
        attrs.merge(
          AXBatch.identity + [kAXChildrenAttribute, kAXParentAttribute],
          [
            role as CFString, NSNull(), children as CFArray, parent as CFTypeRef? ?? NSNull(),
          ])
        attrs.merge(
          AXBatch.labels + [kAXValueAttribute],
          [
            title as CFString, NSNull(), NSNull(), NSNull(), kCFBooleanTrue, value as CFString,
          ])
        return attrs
      }
      var nodes = [
        root: node(root, kAXWindowRole, nil, [production, staging]),
        production: node(production, kAXRowRole, root, [first], title: "Staging backup"),
        staging: node(staging, kAXRowRole, root, [second, cell]),
        first: node(first, kAXButtonRole, production, title: "Restart"),
        second: node(second, kAXButtonRole, staging, title: "Restart"),
        cell: node(cell, kAXCellRole, staging, [label]),
        label: node(label, kAXStaticTextRole, cell, value: "Staging"),
      ]
      let within = ["role": kAXRowRole, "text": "Staging"]
      let ref: Object = ["role": kAXButtonRole, "text": "Restart", "within": within]
      let selector = try requireValue(LiveActionRef(["type": "press", "ref": ref]))
      let projection = try AXProjection(["compact": false], defaultFilteredDepth: true)
      func scan(_ conditions: [Object] = []) throws -> Tree {
        let predicates = try conditions.enumerated().map { index, condition in
          IndexedWaitPredicate(
            index: index,
            predicate: try WaitPredicate(
              condition, kind: condition.string("kind")))
        }
        var tree = Tree(
          projection: projection, focused: nil, menu: false, renderLines: false, markWindow: nil,
          hostPid: getpid(), liveRef: conditions.isEmpty ? selector : nil,
          waitPredicates: predicates)
        tree.cachedPrefix = nodes
        tree.walk(root, depth: 0, indent: 0, web: false)
        return tree
      }
      let match = try selector.uniqueMatch(in: scan())
      try require(match?.el == second, "A later sibling cell identifies only its own row")
      func read(_ el: AXUIElement, _: [String]) -> AXBatch {
        guard let batch = nodes[el] else {
          fatalError("Unexpected AX node")
        }
        return batch
      }
      var button = try requireValue(nodes[second])
      try selector.recheck(&button, root: root, readAttributes: read)
      nodes[label]?.merge([kAXValueAttribute], ["Production" as CFString])
      do {
        try selector.recheck(&button, root: root, readAttributes: read)
        throw TestFailure("A recycled cell with an unchanged button must not receive input")
      } catch let error as RPCError { try require(error.code == .targetNotFound) }
      nodes[label]?.merge([kAXValueAttribute], ["Staging" as CFString])
      nodes[second]?.merge([kAXParentAttribute], [production])
      let moved = try selector.uniqueMatch(in: scan())
      try require(moved == nil, "The first AXChildren path is not proof of current membership")
      nodes[second]?.merge([kAXParentAttribute], [staging])
      var present: Object = [
        "kind": "element_present", "role": kAXButtonRole, "text": "Res",
        "matchMode": "prefix", "within": within,
      ]
      var absent = present
      absent["kind"] = "element_absent"
      let fallback: Object = ["kind": "element_enabled", "role": kAXButtonRole]
      var ordered = try scan([absent, present, fallback])
      let result = ordered.multiWaitResult()
      try require(result.eliminated == [0] && result.matches[1]?.el == second)
      try require(result.winner(in: ordered.waitPredicates)?.index == 1)

      let owner = SurfaceOwner(
        pid: getpid(), birth: "fixture", bundleId: nil, appName: "Fixture", root: root)
      var elements = [String: SurfaceItem]()
      var records = [Object]()
      var births = [pid_t: String?]()
      for (ref, el) in [("e1", first), ("e2", second)] {
        let stored = StoredElement(
          el: el, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
          hostPid: getpid(), remoteBirths: &births)
        elements[ref] = SurfaceItem(owner: owner, stored: stored, subrole: nil)
        records.append([
          "ref": ref, "role": kAXButtonRole, "title": "Restart",
          "identifier": ref, "description": "", "value": "",
        ])
      }
      let surface = SurfaceObservation(
        snapshot: SurfaceSnapshot(scope: .notifications, elements: elements), records: records,
        text: "", truncation: TruncationTracker(), visitedCount: records.count)
      let scoped = surface.matchAny(ordered.waitPredicates, readAttributes: read)
      try require(scoped.eliminated == [0] && scoped.matches[1]?.el == second)

      present["within"] = ["role": kAXRowRole, "text": "Stag", "matchMode": "prefix"]
      var prefix = try scan([present])
      try require(prefix.multiWaitResult().matches[0]?.el == first)
      present["within"] = ["role": kAXRowRole, "text": "stag", "matchMode": "contains"]
      var wrongCase = try scan([present])
      try require(wrongCase.multiWaitResult().matches.isEmpty)

      nodes[label]?.merge([kAXSubroleAttribute], ["AXSecureTextField" as CFString])
      var redacted = try scan([absent])
      try require(redacted.multiWaitResult().winner(in: redacted.waitPredicates) != nil)
      nodes[label]?.merge([kAXSubroleAttribute], [NSNull()])
      nodes[label]?.merge([kAXValueAttribute], nil, status: .cannotComplete)
      var unreadable = try scan([absent])
      let incomplete = unreadable.multiWaitResult()
      try require(incomplete.truncated && incomplete.winner(in: unreadable.waitPredicates) == nil)
      nodes[label]?.merge([kAXValueAttribute], ["Staging" as CFString])
      nodes[second]?.merge([kAXTitleAttribute], nil, status: .cannotComplete)
      var busy = try scan([absent])
      try require(busy.multiWaitResult().winner(in: busy.waitPredicates) == nil)
      nodes[second]?.merge([kAXTitleAttribute], ["Restart" as CFString])
      nodes[staging]?.merge([kAXParentAttribute], nil, status: .cannotComplete)
      nodes[production]?.merge([kAXIdentifierAttribute], ["Staging" as CFString])
      let unsafe = try selector.uniqueMatch(in: scan())
      try require(unsafe == nil, "A failed scope read cannot establish uniqueness")
      nodes[staging]?.merge([kAXParentAttribute], [root])
      nodes[first]?.merge([kAXEnabledAttribute], [kCFBooleanFalse])
      do {
        _ = try selector.uniqueMatch(in: scan())
        throw TestFailure("Disabled duplicates count after scoping")
      } catch let error as RPCError { try require(error.code == .ambiguousTarget) }

      for bad: Object in [
        ["role": kAXRowRole], ["text": "Staging"], ["role": "", "text": "Staging"],
        ["role": kAXRowRole, "text": ""],
        ["role": kAXRowRole, "text": "Staging", "matchMode": "regex"],
      ] {
        try expectInvalidArg(
          { _ = try WaitPredicate(["within": bad], kind: "element_present") }, "\(bad)")
      }
      try expectInvalidArg(
        { _ = try WaitPredicate(["within": within], kind: "window_present") }, "window within")
      try expectInvalidArg(
        {
          _ = try LiveActionRef(["type": "click", "ref": ref, "x": 1, "y": 2])
        }, "coordinates and scoped ref")
      try expectInvalidArg(
        {
          _ = try LiveActionRef(["type": "click", "ref": ["ocr": "Restart", "within": within]])
        }, "OCR and scoped ref")
      try expectInvalidArg(
        {
          _ = try ParsedWaitCondition([
            "kind": "anyOf", "within": within, "conditions": [present, absent],
          ])
        }, "within outside anyOf leaves")
    }

    static func checkRefAbsence() async throws {
      let pid = getpid()
      let el = AXUIElementCreateApplication(pid)
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: "fixture", el: el, id: 7, cg: nil, role: kAXWindowRole,
        title: nil, document: nil, frame: nil, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil)
      var births = [pid_t: String?]()
      let store = SnapshotStore()
      let stored = StoredElement(
        el: el, role: kAXTextFieldRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let id = store.retain(
        .window(
          WindowSnapshot(
            pid: pid, birthToken: window.birth, windowId: 7, windowDocument: nil, windowFrame: nil,
            windowElement: el, menuBar: nil, elements: ["e1": stored], root: el,
            projection: try AXProjection([:]), records: [], truncated: false, truncatedReasons: []))
      )
      func sample() -> AXBatch {
        var attrs = AXBatch(el, [])
        attrs.merge(AXBatch.identity, [kAXTextFieldRole as CFString, NSNull()])
        attrs.merge(
          AXBatch.labels, ["Name" as CFString, NSNull(), NSNull(), NSNull(), kCFBooleanTrue])
        attrs.merge([kAXValueAttribute], ["Draft" as CFString])
        return attrs
      }
      func probe(_ attrs: AXBatch, _ fields: Object = [:], ordered: Bool = false) async throws
        -> WaitProbe
      {
        let condition = fields.merging(["kind": "element_absent", "ref": "e1"]) { $1 }
        let target: Object = ["snapshotId": id, "includeAx": false]
        let plan = try WaitPlan(
          ["condition": condition, "snapshotId": id], store: store,
          batchTarget: ordered ? target : nil)
        var params = target
        var state = WindowWaitState(
          expectedSnapshot: ordered ? plan.snapshots.pinnedSnapshot : nil,
          isStep: ordered)
        return try await windowWaitProbe(
          target: &params, branches: plan.snapshots.branches, state: &state,
          deadline: .now + .seconds(5), resolveWindow: { _, _, _ in window },
          readRefAttributes: { [seed = AXBatch.Seed(attrs)] _, _ in seed.makeBatch() })
      }
      for ordered in [false, true] {
        var attrs = sample()
        attrs.merge(AXBatch.identity + AXBatch.labels, nil, status: .cannotComplete)
        let busy = try await probe(attrs, ordered: ordered)
        try require(!busy.matched && !busy.timedOut, "A busy element must not count as absent")
        try require(busy.observation["truncatedReasons"] as? [String] == ["ax_error"])
        attrs.merge(AXBatch.identity + AXBatch.labels, nil, status: .invalidUIElement)
        let gone = try await probe(attrs, ordered: ordered)
        try require(gone.matched && gone.observation["truncated"] == nil)
      }
      for (key, fields): (String, Object) in [
        (kAXTitleAttribute, ["title": "Name"]), (kAXSubroleAttribute, ["text": "Draft"]),
        (kAXValueAttribute, ["text": "Draft"]), (kAXIdentifierAttribute, ["text": "Saved"]),
      ] {
        var attrs = sample()
        attrs.merge([key], nil, status: .cannotComplete)
        let miss = try await probe(attrs, fields)
        try require(
          !miss.matched && miss.observation["truncated"] as? Bool == true, "Unreadable \(key)")
        let present = try await probe(attrs)
        try require(!present.matched && present.observation["truncated"] == nil)
      }
      var readable = sample()
      readable.merge([kAXEnabledAttribute], nil, status: .cannotComplete)
      let changed = try await probe(readable, ["text": "Saved"])
      try require(changed.matched && changed.observation["truncated"] == nil)
      readable.merge([kAXSubroleAttribute], ["AXSecureTextField" as CFString])
      let secure = try await probe(readable, ["text": "Draft"])
      try require(secure.matched && secure.observation["truncated"] == nil)
      for ordered in [false, true] {
        let outside = try await probe(
          sample(),
          [
            "within": ["role": kAXTextFieldRole, "text": "Name"]
          ], ordered: ordered)
        try require(outside.matched, "The snapshot root cannot be its own ancestor")
      }
    }

    static func checkScopedMenuRefs() throws {
      let pid = getpid()
      let birth = try processBirthToken(pid: pid)
      let item = appAX(pid)
      let menu = appAX(0)
      let group = appAX(1)
      let other = appAX(2)
      let window = NativeWindow(
        app: NativeApp(pid: pid), birth: birth, el: other, id: 7, cg: nil, role: kAXWindowRole,
        title: nil, document: nil, frame: nil, minimized: false, focused: false, main: true,
        parentWindowId: nil, parentEl: nil)
      var births = [pid_t: String?]()
      let stored = StoredElement(
        el: item, role: kAXMenuItemRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let snapshot = WindowSnapshot(
        pid: pid, birthToken: birth, windowId: 7, windowDocument: nil, windowFrame: nil,
        windowElement: other, menuBar: menu, elements: ["e1": stored], root: menu,
        projection: try AXProjection([:]), records: [], truncated: false, truncatedReasons: [])
      let owner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: nil, appName: "Fixture", root: menu)
      let entry = SurfaceItem(owner: owner, stored: stored, subrole: nil)
      let extras = SurfaceSnapshot(scope: .extras, elements: ["e1": entry])
      let absent = try WaitPredicate(
        [
          "role": kAXMenuItemRole, "within": ["role": kAXMenuRole, "text": "Staging"],
        ], kind: "element_absent")
      for ref in [WaitRef.window(snapshot, stored), .surface(extras, entry)] {
        var parent = AXBatch(group, [])
        parent.merge(
          AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXChildrenAttribute],
          [
            kAXMenuRole as CFString, NSNull(), "Staging" as CFString, NSNull(), NSNull(), NSNull(),
            kCFBooleanTrue, NSNull(), [item] as CFArray,
          ])
        var live = AXBatch(item, [])
        live.merge(
          AXBatch.identity + AXBatch.labels + [kAXValueAttribute, kAXParentAttribute],
          [
            kAXMenuItemRole as CFString, NSNull(), "Restart" as CFString, NSNull(), NSNull(),
            NSNull(),
            kCFBooleanTrue, NSNull(), group,
          ])
        func evaluate(
          _ predicate: WaitPredicate = absent, currentMenu: AXUIElement = menu,
          rootError: AXError? = nil
        ) throws -> WaitMatch {
          var parentReads = 0
          let result = try ref.evaluate(
            predicate, window: window,
            readAttributes: { el, keys in
              var attrs = AXBatch(el, [])
              if keys.contains(kAXMenuBarAttribute) || keys.contains(kAXExtrasMenuBarAttribute) {
                if let rootError {
                  attrs.merge(keys, nil, status: rootError)
                } else {
                  attrs.merge(keys, [currentMenu])
                }
              } else if el == item {
                return live
              } else if el == group {
                parentReads += 1
                return parent
              } else {
                expect(el == other, "Do not climb beyond the snapshot's menu root")
                attrs.merge([kAXParentAttribute], [NSNull()])
              }
              return attrs
            })
          let expectedReads = predicate.within == nil && rootError != nil ? 0 : 1
          try require(
            parentReads == expectedReads, "Check membership and scope using the same parent read")
          return result
        }
        parent.merge([kAXParentAttribute], nil, status: .cannotComplete)
        let busy = try evaluate()
        try require(!busy.satisfiesRef(absent) && busy.truncatedReasons == [.axError])
        parent.merge([kAXParentAttribute], [menu])
        let present = try evaluate()
        try require(present.el == item && !present.satisfiesRef(absent))
        let replaced = try evaluate(currentMenu: other)
        try require(replaced.satisfiesRef(absent))
        parent.merge([kAXParentAttribute], [other])
        let moved = try evaluate()
        try require(moved.satisfiesRef(absent))
        parent.merge([kAXParentAttribute], nil, status: .invalidUIElement)
        let gone = try evaluate()
        try require(gone.satisfiesRef(absent))
        let plainAbsent = try WaitPredicate(["role": kAXMenuItemRole], kind: "element_absent")
        parent.merge([kAXParentAttribute], [menu])
        for predicate in [absent, plainAbsent] {
          for status in [AXError.noValue, .attributeUnsupported, .notImplemented] {
            let missing = try evaluate(predicate, rootError: status)
            try require(missing.satisfiesRef(predicate), "Missing menu root: \(status)")
          }
          let unreadable = try evaluate(predicate, rootError: .cannotComplete)
          try require(
            !unreadable.satisfiesRef(predicate) && unreadable.truncatedReasons == [.axError])
        }
        parent.merge([kAXParentAttribute], ["not-an-element" as CFString])
        let malformed = try evaluate(plainAbsent)
        try require(
          !malformed.satisfiesRef(plainAbsent) && malformed.truncatedReasons == [.axError],
          "Malformed AXParent values must be inconclusive for retained-ref absence")

        // A retained ref can match beyond the new preview. The new ref must describe
        // the state that won, without weakening the original ref's mutation guard.
        parent.merge([kAXParentAttribute], [menu])
        live.merge(
          [kAXEnabledAttribute, kAXValueAttribute, kAXSubroleAttribute],
          [
            kCFBooleanFalse, "Done" as CFString, "AXStatus" as CFString,
          ])
        let within = ["role": kAXMenuRole, "text": "Staging"]
        let changed = try evaluate(
          WaitPredicate(["value": "Done", "within": within], kind: "element_value"))
        try require(changed.fields?["enabled"] as? Bool == false)
        var preview = snapshot
        preview.elements = [:]
        let target: Snapshot =
          if case .window = ref { .window(preview) } else {
            .surface(SurfaceSnapshot(scope: .extras, elements: [:]))
          }
        let pending = PendingObservation(
          fields: ["elements": [Object](), "truncated": true], snapshot: target)
        var probe = WaitProbe(observation: ["element": try requireValue(changed.fields)])
        let store = SnapshotStore()
        try probe.attach(pending, element: changed.element, store: store)
        let key = try requireValue(probe.observation["element"] as? Object).string("ref")
        let fresh: StoredElement
        switch try store.get(probe.observation.string("snapshotId")) {
        case .window(let s):
          try require(s.menuBar == menu)
          fresh = try s.element(key)
        case .surface(let s):
          let updated = try requireValue(s.elements[key])
          try require(updated.owner.root == menu && updated.owner.birth == birth)
          try require(updated.subrole == "AXStatus")
          fresh = updated.stored
        }
        try fresh.validateState(live, hostPid: pid, access: .allowDisabled)
        try require(fresh.el == item && fresh.pid == stored.pid && fresh.enabled == false)
        try require(stored.enabled == true && entry.subrole == nil)

        live.merge([kAXSubroleAttribute], [kAXSecureTextFieldSubrole as CFString])
        let secure = try evaluate(WaitPredicate(["within": within], kind: "element_present"))
        try require(secure.fields?["value"] == nil)
        switch secure.element {
        case .window(let current, _): try require(current.secure)
        case .surface(let current): try require(current.stored.secure)
        case nil: throw TestFailure("Missing secure wait witness")
        }
      }

      let plainAbsent = try WaitPredicate(["role": kAXMenuItemRole], kind: "element_absent")
      let menuSurface = SurfaceSnapshot(scope: .menus, elements: ["e1": entry], owners: [owner])
      let menuRef = WaitRef.surface(menuSurface, entry)
      var busyMenu = AXBatch(menu, [])
      busyMenu.merge(AXBatch.identity, [kAXMenuRole as CFString, NSNull()])
      for status in [
        AXError.noValue, .attributeUnsupported, .notImplemented, .cannotComplete, .failure,
      ] {
        busyMenu.merge(AXBatch.geometry, nil, status: status)
        let result = try menuRef.evaluate(
          plainAbsent, pidFilter: pid,
          readAttributes: { el, keys in
            expect(
              el == menu && keys.contains(kAXPositionAttribute), "Unexpected menu read: \(keys)")
            return busyMenu
          })
        if status == .cannotComplete || status == .failure {
          try require(!result.satisfiesRef(plainAbsent) && result.truncatedReasons == [.axError])
        } else {
          try require(result.satisfiesRef(plainAbsent), "Closed menu geometry: \(status)")
        }
      }

      let dockOwner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: nil, appName: "Dock", root: menu)
      let dockStored = StoredElement(
        el: item, role: kAXDockItemRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let dockEntry = SurfaceItem(owner: dockOwner, stored: dockStored, subrole: nil)
      let dockSnapshot = SurfaceSnapshot(
        scope: .dock, elements: ["e1": dockEntry], owners: [dockOwner])
      let dockRef = WaitRef.surface(dockSnapshot, dockEntry)
      let dockAbsent = try WaitPredicate(["role": kAXDockItemRole], kind: "element_absent")
      for status in [AXError.attributeUnsupported, .noValue, .notImplemented] {
        let result = try dockRef.evaluate(
          dockAbsent, pidFilter: pid,
          readAttributes: { el, keys in
            var attrs = AXBatch(el, [])
            attrs.merge(keys, nil, status: status)
            return attrs
          })
        try require(
          !result.satisfiesRef(dockAbsent) && result.truncatedReasons == [.axError],
          "Required Dock container read \(status) must remain inconclusive")
      }
      let listedGone = try dockRef.evaluate(
        dockAbsent, pidFilter: pid,
        readAttributes: { el, keys in
          var attrs = AXBatch(el, [])
          attrs.merge(keys, nil, status: .invalidUIElement)
          return attrs
        })
      try require(listedGone.satisfiesRef(dockAbsent) && listedGone.truncatedReasons.isEmpty)

      let ncOwner = SurfaceOwner(
        pid: pid, birth: birth, bundleId: nil, appName: "Notification Center", root: item)
      let ncStored = StoredElement(
        el: item, role: kAXButtonRole, enabled: true, secure: false, inWebArea: false,
        hostPid: pid, remoteBirths: &births)
      let ncEntry = SurfaceItem(owner: ncOwner, stored: ncStored, subrole: nil)
      let ncSnapshot = SurfaceSnapshot(
        scope: .notifications, elements: ["e1": ncEntry], owners: [ncOwner])
      let ncRef = WaitRef.surface(ncSnapshot, ncEntry)
      let ncAbsent = try WaitPredicate(["role": kAXButtonRole], kind: "element_absent")
      func notificationProbe(
        windows: Result<[AXUIElement], RPCError>, children: Result<[AXUIElement], RPCError>
      ) throws -> WaitMatch {
        try ncRef.evaluate(
          ncAbsent, pidFilter: pid,
          readAttributes: { el, keys in
            var attrs = AXBatch(el, [])
            if keys == [kAXWindowsAttribute] {
              if case .success(let list) = windows {
                attrs.merge(keys, [list as CFArray])
              } else if case .failure(let error) = windows {
                attrs.merge(keys, nil, status: error.axError ?? .failure)
              }
            } else if keys == [kAXChildrenAttribute] {
              if case .success(let list) = children {
                attrs.merge(keys, [list as CFArray])
              } else if case .failure(let error) = children {
                attrs.merge(keys, nil, status: error.axError ?? .failure)
              }
            } else {
              for key in keys {
                let raw: CFTypeRef? =
                  switch key {
                  case kAXRoleAttribute: kAXButtonRole as CFString
                  case kAXEnabledAttribute: kCFBooleanTrue
                  default: nil
                  }
                attrs.merge([key], [raw ?? NSNull()])
              }
            }
            return attrs
          })
      }
      let busy = RPCError(.actionFailed, "Busy Notification Center", axError: .cannotComplete)
      let provedByChildren = try notificationProbe(
        windows: .failure(busy), children: .success([item]))
      try require(
        !provedByChildren.truncated && provedByChildren.el != nil,
        "Children membership must prove Notification Center membership when windows are busy")
      let provedByWindows = try notificationProbe(
        windows: .success([item]), children: .failure(busy))
      try require(
        !provedByWindows.truncated && provedByWindows.el != nil,
        "Windows membership must prove Notification Center membership when children are busy")
      let inconclusive = try notificationProbe(
        windows: .success([]), children: .failure(busy))
      try require(
        !inconclusive.satisfiesRef(ncAbsent) && inconclusive.truncatedReasons == [.axError],
        "An unproved root with a failed Notification Center source must stay inconclusive")
      let ncAbsentResult = try notificationProbe(windows: .success([]), children: .success([]))
      try require(
        ncAbsentResult.satisfiesRef(ncAbsent),
        "A readable Notification Center without the root disproves membership")
    }
  }
#endif
