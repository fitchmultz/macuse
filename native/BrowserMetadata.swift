import ApplicationServices
import Foundation

struct BrowserURLResult: Sendable {
  let url: String?
  let source: String?
  let truncated: Bool
  let truncatedReasons: [TruncationReason]
  var timedOut: Bool { truncatedReasons.contains(.timeout) }

  init(
    url: String?, source: String?, truncated: Bool = false,
    truncatedReasons: [TruncationReason] = []
  ) {
    self.url = url
    self.source = source
    self.truncated = truncated || !truncatedReasons.isEmpty
    self.truncatedReasons = truncatedReasons
  }
}

func parseInternationalURL(_ text: String) -> URL? {
  if text.unicodeScalars.allSatisfy(\.isASCII) {
    return URL(string: text, encodingInvalidCharacters: false)
  }
  // Foundation's automatic repair also accepts malformed escapes and can double-encode
  // existing escapes alongside Unicode. Encode only non-ASCII, then parse strictly.
  let ascii = CharacterSet(charactersIn: "\u{0}"..."\u{7f}")
  guard text.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil,
    let encoded = text.addingPercentEncoding(withAllowedCharacters: ascii),
    var components = URLComponents(string: encoded, encodingInvalidCharacters: false)
  else { return nil }
  if let host = components.host, !host.unicodeScalars.allSatisfy(\.isASCII) {
    components.host = host  // Apply Foundation's IDNA encoding to the decoded hostname.
  }
  return components.url
}

private func absoluteAXURL(_ raw: CFTypeRef?) -> String? {
  // Use the relative string to reject even CFURLs that would resolve against a base URL.
  guard let text = (raw as? URL)?.relativeString ?? (raw as? String),
    let url = parseInternationalURL(text), let scheme = url.scheme
  else { return nil }
  if ["http", "https"].contains(scheme.lowercased()), url.host()?.isEmpty != false { return nil }
  return url.absoluteString
}

private func tabMetadata(_ tab: AXUIElement, identity: AXBatch?) -> Object {
  var attrs = identity ?? AXBatch(tab, AXBatch.identity)
  var keys = [kAXTitleAttribute, kAXDescriptionAttribute, kAXSelectedAttribute, kAXURLAttribute]
  if attrs.role == kAXRadioButtonRole && attrs.canReadValue { keys.append(kAXValueAttribute) }
  attrs.read(keys)
  let title =
    (attrs[kAXTitleAttribute] as? String).flatMap { $0.isEmpty ? nil : $0 }
    ?? attrs[kAXDescriptionAttribute] as? String
  var selected = attrs[kAXSelectedAttribute] as? Bool
  if selected == nil, let value = attrs.scalar as? NSNumber, value == 0 || value == 1 {
    selected = value == 1
  }
  return [
    "title": nullable(title), "selected": nullable(selected),
    "url": nullable(absoluteAXURL(attrs[kAXURLAttribute])),
  ]
}

struct BrowserScan {
  let maxDepth: Int, maxElements: Int
  let deadline: ContinuousClock.Instant?
  let now: () -> ContinuousClock.Instant
  // AXTabs can list the same element as AXChildren. Count it once, but still walk its children.
  var visited = Set<AXUIElement>(), walked = Set<AXUIElement>()
  var declaredTabs: [AXUIElement]?, seenDeclaredTabs = Set<AXUIElement>()
  var roleTabs: [AXUIElement] = []
  private var tabIdentities = [AXUIElement: AXBatch]()
  var webAreaUrls: [String] = []
  var truncation = TruncationTracker(), missingWebAreaURL = false
  var truncated: Bool { truncation.isTruncated }
  var truncatedReasons: [TruncationReason] { truncation.reasons }
  var timedOut: Bool { truncation.reasons.contains(.timeout) }

