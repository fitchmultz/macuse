import AppKit
import Carbon
import os

typealias Descriptor = NSAppleEventDescriptor

func code(_ text: String) -> FourCharCode {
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
        return
          (try? xml.nodes(forXPath: "/dictionary/suite[@code='CrSu' or @name='Chromium Suite']"))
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
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID)
    )
    event.setParam(self == .safari ? source : tab, forKeyword: AEKeyword(keyDirectObject))
    event.setParam(
      self == .safari ? tab : source, forKeyword: code(self == .safari ? "dcnm" : "JvSc"))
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
  case granted, denied
  case notDetermined = "not_determined"
  case unavailable

  init(status: OSStatus) {
    switch Int(status) {
    case Int(noErr): self = .granted
    case errAEEventNotPermitted: self = .denied
    case errAEEventWouldRequireUserConsent: self = .notDetermined
    default: self = .unavailable
    }
  }
}

let automationHint =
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
    throw RPCError(
      mutating ? .unknownOutcome : .actionFailed,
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
  let end = deadline.uptimeNanoseconds
  let start = now.uptimeNanoseconds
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

func specifier(
  _ kind: FourCharCode, _ form: Int, _ selector: Descriptor, in container: Descriptor
) throws -> Descriptor {
  let record = Descriptor.record()
  record.setDescriptor(Descriptor(typeCode: kind), forKeyword: AEKeyword(keyAEDesiredClass))
  record.setDescriptor(
    Descriptor(enumCode: FourCharCode(form)), forKeyword: AEKeyword(keyAEKeyForm))
  record.setDescriptor(selector, forKeyword: AEKeyword(keyAEKeyData))
  record.setDescriptor(container, forKeyword: AEKeyword(keyAEContainer))
  guard let coerced = record.coerce(toDescriptorType: typeObjectSpecifier) else {
    throw RPCError(.actionFailed, "Failed to build AppleEvent object specifier.")
  }
  return coerced
}

func property(_ key: FourCharCode, of object: Descriptor) throws -> Descriptor {
  try specifier(typeProperty, formPropertyID, Descriptor(typeCode: key), in: object)
}

func every(_ kind: FourCharCode, in object: Descriptor) throws -> Descriptor {
  let all = Descriptor(typeCode: FourCharCode(kAEAll))
  guard let ordinal = Descriptor(descriptorType: typeAbsoluteOrdinal, data: all.data) else {
    throw RPCError(.actionFailed, "Failed to build AppleEvent ordinal descriptor.")
  }
  return try specifier(kind, formAbsolutePosition, ordinal, in: object)
}

extension NSAppleEventDescriptor {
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
      return CGRect(
        x: edges[0], y: edges[1], width: edges[2] - edges[0], height: edges[3] - edges[1])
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

struct BrowserConnection {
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
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID)
    )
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
        AESendMode(
          kAEWaitReply | kAENeverInteract | kAEDontReconnect | kAEDoNotPromptForUserConsent),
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

  func column(_ key: FourCharCode, of objects: Descriptor, count: Int? = nil) throws -> [Descriptor]
  {
    let result = try get(property(key, of: objects))
    let values = result.items
    guard result.descriptorType == typeAEList, values.count == result.numberOfItems,
      count == nil || values.count == count,
      values.allSatisfy({
        $0.descriptorType != typeAERecord && $0.descriptorType != typeObjectSpecifier
          && ($0.descriptorType != typeAEList || key == pBounds)
      })
    else { throw RPCError(.actionFailed, "Browser returned inconsistent property lists.") }
    return values
  }

  func withScalarFallback<T>(_ bulk: () throws -> T, scalar: () throws -> T) throws -> T {
    do { return try bulk() } catch let error as RPCError where error.code == .actionFailed {
      try op.check()
      return try scalar()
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
        entries.append(
          AutomationPermissionEntry(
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

func browserPermission(
  _ w: NativeWindow, promptOnFirstUse: Bool, requestDeadline: DispatchTime?
) async throws -> AutomationPermission {
  let pid = w.pid
  let birth = w.birth
  return try await browserPermission(
    promptOnFirstUse: promptOnFirstUse, requestDeadline: requestDeadline
  ) {
    try BrowserConnection(pid: pid, birth: birth, op: $0).permission(prompt: $1)
  }
}
