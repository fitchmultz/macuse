import ApplicationServices
import Foundation

struct BrowserURLResult {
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

private func absoluteAXURL(_ raw: CFTypeRef?) -> String? {
  // Use the relative string to reject even CFURLs that would resolve against a base URL.
  guard let text = (raw as? URL)?.relativeString ?? (raw as? String),
    let url = URL(string: text, encodingInvalidCharacters: false), let scheme = url.scheme
  else { return nil }
  if ["http", "https"].contains(scheme.lowercased()), url.host()?.isEmpty != false { return nil }
  return url.absoluteString
}

private func tabMetadata(_ tab: AXUIElement, role: String?) -> Object {
  let title = (ax(tab, kAXTitleAttribute) as? String).flatMap { $0.isEmpty ? nil : $0 }
    ?? ax(tab, kAXDescriptionAttribute) as? String
  var selected = ax(tab, kAXSelectedAttribute) as? Bool
  if selected == nil, role == kAXRadioButtonRole, let value = ax(tab, kAXValueAttribute) as? NSNumber,
    value == 0 || value == 1
  {
    selected = value == 1
  }
  return [
    "title": nullable(title), "selected": nullable(selected),
    "url": nullable(absoluteAXURL(ax(tab, kAXURLAttribute))),
  ]
}

struct BrowserScan {
  let maxDepth: Int, maxElements: Int
  let deadline: ContinuousClock.Instant?
  let now: () -> ContinuousClock.Instant
  // AXTabs can list the same element as AXChildren. Count it once, but still walk its children.
  var visited = Set<AXUIElement>(), walked = Set<AXUIElement>()
  var declaredTabs: [AXUIElement]?, seenDeclaredTabs = Set<AXUIElement>()
  var roleTabs: [(AXUIElement, String)] = []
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

  init(maxDepth: Int) {
    self.maxDepth = max(maxDepth, 24)
    self.maxElements = 4000
    self.deadline = nil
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
    if let deadline, now() >= deadline {
      truncation.record(.timeout)
      return
    }
    guard !walked.contains(el), admit(el, depth: depth) else { return }
    walked.insert(el)
    AXUIElementSetMessagingTimeout(el, 2)
    guard let role = ax(el, kAXRoleAttribute) as? String else {
      truncation.record(.axError)
      return
    }
    if role == "AXWebArea" {
      if let url = absoluteAXURL(ax(el, kAXURLAttribute)) {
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
    if let tabs = ax(el, kAXTabsAttribute) as? [AXUIElement] {
      if declaredTabs == nil { declaredTabs = [] }
      for tab in tabs where !seenDeclaredTabs.contains(tab) {
        guard admit(tab, depth: depth + 1) else { break }
        seenDeclaredTabs.insert(tab)
        declaredTabs?.append(tab)
      }
    }
    if role == "AXTab" || role == "AXTabButton"
      || ax(el, kAXSubroleAttribute) as? String == "AXTabButton"
    {
      roleTabs.append((el, role))
    }
    var rawChildren: CFTypeRef?
    switch AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &rawChildren) {
    case .success:
      if let children = rawChildren as? [AXUIElement] {
        for child in children {
          if timedOut { break }
          walk(child, depth: depth + 1)
        }
      } else {
        truncation.record(.axError)
      }
    case .attributeUnsupported, .noValue:
      break
    default:
      truncation.record(.axError)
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
    let tabs = declaredTabs?.map { tab in
      AXUIElementSetMessagingTimeout(tab, 2)
      return tabMetadata(tab, role: ax(tab, kAXRoleAttribute) as? String)
    } ?? roleTabs.map { tabMetadata($0.0, role: $0.1) }
    return [
      "url": nullable(resolved.url), "urlSource": nullable(resolved.source),
      "webAreaUrls": webAreaUrls,
      "tabs": tabs, "truncated": truncated, "source": "ax",
    ]
  }
}

func browserMetadata(
  _ window: NativeWindow, maxDepth: Int = 24, scripting: Object = [:]
) -> Object {
  var scan = BrowserScan(maxDepth: maxDepth)
  scan.walk(window.el)
  return scan.result(document: window.document).merging(scripting) { _, scripted in scripted }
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
