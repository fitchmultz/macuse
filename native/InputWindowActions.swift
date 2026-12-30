import AppKit
import ApplicationServices
import MachO

func cgWindowOwnerPID(_ id: CGWindowID) -> pid_t? {
  let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [Object]
  return windows?.first?[kCGWindowOwnerPID as String] as? pid_t
}

enum CGWindowOwnerLookup: Equatable {
  case owned(pid_t)
  case absent
  case unavailable
}

func cgWindowOwnerLookup(_ id: CGWindowID) -> CGWindowOwnerLookup {
  guard let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [Object] else {
    return .unavailable
  }
  if let pid = windows.first?[kCGWindowOwnerPID as String] as? pid_t {
    return .owned(pid)
  }
  guard windows.isEmpty else { return .unavailable }
  let inventory = CGEntry.inventory()
  guard !inventory.isEmpty else { return .unavailable }
  if let entry = inventory.first(where: { $0.id == id }) {
    return .owned(entry.pid)
  }
  return .absent
}

func isWindowCloseConfirmed(
  axRoleError: AXError, cgLookup: CGWindowOwnerLookup, expectedPid: pid_t
) -> Bool {
  if axRoleError == .invalidUIElement { return true }
  switch cgLookup {
  case .owned(let pid): return pid != expectedPid
  case .absent: return true
  case .unavailable: return false
  }
}

func remoteHostPID(
  for w: NativeWindow, element: AXUIElement? = nil, checkFocusedElement: Bool = true
) -> pid_t? {
  var inventory: [CGEntry]?
  func windowOwner(_ id: CGWindowID) -> pid_t? {
    if let pid = cgWindowOwnerPID(id) { return pid }
    // ViewBridge's off-screen backing window can be absent from a single-window lookup.
    if inventory == nil { inventory = CGEntry.inventory() }
    return inventory?.first { $0.id == id }?.pid
  }
  func remoteOwner(_ el: AXUIElement) -> pid_t? {
    if let pid = axPid(el), pid != w.pid { return pid }
    if let id = axWindowId(for: el), id != w.id,
      let pid = windowOwner(id), pid != w.pid
    {
      return pid
    }
    return nil
  }
  if let element, let pid = remoteOwner(element) { return pid }
  let childSurface = w.role == kAXSheetRole || w.role == kAXPopoverRole
  if checkFocusedElement || childSurface,
    let focused = axElement(appAX(w.pid), kAXFocusedUIElementAttribute),
    isDescendant(focused, of: w.el), let pid = remoteOwner(focused)
  {
    return pid
  }
  guard childSurface else { return nil }
  let children = checkedAXElements(ax(w.el, kAXChildrenAttribute)) ?? []
  for child in children {
    if let pid = remoteOwner(child) { return pid }
  }
  return nil
}

func remoteViewDescription(role: String?, pid: pid_t) -> String {
  if role == kAXSheetRole || role == kAXPopoverRole {
    return "Out-of-process XPC sheet (remote pid \(pid))"
  }
  return "Window containing a remote/out-of-process view (pid \(pid))"
}

