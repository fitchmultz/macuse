import AppKit
import ApplicationServices
import OSAKit

func installedApplicationURL(_ selector: String) -> URL? {
  let ws = NSWorkspace.shared
  return ws.urlForApplication(withBundleIdentifier: selector)
    ?? MacuseApplicationPath(ws, selector).map { URL(fileURLWithPath: $0) }
}

private func isApplicationPath(_ selector: String) -> Bool {
  selector.contains("/") || selector.hasPrefix("~")
}

func launchBundleURL(
  _ urls: [URL?], newInstance: Bool, candidates: @autoclosure () -> [Object] = []
) throws -> URL? {
  guard urls.count > 1 else { return urls.first ?? nil }
  // A new instance targets an installation, not any of its running processes.
  if newInstance, let first = urls[0], urls.dropFirst().allSatisfy({ $0 == first }) {
    return first
  }
  throw RPCError(
    .ambiguousTarget, "Multiple applications match. Specify the application path.", candidates())
}

func applicationURL(_ selector: String, cwd: String? = nil, newInstance: Bool = false) throws -> URL
{
  var url: URL?
  if isApplicationPath(selector) {
    url = try localPath(selector, cwd: cwd)
  } else {
    let discovery = Discovery()
    let matches = try discovery.listApps(["app": selector])
    url =
      matches.isEmpty
      ? installedApplicationURL(selector)
      : try launchBundleURL(
        matches.map(\.bundleURL), newInstance: newInstance,
        candidates: matches.map(discovery.appCandidate))
  }
  guard let url, url.pathExtension == "app", Bundle(url: url)?.executableURL != nil else {
    throw RPCError(.targetNotFound, "Cannot resolve application bundle.")
  }
  return url
}

func launchConfiguration(_ p: Object) throws -> NSWorkspace.OpenConfiguration {
  let config = NSWorkspace.OpenConfiguration()
  config.activates = try p.flag("activate")
  if !config.activates { config.promptsUserIfNeeded = false }
  if try isApplicationPath(p.string("app")) { config.allowsRunningApplicationSubstitution = false }
  config.createsNewApplicationInstance = try p.flag("newInstance")
  config.arguments = try p.strings("args")
  return config
}

@MainActor private func launch(_ p: Object, _ dispatch: ActionDispatch) async throws -> Object {
  let config = try launchConfiguration(p)
  let url = try applicationURL(
    p.string("app"), cwd: p["cwd"] as? String,
    newInstance: config.createsNewApplicationInstance)
  dispatch.sent = true
  let running = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
  return [
    "pid": running.processIdentifier, "app": nullable(running.localizedName),
    "bundleId": nullable(running.bundleIdentifier), "bundlePath": (running.bundleURL ?? url).path,
  ]
}

/// A launch can create a second process with the same app name. Resolve subsequent
/// selectors against this batch's launches before consulting the system inventory.
struct BatchLaunch {
  let pid: pid_t
  private let birth: String?
  private let selectors: [String]

  init(pid: pid_t, selector: String, result: Object) {
    self.pid = pid
    birth = try? processBirthToken(pid: pid)
    selectors = [selector] + ["app", "bundleId", "bundlePath"].compactMap { result[$0] as? String }
  }

  func validate() throws {
    guard let birth, (try? processBirthToken(pid: pid)) == birth else {
      throw RPCError(.targetChanged, "Launched process identity changed.")
    }
  }

  @discardableResult static func bind(
    _ target: inout Object, from launches: [BatchLaunch], defaultToLast: Bool = false
  ) throws -> BatchLaunch? {
    guard !launches.isEmpty, target["pid"] == nil, target["windowId"] == nil else { return nil }
    let match: BatchLaunch?
    if let selector = target["app"] as? String {
      match = launches.last { launch in
        launch.selectors.contains { $0.caseInsensitiveCompare(selector) == .orderedSame }
      }
    } else {
      match = defaultToLast ? launches.last : nil
    }
    guard let match else { return nil }
    try match.validate()
    target["pid"] = match.pid
    // The original launch selector may be relative or a Launch Services alias.
    target.removeValue(forKey: "app")
    return match
  }
}

private let scriptQueue = DispatchQueue(label: "macuse.osa")

