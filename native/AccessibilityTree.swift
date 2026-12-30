import AppKit
import ApplicationServices

struct Tree {
  private static let textRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField",
  ]
  private static let interactiveRoles: Set<String> = [
    "AXButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXLink", "AXTab",
    "AXMenuItem", "AXSlider", "AXPopUpButton", "AXComboBox", "AXSearchField",
  ]
  private static let wrapperRoles: Set<String> = ["AXGroup", "AXSplitGroup", "AXScrollArea"]

  let projection: AXProjection, focused: AXUIElement?, menu: Bool, renderLines: Bool
  let markWindow: (root: AXUIElement, origin: CGPoint)?
  let hostPid: pid_t
  private var remoteBirths = [pid_t: String?]()
  let waitPredicates: [IndexedWaitPredicate]
  let liveRef: LiveActionRef?
  var liveMatches = [StoredElement]()
  var waitIndexCap: Int
  var waitMatches = [Int: WaitMatch]()
  var waitEliminated = Set<Int>()
  private(set) var projectedCount = 0
  let refOffset: Int, maxRecords: Int, visitLimit: Int
  let deadline: ContinuousClock.Instant?
  let now: @Sendable () -> ContinuousClock.Instant
  // Only wait probes that may deliver an observation keep their visited prefix.
  // Replay uses the same children/attributes and reads only missing projection fields.
  var waitPrefix: [AXUIElement: AXBatch]?
  var cachedPrefix = [AXUIElement: AXBatch]()
  private var scopeScan: AXScopeScan?
  var records = [ObservedElement](), lines = [String](), seen = Set<AXUIElement>(),
    marks = [ScreenshotMark]()
  var focusedRef: String?, truncation = TruncationTracker(), emptyWebArea = false,
    sawPopulatedWebArea = false, sawBrowserChrome = false, lazyWebPending = false,
    validateLabelReads = false
  private var refreshEmptyWebArea: (@Sendable (AXUIElement) -> AXBatch)?
  private var rendererReady: Bool {
    guard refreshEmptyWebArea != nil else { return sawPopulatedWebArea }
    return (sawPopulatedWebArea || emptyWebArea) && !lazyWebPending
  }
  var truncated: Bool { truncation.isTruncated }
  var truncatedReasons: [TruncationReason] { truncation.reasons }
  var visitedCount: Int { seen.count }
  var hasWaitPredicates: Bool { liveRef != nil || !waitPredicates.isEmpty }
  var hasUndecidedWaitPredicate: Bool {
    if liveRef != nil { return liveMatches.count < 2 }
    return waitPredicates.contains { entry in
      entry.index < waitIndexCap
        && waitMatches[entry.index] == nil
        && !waitEliminated.contains(entry.index)
    }
  }
  var stopped: Bool {
    (hasWaitPredicates && !hasUndecidedWaitPredicate) || truncation.reasons.contains(.timeout)
  }

  init(
    projection: AXProjection, focused: AXUIElement?, menu: Bool, renderLines: Bool,
    markWindow: (root: AXUIElement, origin: CGPoint)?, hostPid: pid_t,
    predicate: WaitPredicate? = nil, liveRef: LiveActionRef? = nil,
    waitPredicates: [IndexedWaitPredicate]? = nil,
    waitIndexCap: Int = Int.max,
    refOffset: Int = 0, maxRecords: Int? = nil, visitLimit: Int? = nil,
    deadline: ContinuousClock.Instant? = nil,
    now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
  ) {
    self.projection = projection
    self.focused = focused
    self.menu = menu
    self.renderLines = renderLines
    self.markWindow = markWindow
    self.hostPid = hostPid
    let predicates =
      waitPredicates ?? predicate.map { [IndexedWaitPredicate(index: 0, predicate: $0)] } ?? []
    self.waitPredicates = predicates
    self.liveRef = liveRef
    self.waitIndexCap = waitIndexCap
    self.refOffset = refOffset
    self.maxRecords = maxRecords ?? projection.maxElements
    self.visitLimit =
      visitLimit
      ?? projection.effectiveVisitLimit(hasPredicate: liveRef != nil || !predicates.isEmpty)
    self.deadline = deadline
    self.now = now
  }

  private mutating func expired() -> Bool {
    if Task.isCancelled { return true }
    if let deadline, now() >= deadline {
      truncation.record(.timeout)
      return true
    }
    return false
  }

  mutating func checkBudget() -> Bool {
    if projectedCount >= maxRecords {
      truncation.record(.maxElements)
      return true
    }
    if seen.count >= visitLimit {
      truncation.record(.visitLimit)
      return true
    }
    return expired()
  }

  mutating func walk(
    _ el: AXUIElement, depth: Int, indent: Int, web: Bool, selectableRows: Bool = false
  ) {
    guard !stopped else { return }
    if checkBudget() { return }
    guard seen.insert(el).inserted else { return }
    if depth == 0,
      liveRef?.within != nil || waitPredicates.contains(where: { $0.predicate.within != nil })
    {
      scopeScan = AXScopeScan(root: el, deadline: deadline, now: now)
      scopeScan?.batches = cachedPrefix
    }
    let outerTablesOnly = if case .outerTable = liveRef?.query { true } else { false }
    var base: AXBatch
    if let cached = scopeScan?.attributes(el) ?? cachedPrefix[el] {
      base = cached
    } else {
      setAXMessagingTimeout(el, 2)
      base = AXBatch(
        el, outerTablesOnly ? AXBatch.identity : AXBatch.identity + [kAXChildrenAttribute])
    }
    guard !expired() else { return }
    guard let role = base.role else {
      waitPrefix?[el] = base
      truncation.record(.axError)
      return
    }
    // Asking for AXChildren on a table can materialize thousands of rows.
    // Only implicit row targets stop at the table itself; sibling branches still count.
    let isTableOrOutline = isAXTableRole(role)
    if outerTablesOnly && !isTableOrOutline {
      base.read([kAXChildrenAttribute])
      guard !expired() else { return }
    }
    var children = outerTablesOnly && isTableOrOutline ? [] : base.children(truncation: &truncation)
    let inWeb = web || role == "AXWebArea"
    if role == "AXTabGroup" || role == "AXTab" || role == "AXTabButton"
      || (!inWeb && role == kAXToolbarRole)
    {
      sawBrowserChrome = true
    }
    if role == "AXWebArea" {
      if children.isEmpty, let refreshEmptyWebArea {
        // Chromium initially publishes an empty placeholder. Read children again
        // alongside AXLoaded: the renderer may have appeared since the first read.
        let refreshed = refreshEmptyWebArea(el)
        guard !expired() else { return }
        children = refreshed.children(truncation: &truncation)
        if children.isEmpty && refreshed[kAXLoadedAttribute] as? Bool != true {
          lazyWebPending = true
        }
      }
      if children.isEmpty {
        emptyWebArea = true
      } else {
        sawPopulatedWebArea = true
      }
    }
    // Tables and rows aren't compact wrappers. Only filters and marks need their selectability.
    let tableSelectable =
      liveRef == nil && isTableOrOutline
      && (projection.interactiveOnly || markWindow != nil)
      && isSettable(el, kAXSelectedRowsAttribute)
    let childSelectableRows = isTableOrOutline ? tableSelectable : selectableRows
    let visible = project(
      el, role: role, inWeb: inWeb, childCount: children.count, indent: indent,
      selectableRows: selectableRows, base: base, tableSelectable: tableSelectable)
    if stopped || Task.isCancelled { return }
    if depth == projection.maxDepth {
      if !children.isEmpty { truncation.record(.maxDepth) }
      return
    }
    for child in children {
      if stopped || Task.isCancelled || checkBudget() { break }
      walk(
        child, depth: depth + 1, indent: indent + (visible ? 1 : 0), web: inWeb,
        selectableRows: childSelectableRows)
    }
  }

  private mutating func qualifies(_ scope: AXWithin?, element: AXUIElement) -> Bool {
    guard let scope else { return true }
    do {
      return try scopeScan?.matches(scope, element: element) == true
    } catch {
      if !expired() { truncation.record(.axError) }
      return false
    }
  }

  mutating func project(
    _ el: AXUIElement, role: String, inWeb: Bool, childCount: Int,
    indent: Int, selectableRows: Bool, base: AXBatch? = nil, tableSelectable: Bool = false
  ) -> Bool {
    var attrs = base ?? AXBatch(el, AXBatch.identity)
    if let liveRef {
      // Lookup needs neither presentation attributes nor a retained snapshot.
      do {
        let matched = try liveRef.matches(&attrs)
        scopeScan?.batches[el] = attrs
        if matched, qualifies(liveRef.within, element: el) {
          liveMatches.append(
            StoredElement(
              el: el, role: role, enabled: attrs[kAXEnabledAttribute] as? Bool,
              secure: attrs.secure,
              inWebArea: inWeb, hostPid: hostPid, remoteBirths: &remoteBirths))
        }
      } catch { truncation.record(.axError) }
      return false
    }
    defer { waitPrefix?[el] = attrs }
    let candidates = waitPredicates.filter { entry in
      entry.index < waitIndexCap && waitMatches[entry.index] == nil
        && !waitEliminated.contains(entry.index) && entry.predicate.accepts(role: role)
    }
    if hasWaitPredicates && candidates.isEmpty { return false }
    if let wantedRole = projection.role, role != wantedRole { return false }
    let subrole = attrs.subrole
    let secure = isSecureAXRole(role, subrole)
    let canReadValue = !secure && attrs.canReadValue
    // Role/subrole hits can go straight to the full batch. Otherwise filter before
    // probing selection support (a separate AX round trip) or reading presentation state.
    let needsQueryText =
      projection.query != nil
      && !projection.filter.matches(role: role, candidates: [role, subrole])
    var matchedEntries = [IndexedWaitPredicate]()
    if needsQueryText || hasWaitPredicates {
      let needsText = needsQueryText || candidates.contains { $0.predicate.text != nil }
      var needed = needsText ? AXBatch.labels : []
      if !needsText {
        if candidates.contains(where: { $0.predicate.title != nil }) {
          needed.append(kAXTitleAttribute)
        }
        if candidates.contains(where: { $0.predicate.kind == "element_enabled" }) {
          needed.append(kAXEnabledAttribute)
        }
      }
      if canReadValue && (needsText || candidates.contains { $0.predicate.comparesValue }) {
        needed.append(kAXValueAttribute)
      }
      attrs.read(needed)
      guard !expired() else { return false }
      scopeScan?.batches[el] = attrs
      let title = attrs[kAXTitleAttribute] as? String
      let desc = attrs.description
      let id = attrs[kAXIdentifierAttribute] as? String
      let value = attrs.scalar
      if needsQueryText,
        !projection.filter.matches(
          role: role, candidates: [title, desc, id, value.map { String(describing: $0) }])
      {
        return false
      }
      for entry in candidates {
        let pred = entry.predicate
        guard
          pred.matches(
            title: title, desc: desc, id: id, value: value,
            enabled: attrs[kAXEnabledAttribute] as? Bool)
        else {
          if pred.kind == "element_absent" {
            do { try pred.checkMiss(attrs) } catch { truncation.record(.axError) }
          }
          continue
        }
        guard qualifies(pred.within, element: el) else { continue }
        matchedEntries.append(entry)
        if pred.kind != "element_absent" { break }
      }
      if hasWaitPredicates && matchedEntries.isEmpty { return false }
    }
    let isTextElement =
      !secure
      && (Self.textRoles.contains(role) || isSettable(el, kAXSelectedTextRangeAttribute))
    let isTableOrOutline = role == kAXTableRole || role == kAXOutlineRole
    let isRowOrCell =
      role == kAXRowRole || role == kAXCellRole || subrole == kAXOutlineRowSubrole
    var keys = AXBatch.labels + [kAXFocusedAttribute]
    if canReadValue { keys.append(kAXValueAttribute) }
    if projection.includeBounds || markWindow != nil { keys += AXBatch.geometry }
    if isTextElement && canReadValue {
      keys += [
        kAXNumberOfCharactersAttribute, kAXSelectedTextRangeAttribute, kAXSelectedTextAttribute,
      ]
    }
    if isTableOrOutline { keys += [kAXRowCountAttribute, kAXColumnCountAttribute] }
    if isRowOrCell {
      keys += [
        kAXIndexAttribute, kAXSelectedAttribute, kAXDisclosingAttribute,
        kAXDisclosureLevelAttribute,
      ]
    }
    if menu && role == kAXMenuItemRole { keys += AXBatch.menuKeys }
    attrs.read(keys)
    if validateLabelReads {
      recordSurfaceLabelFailures(
        attrs,
        keys: AXBatch.textLabels + (canReadValue ? [kAXValueAttribute] : []),
        truncation: &truncation)
    }
    let title = attrs[kAXTitleAttribute] as? String
    let desc = attrs.description
    let id = attrs[kAXIdentifierAttribute] as? String
    let enabled = attrs[kAXEnabledAttribute] as? Bool
    let value = attrs.scalar
    if (!hasWaitPredicates || base != nil) && expired() { return false }
    let anonymous = [title, desc, id].allSatisfy { $0?.isEmpty != false } && value == nil
    let isFocused =
      focused.map { CFEqual($0, el) } == true || attrs[kAXFocusedAttribute] as? Bool == true
    let passive =
      !inWeb && !isFocused && enabled == nil && subrole == nil && anonymous
      && childCount > 0 && Self.wrapperRoles.contains(role)
    let actions = passive ? [] : actionNames(el)
    if base != nil && expired() { return false }
    let settable = !passive && isSettable(el, kAXValueAttribute)
    if base != nil && expired() { return false }
    let notificationContainer = subrole?.hasPrefix("AXNotificationCenter") == true
    let compactCandidate =
      projection.compact && childCount == 1 && anonymous && !isFocused
      && !notificationContainer && Self.wrapperRoles.contains(role)
    let markCandidate = markWindow.flatMap { CFEqual(el, $0.root) ? nil : $0.origin }
    let needsInteraction = projection.interactiveOnly || compactCandidate || markCandidate != nil
    let interactive =
      needsInteraction
      && (!actions.isEmpty || settable || secure || isTextElement || tableSelectable
        || Self.interactiveRoles.contains(role)
        || (isRowOrCell
          && ((role == kAXRowRole && selectableRows)
            || isSettable(el, kAXSelectedAttribute) || isSettable(el, kAXDisclosingAttribute)))
        || (!passive && isSettable(el, kAXFocusedAttribute)))
    let visible = interactive || (!compactCandidate && !projection.interactiveOnly)
    if visible {
      let ref = "e\(refOffset + records.count + 1)"
      let markOrigin = interactive ? markCandidate : nil
      let frame = projection.includeBounds || markOrigin != nil ? attrs.frame : nil
      let stored = StoredElement(
        el: el, role: role, enabled: enabled, secure: secure, inWebArea: inWeb,
        hostPid: hostPid, remoteBirths: &remoteBirths)
      var item: Object = [
        "role": role, "actions": actions, "settable": settable, "secure": secure,
        "inWebArea": inWeb, "enabled": nullable(enabled),
      ]
      if isFocused { item["isFocused"] = true }
      item["subrole"] = subrole
      item["title"] = title
      item["description"] = desc
      item["identifier"] = id
      item["value"] = value
      if projection.includeBounds { item["frame"] = frame?.json }
      var charCount: Int?
      var selectedRange: CFRange?
      if isTextElement {
        charCount = asAXInt(attrs[kAXNumberOfCharactersAttribute])
        selectedRange = axRange(attrs[kAXSelectedTextRangeAttribute])
        if let charCount { item["characterCount"] = charCount }
        if let r = selectedRange {
          item["selectedRange"] = ["location": r.location, "length": r.length]
          if r.length > 0, let rawSelected = attrs[kAXSelectedTextAttribute] as? String {
            let preview = truncatedUTF16(rawSelected, limit: 200)
            item["selectedText"] = preview.text
            if preview.truncated { item["selectedTextTruncated"] = true }
          }
        }
      }
      var rowCount: Int?
      var columnCount: Int?
      if isTableOrOutline {
        rowCount = asAXInt(attrs[kAXRowCountAttribute]) ?? attrs.count(kAXRowsAttribute)
        columnCount = asAXInt(attrs[kAXColumnCountAttribute]) ?? attrs.count(kAXColumnsAttribute)
        if let rowCount { item["rowCount"] = rowCount }
        if let columnCount { item["columnCount"] = columnCount }
      }
      var rowIndex: Int?
      var rowSelected: Bool?
      var rowDisclosing: Bool?
      var disclosureLevel: Int?
      if isRowOrCell {
        rowIndex = asAXInt(attrs[kAXIndexAttribute])
        rowSelected = attrs[kAXSelectedAttribute] as? Bool
        rowDisclosing = attrs[kAXDisclosingAttribute] as? Bool
        disclosureLevel = asAXInt(attrs[kAXDisclosureLevelAttribute])
        if let rowIndex { item["index"] = rowIndex }
        if let rowSelected { item["selected"] = rowSelected }
        if let rowDisclosing { item["disclosing"] = rowDisclosing }
        if let disclosureLevel { item["disclosureLevel"] = disclosureLevel }
      }
      if menu && role == kAXMenuItemRole {
        item["cmdChar"] = attrs[kAXMenuItemCmdCharAttribute] as? String
        item["cmdModifiers"] = attrs[kAXMenuItemCmdModifiersAttribute] as? NSNumber
        item["cmdVirtualKey"] = attrs[kAXMenuItemCmdVirtualKeyAttribute] as? NSNumber
        item["cmdGlyph"] = attrs[kAXMenuItemCmdGlyphAttribute] as? NSNumber
      }
      guard !expired() else { return false }
      projectedCount += 1
      if let markOrigin, let bounds = frame?.measuredRelative(to: markOrigin) {
        marks.append(ScreenshotMark(ref: ref, frame: bounds))
      }
      records.append(ObservedElement(ref: ref, stored: stored, fields: item))
      if !matchedEntries.isEmpty {
        let hit = WaitMatch(fields: item, element: .window(stored), visitedCount: visitedCount)
        for entry in matchedEntries {
          waitMatches[entry.index] = hit
          if entry.predicate.kind == "element_absent" {
            waitEliminated.insert(entry.index)
          } else {
            waitIndexCap = min(waitIndexCap, entry.index)
          }
        }
      }
      if isFocused { focusedRef = ref }
      if renderLines {
        lines.append(
          AXText.treeLine(
            ref: ref, role: role, fields: item, notificationContainer: notificationContainer,
            frame: projection.includeBounds ? frame : nil, indent: indent))
      }
    }
    return visible
  }
}
private let lazyWebHosts = BundleLookup<Bool>()

