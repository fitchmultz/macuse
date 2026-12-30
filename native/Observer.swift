import AppKit
import ApplicationServices
import os

struct AXWatch: Hashable, Sendable {
  let pid: pid_t
  @AXReference var element: AXUIElement
  let notification: String

  static func on(_ pid: pid_t, _ element: AXUIElement, _ notifications: [String]) -> [Self] {
    notifications.map { Self(pid: pid, element: element, notification: $0) }
  }
}

let treeChanges = AXWake.treeChanges

/// The owner must call invalidate() on the main actor at request or session teardown.
@MainActor final class AXWake {
  nonisolated static let treeChanges: [String] = [
    kAXCreatedNotification, kAXUIElementDestroyedNotification,
    kAXLayoutChangedNotification, kAXValueChangedNotification, kAXTitleChangedNotification,
    kAXSelectedChildrenChangedNotification,
  ]

  nonisolated static let windowLifecycleChanges: [String] = [
    kAXWindowCreatedNotification, kAXWindowDeminiaturizedNotification,
    kAXWindowMiniaturizedNotification, kAXFocusedWindowChangedNotification,
    kAXMainWindowChangedNotification, kAXApplicationShownNotification,
    kAXApplicationHiddenNotification, kAXSheetCreatedNotification,
  ]

  nonisolated static let focusChanges: [String] = [
    kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification,
    kAXWindowDeminiaturizedNotification, kAXApplicationShownNotification,
  ]

  nonisolated static let webChanges: [String] = [
    "AXLoadComplete", "AXLiveRegionChanged",
  ]

  nonisolated static let richTreeChanges: [String] =
    treeChanges + [
      kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification,
      kAXApplicationShownNotification, kAXApplicationHiddenNotification,
      "AXLoadComplete", "AXLiveRegionChanged",
      kAXRowCountChangedNotification, kAXRowExpandedNotification, kAXRowCollapsedNotification,
      kAXSelectedRowsChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification,
      kAXSheetCreatedNotification,
    ]
  private let (events, continuation) = AsyncStream<Void>.makeStream(
    bufferingPolicy: .bufferingNewest(1))
  private let subscriptions = AXSubscriptions()
  private var workspaceTokens = [NSObjectProtocol](), workspacePID: pid_t?
  private var timer: Task<Void, Never>?
  private var waiting = false
  private(set) var invalidated = false
  var onNotification: ((AXUIElement, String) -> Void)?
  var onActivation: ((NSRunningApplication) -> Void)?
  private(set) var revision: UInt64 = 0
  private(set) var lastAXChange: ContinuousClock.Instant?
  var hasInstalledWatches: Bool { subscriptions.hasInstalledWatches }

  func signal(axChange: Bool = true) {
    guard !invalidated else { return }
    revision &+= 1
    if axChange { lastAXChange = .now }
    continuation.yield(())
  }

  @discardableResult func setWatches(_ watches: [AXWatch]) -> Bool {
    !invalidated && subscriptions.setWatches(watches, wake: self)
  }
}

/// Mutate from one executor. Registration can involve IPC; callbacks always run on main.
final class AXSubscriptions {
  // AX does not retain refcon. Keep the weak context alive by observer identity instead:
  // even a late callback can look it up without dereferencing a retired pointer.
  private struct Context: Sendable {
    weak var wake: AXWake?
  }
  private static let contexts = OSAllocatedUnfairLock(initialState: [ObjectIdentifier: Context]())
  private var observers = [pid_t: AXObserver]()
  private var installed = Set<AXWatch>()
  var hasInstalledWatches: Bool { !installed.isEmpty }

  deinit { invalidate() }

  private func observer(for pid: pid_t, wake: AXWake) -> AXObserver? {
    if let existing = observers[pid] { return existing }
    var observer: AXObserver?
    let rc = AXObserverCreate(
      pid,
      { observer, element, notification, _ in
        let key = ObjectIdentifier(observer)
        guard let wake = AXSubscriptions.contexts.withLock({ $0[key] })?.wake else { return }
        let subject = AXReference(wrappedValue: element)
        let name = notification as String
        MainActor.assumeIsolated {
          wake.onNotification?(subject.wrappedValue, name)
          wake.signal()
        }
      }, &observer)
    guard rc == .success, let observer else { return nil }
    let key = ObjectIdentifier(observer)
    Self.contexts.withLock { $0[key] = Context(wake: wake) }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
    observers[pid] = observer
    return observer
  }

  func invalidate() { removeWatches(except: []) }

