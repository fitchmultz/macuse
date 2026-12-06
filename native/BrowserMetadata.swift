import ApplicationServices
import Foundation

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
  let maxDepth: Int
  let maxElements = 4000
  // AXTabs can list the same element as AXChildren. Count it once, but still walk its children.
  var visited = Set<AXUIElement>(), walked = Set<AXUIElement>()
  var declaredTabs: [AXUIElement]?, seenDeclaredTabs = Set<AXUIElement>()
  var roleTabs: [(AXUIElement, String)] = []
  var webAreaUrls: [String] = []
  var truncated = false, missingWebAreaURL = false

  init(maxDepth: Int) {
    self.maxDepth = max(maxDepth, 24)
  }

  mutating func admit(_ el: AXUIElement, depth: Int) -> Bool {
    guard depth <= maxDepth, visited.contains(el) || visited.count < maxElements else {
      truncated = true
      return false
    }
    visited.insert(el)
    return true
  }

  mutating func walk(_ el: AXUIElement, depth: Int = 0) {
    guard !walked.contains(el), admit(el, depth: depth) else { return }
    walked.insert(el)
    AXUIElementSetMessagingTimeout(el, 2)
    guard let role = ax(el, kAXRoleAttribute) as? String else {
      truncated = true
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
        for child in children { walk(child, depth: depth + 1) }
      } else {
        truncated = true
      }
    case .attributeUnsupported, .noValue:
      break
    default:
      truncated = true
    }
  }

  func result(document: String?) -> Object {
    let url: String?, source: String?
    if let documentURL = absoluteAXURL(document as CFTypeRef?) {
      (url, source) = (documentURL, "AXDocument")
    } else if !truncated, !missingWebAreaURL, webAreaUrls.count == 1 {
      (url, source) = (webAreaUrls.first, "AXURL")
    } else {
      (url, source) = (nil, nil)
    }
    let tabs = declaredTabs?.map { tab in
      AXUIElementSetMessagingTimeout(tab, 2)
      return tabMetadata(tab, role: ax(tab, kAXRoleAttribute) as? String)
    } ?? roleTabs.map { tabMetadata($0.0, role: $0.1) }
    return [
      "url": nullable(url), "urlSource": nullable(source), "webAreaUrls": webAreaUrls,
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