  init(
    maxDepth: Int, maxElements: Int, deadline: ContinuousClock.Instant? = nil,
    now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now }
  ) {
    self.maxDepth = maxDepth
    self.maxElements = maxElements
    self.deadline = deadline
    self.now = now
  }

  init(maxDepth: Int, deadline: ContinuousClock.Instant? = nil) {
    self.maxDepth = max(maxDepth, 24)
    self.maxElements = 4000
    self.deadline = deadline
    self.now = { ContinuousClock.now }
  }

  mutating func admit(_ el: AXUIElement, depth: Int) -> Bool {
    if depth > maxDepth {
      truncation.record(.maxDepth)
      return false
    }
    if !visited.contains(el) && visited.count >= maxElements {
      truncation.record(.visitLimit)
      return false
    }
    visited.insert(el)
    return true
  }

  mutating func walk(_ el: AXUIElement, depth: Int = 0) {
    if Task.isCancelled { return }
    if let deadline, now() >= deadline {
      truncation.record(.timeout)
      return
    }
    guard !walked.contains(el), admit(el, depth: depth) else { return }
    walked.insert(el)
    setAXMessagingTimeout(el, 2)
    var attrs = AXBatch(el, AXBatch.identity + [kAXURLAttribute])
    guard let role = attrs.role else {
      truncation.record(.axError)
      return
    }
    if role == "AXWebArea" {
      if let url = absoluteAXURL(attrs[kAXURLAttribute]) {
        if !webAreaUrls.contains(url) { webAreaUrls.append(url) }
      } else {
        missingWebAreaURL = true
      }
      return
    }
    // Don't enter document content, another window, or editable text such as the address bar.
    if role == "AXDocument" || (depth > 0 && role == kAXWindowRole)
      || role == kAXTextFieldRole || role == kAXTextAreaRole
    {
      return
    }
    if role == "AXTab" || role == "AXTabButton" || attrs.subrole == "AXTabButton" {
      roleTabs.append(el)
      tabIdentities[el] = attrs
    } else if seenDeclaredTabs.contains(el) {
      tabIdentities[el] = attrs
    }
    if let deadline, now() >= deadline {
      truncation.record(.timeout)
      return
    }
    attrs.read([kAXTabsAttribute, kAXChildrenAttribute])
    if let tabs = checkedAXElements(attrs[kAXTabsAttribute]) {
      if declaredTabs == nil { declaredTabs = [] }
      for tab in tabs where !seenDeclaredTabs.contains(tab) {
        guard admit(tab, depth: depth + 1) else { break }
        seenDeclaredTabs.insert(tab)
        declaredTabs?.append(tab)
      }
    }
    for child in attrs.children(truncation: &truncation) {
      if timedOut || Task.isCancelled { break }
      walk(child, depth: depth + 1)
    }
  }

  func resolveURL(document: String?) -> BrowserURLResult {
    if let documentURL = absoluteAXURL(document as CFTypeRef?) {
      return BrowserURLResult(url: documentURL, source: "AXDocument")
    }
    if !truncated, !missingWebAreaURL, webAreaUrls.count == 1 {
      return BrowserURLResult(url: webAreaUrls.first, source: "AXURL")
    }
    return BrowserURLResult(
      url: nil, source: nil, truncated: truncated, truncatedReasons: truncatedReasons)
  }

  func result(document: String?) -> Object {
    let resolved = resolveURL(document: document)
    var tabs = [Object]()
    var truncated = self.truncated
    for tab in declaredTabs ?? roleTabs {
      if Task.isCancelled || (deadline.map { now() >= $0 } ?? false) {
        truncated = true
        break
      }
      setAXMessagingTimeout(tab, 2)
      tabs.append(tabMetadata(tab, identity: tabIdentities[tab]))
    }
    return [
      "url": nullable(resolved.url), "urlSource": nullable(resolved.source),
      "webAreaUrls": webAreaUrls,
      "tabs": tabs, "truncated": truncated, "source": "ax",
    ]
  }
}

func browserScanDeadline(
  from requestDeadline: DispatchTime?, now: DispatchTime = .now()
) -> ContinuousClock.Instant? {
  guard let requestDeadline else { return nil }
  let nowNs = now.uptimeNanoseconds
  let endNs = requestDeadline.uptimeNanoseconds
  guard endNs > nowNs else { return ContinuousClock.now }
  return ContinuousClock.now + .nanoseconds(endNs - nowNs)
}

func browserMetadata(
  _ window: NativeWindow, maxDepth: Int = 24, scripting: JSONPayload = JSONPayload([:]),
  deadline: ContinuousClock.Instant? = nil
) -> JSONPayload {
  let scriptingObject = scripting.object
  if scriptingObject["source"] as? String == "applescript", scriptingObject["tabs"] != nil {
    var out = scriptingObject
    if out["webAreaUrls"] == nil { out["webAreaUrls"] = [String]() }
    if out["truncated"] == nil { out["truncated"] = false }
    return JSONPayload(out)
  }
  var scan = BrowserScan(maxDepth: maxDepth, deadline: deadline)
  scan.walk(window.el)
  return JSONPayload(
    scan.result(document: window.document).merging(scriptingObject) { _, scripted in scripted })
}

/// Keep both cross-app and same-app window scans in the requesting task's cancellation tree.
func browserMetadataForApps(
  _ appWindows: [(pid: pid_t, windows: [NativeWindow], scripted: [CGWindowID: JSONPayload])],
  maxDepth: Int = 24, deadline: ContinuousClock.Instant? = nil
) async throws -> [CGWindowID: JSONPayload] {
  try Task.checkCancellation()
  return try await withThrowingTaskGroup(of: (CGWindowID, JSONPayload).self) { group in
    for app in appWindows {
      for window in app.windows where window.role == kAXWindowRole {
        try Task.checkCancellation()
        guard let id = window.id else { continue }
        let scripting = app.scripted[id] ?? JSONPayload([:])
        group.addTask {
          let metadata = try await AXWorker.run {
            try Task.checkCancellation()
            return browserMetadata(
              window, maxDepth: maxDepth, scripting: scripting, deadline: deadline)
          }
          return (id, metadata)
        }
      }
    }
    var merged = [CGWindowID: JSONPayload]()
    for try await (id, metadata) in group {
      merged[id] = metadata
    }
    try Task.checkCancellation()
    return merged
  }
}

func browserActiveURL(
  _ p: Object, _ window: NativeWindow, deadline: ContinuousClock.Instant? = nil,
  now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now }
) throws -> BrowserURLResult {
  if let deadline, now() >= deadline {
    return BrowserURLResult(url: nil, source: nil, truncated: true, truncatedReasons: [.timeout])
  }
  if let documentURL = absoluteAXURL(window.document as CFTypeRef?) {
    return BrowserURLResult(url: documentURL, source: "AXDocument")
  }
  let (maxDepth, maxElements) = try axWalkLimits(p)
  var scan = BrowserScan(maxDepth: maxDepth, maxElements: maxElements, deadline: deadline, now: now)
  scan.walk(window.el)
  return scan.resolveURL(document: nil)
}
