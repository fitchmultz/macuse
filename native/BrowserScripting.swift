import AppKit
import Carbon

private typealias Descriptor = NSAppleEventDescriptor

private func code(_ text: String) -> FourCharCode {
  text.utf8.reduce(0) { ($0 << 8) | FourCharCode($1) }
}

enum BrowserFamily {
  case chromium, safari

  init?(app: NativeApp) {
    if app.bundleIdentifier == "com.apple.Safari" {
      self = .safari
      return
    }
    let chromiumIDs: Set<String> = [
      "com.brave.Browser", "com.brave.Browser.nightly", "com.google.Chrome",
      "com.google.Chrome.canary", "com.microsoft.edgemac", "com.vivaldi.Vivaldi",
      "company.thebrowser.Browser", "com.operasoftware.Opera",
    ]
    if let id = app.bundleIdentifier, chromiumIDs.contains(id) {
      self = .chromium
      return
    }
    guard let url = app.bundleURL, let bundle = Bundle(url: url),
      let definitions = bundle.urls(forResourcesWithExtension: "sdef", subdirectory: nil),
      definitions.contains(where: {
        guard let xml = try? XMLDocument(contentsOf: $0, options: [.nodeLoadExternalEntitiesNever])
        else { return false }
        return (try? xml.nodes(forXPath: "/dictionary/suite[@code='CrSu' or @name='Chromium Suite']"))
          .map { !$0.isEmpty } == true
      })
    else { return nil }
    self = .chromium
  }

  var tabClass: FourCharCode { code(self == .safari ? "bTab" : "CrTb") }
  var currentTab: FourCharCode { code(self == .safari ? "cTab" : "acTa") }
  var url: FourCharCode { code(self == .safari ? "pURL" : "URL ") }
}

enum AutomationPermission: String {
  case granted, denied, notDetermined = "not_determined", unavailable

  init(status: OSStatus) {
    switch Int(status) {
    case Int(noErr): self = .granted
    case errAEEventNotPermitted: self = .denied
    case errAEEventWouldRequireUserConsent: self = .notDetermined
    default: self = .unavailable
    }
  }
}

private let automationHint =
  "Enable the browser in System Settings > Privacy & Security > Automation > Macuse Helper. To request consent explicitly, call macuse_list with the browser's pid, includeWindows: false and promptAutomation: true."

final class BrowserOperation: @unchecked Sendable {
  let deadline: DispatchTime
  private let lock = NSLock()
  private var finished = false, sent = false
  private var resumeCancelled: (@Sendable () -> Void)?

  init(_ deadline: DispatchTime) { self.deadline = deadline }

  func check(mutating: Bool = false) throws {
    try lock.withLock {
      // The caller has already settled. Don't convert this into per-window
      // metadata and keep scanning after cancellation or the watchdog.
      guard !finished else { throw CancellationError() }
      guard DispatchTime.now() < deadline else {
        throw browserTimeout(dispatched: sent)
      }
      sent = sent || mutating
    }
  }

  // A wedged call cannot monopolize the RPC or start a mutation after timing out in the queue.
  func finish() -> Bool? {
    lock.withLock {
      guard !finished else { return nil }
      finished = true
      resumeCancelled = nil
      return sent
    }
  }

  func onCancel(_ resume: @escaping @Sendable () -> Void) {
    lock.withLock { resumeCancelled = resume }
    if Task.isCancelled { cancel() }
  }

  func cancel() {
    // Once navigation has been dispatched, only a reply or its deadline
    // can classify the outcome. Reads can detach from a blocking AppleEvent.
    let resume = lock.withLock { () -> (@Sendable () -> Void)? in
      guard !sent, let resumeCancelled else { return nil }
      finished = true
      self.resumeCancelled = nil
      return resumeCancelled
    }
    resume?()
  }
}

private func browserTimeout(dispatched: Bool) -> RPCError {
  RPCError(
    dispatched ? .unknownOutcome : .actionFailed,
    dispatched
      ? "Browser navigation was dispatched, but the browser did not confirm the outcome. Observe before retrying."
      : "Browser Automation did not respond before the deadline.")
}

private let browserQueue = DispatchQueue(label: "macuse.browser.apple-events")
private let automationPromptQueue = DispatchQueue(label: "macuse.browser.automation-prompt")

