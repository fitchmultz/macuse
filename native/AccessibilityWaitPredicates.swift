import AppKit
import ApplicationServices

struct AXWithin: Hashable {
  let role: String, text: String, matchMode: TextMatchMode

  init(_ raw: Any) throws {
    guard let fields = raw as? Object,
      fields.keys.allSatisfy({ ["role", "text", "matchMode"].contains($0) }),
      let role = fields["role"] as? String, !role.isEmpty,
      let text = fields["text"] as? String, !text.isEmpty
    else { throw RPCError(.invalidArgument, "within requires a nonempty role and text.") }
    self.role = role
    self.text = text
    matchMode = try TextMatchMode(fields["matchMode"] ?? "exact")
  }
}

/// Local to one probe. AXChildren can expose a cell through both its row and its column;
/// use the actual AXParent chain, batched with the regular walk, to qualify a control.
struct AXScopeScan {
  let root: AXUIElement
  let deadline: ContinuousClock.Instant?
  let now: () -> ContinuousClock.Instant
  var batches = [AXUIElement: AXBatch]()
  let readAttributes: (AXUIElement, [String]) -> AXBatch
  private var results = [AXWithin: [AXUIElement: Result<Bool, Error>]]()

  init(
    root: AXUIElement, deadline: ContinuousClock.Instant?,
    now: @escaping () -> ContinuousClock.Instant = { .now },
    readAttributes: @escaping (AXUIElement, [String]) -> AXBatch = AXBatch.init
  ) {
    self.root = root
    self.deadline = deadline
    self.now = now
    self.readAttributes = readAttributes
  }

  mutating func attributes(_ el: AXUIElement) -> AXBatch {
    if let attrs = batches[el] { return attrs }
    setAXMessagingTimeout(el, 2)
    let attrs = readAttributes(el, AXBatch.identity + [kAXChildrenAttribute, kAXParentAttribute])
    batches[el] = attrs
    return attrs
  }

  private func checkDeadline() throws {
    try Task.checkCancellation()
    if let deadline, now() >= deadline {
      throw RPCError(.targetNotFound, "Timed out reading the enclosing element.")
    }
  }

  mutating func ancestors(of element: AXUIElement) throws -> [AXUIElement]? {
    var cursor = element
    var seen = Set<AXUIElement>()
    var ancestors = [AXUIElement]()
    while cursor != root {
      try checkDeadline()
      guard let raw = try attributes(cursor).checked(kAXParentAttribute) else { return nil }
      guard seen.count < AXWalkDefaults.maximumDepth, seen.insert(cursor).inserted,
        let parent = checkedCF(raw, as: AXUIElement.self)
      else { throw RPCError(.targetNotFound, "Cannot verify the enclosing element.") }
      cursor = parent
      ancestors.append(cursor)
    }
    return ancestors
  }

  private mutating func requiredAncestors(of element: AXUIElement) throws -> [AXUIElement] {
    guard let path = try ancestors(of: element) else {
      throw RPCError(.targetNotFound, "Cannot verify the enclosing element.")
    }
    return path
  }

  mutating func matches(_ scope: AXWithin, element: AXUIElement) throws -> Bool {
    try matches(scope, ancestors: requiredAncestors(of: element))
  }

  mutating func matches(_ scope: AXWithin, ancestors: [AXUIElement]) throws -> Bool {
    for ancestor in ancestors {
      guard let role = try attributes(ancestor).checked(kAXRoleAttribute) as? String else {
        throw RPCError(.targetNotFound, "Cannot verify the enclosing role.")
      }
      guard role == scope.role else { continue }
      if results[scope]?[ancestor] == nil {
        let result = Result { try containsText(scope, under: ancestor) }
        results[scope, default: [:]][ancestor] = result
      }
      if try results[scope]?[ancestor]?.get() == true { return true }
    }
    return false
  }

