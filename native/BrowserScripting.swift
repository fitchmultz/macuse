import AppKit
import Carbon
import os

private typealias Descriptor = NSAppleEventDescriptor

private func code(_ text: String) -> FourCharCode {
  text.utf8.reduce(0) { ($0 << 8) | FourCharCode($1) }
}

/// Store misses too: most applications have no browser scripting dictionary.
final class BundleLookup<Value: Sendable>: Sendable {
  private struct Identity: Hashable, Sendable {
    let id: String?, url: URL?
  }
  private let entries = OSAllocatedUnfairLock<[Identity: Value]>(initialState: [:])

  func value(for app: NativeApp, detect: (String?, URL?) -> Value) -> Value {
    let key = Identity(id: app.bundleIdentifier, url: app.bundleURL)
    if let cached = entries.withLock({ $0[key] }) { return cached }
    let result = detect(key.id, key.url)
    return entries.withLock { state in
      if let cached = state[key] { return cached }
      state.updateValue(result, forKey: key)
      return result
    }
  }
}

enum BrowserFamily {
  case chromium, safari

  static let linkedBundleIDs: Set<String> = ["com.brave.Browser", "com.google.Chrome"]
  private static let cache = BundleLookup<BrowserFamily?>()

  init?(app: NativeApp) {
    guard let family = Self.cache.value(for: app, detect: Self.detect) else { return nil }
    self = family
  }

  private static func detect(id: String?, url: URL?) -> Self? {
    if id == "com.apple.Safari" || id == "com.apple.SafariTechnologyPreview" { return .safari }
    let chromiumIDs = linkedBundleIDs.union([
      "com.brave.Browser.nightly",
      "com.google.Chrome.canary", "com.microsoft.edgemac", "com.vivaldi.Vivaldi",
      "company.thebrowser.Browser", "com.operasoftware.Opera",
    ])
    if let id, chromiumIDs.contains(id) { return .chromium }
    guard let url, let bundle = Bundle(url: url),
      let definitions = bundle.urls(forResourcesWithExtension: "sdef", subdirectory: nil),
      definitions.contains(where: {
        guard let xml = try? XMLDocument(contentsOf: $0, options: [.nodeLoadExternalEntitiesNever])
        else { return false }
        return (try? xml.nodes(forXPath: "/dictionary/suite[@code='CrSu' or @name='Chromium Suite']"))
          .map { !$0.isEmpty } == true
      })
    else { return nil }
    return .chromium
  }

  var tabClass: FourCharCode { code(self == .safari ? "bTab" : "CrTb") }
  var currentTab: FourCharCode { code(self == .safari ? "cTab" : "acTa") }
  var url: FourCharCode { code(self == .safari ? "pURL" : "URL ") }