func supportsLazyWebAccessibility(_ app: NativeApp) -> Bool {
  if let family = BrowserFamily(app: app) { return family == .chromium }
  return lazyWebHosts.value(for: app) { _, url in
    guard let frameworks = url?.appendingPathComponent("Contents/Frameworks"),
      let entries = try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)
    else { return false }
    let renderers: Set<String> = [
      "Chromium Framework.framework", "Chromium Embedded Framework.framework",
      "Electron Framework.framework", "Google Chrome Framework.framework",
      "Brave Browser Framework.framework",
    ]
    return entries.contains(where: renderers.contains)
  }
}

func wakeLazyWebAccessibility(pid: pid_t) -> Bool {
  let app = appAX(pid)
  let keys = ["AXEnhancedUserInterface", "AXManualAccessibility"]
  let before = AXBatch(app, keys)
  var woke = false
  for key in keys {
    let result = AXUIElementSetAttributeValue(app, key as CFString, kCFBooleanTrue)
    if result == .success, before[key] as? Bool != true { woke = true }
  }
  return woke
}

extension Tree {
  func shouldRetryLazyWebAX(lazyHost: Bool) -> Bool {
    lazyHost && !rendererReady
      && !truncatedReasons.contains(.timeout)
      && (!hasWaitPredicates || hasUndecidedWaitPredicate)
  }

