import ApplicationServices
import Foundation

extension NSRange {
  fileprivate var json: Object { ["location": location, "length": length] }

  // AX offsets count UTF-16 code units. Require both ends to be Swift Character
  // boundaries too, including for empty ranges and multi-scalar emoji.
  fileprivate func coversWholeCharacters(in text: String) -> Bool {
    location >= 0 && length >= 0 && location <= text.utf16.count
      && length <= text.utf16.count - location
      && String.Index(utf16Offset: location, in: text).samePosition(in: text) != nil
      && String.Index(utf16Offset: upperBound, in: text).samePosition(in: text) != nil
  }
}

private func literal(_ action: Object, _ key: String) throws -> String {
  let text = try action.string(key)
  guard !text.isEmpty else { throw RPCError(.invalidArgument, "\(key) must not be empty.") }
  return text
}

enum TextRead: Equatable {
  case value, selection
  case range(NSRange)
  case find(String, start: Int, count: Int)

  init(_ kind: String, _ action: Object) throws {
    if kind == "find_text" {
      let start = try action.int("start", 0)
      let count = try action.int("count", Int.max)
      guard start >= 0, count >= 0 else {
        throw RPCError(.invalidArgument, "find_text requires nonnegative start and count.")
      }
      self = .find(try literal(action, "text"), start: start, count: count)
    } else if try action.flag("selectionOnly") {
      guard action["range"] == nil else {
        throw RPCError(.invalidArgument, "Use selectionOnly: true or range, not both.")
      }
      self = .selection
    } else if let raw = action["range"] {
      guard let range = raw as? Object, range.count == 2 else {
        throw RPCError(.invalidArgument, "Expected a range with location and length.")
      }
      let location: Int = try range.integer("location")
      let length: Int = try range.integer("length")
      guard location >= 0, length >= 0, location <= Int.max - length else {
        throw RPCError(.invalidArgument, "Invalid UTF-16 range.")
      }
      self = .range(NSRange(location: location, length: length))
    } else {
      self = .value
    }
  }

  func read(
    _ ref: StoredElement, deadline: DispatchTime? = nil,
    readAttribute: (AXUIElement, String) throws -> CFTypeRef? = readAX
  ) throws -> Object {
    let text = try readTextValue(ref, selected: self == .selection, readAttribute: readAttribute)
    switch self {
    case .value, .selection: return ["text": text]
    case .range(let range):
      guard range.coversWholeCharacters(in: text) else {
        throw RPCError(.invalidArgument, "The UTF-16 range is out of bounds or splits a character.")
      }
      return ["text": (text as NSString).substring(with: range)]
    case .find(let needle, let start, let count):
      var search = LiteralSearch(needle, in: text)
      var ranges = [Object]()
      while let match = try search.next(deadline: deadline) {
        if search.count > start && ranges.count < count { ranges.append(match.json) }
      }
      try checkReadDeadline(deadline)
      return [
        "ranges": ranges, "matchCount": search.count,
        "hasMore": search.count - start > ranges.count,
      ]
    }
  }
}

func readTextValue(
  _ ref: StoredElement, selected: Bool = false,
  readAttribute: (AXUIElement, String) throws -> CFTypeRef? = readAX
) throws -> String {
  _ = try nonsecureRole(ref, readAttribute: readAttribute)
  let attribute = selected ? kAXSelectedTextAttribute : kAXValueAttribute
  guard let text = try readAttribute(ref.el, attribute) as? String else {
    throw RPCError(.unsupportedAction, "The field does not expose a string for \(attribute).")
  }
  return text
}

private struct LiteralSearch {
  private let needle: String, text: String, source: NSString
  private var start = 0
  private(set) var count = 0

  init(_ needle: String, in text: String) {
    self.needle = needle
    self.text = text
    source = text as NSString
  }

  mutating func next(overlapping: Bool = false, deadline: DispatchTime? = nil) throws -> NSRange? {
    while start < source.length {
      try Task.checkCancellation()
      try checkReadDeadline(deadline)
      let match = source.range(
        of: needle, options: .literal,
        range: NSRange(location: start, length: source.length - start))
      guard match.location != NSNotFound else { break }
      start = match.location + 1
      guard match.coversWholeCharacters(in: text) else { continue }
      if !overlapping { start = match.upperBound }
      count += 1
      return match
    }
    return nil
  }
}

private enum TextOccurrence: Equatable {
  case unique
  case index(Int)
  case last, all

  init(_ action: Object, allowAll: Bool) throws {
    guard let raw = action["occurrence"] else {
      self = .unique
      return
    }
    if raw as? String == "last" {
      self = .last
      return
    }
    if allowAll, raw as? String == "all" {
      self = .all
      return
    }
    let index: Int = try action.integer("occurrence")
    guard index > 0 else { throw RPCError(.invalidArgument, "occurrence starts at 1.") }
    self = .index(index)
  }

  func matches(of needle: String, in text: String) throws -> [NSRange] {
    var search = LiteralSearch(needle, in: text)
    var matches = [NSRange]()
    // Only uniqueness must detect an overlapping second match.
    while let match = try search.next(overlapping: self == .unique) {
      switch self {
      case .index(let index):
        if search.count == index { return [match] }
      case .last: matches = [match]
      case .unique where !matches.isEmpty:
        throw RPCError(
          .ambiguousTarget,
          "Text matches more than once. Specify occurrence or include more surrounding text.")
      case .unique, .all: matches.append(match)
      }
    }
    return matches
  }
}

struct LiteralTextEdit {
  private let needle: String, occurrence: TextOccurrence
  let replacement: String?

  init(_ kind: String, _ action: Object) throws {
    let replace = kind == "replace_text"
    needle = try literal(action, replace ? "oldText" : "text")
    occurrence = try TextOccurrence(action, allowAll: replace)
    replacement = replace ? try action.string("newText") : nil
  }

  func ranges(in text: String) throws -> [NSRange] {
    let matches = try occurrence.matches(of: needle, in: text)
    guard !matches.isEmpty else {
      throw RPCError(.targetNotFound, "The requested text occurrence was not found in the field.")
    }
    return matches
  }

  @MainActor func apply(
    to text: String, requestDeadline: DispatchTime? = nil, now: () -> DispatchTime = { .now() },
    edit: (TextSelection) async throws -> String
  ) async throws -> Object {
    let matches = try ranges(in: text)
    var current = text
    var verified = 0
    do {
      // Editing right to left preserves the remaining offsets. A replacement
      // beginning with a combining mark can still change a character boundary.
      for range in matches.reversed() {
        // Finish verifying a dispatched edit before deciding whether to start another.
        try Task.checkCancellation()
        if let requestDeadline, now() >= requestDeadline {
          throw RPCError(.actionFailed, "The request timed out before selecting text.")
        }
        guard range.coversWholeCharacters(in: current) else {
          throw RPCError(.targetChanged, "A previous edit changed a character boundary.")
        }
        current = try await edit(TextSelection(value: current, range: range))
        verified += 1
      }
    } catch {
      guard occurrence == .all else { throw error }
      let failure = errorFor(error)
      throw RPCError(
        failure.code, "\(failure.message) Verified \(verified) of \(matches.count) replacements.",
        ["replacedCount": verified, "matchCount": matches.count], axError: failure.axError)
    }
    guard let replacement else { return ["verified": true, "selectedRange": matches[0].json] }
    var result: Object = ["verified": true, "newLength": replacement.utf16.count]
    if occurrence == .all {
      result["replacedCount"] = verified
    } else {
      result["replacedRange"] = matches[0].json
    }
    return result
  }
}