// Read only the architecture table and each slice's header and load commands. A universal
// binary's native slice can be many megabytes beyond the beginning of the file.
private func machOLinksSDL3(size: Int, read: (Int, Int) throws -> Data) rethrows -> Bool {
  func thin(offset: Int, length: Int) throws -> Bool {
    let headerSize = MemoryLayout<mach_header_64>.size
    guard offset >= 0, length >= headerSize, offset <= size - length else { return false }
    let header = try read(offset, headerSize)
    guard header.count == headerSize, header.word(at: 0) == MH_MAGIC_64 else { return false }
    let count = Int(header.word(at: 16))
    let bytes = Int(header.word(at: 20))
    guard bytes <= length - headerSize, bytes <= 1 << 20, count <= bytes / 8 else { return false }
    let commands = try read(offset + headerSize, bytes)
    guard commands.count == bytes else { return false }
    var start = 0
    var found = false
    for _ in 0..<count {
      guard start <= bytes - 8 else { return false }
      let command = commands.word(at: start)
      let length = Int(commands.word(at: start + 4))
      guard length >= 8, length.isMultiple(of: 8), length <= bytes - start else { return false }
      let end = start + length
      switch command {
      case UInt32(LC_LOAD_DYLIB), LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB, UInt32(LC_LAZY_LOAD_DYLIB):
        let minimum = MemoryLayout<dylib_command>.size
        guard length >= minimum else { return false }
        let name = Int(commands.word(at: start + 8))
        guard name >= minimum, name < length else { return false }
        let path = commands[(commands.startIndex + start + name)..<(commands.startIndex + end)]
        guard let nul = path.firstIndex(of: 0) else { return false }
        let dylib = String(decoding: path[..<nul], as: UTF8.self)
        if dylib.contains("libSDL3") || dylib.contains("/SDL3.framework/") { found = true }
      default: break
      }
      start = end
    }
    return found && start == bytes
  }

  guard size >= 8 else { return false }
  let header = try read(0, 8)
  guard header.count == 8 else { return false }
  let magic = header.word(at: 0)
  if magic == MH_MAGIC_64 { return try thin(offset: 0, length: size) }
  let wide = magic == FAT_MAGIC_64 || magic == FAT_CIGAM_64
  guard wide || magic == FAT_MAGIC || magic == FAT_CIGAM else { return false }
  let swapped = magic == FAT_CIGAM || magic == FAT_CIGAM_64
  let count = Int(header.word(at: 4, swapped: swapped))
  let stride = wide ? MemoryLayout<fat_arch_64>.size : MemoryLayout<fat_arch>.size
  guard count > 0, count <= 64, count * stride <= size - 8 else { return false }
  let table = try read(8, count * stride)
  guard table.count == count * stride else { return false }
  for index in 0..<count {
    let start = index * stride + 8
    func field(_ position: Int) -> Int? {
      if !wide { return Int(table.word(at: position, swapped: swapped)) }
      let value = table.withUnsafeBytes {
        $0.loadUnaligned(fromByteOffset: position, as: UInt64.self)
      }
      return Int(exactly: swapped ? value.byteSwapped : value)
    }
    guard let offset = field(start), let length = field(start + (wide ? 8 : 4)),
      offset >= 8 + table.count
    else { continue }
    if try thin(offset: offset, length: length) { return true }
  }
  return false
}

extension Data {
  // Callers validate the complete enclosing record before reading its fields.
  fileprivate func word(at offset: Int, swapped: Bool = false) -> UInt32 {
    guard offset >= 0, offset <= count - MemoryLayout<UInt32>.size else { return 0 }
    let value = withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self) }
    return swapped ? value.byteSwapped : value
  }
}

func machOLinksSDL3(_ data: Data) -> Bool {
  machOLinksSDL3(size: data.count) { offset, length in
    data.dropFirst(offset).prefix(length)
  }
}

@MainActor private var sdl3Cache = [String: (mtime: Date, size: Int, linked: Bool)]()

private let freeRDPBundle = "com.freerdp.client.sdl3"

@MainActor func isFreeRDPSDL3Process(pid: pid_t) -> Bool {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
  if app.bundleIdentifier == freeRDPBundle { return true }
  guard let rawUrl = app.executableURL else { return false }
  let names = [rawUrl.lastPathComponent, rawUrl.resolvingSymlinksInPath().lastPathComponent]
  guard names.contains(where: { $0 == "sdl-freerdp" || $0 == "sdl-freerdp3" }) else { return false }
  return machOLinksSDL3(at: rawUrl)
}

@MainActor func isSDL3Process(pid: pid_t) -> Bool {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
  if app.bundleIdentifier == freeRDPBundle { return true }
  guard let rawUrl = app.executableURL else { return false }
  return machOLinksSDL3(at: rawUrl)
}

@MainActor func machOLinksSDL3(at rawUrl: URL) -> Bool {
  let url = rawUrl.resolvingSymlinksInPath()
  guard let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
    let mtime = values.contentModificationDate, let size = values.fileSize
  else { return false }
  if let cached = sdl3Cache[url.path], cached.mtime == mtime, cached.size == size {
    return cached.linked
  }
  do {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let linked = try machOLinksSDL3(size: size) { offset, length in
      try file.seek(toOffset: UInt64(offset))
      return try file.read(upToCount: length) ?? Data()
    }
    sdl3Cache[url.path] = (mtime, size, linked)
    return linked
  } catch {
    return false
  }
}

