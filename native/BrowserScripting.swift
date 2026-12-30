import AppKit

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
    return allWindows([
      "automationPermission": permission.rawValue, "automationHint": automationHint,
    ])
  }
  let (result, _) = await browserWork(requestDeadline: requestDeadline) {
    op -> [CGWindowID: JSONPayload] in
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

enum TabAction { case select, close, reload }

@MainActor private func withBrowserWindow<T: Sendable>(
  _ w: NativeWindow, dispatch: ActionDispatch, requestDeadline: DispatchTime?,
  perform: @escaping @Sendable (BrowserWindowCatalog, Descriptor, () throws -> Void) throws -> T
) async throws -> T {
  guard let family = BrowserFamily(app: w.app), w.role == kAXWindowRole, w.parentEl == nil else {
    throw RPCError(
      .unsupportedAction, "This action requires a scriptable Safari or Chromium browser window.")
  }
  guard
    try await browserPermission(
      w, promptOnFirstUse: PermissionPrompt.onUse == .firstUse, requestDeadline: requestDeadline
    ) == .granted
  else {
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
  else {
    throw RPCError(
      .invalidArgument, "Expected windowId, one tabId or tabIndex, script and mutating.")
  }
  let w = try await AXWorker.run { try Discovery().resolveWindow(["windowId": windowId]) }
  let pid = w.pid
  let before = await AXWorker.run { focusState(pid) }
  let dispatch = ActionDispatch()
  let reply: Result<String, Error>
  var info: Object
  do {
    let outcome = try await withBrowserWindow(w, dispatch: dispatch, requestDeadline: deadline) {
      let (res, meta) = try $0.page(
        window: $1, tabIndex: tabIndex, tabId: tabId, script: script,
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
  return [
    "windowId": nullable(w.id), "url": url.absoluteString, "newTab": newTab, "verified": false,
  ]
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
  try await controlTab(
    .select, w, tabIndex: tabIndex, tabId: tabId,
    dispatch: dispatch, requestDeadline: requestDeadline)
}

@MainActor func closeTab(
  _ w: NativeWindow, tabIndex: Int? = nil, tabId: String? = nil, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  try await controlTab(
    .close, w, tabIndex: tabIndex, tabId: tabId,
    dispatch: dispatch, requestDeadline: requestDeadline)
}

@MainActor func reloadTab(
  _ w: NativeWindow, tabIndex: Int? = nil, tabId: String? = nil, dispatch: ActionDispatch,
  requestDeadline: DispatchTime? = nil
) async throws -> Object {
  try await controlTab(
    .reload, w, tabIndex: tabIndex, tabId: tabId,
    dispatch: dispatch, requestDeadline: requestDeadline)
}