func browserWorkBudgetMs(
  prompt: Bool = false, requestDeadline: DispatchTime? = nil, now: DispatchTime = .now()
) -> Int? {
  let baseMs = prompt ? 30_000 : 4_000
  guard let requestDeadline else { return baseMs }
  guard requestDeadline.uptimeNanoseconds > now.uptimeNanoseconds else { return nil }
  let remainingMs = Int((requestDeadline.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000)
  guard remainingMs >= 1 else { return nil }
  return min(baseMs, remainingMs)
}

func browserWork<T>(
  prompt: Bool = false, requestDeadline: DispatchTime? = nil,
  _ work: @escaping @Sendable (BrowserOperation) throws -> T
) async -> (Result<T, Error>, Bool) {
  guard let budgetMs = browserWorkBudgetMs(prompt: prompt, requestDeadline: requestDeadline) else {
    return (.failure(browserTimeout(dispatched: false)), false)
  }
  let deadline = DispatchTime.now() + .milliseconds(budgetMs)
  let operation = BrowserOperation(deadline)
  return await withTaskCancellationHandler {
    await withCheckedContinuation { continuation in
      operation.onCancel { continuation.resume(returning: (.failure(CancellationError()), false)) }
      let queue = prompt ? automationPromptQueue : browserQueue
      queue.async {
        let result = Result {
          try operation.check()
          return try work(operation)
        }
        if let sent = operation.finish() { continuation.resume(returning: (result, sent)) }
      }
      DispatchQueue.global().asyncAfter(deadline: deadline) {
        if let sent = operation.finish() {
          continuation.resume(returning: (.failure(browserTimeout(dispatched: sent)), sent))
        }
      }
    }
  } onCancel: {
    operation.cancel()
  }
}

private func specifier(
  _ kind: FourCharCode, _ form: Int, _ selector: Descriptor, in container: Descriptor
) -> Descriptor {
  let record = Descriptor.record()
  record.setDescriptor(Descriptor(typeCode: kind), forKeyword: AEKeyword(keyAEDesiredClass))
  record.setDescriptor(Descriptor(enumCode: FourCharCode(form)), forKeyword: AEKeyword(keyAEKeyForm))
  record.setDescriptor(selector, forKeyword: AEKeyword(keyAEKeyData))
  record.setDescriptor(container, forKeyword: AEKeyword(keyAEContainer))
  return record.coerce(toDescriptorType: typeObjectSpecifier)!
}

private func property(_ key: FourCharCode, of object: Descriptor) -> Descriptor {
  specifier(typeProperty, formPropertyID, Descriptor(typeCode: key), in: object)
}

private func every(_ kind: FourCharCode, in object: Descriptor) -> Descriptor {
  let all = Descriptor(typeCode: FourCharCode(kAEAll))
  let ordinal = Descriptor(descriptorType: typeAbsoluteOrdinal, data: all.data)!
  return specifier(kind, formAbsolutePosition, ordinal, in: object)
}

private extension NSAppleEventDescriptor {
  var items: [Descriptor] {
    (0..<numberOfItems).compactMap { atIndex($0 + 1) }
  }

  var browserString: String? {
    descriptorType == typeType ? nil : stringValue
  }

  var qdBounds: CGRect? {
    if descriptorType == typeAEList, items.count == 4 {
      let edges = items.map { Int($0.int32Value) }
      return CGRect(x: edges[0], y: edges[1], width: edges[2] - edges[0], height: edges[3] - edges[1])
    }
    guard descriptorType == typeQDRectangle else { return nil }
    let bytes = data
    let stride = MemoryLayout<Int16>.size
    guard bytes.count == 4 * stride else { return nil }
    // typeQDRectangle is the native QuickDraw Rect layout: top, left, bottom, right.
    let edges = bytes.withUnsafeBytes { bytes in
      (0..<4).map { Int(bytes.loadUnaligned(fromByteOffset: $0 * stride, as: Int16.self)) }
    }
    return CGRect(x: edges[1], y: edges[0], width: edges[3] - edges[1], height: edges[2] - edges[0])
  }
}

private struct BrowserConnection {
  let pid: pid_t, birth: String, op: BrowserOperation
  var address: Descriptor { Descriptor(processIdentifier: pid) }

  func checkTarget() throws {
    try op.check()
    guard (try? processBirthToken(pid: pid)) == birth else {
      throw RPCError(.targetChanged, "Browser process identity changed.")
    }
  }

  func permission(prompt: Bool = false) throws -> AutomationPermission {
    try checkTarget()
    return AutomationPermission(
      status: AEDeterminePermissionToAutomateTarget(
        address.aeDesc, typeWildCard, typeWildCard, prompt))
  }

  @discardableResult func send(
    _ eventID: AEEventID, direct: Descriptor? = nil, arguments: [AEKeyword: Descriptor] = [:],
    mutating: Bool = false
  ) throws -> Descriptor {
    try checkTarget()
    let event = Descriptor(
      eventClass: kAECoreSuite, eventID: eventID, targetDescriptor: address,
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    if let direct { event.setParam(direct, forKeyword: AEKeyword(keyDirectObject)) }
    for (key, value) in arguments { event.setParam(value, forKeyword: key) }
    try op.check(mutating: mutating)
    var reply = AppleEvent()
    let remaining = op.deadline.uptimeNanoseconds
    let now = DispatchTime.now().uptimeNanoseconds
    let ticks = max(1, Int((remaining > now ? remaining - now : 0) * 60 / 1_000_000_000))
    let status = AESendMessage(
      event.aeDesc, &reply,
      AESendMode(kAEWaitReply | kAENeverInteract | kAEDontReconnect | kAEDoNotPromptForUserConsent),
      ticks)
    let response = Descriptor(aeDescNoCopy: &reply)
    let error = status == noErr
      ? response.paramDescriptor(forKeyword: AEKeyword(keyErrorNumber))?.int32Value ?? noErr : status
    switch Int(error) {
    case Int(noErr): return response.paramDescriptor(forKeyword: AEKeyword(keyDirectObject)) ?? Descriptor.null()
    case errAEEventNotPermitted, errAEEventWouldRequireUserConsent:
      throw RPCError(.permissionDenied, automationHint)
    case errAETimeout: throw browserTimeout(dispatched: mutating)
    default:
      throw RPCError(
        mutating && status != noErr ? .unknownOutcome : .actionFailed,
        "Browser AppleEvent returned error \(error).")
    }
  }

  func get(_ object: Descriptor) throws -> Descriptor {
    try send(kAEGetData, direct: object)
  }
}

struct BrowserWindowSignature {
  let index: Int, bounds: CGRect?, url: String?, title: String?
  let nativeTitle: String?, activeTabTitle: String?

  init(
    index: Int, bounds: CGRect?, url: String?, title: String?,
    nativeTitle: String? = nil, activeTabTitle: String? = nil
  ) {
    self.index = index
    self.bounds = bounds
    self.url = url
    self.title = title
    self.nativeTitle = nativeTitle
    self.activeTabTitle = activeTabTitle
  }

  private static func matchesAccessibleTitle(_ candidate: String, accessible axTitle: String) -> Bool {
    if candidate == axTitle { return true }
    guard !candidate.isEmpty else { return false }
    // Chromium AXTitle wraps the tab/window title with browser/channel/profile/alert segments
    // (prefix or suffix depending on locale/RTL), while NSWindow.title may also append audio glyphs.
    return [" - ", " – ", " — "].contains { sep in
      axTitle.hasPrefix(candidate + sep) || axTitle.hasSuffix(sep + candidate)
        || axTitle.contains(sep + candidate + sep)
    }
  }

  private func matchesTitle(_ target: Self) -> Bool {
    guard let title else { return false }
    // Prefer WindowServer kCGWindowName (same NSWindow.title source as AppleScript pName) when available.
    if let native = target.nativeTitle, !native.isEmpty {
      return title == native
    }
    guard let axTitle = target.title else { return false }
    if Self.matchesAccessibleTitle(title, accessible: axTitle) { return true }
    // When audio/status glyphs decorate NSWindow.title (e.g. "Example 🔊"), Chromium AXTitle
    // formats from the underlying active tab title (e.g. "Example - Audio playing - Google Chrome").
    if let tabTitle = activeTabTitle, !tabTitle.isEmpty,
      Self.matchesAccessibleTitle(tabTitle, accessible: axTitle)
    {
      return true
    }
    return false
  }

  func matchesContent(_ target: Self) -> Bool {
    guard let bounds, let other = target.bounds,
      let url, url == target.url, matchesTitle(target)
    else { return false }
    // QD rectangles store signed integer edges; AX and CG frames use logical points.
    return zip(
      [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY],
      [other.minX, other.minY, other.maxX, other.maxY]
    ).allSatisfy { abs($0 - $1) <= 2 }
  }
}

func correlatedBrowserWindow(_ target: BrowserWindowSignature, _ candidates: [BrowserWindowSignature])
  throws -> Int
{
  // Scripting also sees windows on other Spaces. Its index cannot break a tie in the on-screen inventory.
  let matching = candidates.indices.filter { candidates[$0].matchesContent(target) }
  guard matching.count < 2 else {
    throw RPCError(.ambiguousTarget, "More than one browser scripting window matches the pinned window.")
  }
  guard let match = matching.first, candidates[match].index == target.index else {
    throw RPCError(.targetChanged, "Could not correlate the pinned window with browser scripting. Observe again.")
  }
  return match
}

private struct BrowserWindowTarget {
  let window: NativeWindow, siblings: [NativeWindow]

  func orderedIDs(_ op: BrowserOperation) throws -> [CGWindowID] {
    let standardIDs = try Set(siblings.compactMap { sibling in
      try op.check()
      return sibling.role == kAXWindowRole && sibling.parentEl == nil
        && ax(sibling.el, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole
        ? sibling.id : nil
    })
    try op.check()
    return CGEntry.inventory(onlyOnScreen: true).filter {
      $0.pid == window.pid && $0.layer == 0 && $0.onScreen && standardIDs.contains($0.id)
    }.map(\.id)
  }

  func checkIdentity(_ op: BrowserOperation) throws {
    try op.check()
    guard (try? processBirthToken(pid: window.pid)) == window.birth, let id = window.id,
      let live = try Discovery().windows(window.app, check: { try op.check() }).first(where: { $0.id == id }),
      sameWindow(live, window), live.frame == window.frame,
      live.document == window.document, live.title == window.title,
      live.cg?.name == window.cg?.name
    else { throw RPCError(.targetChanged, "Browser window identity or content changed. Observe again.") }
  }
}

private struct BrowserWindowCatalog {
  let connection: BrowserConnection, family: BrowserFamily
  let windows: [Descriptor]
  let signatures: [BrowserWindowSignature]

  init(_ connection: BrowserConnection, family: BrowserFamily) throws {
    self.connection = connection
    self.family = family
    if family == .chromium {
      windows = try connection.get(every(cWindow, in: .null())).items
      signatures = try windows.map { try Self.signature($0, connection: connection, family: family) }
    } else {
      windows = []
      signatures = []
    }
  }

  func resolve(_ target: BrowserWindowTarget) throws -> Descriptor {
    let w = target.window
    guard w.role == kAXWindowRole, w.parentEl == nil, let id = w.id else {
      throw RPCError(.targetChanged, "Browser scripting requires a window with a verified window ID.")
    }
    if family == .safari {
      let window = specifier(cWindow, formUniqueID, Descriptor(int32: Int32(bitPattern: id)), in: .null())
      let liveID = try connection.get(property(pID, of: window)).int32Value
      guard UInt32(bitPattern: liveID) == id else {
        throw RPCError(.targetChanged, "Safari scripting window ID did not match the pinned window.")
      }
      return window
    }
    let order = try target.orderedIDs(connection.op)
    guard let index = order.firstIndex(of: id) else {
      throw RPCError(.targetChanged, "Chromium scripting requires an on-screen standard window.")
    }
    let signature = BrowserWindowSignature(
      index: index + 1, bounds: w.frame, url: w.document, title: w.title,
      nativeTitle: w.cg?.name.flatMap { $0.isEmpty ? nil : $0 })
    let window = windows[try correlatedBrowserWindow(signature, signatures)]
    let sessionID = try connection.get(property(pID, of: window))
    guard sessionID.browserString?.isEmpty == false else {
      throw RPCError(.targetChanged, "Chromium window did not supply a scripting ID.")
    }
    let pinned = specifier(cWindow, formUniqueID, sessionID, in: .null())
    let live = try Self.signature(pinned, connection: connection, family: family)
    guard live.matchesContent(signature), live.index == signature.index,
      try target.orderedIDs(connection.op) == order
    else {
      throw RPCError(.targetChanged, "Browser window order or content changed. Observe again.")
    }
    return pinned
  }

  private static func signature(
    _ window: Descriptor, connection: BrowserConnection, family: BrowserFamily
  ) throws -> BrowserWindowSignature {
    let active = property(family.currentTab, of: window)
    return try BrowserWindowSignature(
      index: Int(connection.get(property(pIndex, of: window)).int32Value),
      bounds: connection.get(property(pBounds, of: window)).qdBounds,
      url: connection.get(property(family.url, of: active)).browserString,
      title: connection.get(property(pName, of: window)).browserString,
      activeTabTitle: family == .chromium
        ? connection.get(property(pName, of: active)).browserString : nil)
  }

  func metadata(_ window: Descriptor) throws -> Object {
    let active = property(family.currentTab, of: window)
    let index = family == .safari ? property(pIndex, of: active) : property(code("acTI"), of: window)
    let selected = try connection.get(index).int32Value
    let tabs = try connection.get(every(family.tabClass, in: window)).items
    guard tabs.isEmpty || (1...tabs.count).contains(Int(selected)) else {
      throw RPCError(.targetChanged, "The browser tab selection changed during discovery.")
    }
    let result = try tabs.enumerated().map { i, tab in
      try [
        "title": nullable(connection.get(property(pName, of: tab)).browserString),
        "url": nullable(connection.get(property(family.url, of: tab)).browserString),
        "selected": i + 1 == Int(selected), "index": i + 1,
      ] as Object
    }
    guard try connection.get(index).int32Value == selected else {
      throw RPCError(.targetChanged, "The browser tab selection changed during discovery.")
    }
    return [
      "source": "applescript", "automationPermission": AutomationPermission.granted.rawValue,
      "url": nullable(result.first { $0["selected"] as? Bool == true }?["url"]),
      "urlSource": "applescript", "tabs": result,
    ]
  }

  func navigate(_ window: Descriptor, to url: URL, newTab: Bool, validate: () throws -> Void) throws {
    let value = Descriptor(string: url.absoluteString)
    if newTab {
      let position = Descriptor.record()
      position.setDescriptor(every(family.tabClass, in: window), forKeyword: AEKeyword(keyAEObject))
      position.setDescriptor(Descriptor(enumCode: FourCharCode(kAEEnd)), forKeyword: AEKeyword(keyAEPosition))
      let properties = Descriptor.record()
      properties.setDescriptor(value, forKeyword: family.url)
      try validate()
      try connection.send(
        kAECreateElement,
        arguments: [
          AEKeyword(keyAEObjectClass): Descriptor(typeCode: family.tabClass),
          AEKeyword(keyAEInsertHere): position.coerce(toDescriptorType: typeInsertionLoc)!,
          AEKeyword(keyAEPropData): properties,
        ], mutating: true)
    } else {
      let active = property(family.currentTab, of: window)
      try validate()
      try connection.send(
        kAESetData, direct: property(family.url, of: active), arguments: [AEKeyword(keyAEData): value],
        mutating: true)
    }
  }
}

@MainActor func browserAutomationPermissionReport(
  _ apps: [NativeApp], prompt: Bool, requestDeadline: DispatchTime? = nil
) async throws -> Object {
  let (result, _) = await browserWork(prompt: prompt, requestDeadline: requestDeadline) { op in
    let entries = try apps.compactMap { app -> Object? in
      try op.check()
      guard BrowserFamily(app: app) != nil else { return nil }
      let pid = app.processIdentifier
      let status = (try? BrowserConnection(pid: pid, birth: processBirthToken(pid: pid), op: op)
        .permission(prompt: prompt)) ?? .unavailable
      return [
        "pid": pid, "bundleId": nullable(app.bundleIdentifier), "status": status.rawValue,
        "hint": nullable(status == .granted ? nil : automationHint),
      ]
    }
    try op.check()
    return entries
  }
  try Task.checkCancellation()
  switch result {
  case .success(let entries): return ["automation": entries]
  case .failure(let error): return ["automationError": errorFor(error).json]
  }
}

// Only a pending consent decision gets the longer prompt budget. Never retry
// AppleEvents or hold the scripting queue while macOS waits for the user.
func browserPermission(
  promptOnFirstUse: Bool, requestDeadline: DispatchTime?,
  check: @escaping @Sendable (BrowserOperation, Bool) throws -> AutomationPermission
) async throws -> AutomationPermission {
  let (preflight, _) = await browserWork(requestDeadline: requestDeadline) { try check($0, false) }
  let status = try preflight.get()
  guard status == .notDetermined, promptOnFirstUse else { return status }
  try Task.checkCancellation()
  let (answer, _) = await browserWork(prompt: true, requestDeadline: requestDeadline) {
    try check($0, true)
  }
  return try answer.get()
}

private func browserPermission(
  _ w: NativeWindow, promptOnFirstUse: Bool, requestDeadline: DispatchTime?
) async throws -> AutomationPermission {
  try await browserPermission(promptOnFirstUse: promptOnFirstUse, requestDeadline: requestDeadline) {
    try BrowserConnection(pid: w.pid, birth: w.birth, op: $0).permission(prompt: $1)
  }
}

@MainActor func scriptedBrowserMetadata(
  for windows: [NativeWindow], siblings: [NativeWindow],
  promptOnFirstUse: Bool = PermissionPrompt.onUse == .firstUse, requestDeadline: DispatchTime? = nil
) async throws -> [CGWindowID: Object] {
  guard let first = windows.first(where: { $0.id != nil && $0.role == kAXWindowRole }),
    let family = BrowserFamily(app: first.app)
  else { return [:] }
  func allWindows(_ info: Object) -> [CGWindowID: Object] {
    Dictionary(uniqueKeysWithValues: Set(windows.compactMap(\.id)).map { ($0, info) })
  }
  let permission: AutomationPermission
  do {
    permission = try await browserPermission(
      first, promptOnFirstUse: promptOnFirstUse, requestDeadline: requestDeadline)
  } catch {
    try Task.checkCancellation()
    return allWindows(["automationError": errorFor(error).json])
  }
  guard permission == .granted else {
    return allWindows(["automationPermission": permission.rawValue, "automationHint": automationHint])
  }
  let (result, _) = await browserWork(requestDeadline: requestDeadline) { op -> [CGWindowID: Object] in
    let connection = BrowserConnection(pid: first.pid, birth: first.birth, op: op)
    let catalog = try BrowserWindowCatalog(connection, family: family)
    var result = [CGWindowID: Object]()
    for window in windows {
      try op.check()
      guard let id = window.id, window.role == kAXWindowRole else { continue }
      let target = BrowserWindowTarget(window: window, siblings: siblings)
      do {
        let scriptWindow = try catalog.resolve(target)
        let metadata = try catalog.metadata(scriptWindow)
        try target.checkIdentity(op)
        result[id] = metadata
      } catch let error as RPCError {
        result[id] = [
          "automationPermission": permission.rawValue, "automationError": error.json,
        ]
      }
    }
    return result
  }
  try Task.checkCancellation()
  if case .failure(let error) = result {
    return allWindows(["automationError": errorFor(error).json])
  }
  return (try? result.get()) ?? [:]
}

@MainActor func navigateBrowserWindow(
  _ w: NativeWindow, url: URL, newTab: Bool, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  guard let family = BrowserFamily(app: w.app), w.role == kAXWindowRole, w.parentEl == nil else {
    throw RPCError(.unsupportedAction, "Pinned navigation requires a scriptable Safari or Chromium browser window.")
  }
  guard try await browserPermission(
    w, promptOnFirstUse: PermissionPrompt.onUse == .firstUse, requestDeadline: requestDeadline
  ) == .granted else {
    throw RPCError(.permissionDenied, automationHint)
  }
  let (result, sent) = await browserWork(requestDeadline: requestDeadline) { op in
    let connection = BrowserConnection(pid: w.pid, birth: w.birth, op: op)
    let siblings = try Discovery().windows(w.app, check: { try op.check() })
    let target = BrowserWindowTarget(window: w, siblings: siblings)
    let catalog = try BrowserWindowCatalog(connection, family: family)
    let pinned = try catalog.resolve(target)
    try catalog.navigate(pinned, to: url, newTab: newTab) { try target.checkIdentity(op) }
  }
  dispatch.sent = sent
  try result.get()
  return ["windowId": nullable(w.id), "url": url.absoluteString, "newTab": newTab, "verified": false]
}