  // A label may follow the candidate in a sibling cell. Read ahead only in the
  // requested container and reuse both the attributes and the result for later hits.
  private mutating func containsText(_ scope: AXWithin, under ancestor: AXUIElement) throws -> Bool
  {
    var pending = [(ancestor, 0)]
    var seen = Set<AXUIElement>()
    var truncated = false
    while let (el, depth) = pending.popLast() {
      try checkDeadline()
      if depth > AXWalkDefaults.maximumDepth {
        truncated = true
        continue
      }
      guard seen.insert(el).inserted else { continue }
      if seen.count > AXWalkDefaults.filteredVisitLimit {
        truncated = true
        break
      }
      var attrs = attributes(el)
      guard try attrs.checked(kAXRoleAttribute) is String else {
        throw RPCError(.targetNotFound, "Cannot verify the enclosing text.")
      }
      let strings = try attrs.selectorText()
      batches[el] = attrs
      if matchesText(strings, query: scope.text, mode: scope.matchMode, caseSensitive: true),
        try el == ancestor || requiredAncestors(of: el).contains(ancestor)
      {
        return true
      }
      if let raw = try attrs.checked(kAXChildrenAttribute) {
        guard let children = checkedAXElements(raw) else {
          throw RPCError(.targetNotFound, "Cannot verify the enclosing children.")
        }
        let remaining = AXWalkDefaults.filteredVisitLimit - pending.count
        if children.count > remaining { truncated = true }
        for child in children.prefix(remaining).reversed() {
          pending.append((child, depth + 1))
        }
      }
    }
    if truncated {
      throw RPCError(
        .targetNotFound, "Could not verify the enclosing text within the AX walk budget.")
    }
    return false
  }
}

struct WaitPredicate {
  static let elementKinds: Set<String> = [
    "element_present", "element_absent", "element_value", "element_enabled",
  ]
  static let windowTextKinds: Set<String> = ["window_title", "window_url"]
  static let ocrKinds: Set<String> = ["ocr_present", "ocr_absent"]
  static let legacyTextKinds: Set<String> = ["title_contains", "document_contains"]
  static let windowKinds: Set<String> = [
    "window_present", "window_absent", "title_contains", "document_contains",
    "window_title", "window_url", "ui_changed",
  ]
  static let leafKinds: Set<String> = elementKinds.union(windowKinds).union(ocrKinds)

  let kind: String, role: String?, title: String?, text: String?, matchMode: TextMatchMode
  private let expected: JSONValue?
  var value: Any? { expected?.foundation }
  var comparesValue: Bool {
    kind == "element_value" || (kind == "element_absent" && expected != nil)
  }
  let within: AXWithin?
  let ocr: OCRQuery?

  var isElementKind: Bool { Self.elementKinds.contains(kind) }