  private func removeWatches(except desired: Set<AXWatch>) {
    for watch in installed.subtracting(desired) {
      if let observer = observers[watch.pid], kill(watch.pid, 0) == 0 || errno == EPERM {
        AXObserverRemoveNotification(observer, watch.element, watch.notification as CFString)
      }
      installed.remove(watch)
    }
    let pids = Set(desired.map(\.pid))
    for (pid, observer) in observers where !pids.contains(pid) {
      CFRunLoopSourceInvalidate(AXObserverGetRunLoopSource(observer))
      let key = ObjectIdentifier(observer)
      Self.contexts.withLock { $0[key] = nil }
      observers.removeValue(forKey: pid)
    }
  }

  @discardableResult func setWatches(_ watches: [AXWatch], wake: AXWake) -> Bool {
    let desired = Set(watches)
    removeWatches(except: desired)
    var added = false
    var unavailable = Set<pid_t>()
    for watch in desired.subtracting(installed) where !unavailable.contains(watch.pid) {
      if Task.isCancelled { break }
      guard let observer = observer(for: watch.pid, wake: wake) else {
        unavailable.insert(watch.pid)
        continue
      }
      let rc = AXObserverAddNotification(
        observer, watch.element, watch.notification as CFString, nil)
      if rc == .cannotComplete { unavailable.insert(watch.pid) }
      if rc == .success || rc == .notificationAlreadyRegistered {
        installed.insert(watch)
        if rc == .success { added = true }
      }
    }
    return added
  }
}

extension AXWake {
  @discardableResult func watchWorkspaceLifecycle(pid: pid_t?) -> Bool {
    guard !invalidated else { return false }
    let changed = workspacePID != pid
    workspacePID = pid
    guard workspaceTokens.isEmpty else { return changed }
    let center = NSWorkspace.shared.notificationCenter
    let appNotifications: [NSNotification.Name] = [
      NSWorkspace.didLaunchApplicationNotification,
      NSWorkspace.didTerminateApplicationNotification,
      NSWorkspace.didActivateApplicationNotification,
      NSWorkspace.didDeactivateApplicationNotification,
      NSWorkspace.didHideApplicationNotification,
      NSWorkspace.didUnhideApplicationNotification,
    ]
    for name in appNotifications {
      workspaceTokens.append(
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
          let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
          MainActor.assumeIsolated {
            guard let self, self.workspacePID == nil || self.workspacePID == app?.processIdentifier
            else { return }
            if name == NSWorkspace.didActivateApplicationNotification, let app {
              self.onActivation?(app)
            }
            self.signal(axChange: false)
          }
        })
    }
    workspaceTokens.append(
      center.addObserver(
        forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.signal(axChange: false)
        }
      })
    return true
  }

  func stopWatchingWorkspace() {
    for token in workspaceTokens { NSWorkspace.shared.notificationCenter.removeObserver(token) }
    workspaceTokens.removeAll()
  }

  func wait(
    after seen: UInt64, notBefore: ContinuousClock.Instant? = nil,
    until deadline: ContinuousClock.Instant
  ) async throws {
    try Task.checkCancellation()
    guard !waiting else { throw RPCError(.invalidArgument, "An AX wait is already pending.") }
    waiting = true
    var armed: ContinuousClock.Instant?
    defer {
      waiting = false
      timer?.cancel()
      timer = nil
    }
    continuation.yield(())  // Check the revision even if the event preceded this suspension.
    for await _ in events {
      try Task.checkCancellation()
      guard !invalidated else { throw CancellationError() }
      let now = ContinuousClock.now
      let changed = revision != seen
      let earliest = notBefore ?? now
      if now >= deadline || (changed && now >= earliest) { return }
      let next = changed ? min(earliest, deadline) : deadline
      if armed != next {
        armed = next
        timer?.cancel()
        timer = Task { [continuation] in
          do {
            try await ContinuousClock().sleep(until: next)
            continuation.yield(())
          } catch {
            // Cancellation disarms the timer.
          }
        }
      }
    }
    throw CancellationError()
  }

  func settle(milliseconds: Int) async throws -> Object {
    let start = ContinuousClock.now
    let quiet = Duration.milliseconds(milliseconds)
    let deadline = start + quiet + quiet
    while true {
      let end = max(start, lastAXChange ?? start) + quiet
      let now = ContinuousClock.now
      if now >= min(end, deadline) {
        let elapsed = start.duration(to: now).components
        let reason =
          !hasInstalledWatches && lastAXChange == nil
          ? "timer_only" : (end > deadline ? "deadline" : "quiet")
        return [
          "elapsedMs": elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000,
          "reason": reason,
        ]
      }
      // A change can extend this quiet window, never shorten it.
      try await wait(after: revision, notBefore: end, until: min(end, deadline))
    }
  }

  func invalidate() {
    guard !invalidated else { return }
    invalidated = true
    onActivation = nil
    onNotification = nil
    subscriptions.invalidate()
    stopWatchingWorkspace()
    timer?.cancel()
    continuation.finish()
  }
}