  // Safari.sdef's do JavaScript takes source directly and the tab as "in".
  // Chromium's scripting.sdef reverses them: execute <tab> javascript <source>.
  func pageEvent(
    target: NSAppleEventDescriptor, tab: NSAppleEventDescriptor, script: String
  ) -> NSAppleEventDescriptor {
    let source = Descriptor(string: script)
    let event = Descriptor(
      eventClass: code(self == .safari ? "sfri" : "CrSu"),
      eventID: code(self == .safari ? "dojs" : "ExJa"), targetDescriptor: target,
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    event.setParam(self == .safari ? source : tab, forKeyword: AEKeyword(keyDirectObject))
    event.setParam(self == .safari ? tab : source, forKeyword: code(self == .safari ? "dcnm" : "JvSc"))
    return event
  }

  // Browser script errors, not OSStatus: Safari dojs (8) and Chromium
  // chrome/browser/ui/cocoa/applescript/error_applescript.h (12 and 13).
  func pagePermissionHint(_ error: Int) -> String? {
    switch (self, error) {
    case (.safari, 8):
      return "Enable Safari > Settings > Advanced > Show features for web developers, "
        + "then Settings > Developer > Allow JavaScript from Apple Events."
    case (.chromium, 12):
      return "Use linked Chrome or Brave tabs without Apple Events or on-screen windows: "
        + "macuse_list({ includeBrowserTabs: true, includeWindows: false, includeApps: false }). "
        + "Link a profile with /macuse-setup or node tools/macuse.mjs browser install. "
        + "For Apple Events, enable View > Developer > Allow JavaScript from Apple Events."
    case (.chromium, 13):
      return "The browser's developer tools policy prevents JavaScript on this page."
    default: return nil
    }
  }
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

private let browserNotRunning = RPCError(.targetNotFound, "Browser is no longer running.")

final class BrowserOperation: Sendable {
  private struct State: Sendable {
    var finished = false
    var sent = false
    var resumeCancelled: (@Sendable () -> Void)?
  }

  let deadline: DispatchTime
  private let state = OSAllocatedUnfairLock(initialState: State())

  init(_ deadline: DispatchTime) { self.deadline = deadline }

  func check(mutating: Bool = false) throws {
    try state.withLock { state in
      // The caller has already settled. Don't convert this into per-window
      // metadata and keep scanning after cancellation or the watchdog.
      guard !state.finished else { throw CancellationError() }
      guard DispatchTime.now() < deadline else {
        throw browserTimeout(dispatched: state.sent)
      }
      state.sent = state.sent || mutating
    }
  }

  func checkTarget(pid: pid_t, birth: String, mutating: Bool = false) throws {
    try check()
    guard (try? processBirthToken(pid: pid)) == birth else {
      if !processExists(pid) { throw browserNotRunning }
      throw RPCError(.targetChanged, "Browser process identity changed.")
    }
    // Only commit dispatch evidence once the process pin is verified and the event is ready.
    try check(mutating: mutating)
  }

  // A wedged call cannot monopolize the RPC or start a mutation after timing out in the queue.
  func finish() -> Bool? {
    state.withLock { state in
      guard !state.finished else { return nil }
      state.finished = true
      state.resumeCancelled = nil
      return state.sent
    }
  }

  func onCancel(_ resume: @escaping @Sendable () -> Void) {
    let installed = state.withLock { state -> Bool in
      guard !state.finished else { return false }
      state.resumeCancelled = resume
      return true
    }
    if installed && Task.isCancelled { cancel() }
  }

  func cancel() {
    // Once a mutation has been dispatched, only a reply or its deadline
    // can classify the outcome. Reads can detach from a blocking AppleEvent.
    let resume = state.withLock { state -> (@Sendable () -> Void)? in
      guard !state.sent, !state.finished, let resumeCancelled = state.resumeCancelled else {
        return nil
      }
      state.finished = true
      state.resumeCancelled = nil
      return resumeCancelled
    }
    resume?()
  }
}

private func browserTimeout(dispatched: Bool) -> RPCError {
  RPCError(
    dispatched ? .unknownOutcome : .actionFailed,
    dispatched
      ? "The browser did not confirm the dispatched action. Observe before retrying."
      : "Browser Automation did not respond before the deadline.")
}

func browserTargetError(_ error: Int) -> RPCError? {
  switch error {
  case errAENoSuchObject:
    return RPCError(.targetNotFound, "Browser tab or window no longer exists. List tabs again.")
  case errAEIllegalIndex:
    return RPCError(.targetNotFound, "No tab at the requested tabIndex. List tabs again.")
  case procNotFound: return browserNotRunning
  default: return nil
  }
}

func browserPageReply(_ value: NSAppleEventDescriptor, mutating: Bool) throws -> String {
  // A page may have navigated away after the action, before returning its JSON.
  guard let text = value.browserString, !text.isEmpty else {
    throw RPCError(mutating ? .unknownOutcome : .actionFailed,
      "The browser returned no page result. Observe the tab before retrying.")
  }
  return text
}

private let browserQueue = DispatchQueue(
  label: "macuse.browser.apple-events", qos: .userInitiated,
  attributes: .concurrent, autoreleaseFrequency: .workItem)
private let automationPromptQueue = DispatchQueue(
  label: "macuse.browser.automation-prompt", autoreleaseFrequency: .workItem)

func browserWorkBudgetMs(
  prompt: Bool = false, requestDeadline: DispatchTime? = nil, now: DispatchTime = .now()
) -> Int? {
  let baseMs = prompt ? 30_000 : 4_000
  guard let requestDeadline else { return baseMs }
  guard requestDeadline.uptimeNanoseconds > now.uptimeNanoseconds else { return nil }
  let remainingMs = Int((requestDeadline.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000)
  guard remainingMs >= 1 else { return nil }
  return prompt ? min(baseMs, remainingMs) : remainingMs
}

func browserTimeoutTicks(until deadline: DispatchTime, now: DispatchTime = .now()) -> Int {
  let end = deadline.uptimeNanoseconds, start = now.uptimeNanoseconds
  let nanos = end > start ? end - start : 0
  // A distant deadline fits in ticks, but its nanoseconds times 60 can overflow UInt64.
  let ticks = UInt64(1_000_000_000).dividingFullWidth(nanos.multipliedFullWidth(by: 60)).quotient
  return max(1, Int(ticks))
}

func browserWork<T: Sendable>(
  prompt: Bool = false, requestDeadline: DispatchTime? = nil,
  _ work: @escaping @Sendable (BrowserOperation) throws -> T
) async -> (Result<T, Error>, Bool) {
  guard let budgetMs = browserWorkBudgetMs(prompt: prompt, requestDeadline: requestDeadline) else {
    return (.failure(browserTimeout(dispatched: false)), false)
  }
  let deadline = DispatchTime.now() + .milliseconds(budgetMs)
  let operation = BrowserOperation(deadline)
  // DispatchSourceTimer releases its handler immediately on cancel, unlike DispatchWorkItem
  // scheduled with asyncAfter (which libdispatch retains until the deadline expires).
  var timer: DispatchSourceTimer?
  defer { timer?.cancel() }
  return await withTaskCancellationHandler {
    await withCheckedContinuation { continuation in
      operation.onCancel { continuation.resume(returning: (.failure(CancellationError()), false)) }
      let source = DispatchSource.makeTimerSource(queue: .global())
      source.schedule(deadline: deadline)
      source.setEventHandler {
        if let sent = operation.finish() {
          continuation.resume(returning: (.failure(browserTimeout(dispatched: sent)), sent))
        }
      }
      timer = source
      source.resume()
      let queue = prompt ? automationPromptQueue : browserQueue
      queue.async {
        let result: Result<T, Error> = autoreleasepool {
          Result {
            try operation.check()
            return try work(operation)
          }
        }
        if let sent = operation.finish() { continuation.resume(returning: (result, sent)) }
      }
    }
  } onCancel: {
    operation.cancel()
  }
}

private func specifier(
  _ kind: FourCharCode, _ form: Int, _ selector: Descriptor, in container: Descriptor
) throws -> Descriptor {
  let record = Descriptor.record()
  record.setDescriptor(Descriptor(typeCode: kind), forKeyword: AEKeyword(keyAEDesiredClass))
  record.setDescriptor(Descriptor(enumCode: FourCharCode(form)), forKeyword: AEKeyword(keyAEKeyForm))
  record.setDescriptor(selector, forKeyword: AEKeyword(keyAEKeyData))
  record.setDescriptor(container, forKeyword: AEKeyword(keyAEContainer))
  guard let coerced = record.coerce(toDescriptorType: typeObjectSpecifier) else {
    throw RPCError(.actionFailed, "Failed to build AppleEvent object specifier.")
  }
  return coerced
}

private func property(_ key: FourCharCode, of object: Descriptor) throws -> Descriptor {
  try specifier(typeProperty, formPropertyID, Descriptor(typeCode: key), in: object)
}

private func every(_ kind: FourCharCode, in object: Descriptor) throws -> Descriptor {
  let all = Descriptor(typeCode: FourCharCode(kAEAll))
  guard let ordinal = Descriptor(descriptorType: typeAbsoluteOrdinal, data: all.data) else {
    throw RPCError(.actionFailed, "Failed to build AppleEvent ordinal descriptor.")
  }
  return try specifier(kind, formAbsolutePosition, ordinal, in: object)
}

private extension NSAppleEventDescriptor {
  var items: [Descriptor] {
    guard numberOfItems > 0 else { return [] }
    return (0..<numberOfItems).compactMap { atIndex($0 + 1) }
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

private final class GrantedAutomationCache: Sendable {
  static let shared = GrantedAutomationCache()
  private let granted = OSAllocatedUnfairLock<[String: DispatchTime]>(initialState: [:])
  private let ttl: DispatchTimeInterval = .seconds(15)
  private let maxEntries = 128

  func isGranted(pid: pid_t, birth: String) -> Bool {
    let key = "\(pid):\(birth)"
    let now = DispatchTime.now()
    return granted.withLock { entries in
      guard let expiry = entries[key] else { return false }
      if now < expiry { return true }
      entries.removeValue(forKey: key)
      return false
    }
  }

  func markGranted(pid: pid_t, birth: String) {
    let key = "\(pid):\(birth)"
    let now = DispatchTime.now()
    let expiry = now + ttl
    granted.withLock { entries in
      entries = entries.filter { now < $0.value }
      if entries[key] == nil, entries.count >= maxEntries,
        let oldest = entries.min(by: { $0.value < $1.value })?.key
      {
        entries.removeValue(forKey: oldest)
      }
      entries[key] = expiry
    }
  }

  func invalidate(pid: pid_t, birth: String) {
    _ = granted.withLock { $0.removeValue(forKey: "\(pid):\(birth)") }
  }
}

private struct BrowserConnection {
  let pid: pid_t, birth: String, op: BrowserOperation
  var address: Descriptor { Descriptor(processIdentifier: pid) }

  func permission(prompt: Bool = false) throws -> AutomationPermission {
    try op.checkTarget(pid: pid, birth: birth)
    if !prompt && GrantedAutomationCache.shared.isGranted(pid: pid, birth: birth) {
      return .granted
    }
    let target = address
    let result = try withExtendedLifetime(target) { () throws -> OSStatus in
      guard let targetDesc = target.aeDesc else {
        throw RPCError(.actionFailed, "Failed to encode browser target descriptor.")
      }
      return AEDeterminePermissionToAutomateTarget(targetDesc, typeWildCard, typeWildCard, prompt)
    }
    if let failure = browserTargetError(Int(result)) { throw failure }
    let status = AutomationPermission(status: result)
    if status == .granted {
      GrantedAutomationCache.shared.markGranted(pid: pid, birth: birth)
    } else {
      GrantedAutomationCache.shared.invalidate(pid: pid, birth: birth)
    }
    return status
  }

  @discardableResult func send(
    _ eventID: AEEventID, direct: Descriptor? = nil, arguments: [AEKeyword: Descriptor] = [:],
    mutating: Bool = false, eventClass: AEEventClass = kAECoreSuite
  ) throws -> Descriptor {
    let event = Descriptor(
      eventClass: eventClass, eventID: eventID, targetDescriptor: address,
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    if let direct { event.setParam(direct, forKeyword: AEKeyword(keyDirectObject)) }
    for (key, value) in arguments { event.setParam(value, forKeyword: key) }
    return try send(event, mutating: mutating)
  }

  func send(_ event: Descriptor, mutating: Bool, page: BrowserFamily? = nil) throws -> Descriptor {
    var reply = AppleEvent()
    AEInitializeDesc(&reply)
    defer { AEDisposeDesc(&reply) }
    let ticks = browserTimeoutTicks(until: op.deadline)
    try op.checkTarget(pid: pid, birth: birth, mutating: mutating)
    let status = try withExtendedLifetime(event) { () throws -> OSStatus in
      guard let eventDesc = event.aeDesc else {
        throw RPCError(.actionFailed, "Failed to encode browser AppleEvent.")
      }
      return AESendMessage(
        eventDesc, &reply,
        AESendMode(kAEWaitReply | kAENeverInteract | kAEDontReconnect | kAEDoNotPromptForUserConsent),
        ticks)
    }
    var error: Int32 = status
    if status == noErr {
      var errorDesc = AEDesc()
      AEInitializeDesc(&errorDesc)
      defer { AEDisposeDesc(&errorDesc) }
      if AEGetParamDesc(&reply, AEKeyword(keyErrorNumber), typeSInt32, &errorDesc) == noErr {
        var codeValue: Int32 = 0
        let bytes = AEGetDescDataSize(&errorDesc)
        if bytes == MemoryLayout<Int32>.size,
          AEGetDescData(&errorDesc, &codeValue, bytes) == noErr
        {
          error = codeValue
        }
      }
    }
    switch Int(error) {
    case Int(noErr):
      var direct = AEDesc()
      AEInitializeDesc(&direct)
      if AEGetParamDesc(&reply, AEKeyword(keyDirectObject), typeWildCard, &direct) == noErr {
        return Descriptor(aeDescNoCopy: &direct)
      }
      AEDisposeDesc(&direct)
      return Descriptor.null()
    case errAEEventNotPermitted, errAEEventWouldRequireUserConsent:
      throw RPCError(.permissionDenied, automationHint)
    case errAETimeout: throw browserTimeout(dispatched: mutating)
    default:
      if let failure = browserTargetError(Int(error)) { throw failure }
      if status == noErr, let hint = page?.pagePermissionHint(Int(error)) {
        throw RPCError(.permissionDenied, hint)
      }
      throw RPCError(
        mutating && (status != noErr || page != nil) ? .unknownOutcome : .actionFailed,
        "Browser AppleEvent returned error \(error).")
    }
  }

  func get(_ object: Descriptor) throws -> Descriptor {
    try send(kAEGetData, direct: object)
  }

  func column(_ key: FourCharCode, of objects: Descriptor, count: Int? = nil) throws -> [Descriptor] {
    let result = try get(property(key, of: objects))
    let values = result.items
    guard result.descriptorType == typeAEList, values.count == result.numberOfItems,
      count == nil || values.count == count,
      values.allSatisfy({ $0.descriptorType != typeAERecord && $0.descriptorType != typeObjectSpecifier
        && ($0.descriptorType != typeAEList || key == pBounds) })
    else { throw RPCError(.actionFailed, "Browser returned inconsistent property lists.") }
    return values
  }

  func withScalarFallback<T>(_ bulk: () throws -> T, scalar: () throws -> T) throws -> T {
    do { return try bulk() }
    catch let error as RPCError where error.code == .actionFailed {
      try op.check()
      return try scalar()
    }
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
  guard let match = matching.first else {
    throw RPCError(.targetChanged, "Could not correlate the pinned window with browser scripting. Observe again.")
  }
  return match
}

private struct BrowserWindowTarget {
  let window: NativeWindow

  func checkIdentity(_ op: BrowserOperation) throws {
    try op.check()
    let live = AXBatch(window.el, AXBatch.geometry + [kAXDocumentAttribute, kAXTitleAttribute])
    try op.check()
    guard (try? processBirthToken(pid: window.pid)) == window.birth, let id = window.id,
      let cg = CGEntry.pinned(id), cg.pid == window.pid,
      axWindowId(for: window.el) == id,
      live.frame == window.frame, live[kAXDocumentAttribute] as? String == window.document,
      live[kAXTitleAttribute] as? String == window.title, cg.name == window.cg?.name
    else { throw RPCError(.targetChanged, "Browser window identity or content changed. Observe again.") }
  }
}

private struct BrowserWindowCatalog {
  let connection: BrowserConnection, family: BrowserFamily
  private struct Entry {
    let id: Descriptor
    let signature: BrowserWindowSignature
    let mode: String?
  }
  private let entries: [Entry]

  init(_ connection: BrowserConnection, family: BrowserFamily) throws {
    self.connection = connection
    self.family = family
    guard family == .chromium else { entries = []; return }
    let all = try every(cWindow, in: .null())
    entries = try connection.withScalarFallback {
      let ids = try connection.column(pID, of: all)
      let names = try connection.column(pName, of: all, count: ids.count)
      let bounds = try connection.column(pBounds, of: all, count: ids.count)
      let modes = try connection.column(code("mode"), of: all, count: ids.count)
      let active = try property(family.currentTab, of: all)
      let urls = try connection.column(family.url, of: active, count: ids.count)
      let titles = try connection.column(pName, of: active, count: ids.count)
      return try ids.indices.map { i in
        guard ids[i].browserString?.isEmpty == false, let name = names[i].browserString,
          let rect = bounds[i].qdBounds,
          let mode = modes[i].browserString, let url = urls[i].browserString,
          let title = titles[i].browserString
        else { throw RPCError(.actionFailed, "Unexpected browser window property type.") }
        return Entry(id: ids[i], signature: BrowserWindowSignature(
          index: 0, bounds: rect, url: url, title: name,
          activeTabTitle: title), mode: mode)
      }
    } scalar: {
      try connection.get(all).items.map { window in
        try Entry(id: connection.get(property(pID, of: window)),
          signature: Self.signature(window, connection: connection, family: family),
          mode: try? connection.get(property(code("mode"), of: window)).browserString)
      }
    }
  }

  func resolve(_ target: BrowserWindowTarget, forMutation: Bool = false) throws
    -> (window: Descriptor, mode: String?)
  {
    let w = target.window
    guard w.role == kAXWindowRole, w.parentEl == nil, let id = w.id else {
      throw RPCError(.targetChanged, "Browser scripting requires a window with a verified window ID.")
    }
    if family == .safari {
      let window = try specifier(cWindow, formUniqueID, Descriptor(int32: Int32(bitPattern: id)), in: .null())
      let liveID = try connection.get(property(pID, of: window)).int32Value
      guard UInt32(bitPattern: liveID) == id else {
        throw RPCError(.targetChanged, "Safari scripting window ID did not match the pinned window.")
      }
      return (window, nil)
    }
    guard w.subrole == kAXStandardWindowSubrole, w.cg?.onScreen == true else {
      throw RPCError(.targetChanged, "Chromium scripting requires an on-screen standard window.")
    }
    // AppleScript includes windows on other Spaces, so only unique content can pin a window.
    let signature = BrowserWindowSignature(
      index: 0, bounds: w.frame, url: w.document, title: w.title,
      nativeTitle: w.cg?.name.flatMap { $0.isEmpty ? nil : $0 })
    let entry = entries[try correlatedBrowserWindow(signature, entries.map(\.signature))]
    let sessionID = entry.id
    guard sessionID.browserString?.isEmpty == false else {
      throw RPCError(.targetChanged, "Chromium window did not supply a scripting ID.")
    }
    let pinned = try specifier(cWindow, formUniqueID, sessionID, in: .null())
    if forMutation {
      let live = try Self.signature(pinned, connection: connection, family: family)
      guard live.matchesContent(signature) else {
        throw RPCError(.targetChanged, "Browser window content changed. Observe again.")
      }
    }
    return (pinned, entry.mode)
  }

  private static func signature(
    _ window: Descriptor, connection: BrowserConnection, family: BrowserFamily
  ) throws -> BrowserWindowSignature {
    let active = try property(family.currentTab, of: window)
    return try BrowserWindowSignature(
      index: Int(connection.get(property(pIndex, of: window)).int32Value),
      bounds: connection.get(property(pBounds, of: window)).qdBounds,
      url: connection.get(property(family.url, of: active)).browserString,
      title: connection.get(property(pName, of: window)).browserString,
      activeTabTitle: family == .chromium
        ? connection.get(property(pName, of: active)).browserString : nil)
  }

  func metadata(_ window: Descriptor) throws -> Object {
    let active = try property(family.currentTab, of: window)
    let index = try family == .safari ? property(pIndex, of: active) : property(code("acTI"), of: window)
    let selected = try connection.get(index).int32Value
    let all = try every(family.tabClass, in: window)
    func row(_ i: Int, _ title: String?, _ url: String?, _ id: String?) -> Object {
      var item: Object = [
        "title": nullable(title), "url": nullable(url),
        "selected": i + 1 == Int(selected), "index": i + 1,
      ]
      item["tabId"] = id
      return item
    }
    let result: [Object] = try connection.withScalarFallback {
      let names = try connection.column(pName, of: all)
      let urls = try connection.column(family.url, of: all, count: names.count)
      // Safari.sdef declares pURL and pidx on bTab, but no stable ID.
      let ids = family == .chromium ? try connection.column(pID, of: all, count: names.count) : nil
      return try names.indices.map { i in
        let id = ids?[i].browserString
        guard let title = names[i].browserString, let url = urls[i].browserString,
          ids == nil || id?.isEmpty == false
        else { throw RPCError(.actionFailed, "Unexpected browser tab property type.") }
        return row(i, title, url, id)
      }
    } scalar: {
      try connection.get(all).items.enumerated().map { i, tab in
        let id = family == .chromium ? try? connection.get(property(pID, of: tab)).browserString : nil
        return try row(i, connection.get(property(pName, of: tab)).browserString,
          connection.get(property(family.url, of: tab)).browserString, id)
      }
    }
    guard result.isEmpty || (1...result.count).contains(Int(selected)) else {
      throw RPCError(.targetChanged, "The browser tab selection changed during discovery.")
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

  private func resolveTab(_ window: Descriptor, tabIndex: Int?, tabId: String?) throws
    -> (tab: Descriptor, index: Int)
  {
    if let tabId {
      guard family == .chromium else {
        throw RPCError(.unsupportedAction, "Safari tabs are addressed by tabIndex.")
      }
      let all = try every(family.tabClass, in: window)
      let ids = try connection.withScalarFallback {
        try connection.column(pID, of: all)
      } scalar: {
        try connection.get(all).items.map { try connection.get(property(pID, of: $0)) }
      }
      guard let offset = ids.firstIndex(where: { $0.browserString == tabId }) else {
        throw RPCError(.targetNotFound, "Tab ID not found in this window.")
      }
      return (try specifier(family.tabClass, formUniqueID, ids[offset], in: window), offset + 1)
    }
    guard let tabIndex, let position = Int32(exactly: tabIndex), position > 0 else {
      throw RPCError(.invalidArgument, "Supply a positive tabIndex or a tabId.")
    }
    let requested = try specifier(family.tabClass, formAbsolutePosition, Descriptor(int32: position), in: window)
    // Resolve once before dispatch. Chromium returns a stable tab specifier.
    let tab = try connection.get(requested)
    guard tab.descriptorType == typeObjectSpecifier else {
      throw RPCError(.targetNotFound, "Tab not found in this window.")
    }
    return (tab, tabIndex)
  }

  private func selectedTab(_ window: Descriptor) -> String? {
    guard let active = try? property(family.currentTab, of: window) else { return nil }
    if family == .safari {
      guard let index = try? connection.get(property(pIndex, of: active)).int32Value, index > 0
      else { return nil }
      return String(index)
    }
    guard let id = try? connection.get(property(pID, of: active)).browserString, !id.isEmpty
    else { return nil }
    return id
  }

  func page(
    window: Descriptor, tabIndex: Int?, tabId: String?, script: String, mutating: Bool,
    validate: () throws -> Void
  ) throws -> (Result<String, Error>, Object) {
    let (tab, index) = try resolveTab(window, tabIndex: tabIndex, tabId: tabId)
    var info = Object()
    func safariDocument() throws -> (String?, String?) {
      try (connection.get(property(family.url, of: tab)).browserString,
        connection.get(property(pName, of: tab)).browserString)
    }
    // Safari has no tab ID. Detect a reordered or navigated index across the blocking AX check.
    let document = family == .safari && mutating ? try safariDocument() : nil
    if family == .chromium {
      guard let id = try tabId ?? connection.get(property(pID, of: tab)).browserString, !id.isEmpty
      else { throw RPCError(.targetChanged, "Chromium did not return a stable tab ID.") }
      info["tabId"] = id
    } else {
      info["tabIndex"] = index
    }
    let event = family.pageEvent(target: connection.address, tab: tab, script: script)
    let before = selectedTab(window)
    try validate()
    if let document, try safariDocument() != document {
      throw RPCError(.targetChanged, "The Safari tab changed before dispatch. Observe again.")
    }
    let reply = Result {
      let value = try connection.send(event, mutating: mutating, page: family)
      return try browserPageReply(value, mutating: mutating)
    }
    // Compare the selected tab, not the scripted tab. Missing evidence is not a negative.
    let after = selectedTab(window)
    info["browserTabChanged"] = nullable(before.flatMap { a in after.map { a != $0 } })
    return (reply, info)
  }

  func control(
    _ action: TabAction, window: Descriptor, tabIndex: Int?, tabId: String?,
    validate: () throws -> Void
  ) throws {
    let tab: Descriptor
    let index: Int?
    if tabId == nil && tabIndex == nil && action == .reload {
      index = nil
      tab = try property(family.currentTab, of: window)
    } else {
      // AX validation can block. Chromium accepts only a live index for selection.
      if tabId != nil && action == .select { try validate() }
      (tab, index) = try resolveTab(window, tabIndex: tabIndex, tabId: tabId)
    }
    func safariDocument() throws -> (url: String?, name: String?) {
      try (
        url: connection.get(property(family.url, of: tab)).browserString,
        name: connection.get(property(pName, of: tab)).browserString
      )
    }
    // Safari has no tab ID. Detect a reordered or navigated index across the blocking AX check.
    let document = family == .safari ? try safariDocument() : nil
    func verifySafariDocument(_ current: (url: String?, name: String?)? = nil) throws {
      guard let document else { return }
      let latest: (url: String?, name: String?)
      if let current {
        latest = current
      } else {
        latest = try safariDocument()
      }
      guard latest.url == document.url, latest.name == document.name else {
        throw RPCError(.targetChanged, "The Safari tab changed before dispatch. Observe again.")
      }
    }

    switch action {
    case .select:
      let key = family == .safari ? family.currentTab : code("acTI")
      guard let index else { throw RPCError(.invalidArgument, "Missing tab selector.") }
      let data = family == .safari ? tab : Descriptor(int32: Int32(index))
      if tabId == nil { try validate() }
      try verifySafariDocument()
      try connection.send(kAESetData, direct: property(key, of: window),
        arguments: [AEKeyword(keyAEData): data], mutating: true)
      if let tabId {
        let active = try property(family.currentTab, of: window)
        guard try connection.get(property(pID, of: active)).browserString == tabId else {
          throw RPCError(.verificationFailed, "The browser selected a different tab. Observe again.")
        }
      }
    case .close:
      try validate()
      try verifySafariDocument()
      try connection.send(kAEClose, direct: tab, mutating: true)
    case .reload:
      if family == .chromium {
        try validate()
        try connection.send(code("Rlod"), direct: tab, mutating: true, eventClass: code("CrSu"))
      } else {
        // Safari has no reload command. Reassign the tab's existing URL.
        let key = try property(family.url, of: tab)
        let current = try connection.get(key)
        guard let raw = current.browserString, let url = URL(string: raw),
          ["http", "https"].contains(url.scheme?.lowercased()) else {
          throw RPCError(.unsupportedAction, "Safari reload requires a web page URL.")
        }
        try validate()
        let name = try connection.get(property(pName, of: tab)).browserString
        let refreshed = try connection.get(key)
        try verifySafariDocument((url: refreshed.browserString, name: name))
        try connection.send(kAESetData, direct: key, arguments: [AEKeyword(keyAEData): refreshed],
          mutating: true)
      }
    }
  }

  func navigate(_ window: Descriptor, to url: URL, newTab: Bool, validate: () throws -> Void) throws {
    let value = Descriptor(string: url.absoluteString)
    if newTab {
      let position = Descriptor.record()
      position.setDescriptor(try every(family.tabClass, in: window), forKeyword: AEKeyword(keyAEObject))
      position.setDescriptor(Descriptor(enumCode: FourCharCode(kAEEnd)), forKeyword: AEKeyword(keyAEPosition))
      guard let insertion = position.coerce(toDescriptorType: typeInsertionLoc) else {
        throw RPCError(.actionFailed, "Failed to build AppleEvent insertion location.")
      }
      let properties = Descriptor.record()
      properties.setDescriptor(value, forKeyword: family.url)
      try validate()
      try connection.send(
        kAECreateElement,
        arguments: [
          AEKeyword(keyAEObjectClass): Descriptor(typeCode: family.tabClass),
          AEKeyword(keyAEInsertHere): insertion,
          AEKeyword(keyAEPropData): properties,
        ], mutating: true)
    } else {
      let active = try property(family.currentTab, of: window)
      try validate()
      try connection.send(
        kAESetData, direct: property(family.url, of: active), arguments: [AEKeyword(keyAEData): value],
        mutating: true)
    }
  }
}

private struct AutomationPermissionEntry: Sendable {
  let pid: pid_t
  let bundleId: String?
  let status: String
  let hint: String?
  let error: JSONPayload?

  var json: Object {
    var item: Object = [
      "pid": pid, "bundleId": nullable(bundleId), "status": status,
      "hint": nullable(hint),
    ]
    if let error { item["error"] = error.object }
    return item
  }
}

private func automationPermissionEntry(
  _ app: NativeApp, op: BrowserOperation, prompt: Bool
) -> AutomationPermissionEntry {
  let pid = app.processIdentifier
  do {
    let status = try BrowserConnection(
      pid: pid, birth: processBirthToken(pid: pid), op: op
    ).permission(prompt: prompt)
    return AutomationPermissionEntry(
      pid: pid, bundleId: app.bundleIdentifier, status: status.rawValue,
      hint: status == .granted ? nil : automationHint, error: nil)
  } catch {
    let failure = errorFor(error)
    return AutomationPermissionEntry(
      pid: pid, bundleId: app.bundleIdentifier,
      status: AutomationPermission.unavailable.rawValue,
      hint: failure.message, error: JSONPayload(failure.json))
  }
}

@MainActor func browserAutomationPermissionReport(
  _ apps: [NativeApp], prompt: Bool, requestDeadline: DispatchTime? = nil
) async throws -> Object {
  if prompt {
    var entries = [AutomationPermissionEntry]()
    for app in apps {
      try Task.checkCancellation()
      guard BrowserFamily(app: app) != nil else { continue }
      let pid = app.processIdentifier
      let (result, _) = await browserWork(prompt: true, requestDeadline: requestDeadline) {
        op -> AutomationPermissionEntry in
        try op.check()
        let entry = automationPermissionEntry(app, op: op, prompt: true)
        try op.check()
        return entry
      }
      try Task.checkCancellation()
      switch result {
      case .success(let entry): entries.append(entry)
      case .failure(let error):
        let failure = errorFor(error)
        entries.append(AutomationPermissionEntry(
          pid: pid, bundleId: app.bundleIdentifier,
          status: AutomationPermission.unavailable.rawValue,
          hint: failure.message, error: JSONPayload(failure.json)))
      }
    }
    return ["automation": entries.map(\.json)]
  }
  let (result, _) = await browserWork(prompt: prompt, requestDeadline: requestDeadline) { op in
    var entries = [AutomationPermissionEntry]()
    for app in apps {
      try op.check()
      guard BrowserFamily(app: app) != nil else { continue }
      entries.append(automationPermissionEntry(app, op: op, prompt: prompt))
    }
    try op.check()
    return entries
  }
  try Task.checkCancellation()
  switch result {
  case .success(let entries): return ["automation": entries.map(\.json)]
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
  let pid = w.pid, birth = w.birth
  return try await browserPermission(promptOnFirstUse: promptOnFirstUse, requestDeadline: requestDeadline) {
    try BrowserConnection(pid: pid, birth: birth, op: $0).permission(prompt: $1)
  }
}

@MainActor func scriptedBrowserMetadata(
  for windows: [NativeWindow], siblings _: [NativeWindow] = [],
  promptOnFirstUse: Bool = PermissionPrompt.onUse == .firstUse, requestDeadline: DispatchTime? = nil
) async throws -> [CGWindowID: JSONPayload] {
  guard let first = windows.first(where: { $0.id != nil && $0.role == kAXWindowRole }),
    let family = BrowserFamily(app: first.app)
  else { return [:] }
  func allWindows(_ info: Object) -> [CGWindowID: JSONPayload] {
    let payload = JSONPayload(info)
    return Dictionary(uniqueKeysWithValues: Set(windows.compactMap(\.id)).map { ($0, payload) })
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
  let (result, _) = await browserWork(requestDeadline: requestDeadline) { op -> [CGWindowID: JSONPayload] in
    let connection = BrowserConnection(pid: first.pid, birth: first.birth, op: op)
    let catalog = try BrowserWindowCatalog(connection, family: family)
    var result = [CGWindowID: JSONPayload]()
    for window in windows {
      try op.check()
      guard let id = window.id, window.role == kAXWindowRole else { continue }
      let target = BrowserWindowTarget(window: window)
      do {
        let scriptWindow = try catalog.resolve(target)
        var metadata = try catalog.metadata(scriptWindow.window)
        metadata["mode"] = scriptWindow.mode
        try target.checkIdentity(op)
        result[id] = JSONPayload(metadata)
      } catch let error as RPCError {
        result[id] = JSONPayload([
          "automationPermission": permission.rawValue, "automationError": error.json,
        ])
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

private enum TabAction { case select, close, reload }

@MainActor private func withBrowserWindow<T: Sendable>(
  _ w: NativeWindow, dispatch: ActionDispatch, requestDeadline: DispatchTime?,
  perform: @escaping @Sendable (BrowserWindowCatalog, Descriptor, () throws -> Void) throws -> T
) async throws -> T {
  guard let family = BrowserFamily(app: w.app), w.role == kAXWindowRole, w.parentEl == nil else {
    throw RPCError(.unsupportedAction, "This action requires a scriptable Safari or Chromium browser window.")
  }
  guard try await browserPermission(
    w, promptOnFirstUse: PermissionPrompt.onUse == .firstUse, requestDeadline: requestDeadline
  ) == .granted else {
    throw RPCError(.permissionDenied, automationHint)
  }
  let (result, sent) = await browserWork(requestDeadline: requestDeadline) { op in
    let connection = BrowserConnection(pid: w.pid, birth: w.birth, op: op)
    let target = BrowserWindowTarget(window: w)
    let catalog = try BrowserWindowCatalog(connection, family: family)
    let pinned = try catalog.resolve(target, forMutation: true)
    return try perform(catalog, pinned.window) { try target.checkIdentity(op) }
  }
  dispatch.sent = sent
  return try result.get()
}

@MainActor func browserPage(_ params: Object) async throws -> Object {
  struct PageResult: Sendable {
    let reply: Result<String, Error>
    let info: JSONPayload
  }
  let deadline = requestWorkDeadline(try optionalTimeoutMs(params))
  let windowId = try params.integer("windowId", as: CGWindowID.self)
  let tabIndex: Int? = try params["tabIndex"].map { _ in try params.integer("tabIndex") }
  let tabId = try params["tabId"].map { _ in try params.string("tabId") }
  let script = try params.string("script")
  let mutating = try params.flag("mutating")
  guard windowId != 0, !script.isEmpty, params["mutating"] != nil,
    (tabIndex == nil) != (tabId == nil), tabId?.isEmpty != true, (tabIndex ?? 1) > 0
  else { throw RPCError(.invalidArgument, "Expected windowId, one tabId or tabIndex, script and mutating.") }
  let w = try await AXWorker.run { try Discovery().resolveWindow(["windowId": windowId]) }
  let pid = w.pid
  let before = await AXWorker.run { focusState(pid) }
  let dispatch = ActionDispatch()
  let reply: Result<String, Error>
  var info: Object
  do {
    let outcome = try await withBrowserWindow(w, dispatch: dispatch, requestDeadline: deadline) {
      let (res, meta) = try $0.page(window: $1, tabIndex: tabIndex, tabId: tabId, script: script,
        mutating: mutating, validate: $2)
      return PageResult(reply: res, info: JSONPayload(meta))
    }
    reply = outcome.reply
    info = outcome.info.object
  } catch {
    reply = .failure(error)
    info = ["browserTabChanged": NSNull()]
  }
  let after = await AXWorker.run { focusState(pid) }
  let change = before.flatMap { state in after.map { state.change(to: $0) } }
  info["focusChanged"] = nullable(change?.any)
  info["userFocusChanged"] = nullable(change?.user)
  switch reply {
  case .success(let text):
    info["reply"] = text
    return info
  case .failure(let error):
    let failure = errorFor(error)
    info["dispatched"] = dispatch.sent && failure.code != .permissionDenied
    throw RPCError(failure.code, failure.message, info)
  }
}

@MainActor func navigateBrowserWindow(
  _ w: NativeWindow, url: URL, newTab: Bool, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  try await withBrowserWindow(w, dispatch: dispatch, requestDeadline: requestDeadline) {
    try $0.navigate($1, to: url, newTab: newTab, validate: $2)
  }
  return ["windowId": nullable(w.id), "url": url.absoluteString, "newTab": newTab, "verified": false]
}

@MainActor private func controlTab(
  _ action: TabAction, _ w: NativeWindow, tabIndex: Int?, tabId: String?,
  dispatch: ActionDispatch, requestDeadline: DispatchTime?
) async throws -> Object {
  guard tabId == nil || tabIndex == nil, tabId?.isEmpty != true,
    tabId != nil || (tabIndex.map { $0 > 0 } ?? (action == .reload))
  else { throw RPCError(.invalidArgument, "Expected one tabIndex or tabId.") }
  try await withBrowserWindow(w, dispatch: dispatch, requestDeadline: requestDeadline) {
    try $0.control(action, window: $1, tabIndex: tabIndex, tabId: tabId, validate: $2)
  }
  var result: Object = ["windowId": nullable(w.id), "verified": action == .select && tabId != nil]
  result["tabIndex"] = tabIndex
  result["tabId"] = tabId
  return result
}

@MainActor func switchTab(
  _ w: NativeWindow, tabIndex: Int? = nil, tabId: String? = nil, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  try await controlTab(.select, w, tabIndex: tabIndex, tabId: tabId,
    dispatch: dispatch, requestDeadline: requestDeadline)
}

@MainActor func closeTab(
  _ w: NativeWindow, tabIndex: Int? = nil, tabId: String? = nil, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  try await controlTab(.close, w, tabIndex: tabIndex, tabId: tabId,
    dispatch: dispatch, requestDeadline: requestDeadline)
}

@MainActor func reloadTab(
  _ w: NativeWindow, tabIndex: Int? = nil, tabId: String? = nil, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  try await controlTab(.reload, w, tabIndex: tabIndex, tabId: tabId,
    dispatch: dispatch, requestDeadline: requestDeadline)
}