struct CloseSheetButton<ID: Equatable> {
  let id: ID, title: String
  var label: String {
    title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      .replacingOccurrences(of: "’", with: "'")
  }
  var confirmsClose: Bool {
    [
      "close", "close all", "close tabs", "close window", "leave", "leave page", "leave site",
      "don't save", "discard", "quit", "ok", "continue",
    ]
    .contains(label)
  }
}

func selectCloseSheetConfirmation<ID: Equatable>(
  sheetRole: String?, buttons: [CloseSheetButton<ID>], complete: Bool, cancelId: ID?,
  confirmButton: String? = nil
) -> ID? {
  guard complete, sheetRole == kAXSheetRole else { return nil }
  let matches = buttons.filter { button in
    guard button.id != cancelId else { return false }
    if let confirmButton {
      return button.title.caseInsensitiveCompare(confirmButton) == .orderedSame
    }
    return button.confirmsClose
  }
  return matches.count == 1 ? matches.first?.id : nil
}

private struct CloseSheet {
  let el: AXUIElement, windowId: CGWindowID?

  func scanButtons() -> (buttons: [CloseSheetButton<AXUIElement>], complete: Bool) {
    var seen = Set<AXUIElement>()
    var pending = [el]
    var result = [CloseSheetButton<AXUIElement>]()
    var complete = true
    while let element = pending.popLast() {
      guard seen.insert(element).inserted else { continue }
      let role: String
      do {
        guard let value = try readAX(element, kAXRoleAttribute) as? String else { continue }
        role = value
      } catch {
        complete = false
        continue
      }
      if role == kAXButtonRole {
        var title = ""
        do {
          if let t = try readAX(element, kAXTitleAttribute) as? String {
            title = t
          } else if let d = try readAX(element, kAXDescriptionAttribute) as? String {
            title = d
          }
        } catch {
          complete = false
        }
        result.append(CloseSheetButton(id: element, title: title))
      } else if CFEqual(element, el)
        || ![kAXWindowRole, kAXSheetRole, kAXPopoverRole].contains(role)
      {
        do {
          pending.append(contentsOf: try childrenAX(element).reversed())
        } catch {
          complete = false
        }
      }
    }
    return (result, complete)
  }

  func confirmation(
    in scan: (buttons: [CloseSheetButton<AXUIElement>], complete: Bool), title: String?
  ) -> AXUIElement? {
    guard scan.complete else { return nil }
    let sheetRole: String?
    let cancel: AXUIElement?
    do {
      sheetRole = try readAX(el, kAXRoleAttribute) as? String
      cancel = checkedCF(try readAX(el, kAXCancelButtonAttribute), as: AXUIElement.self)
    } catch {
      return nil
    }
    return selectCloseSheetConfirmation(
      sheetRole: sheetRole, buttons: scan.buttons, complete: true, cancelId: cancel,
      confirmButton: title)
  }
}

