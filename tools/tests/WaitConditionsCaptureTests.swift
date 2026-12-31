import AppKit

#if MACUSE_OFFLINE_TESTS
  extension WaitConditionsTest {
    static func checkCaptureCancellation() async throws {
      let (started, signal) = AsyncStream<CaptureCompletion>.makeStream()
      let capture = Task {
        try await CaptureCompletion.capture { @Sendable completion in
          signal.yield(completion)
          signal.finish()
        }
      }
      defer { capture.cancel() }
      for await completion in started {
        try require(completion.pending)
        capture.cancel()
        do {
          _ = try await capture.value
          throw TestFailure("Cancelled capture returned an image")
        } catch is CancellationError {}
        try require(!completion.pending)
        completion.finish(.failure(RPCError(.captureUnavailable, "Late callback")))
      }
    }

    static func checkScreenshotWindowPin() throws {
      let frame = CGRect(x: 20, y: 10, width: 800, height: 600)
      let resized = CGRect(x: 20, y: 10, width: 840, height: 600)
      let el = AXUIElementCreateApplication(Int32.max)
      let app = NativeApp(pid: getpid())
      func entry(_ bounds: CGRect, visible: Bool = true, owner: pid_t = getpid()) -> CGEntry {
        CGEntry(
          id: 7, pid: owner, frame: bounds, layer: 0, zOrder: nil, onScreen: visible, name: nil)
      }
      func pin(
        birth: String = "original", display: UInt32 = 1, scale: CGFloat = 2,
        bounds: CGRect? = nil, cg: CGEntry? = nil
      ) -> Screenshot.WindowPin? {
        let window = NativeWindow(
          app: app, birth: birth, el: el, id: 7, cg: cg ?? entry(frame), role: kAXWindowRole,
          title: nil, document: nil, frame: bounds ?? frame, minimized: false, focused: false,
          main: true, parentWindowId: nil, parentEl: nil, displayId: display, isOnDisplay: true)
        return try? Screenshot.WindowPin(CaptureWindow(window), displayScale: { _ in scale })
      }
      let original = try requireValue(pin())
      try require(requireValue(pin()).canReuse(original, fresh: false, inventoryFrame: frame))
      try require(!original.canReuse(nil, fresh: false, inventoryFrame: frame))
      try require(original.canReuse(nil, fresh: true, inventoryFrame: frame))
      try require(!original.canReuse(nil, fresh: true, inventoryFrame: nil))
      try require(!original.canReuse(nil, fresh: true, inventoryFrame: resized))
      for changed in [pin(birth: "new"), pin(display: 2), pin(scale: 1), pin(bounds: resized)] {
        try require(!requireValue(changed).canReuse(original, fresh: true, inventoryFrame: frame))
      }
      try require(pin(cg: entry(frame, visible: false)) == nil)
      try require(!original.window.matches(nil))
      try require(!original.window.matches(entry(frame, owner: Int32.max)))
      try require(!original.window.matches(entry(resized)))
      let axOnly = try CaptureWindow(
        NativeWindow(
          app: app, birth: "original", el: el, id: 7, cg: nil, role: kAXWindowRole,
          title: nil, document: nil, frame: frame, minimized: false, focused: false, main: true,
          parentWindowId: nil, parentEl: nil))
      try require(Screenshot.WindowPin(axOnly) == nil)
      try require(axOnly.matchesInventory(original.window, frame: frame))
      try require(!axOnly.matchesInventory(nil, frame: resized))
      try require(!axOnly.matchesInventory(nil, frame: nil))
      try require(Screenshot.WindowPin(original.window, displayScale: { _ in nil }) == nil)
      try require(original.window.matchesInventory(nil, frame: frame))
      try require(
        !original.window.matchesInventory(requireValue(pin(birth: "new")).window, frame: frame))
    }

    static func checkImageOnlyWindow() throws {
      let frame = CGRect(x: 15, y: 30, width: 500, height: 350)
      let entry = CGEntry(
        id: 17, pid: getpid(), frame: frame, layer: 0, zOrder: nil, onScreen: true, name: "CG")
      let discovery = Discovery(displays: [ActiveDisplay(id: 4, bounds: frame)])
      let target: Object = ["pid": getpid(), "windowId": entry.id]
      for disabled in [false, true] {
        let capture = try discovery.captureWindow(target, entry: entry) { _ in
          if disabled { throw RPCError(.permissionDenied, "Unavailable", axError: .apiDisabled) }
          return []
        }
        try require(capture.window.element == nil && capture.window.matches(entry))
        try require(capture.window.frame == frame && capture.window.displayId == 4)
        try require(capture.json["axAccessible"] as? Bool == false)
        try require(capture.json["title"] as? String == "CG")
      }
      let ax = AXUIElementCreateApplication(Int32.max)
      let birth = try processBirthToken(pid: getpid())
      let accessible = try discovery.captureWindow(target, entry: entry) { app in
        [
          NativeWindow(
            app: app, birth: birth, el: ax, id: entry.id, cg: entry, role: kAXWindowRole,
            title: "AX", document: nil, frame: frame, minimized: false, focused: false, main: true,
            parentWindowId: nil, parentEl: nil, displayId: 4, isOnDisplay: true)
        ]
      }
      try require(accessible.json["title"] as? String == "AX" && accessible.window.element == ax)
      do {
        _ = try discovery.captureWindow(["pid": Int32.max], entry: entry) { _ in
          throw TestFailure("Checked AX before validating the window owner")
        }
        throw TestFailure("Captured a window belonging to another PID")
      } catch let error as RPCError { try require(error.code == .targetChanged) }
      do {
        _ = try discovery.captureWindow(["app": "Nonexistent-Macuse-Fixture"], entry: entry) { _ in
          throw TestFailure("Checked AX before validating the app selector")
        }
        throw TestFailure("Captured a window belonging to another app")
      } catch let error as RPCError { try require(error.code == .targetNotFound) }
    }

    static func checkShareableContentCancellation() async throws {
      let (registrations, signal) = AsyncStream<(Bool, CaptureCompletion)>.makeStream()
      var next = registrations.makeAsyncIterator()
      func subscribe() -> Task<ScreenshotRaster, Error> {
        Task {
          try await CaptureCompletion.capture { @Sendable completion in
            var started = false
            Screenshot.content(for: completion, enumerate: { _ in started = true }) { _, _, _ in
              expect(false, "Stalled enumeration unexpectedly completed")
            }
            signal.yield((started, completion))
          }
        }
      }
      // A shared read survives a single cancellation, but a stalled read with no
      // subscribers must not trap the next request.
      let first = subscribe()
      defer { first.cancel() }
      let started = await next.next()
      try require(started?.0 == true)
      let second = subscribe()
      defer { second.cancel() }
      let joined = await next.next()
      try require(joined?.0 == false)
      first.cancel()
      let third = subscribe()
      defer { third.cancel() }
      let stillJoined = await next.next()
      try require(stillJoined?.0 == false)
      second.cancel()
      third.cancel()
      let replacement = subscribe()
      defer { replacement.cancel() }
      let restarted = await next.next()
      try require(restarted?.0 == true)
      Screenshot.invalidateCache(afterAction: true)
      let newer = subscribe()
      defer { newer.cancel() }
      let detached = await next.next()
      try require(detached?.0 == true)
      restarted?.1.finish(.failure(RPCError(.captureUnavailable, "Old read failed")))
      do {
        _ = try await replacement.value
        throw TestFailure("Expected capture failure")
      } catch let error as RPCError { try require(error.code == .captureUnavailable) }
      let joinedNewer = subscribe()
      defer { joinedNewer.cancel() }
      let coalesced = await next.next()
      try require(coalesced?.0 == false)
      newer.cancel()
      joinedNewer.cancel()
      for task in [first, second, third, newer, joinedNewer] {
        do {
          _ = try await task.value
          throw TestFailure("Expected capture cancellation")
        } catch is CancellationError {}
      }
      signal.finish()
    }
  }
#endif