@MainActor private func runScript(
  language: String, source: String, deadline: DispatchTime, dispatch: ActionDispatch
) async throws -> Object {
  // OSAScript execution is synchronous and cannot be interrupted reliably. Never start
  // expired work from the serial queue; a timeout after execution starts is ambiguous.
  let operation = BrowserOperation(deadline)
  let (result, sent): (Result<Object, Error>, Bool) = await withTaskCancellationHandler {
    await withCheckedContinuation { continuation in
      operation.onCancel { continuation.resume(returning: (.failure(CancellationError()), false)) }
      scriptQueue.async {
        let result: Result<Object, Error> = Result {
          guard let language = OSALanguage(forName: language) else {
            throw RPCError(.unsupportedAction, "The requested scripting language is unavailable.")
          }
          let script = OSAScript(source: source, language: language)
          var error: NSDictionary?
          do { try operation.check(mutating: true) } catch {
            throw RPCError(.actionFailed, "Script expired before execution.")
          }
          guard let descriptor = script.executeAndReturnError(&error) else {
            let number = error?[OSAScriptErrorNumber] as? Int
            throw RPCError(
              number == errAEEventNotPermitted ? .permissionDenied : .actionFailed,
              error?[OSAScriptErrorMessage] as? String ?? "Script execution failed.",
              ["number": nullable(number), "dispatched": true])
          }
          return [
            "output": descriptor.stringValue ?? descriptor.description,
            "descriptorType": descriptor.descriptorType,
          ]
        }
        if let sent = operation.finish() { continuation.resume(returning: (result, sent)) }
      }
      DispatchQueue.global().asyncAfter(deadline: deadline) {
        if let sent = operation.finish() {
          let error = RPCError(
            sent ? .unknownOutcome : .actionFailed,
            sent ? "Script timed out and may still be running." : "Script expired before execution."
          )
          continuation.resume(returning: (.failure(error), sent))
        }
      }
    }
  } onCancel: {
    operation.cancel()
  }
  dispatch.sent = sent
  return try result.get()
}

enum GlobalAction: String {
  case sleep
  case launchApp = "launch_app"
  case clipboardWrite = "clipboard_write"
  case openURL = "open_url"
  case openFile = "open_file"
  case runShortcut = "run_shortcut"
  case runAppleScript = "run_applescript"
  case runJXA = "run_jxa"
  case appActivate = "app_activate"
  case appHide = "app_hide"
  case appUnhide = "app_unhide"
  case appQuit = "app_quit"

  private static func hasWindowTarget(_ target: Object) -> Bool {
    ["windowId", "pid", "app", "snapshotId"].contains { target[$0] != nil }
  }

  static let rawInput: Set<String> = [
    "click", "hover", "mouse_down", "mouse_up", "drag", "scroll", "key", "type", "paste",
  ]

  static func needsWindow(_ kind: String, _ action: Object, target: Object) -> Bool {
    if match(kind, action) != nil { return false }
    switch kind {
    case "wait": return !ClipboardWait.matches(action["condition"])
    case _ where rawInput.contains(kind):
      return action["ref"] is Object || (kind == "drag" && LiveDrag.usesLiveRef(action))
        || hasWindowTarget(target)
    default: return true
    }
  }

  static func match(_ kind: String, _ action: Object) -> Self? {
    if kind == Self.openURL.rawValue, action["windowId"] != nil { return nil }
    return Self(rawValue: kind)
  }

  static func launchesBeforeWindowAction(_ actions: [(String, Object)]) -> Bool {
    for (kind, action) in actions {
      if kind == Self.launchApp.rawValue { return true }
      if kind == "wait", ClipboardWait.matches(action["condition"]) { continue }
      if Self.match(kind, action) == nil { return false }
    }
    return false
  }

  private static func preflightRows(
    _ kind: String, _ action: Object, snapshot: WindowSnapshot?
  ) throws {
    func checkSnapshotRef(_ raw: Any) throws {
      guard let ref = raw as? String, !ref.isEmpty else {
        throw RPCError(.invalidArgument, "Expected a nonempty element ref.")
      }
      guard let snapshot else { throw RPCError(.staleSnapshot, "Element refs require snapshotId.") }
      _ = try snapshot.element(ref)
    }
    if let ref = action["ref"], !(ref is Object) { try checkSnapshotRef(ref) }
    if kind == "read_rows" {
      _ = try RowRange(action)
      return
    }
    guard let refs = action["rowRefs"] as? [Any] else {
      throw RPCError(.invalidArgument, "Expected an array of rowRefs.")
    }
    for ref in refs {
      if let selector = ref as? Object {
        _ = try RowSelector(selector)
      } else {
        try checkSnapshotRef(ref)
      }
    }
  }