  @MainActor func scanned(root: AXUIElement, web: Bool) async throws -> Tree {
    let target = AXReference(wrappedValue: root)
    let focus = focused.map(AXReference.init)
    let mark = markWindow.map { (AXReference(wrappedValue: $0.root), $0.origin) }
    let seed = cachedPrefix.map { (AXReference(wrappedValue: $0.key), AXBatch.Seed($0.value)) }
    let retainPrefix = waitPrefix != nil
    return try await AXWorker.run {
      [
        projection, menu, renderLines, hostPid, waitPredicates, liveRef, waitIndexCap,
        refOffset, maxRecords, visitLimit, deadline, now, refreshEmptyWebArea
      ] in
      try Task.checkCancellation()
      var tree = Tree(
        projection: projection, focused: focus?.wrappedValue, menu: menu, renderLines: renderLines,
        markWindow: mark.map { ($0.0.wrappedValue, $0.1) }, hostPid: hostPid,
        liveRef: liveRef, waitPredicates: waitPredicates, waitIndexCap: waitIndexCap,
        refOffset: refOffset, maxRecords: maxRecords, visitLimit: visitLimit, deadline: deadline,
        now: now)
      tree.refreshEmptyWebArea = refreshEmptyWebArea
      if retainPrefix { tree.waitPrefix = [:] }
      for (key, batch) in seed { tree.cachedPrefix[key.wrappedValue] = batch.makeBatch() }
      tree.walk(target.wrappedValue, depth: 0, indent: 0, web: web)
      tree.scopeScan = nil
      return tree
    }
  }