@MainActor func closeWindow(
  _ w: NativeWindow, confirmSheet: Bool, confirmButton: String?, allowFocus: Bool,
  dispatch: ActionDispatch
) async throws -> Object {
  let button = axElement(w.el, kAXCloseButtonAttribute)
  let wake = AXWake()
  defer { wake.invalidate() }
  wake.setWatches(
    AXWatch.on(w.pid, appAX(w.pid), [kAXSheetCreatedNotification, kAXWindowCreatedNotification])
      + AXWatch.on(w.pid, w.el, [kAXSheetCreatedNotification, kAXUIElementDestroyedNotification]))

  func sheets(in windows: [NativeWindow]) -> (sheets: [CloseSheet], complete: Bool) {
    var complete = true
    var result = windows.compactMap { child -> CloseSheet? in
      guard child.role == kAXSheetRole || child.role == kAXPopoverRole,
        child.parentEl.map({ CFEqual($0, w.el) }) == true
          || (w.id != nil && child.parentWindowId == w.id)
      else { return nil }
      return CloseSheet(el: child.el, windowId: child.id)
    }
    var attached = [AXUIElement]()
    do {
      if let raw = try readAX(w.el, "AXSheets") {
        if let list = checkedAXElements(raw) {
          attached.append(contentsOf: list)
        } else {
          complete = false
        }
      }
    } catch {
      complete = false
    }
    do {
      for child in try childrenAX(w.el) {
        do {
          let role = try readAX(child, kAXRoleAttribute) as? String
          if role == kAXSheetRole || role == kAXPopoverRole {
            attached.append(child)
          }
        } catch {
          complete = false
        }
      }
    } catch {
      complete = false
    }
    for el in attached where !result.contains(where: { CFEqual($0.el, el) }) {
      let id = axWindowId(for: el)
      result.append(CloseSheet(el: el, windowId: id == w.id ? nil : id))
    }
    return (result, complete)
  }

  let baselineScan = sheets(in: try Discovery().windows(w.app))
  let baseline = Set(baselineScan.sheets.map(\.el))
  func outcome(waitForSheet: Bool) async throws -> (
    closed: Bool, sheets: [CloseSheet], complete: Bool
  ) {
    let deadline = ContinuousClock.now + .milliseconds(250)
    while true {
      let seen = wake.revision
      if kill(w.pid, 0) != 0 && errno == ESRCH { return (true, [], true) }
      let birth = try? processBirthToken(pid: w.pid)
      if let birth, birth != w.birth { return (true, [], true) }
      if birth == w.birth, let live = try? Discovery().windows(w.app) {
        if !live.contains(where: { sameWindow($0, w) || CFEqual($0.el, w.el) }) {
          if isWindowCloseConfirmed(
            axRoleError: axResult(w.el, kAXRoleAttribute).0,
            cgLookup: w.id.map(cgWindowOwnerLookup) ?? .unavailable,
            expectedPid: w.pid)
          {
            return (true, [], true)
          }
        } else if waitForSheet {
          let postScan = sheets(in: live)
          let opened = postScan.sheets.filter { !baseline.contains($0.el) }
          if !opened.isEmpty {
            return (false, opened, baselineScan.complete && postScan.complete)
          }
        }
      }
      let now = ContinuousClock.now
      if now >= deadline { return (false, [], baselineScan.complete) }
      try await wake.wait(after: seen, until: min(deadline, now + .milliseconds(50)))
    }
  }

  if let button {
    try dispatch.performAX(button, kAXPressAction)
  } else {
    _ = try await keyboard(
      "key", ["key": "w", "modifiers": ["command"], "allowFocus": allowFocus],
      dispatch, window: w, ref: nil)
  }
  let outcomeAfterPress = try await outcome(waitForSheet: true)
  guard let sheet = outcomeAfterPress.sheets.first else {
    return ["closed": outcomeAfterPress.closed, "verified": outcomeAfterPress.closed]
  }
  let scan = sheet.scanButtons()
  let buttons = scan.buttons
  let summary: Object = [
    "windowId": nullable(sheet.windowId), "parentWindowId": nullable(w.id),
    "role": nullable(ax(sheet.el, kAXRoleAttribute) as? String),
    "title": nullable(ax(sheet.el, kAXTitleAttribute) as? String), "buttons": buttons.map(\.title),
  ]
  var result: Object = ["closed": false, "verified": true, "blockingSheet": summary]
  if confirmSheet || confirmButton != nil {
    guard outcomeAfterPress.complete, outcomeAfterPress.sheets.count == 1,
      let confirm = sheet.confirmation(in: scan, title: confirmButton)
    else {
      result["confirmedSheet"] = false
      return result
    }
    do {
      try dispatch.performAX(confirm, kAXPressAction)
    } catch let error as RPCError {
      throw RPCError(error.code, error.message, ["blockingSheet": summary])
    }
    let closed = try await outcome(waitForSheet: false).closed
    result["confirmedSheet"] = true
    result["closed"] = closed
    result["verified"] = closed
  }
  return result
}