  init(_ condition: Object, kind: String) throws {
    guard Self.leafKinds.contains(kind) else {
      if kind == "anyOf" {
        throw RPCError(.invalidArgument, "Nested anyOf wait conditions are not allowed.")
      }
      throw RPCError(.invalidArgument, "Unknown wait condition \(kind).")
    }
    guard condition["conditions"] == nil else {
      throw RPCError(.invalidArgument, "conditions is only supported when kind is \"anyOf\".")
    }
    guard condition["changeCount"] == nil else {
      throw RPCError(.invalidArgument, "changeCount requires a clipboard_changed wait.")
    }
    self.kind = kind
    if Self.ocrKinds.contains(kind) {
      for field in condition.keys
      where !["kind", "text", "matchMode", "sameRowAs", "sameColumnAs"].contains(field) {
        throw RPCError(.invalidArgument, "\(kind) does not support condition.\(field).")
      }
      let query = try OCRQuery(condition, textKey: "text")
      ocr = query
      text = query.text
      matchMode = query.mode
      role = nil
      title = nil
      expected = nil
      within = nil
      return
    }
    ocr = nil
    if condition["sameRowAs"] != nil || condition["sameColumnAs"] != nil {
      throw RPCError(.invalidArgument, "sameRowAs and sameColumnAs require an OCR wait condition.")
    }
    if condition["within"] != nil && !Self.elementKinds.contains(kind) {
      throw RPCError(.invalidArgument, "within is only supported for element_* conditions.")
    }
    within = try condition["within"].map(AXWithin.init)
    role = try condition["role"].map { _ in try condition.string("role") }
    title = try condition["title"].map { _ in try condition.string("title") }
    text = try condition["text"].map { _ in try condition.string("text") }
    if Self.windowTextKinds.contains(kind) {
      guard let text, !text.isEmpty else {
        throw RPCError(
          .invalidArgument, "condition.kind: \"\(kind)\" requires a non-empty text string.")
      }
    } else if Self.legacyTextKinds.contains(kind) {
      guard text != nil else {
        throw RPCError(.invalidArgument, "Expected condition text.")
      }
    }
    if condition["matchMode"] != nil {
      guard Self.elementKinds.contains(kind) || Self.windowTextKinds.contains(kind) else {
        throw RPCError(
          .invalidArgument,
          "condition.matchMode is only supported for element_*, ocr_*, window_title, and window_url wait conditions."
        )
      }
      guard text != nil else {
        throw RPCError(.invalidArgument, "condition.matchMode requires condition.text.")
      }
      matchMode = try TextMatchMode(condition["matchMode"])
    } else {
      matchMode = .contains
    }
    expected = condition["value"].flatMap(JSONValue.init)
    if kind == "element_value", value == nil {
      throw RPCError(.invalidArgument, "element_value needs value.")
    }
  }

  func accepts(role: String) -> Bool {
    self.role == nil || self.role == role
  }

  func matches(title: String?, desc: String?, id: String?, value: Any?, enabled: Bool?) -> Bool {
    if let wanted = self.title, wanted != title { return false }
    if let text,
      !matchesText(
        [title, desc, id, value as? String], query: text, mode: matchMode, caseSensitive: true)
    {
      return false
    }
    if comparesValue { return sameValue(self.value, value) }
    return kind != "element_enabled" || enabled == true
  }

  func checkMiss(_ attrs: AXBatch) throws {
    // A readable title mismatch alone rules out this element. Otherwise a failed
    // label or value read can hide a text match and cannot prove absence.
    if let title, title != attrs[kAXTitleAttribute] as? String {
      try attrs.checkSelectorMetadata(kAXTitleAttribute)
    } else if text != nil || comparesValue {
      if text != nil {
        for key in AXBatch.textLabels { try attrs.checkSelectorMetadata(key) }
      }
      try attrs.checkSelectorMetadata(kAXSubroleAttribute)
      if attrs.canReadValue { _ = try attrs.checked(kAXValueAttribute) }
    }
  }

  func matchesWindowText(_ candidate: String?) -> Bool {
    guard let text, !text.isEmpty else { return false }
    return matchesText([candidate], query: text, mode: matchMode, caseSensitive: true)
  }
}

struct ParsedWaitBranch {
  let index: Int
  @JSONPayload var raw: Object
  let predicate: WaitPredicate
  let snapshotId: String?
  let ref: String?

  var childRole: String? {
    (predicate.kind == "window_present" || predicate.kind == "window_absent")
      && [kAXSheetRole, kAXPopoverRole].contains(predicate.role ?? "") ? predicate.role : nil
  }
}

struct ParsedWaitCondition {
  private static let anyOfDisallowedFields = [
    "text", "matchMode", "role", "title", "value", "ref", "snapshotId", "within",
    "sameRowAs", "sameColumnAs", "childRole", "changeCount",
  ]

  let isAnyOf: Bool
  let branches: [ParsedWaitBranch]
  let clipboard: ClipboardWait?

  var containsOCR: Bool {
    branches.contains { $0.predicate.ocr != nil }
  }

  var allElementKinds: Bool {
    branches.allSatisfy { $0.predicate.isElementKind }
  }