  @MainActor static func preflightTarget(
    for actions: [(String, Object)], baseTarget: Object, store: SnapshotStore,
    priorWindow: WindowSnapshot? = nil
  ) throws -> (target: Object, waits: [WaitPlan?], drags: [Int: LiveDrag]) {
    var result = baseTarget
    var expected = priorWindow
    var drags = [Int: LiveDrag]()
    // Advance only the validation target. Dispatch acquires each pin at its own step.
    let waits = try actions.enumerated().map { index, step -> WaitPlan? in
      let (kind, action) = step
      switch kind {
      case "read_text", "find_text": _ = try TextRead(kind, action)
      case "select_text", "replace_text": _ = try LiteralTextEdit(kind, action)
      case "set_checked": _ = try requestedCheckedState(action)
      case "set_value":
        _ = try SetValueVerifyMode.parse(action)
        _ = try validateSetValueScalar(action)
      case "window_tile": _ = try WindowTile(action)
      default: break
      }
      if kind == "wait" {
        let wait = try WaitPlan(action, store: store, batchTarget: result, priorWindow: expected)
        expected = wait.snapshots.pinnedSnapshot ?? expected
        wait.advanceTarget(&result)
        return wait
      }
      let rowAction = kind == "read_rows" || kind == "select_rows"
      let implicitTable = rowAction && action["ref"] == nil
      let liveDrag = kind == "drag" && LiveDrag.usesLiveRef(action)
      if (implicitTable || action["ref"] is Object || liveDrag) && !hasWindowTarget(result) {
        throw RPCError(
          .invalidArgument, "Live refs require a windowId, pid, app or window snapshot.")
      }
      if liveDrag {
        if let scope = result["scope"] as? String,
          scope == "menubar" || SurfaceScope(rawValue: scope) != nil
        {
          throw RPCError(.invalidArgument, "Live drag refs require a window.")
        }
        drags[index] = try LiveDrag(action, prior: priorWindow, store: store)
      }
      if rowAction { try preflightRows(kind, action, snapshot: priorWindow) }
      guard kind == Self.openURL.rawValue, action["windowId"] != nil else { return nil }
      let id: CGWindowID = try action.integer("windowId")
      if result["windowId"] != nil, try result.integer("windowId", as: CGWindowID.self) != id {
        throw RPCError(
          .invalidArgument, "open_url.windowId must match the action batch's windowId.")
      }
      result["windowId"] = id
      return nil
    }
    return (result, waits, drags)
  }

  @MainActor func dispatch(
    _ p: Object, _ evidence: ActionDispatch, requestDeadline: DispatchTime? = nil
  ) async throws -> Object {
    switch self {
    case .launchApp: return try await launch(p, evidence)
    case .sleep:
      try await delay(ms: p.milliseconds("ms"))
      return [:]
    case .appActivate, .appHide, .appUnhide, .appQuit:
      let app = try Discovery().resolveApp(p)
      guard let running = app.running else {
        throw RPCError(.targetNotFound, "Application is no longer running.")
      }
      let force = try p.flag("force")
      evidence.sent = true
      let accepted: Bool
      switch self {
      case .appActivate: accepted = running.activate(options: [])
      case .appHide: accepted = running.isHidden || running.hide()
      case .appUnhide: accepted = !running.isHidden || running.unhide()
      default: accepted = force ? running.forceTerminate() : running.terminate()
      }
      guard accepted else { throw RPCError(.actionFailed, "Application refused \(rawValue).") }
      return ["pid": running.processIdentifier, "verified": false]
    case .runAppleScript, .runJXA:
      let timeout = try optionalTimeoutMs(p)
      let deadline = min(
        requestDeadline ?? .distantFuture,
        timeout.map { DispatchTime.now() + .milliseconds($0) }
          ?? (requestDeadline ?? .now() + .seconds(30)))
      return try await runScript(
        language: self == .runJXA ? "JavaScript" : "AppleScript",
        source: p.string("script"), deadline: deadline, dispatch: evidence)
    case .clipboardWrite: return try writeClipboard(p, to: .general)
    case .runShortcut: return try await Shortcut.run(p)
    case .openURL, .openFile:
      let url: URL
      if self == .openFile {
        url = try existingPath(p.string("path"), cwd: p["cwd"] as? String)
      } else {
        guard p["newTab"] == nil else {
          throw RPCError(.invalidArgument, "open_url.newTab requires an action-level windowId.")
        }
        url = try actionURL(p)
      }
      let config = NSWorkspace.OpenConfiguration()
      config.activates = try p.flag("activate")
      config.promptsUserIfNeeded = false
      let application = try p["application"].map { _ in
        try applicationURL(p.string("application"), cwd: p["cwd"] as? String)
      }
      let running: NSRunningApplication
      evidence.sent = true
      do {
        if let application {
          config.allowsRunningApplicationSubstitution = false
          running = try await NSWorkspace.shared.open(
            [url], withApplicationAt: application, configuration: config)
        } else {
          running = try await NSWorkspace.shared.open(url, configuration: config)
        }
      } catch {
        throw RPCError(
          .actionFailed, "Workspace could not open the target: \(error.localizedDescription)")
      }
      return [
        "dispatched": true, "verified": false, "pid": running.processIdentifier,
        "bundleId": nullable(running.bundleIdentifier),
      ]
    }
  }
}

func actionURL(_ p: Object) throws -> URL {
  guard let url = try parseInternationalURL(p.string("url")),
    let scheme = url.scheme?.lowercased(),
    !["http", "https"].contains(scheme) || url.host?.isEmpty == false
  else { throw RPCError(.invalidArgument, "Expected an absolute URL.") }
  return url
}