  @MainActor func collect(
    root: AXUIElement, window: NativeWindow, web: Bool, manual: Bool,
    lazyWebWakeUntil: inout ContinuousClock.Instant?,
    isLazyHost: (NativeApp) -> Bool = supportsLazyWebAccessibility,
    readEmptyWebArea: @escaping @Sendable (AXUIElement) -> AXBatch = {
      AXBatch($0, [kAXLoadedAttribute, kAXChildrenAttribute])
    },
    wakeLazyAX: (pid_t) async -> Bool = { pid in
      await AXWorker.run { wakeLazyWebAccessibility(pid: pid) } ?? false
    }
  ) async throws -> Self {
    let lazyHost =
      !menu && window.role == kAXWindowRole && window.parentEl == nil
      && isLazyHost(window.app)
    let plainObserve = liveRef == nil && waitPredicates.isEmpty
    var base = self
    if lazyHost && (liveRef != nil || plainObserve) { base.refreshEmptyWebArea = readEmptyWebArea }
    var justWoke = false
    try Task.checkCancellation()
    if manual { justWoke = await wakeLazyAX(window.pid) }
    var tree = try await base.scanned(root: root, web: web)
    if !manual && tree.shouldRetryLazyWebAX(lazyHost: lazyHost),
      liveRef == nil || lazyWebWakeUntil == nil
    {
      justWoke = await wakeLazyAX(window.pid)
      if justWoke {
        tree = try await base.scanned(root: root, web: web)
      }
    }
    let strongRendererEvidence = lazyHost && (tree.emptyWebArea || window.document != nil)
    let windowExpectsWebArea = strongRendererEvidence || (lazyHost && tree.sawBrowserChrome)
    if tree.rendererReady {
      lazyWebWakeUntil = nil
    } else if justWoke && windowExpectsWebArea {
      lazyWebWakeUntil = self.now().advanced(by: .milliseconds(2500))
    }
    if let wakeUntil = lazyWebWakeUntil, !tree.rendererReady, windowExpectsWebArea,
      self.now() < wakeUntil, tree.shouldRetryLazyWebAX(lazyHost: lazyHost)
    {
      if tree.hasWaitPredicates {
        tree.lazyWebPending = true
      } else {
        // Cold Chromium/Brave renderer AXWebArea takes ~2.0s to materialize after
        // AXEnhancedUserInterface transitions 0 -> 1. Await AXWake on the main run loop so
        // AXObserver sources fire without blocking the main actor, bounded to 2.5s or deadline.
        let wake = AXWake()
        defer { wake.invalidate() }
        wake.setWatches(
          AXWatch.on(window.pid, appAX(window.pid), treeChanges)
            + AXWatch.on(axPid(window.el) ?? window.pid, window.el, treeChanges))
        let pollEnd = self.deadline.map { min($0, wakeUntil) } ?? wakeUntil
        while !tree.sawPopulatedWebArea && self.now() < pollEnd
          && tree.shouldRetryLazyWebAX(lazyHost: lazyHost)
        {
          let seen = wake.revision
          let stepEnd = min(pollEnd, self.now().advanced(by: .milliseconds(100)))
          try await wake.wait(after: seen, until: stepEnd)
          if let deadline = self.deadline, self.now() >= deadline { break }
          tree = try await scanned(root: root, web: web)
        }
        if !tree.sawPopulatedWebArea, let deadline = self.deadline, self.now() >= deadline {
          tree.truncation.record(.timeout)
        }
        if tree.sawPopulatedWebArea || self.now() >= wakeUntil {
          lazyWebWakeUntil = nil
        }
      }
    } else {
      if !windowExpectsWebArea {
        lazyWebWakeUntil = nil
      } else if let wakeUntil = lazyWebWakeUntil, self.now() >= wakeUntil {
        lazyWebWakeUntil = nil
      }
      // Expiry alone proves neither absence nor a unique live match.
      if tree.hasWaitPredicates && !tree.rendererReady && strongRendererEvidence {
        tree.lazyWebPending = true
      }
    }
    if plainObserve && lazyHost && !tree.rendererReady && windowExpectsWebArea {
      tree.truncation.record(.webContentNotReady)
    }
    try Task.checkCancellation()
    return tree
  }
}

func axWalkLimits(
  _ p: Object, defaultMaxDepth: Int = AXWalkDefaults.unfilteredMaxDepth
) throws -> (maxDepth: Int, maxElements: Int) {
  let maxDepth = try p.int("maxDepth", defaultMaxDepth)
  let maxElements = try p.int("maxElements", AXWalkDefaults.maxElements)
  guard (0...120).contains(maxDepth), (1...10000).contains(maxElements) else {
    throw RPCError(
      .invalidArgument, "maxDepth must be 0...120 and maxElements must be 1...10000.")
  }
  return (maxDepth, maxElements)
}