  init(_ condition: Object) throws {
    let kind = try condition.string("kind")
    clipboard = try ClipboardWait(condition)
    if clipboard != nil {
      isAnyOf = false
      branches = []
    } else if kind == "anyOf" {
      for field in Self.anyOfDisallowedFields where condition[field] != nil {
        throw RPCError(
          .invalidArgument,
          "condition.kind: \"anyOf\" only accepts conditions (move \(field) into condition.conditions)."
        )
      }
      guard let rawConditions = condition["conditions"] as? [Any] else {
        throw RPCError(.invalidArgument, "condition.kind: \"anyOf\" requires a conditions array.")
      }
      guard rawConditions.count >= 2 else {
        throw RPCError(
          .invalidArgument, "condition.kind: \"anyOf\" requires at least two leaf conditions.")
      }
      var parsed = [ParsedWaitBranch]()
      parsed.reserveCapacity(rawConditions.count)
      for (index, item) in rawConditions.enumerated() {
        guard let sub = item as? Object else {
          throw RPCError(.invalidArgument, "condition.conditions[\(index)] must be an object.")
        }
        let subKind = try sub.string("kind")
        let predicate = try WaitPredicate(sub, kind: subKind)
        let subSnap = try sub["snapshotId"].map { _ in try sub.string("snapshotId") }
        let subRef = try sub["ref"].map { _ in try sub.string("ref") }
        parsed.append(
          ParsedWaitBranch(
            index: index, raw: sub, predicate: predicate, snapshotId: subSnap, ref: subRef))
      }
      self.isAnyOf = true
      self.branches = parsed
    } else {
      let predicate = try WaitPredicate(condition, kind: kind)
      let subSnap = try condition["snapshotId"].map { _ in try condition.string("snapshotId") }
      let subRef = try condition["ref"].map { _ in try condition.string("ref") }
      self.isAnyOf = false
      self.branches = [
        ParsedWaitBranch(
          index: 0, raw: condition, predicate: predicate, snapshotId: subSnap, ref: subRef)
      ]
    }
  }

  func validateCaptureArgs(_ p: Object) throws -> String? {
    guard p["cropRect"] == nil, p["cropRef"] == nil, p["annotate"] == nil else {
      throw RPCError(.invalidArgument, "Wait does not support cropRect, cropRef, or annotate.")
    }
    let savePath = try p["saveImagePath"].map { _ in try p.string("saveImagePath") }
    if let savePath, savePath.isEmpty {
      throw RPCError(.invalidArgument, "saveImagePath must be non-empty.")
    }
    let capture = try CaptureRequest(p)
    if capture.requested && branches.allSatisfy({ $0.predicate.kind == "window_absent" }) {
      throw RPCError(
        .invalidArgument,
        "Capture requires at least one condition other than window_absent.")
    }
    return savePath
  }

  func validateSurfaceScope(_ scope: SurfaceScope, target: Object) throws {
    guard allElementKinds else {
      throw RPCError(.invalidArgument, "Non-window scopes require element_* wait conditions.")
    }
    try validateSurfaceObserveArgs(scope, target)
  }
}

struct IndexedWaitPredicate {
  let index: Int
  let predicate: WaitPredicate
}

struct MultiWaitResult {
  let matches: [Int: WaitMatch]
  let eliminated: Set<Int>
  let truncated: Bool
  let truncatedReasons: [TruncationReason]
  let visitedCount: Int
  var lazyWebPending = false
  var prefix: [AXUIElement: AXBatch]?

  func winner(in entries: [IndexedWaitPredicate]) -> (index: Int, match: WaitMatch)? {
    for entry in entries {
      if entry.predicate.kind == "element_absent" {
        if !eliminated.contains(entry.index) && !truncated && !lazyWebPending {
          return (entry.index, WaitMatch(visitedCount: visitedCount))
        }
      } else if let hit = matches[entry.index] {
        return (
          entry.index,
          WaitMatch(fields: hit.fields, element: hit.element, visitedCount: visitedCount)
        )
      }
    }
    return nil
  }
}
