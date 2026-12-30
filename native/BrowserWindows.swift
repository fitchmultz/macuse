import AppKit
import Carbon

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

  private static func matchesAccessibleTitle(_ candidate: String, accessible axTitle: String)
    -> Bool
  {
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

func correlatedBrowserWindow(
  _ target: BrowserWindowSignature, _ candidates: [BrowserWindowSignature]
)
  throws -> Int
{
  // Scripting also sees windows on other Spaces. Its index cannot break a tie in the on-screen inventory.
  let matching = candidates.indices.filter { candidates[$0].matchesContent(target) }
  guard matching.count < 2 else {
    throw RPCError(
      .ambiguousTarget, "More than one browser scripting window matches the pinned window.")
  }
  guard let match = matching.first else {
    throw RPCError(
      .targetChanged, "Could not correlate the pinned window with browser scripting. Observe again."
    )
  }
  return match
}

struct BrowserWindowTarget {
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
    else {
      throw RPCError(.targetChanged, "Browser window identity or content changed. Observe again.")
    }
  }
}

struct BrowserWindowCatalog {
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
    guard family == .chromium else {
      entries = []
      return
    }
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
        return Entry(
          id: ids[i],
          signature: BrowserWindowSignature(
            index: 0, bounds: rect, url: url, title: name,
            activeTabTitle: title), mode: mode)
      }
    } scalar: {
      try connection.get(all).items.map { window in
        try Entry(
          id: connection.get(property(pID, of: window)),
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
      throw RPCError(
        .targetChanged, "Browser scripting requires a window with a verified window ID.")
    }
    if family == .safari {
      let window = try specifier(
        cWindow, formUniqueID, Descriptor(int32: Int32(bitPattern: id)), in: .null())
      let liveID = try connection.get(property(pID, of: window)).int32Value
      guard UInt32(bitPattern: liveID) == id else {
        throw RPCError(
          .targetChanged, "Safari scripting window ID did not match the pinned window.")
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
    let index =
      try family == .safari ? property(pIndex, of: active) : property(code("acTI"), of: window)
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
        let id =
          family == .chromium ? try? connection.get(property(pID, of: tab)).browserString : nil
        return try row(
          i, connection.get(property(pName, of: tab)).browserString,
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
    let requested = try specifier(
      family.tabClass, formAbsolutePosition, Descriptor(int32: position), in: window)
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
      try (
        connection.get(property(family.url, of: tab)).browserString,
        connection.get(property(pName, of: tab)).browserString
      )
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
      try connection.send(
        kAESetData, direct: property(key, of: window),
        arguments: [AEKeyword(keyAEData): data], mutating: true)
      if let tabId {
        let active = try property(family.currentTab, of: window)
        guard try connection.get(property(pID, of: active)).browserString == tabId else {
          throw RPCError(
            .verificationFailed, "The browser selected a different tab. Observe again.")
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
          ["http", "https"].contains(url.scheme?.lowercased())
        else {
          throw RPCError(.unsupportedAction, "Safari reload requires a web page URL.")
        }
        try validate()
        let name = try connection.get(property(pName, of: tab)).browserString
        let refreshed = try connection.get(key)
        try verifySafariDocument((url: refreshed.browserString, name: name))
        try connection.send(
          kAESetData, direct: key, arguments: [AEKeyword(keyAEData): refreshed],
          mutating: true)
      }
    }
  }

  func navigate(_ window: Descriptor, to url: URL, newTab: Bool, validate: () throws -> Void) throws
  {
    let value = Descriptor(string: url.absoluteString)
    if newTab {
      let position = Descriptor.record()
      position.setDescriptor(
        try every(family.tabClass, in: window), forKeyword: AEKeyword(keyAEObject))
      position.setDescriptor(
        Descriptor(enumCode: FourCharCode(kAEEnd)), forKeyword: AEKeyword(keyAEPosition))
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
        kAESetData, direct: property(family.url, of: active),
        arguments: [AEKeyword(keyAEData): value],
        mutating: true)
    }
  }
}
