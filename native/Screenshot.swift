import AppKit
import ScreenCaptureKit
import os

private struct CaptureWindowChanged: Error {
  let current: CGEntry?
  var failure: RPCError { RPCError(.captureUnavailable, "Window changed while capturing.") }
}

// An observation, wait or live ref can have less time left than ScreenCaptureKit's
// watchdog. Cancel the capture without waiting for a synchronous Vision call to return.
@MainActor func withCaptureDeadline<T>(
  _ deadline: ContinuousClock.Instant?, _ read: @escaping @MainActor () async throws -> T
) async throws -> T? {
  try Task.checkCancellation()
  guard let deadline else { return try await read() }
  guard ContinuousClock.now < deadline else { return nil }
  let (readings, completion) = AsyncThrowingStream<T, Error>.makeStream()
  let reader = Task {
    do {
      try Task.checkCancellation()
      if ContinuousClock.now < deadline { completion.yield(try await read()) }
      completion.finish()
    } catch { completion.finish(throwing: error) }
  }
  let timeout = Task {
    try await Task.sleep(until: deadline, clock: .continuous)
    completion.finish()
  }
  defer {
    reader.cancel()
    timeout.cancel()
  }
  var iterator = readings.makeAsyncIterator()
  let reading = try await iterator.next()
  try Task.checkCancellation()
  return reading
}

// ScreenCaptureKit XPC callbacks (SCShareableContent/SCScreenshotManager) can stall indefinitely
// on minimized, off-Space, or Stage Manager windows. A structured task group waits for cancelled
// children, so race an unstructured completion against a 10s deadline (well below the 30s RPC
// timeout so the persistent helper and its retained AX snapshots survive a stuck capture).
final class CaptureCompletion: Sendable {
  private let continuation = OSAllocatedUnfairLock<CheckedContinuation<ScreenshotRaster, Error>?>(
    initialState: nil)

  static func capture(_ start: @Sendable (CaptureCompletion) -> Void) async throws
    -> ScreenshotRaster
  {
    let completion = CaptureCompletion()
    let timeout = DispatchWorkItem {
      completion.finish(
        .failure(RPCError(.captureUnavailable, "Screen capture exceeded 10 seconds.")))
    }
    defer { timeout.cancel() }
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        completion.continuation.withLock { $0 = continuation }
        // Cancellation can race registration or even precede it.
        guard !Task.isCancelled else {
          completion.finish(.failure(CancellationError()))
          return
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 10, execute: timeout)
        start(completion)
      }
    } onCancel: {
      completion.finish(.failure(CancellationError()))
    }
  }
  func finish(_ result: Result<ScreenshotRaster, Error>) {
    let pendingContinuation = continuation.withLock {
      current -> CheckedContinuation<ScreenshotRaster, Error>? in
      let next = current
      current = nil
      return next
    }
    guard let pendingContinuation else { return }
    Screenshot.markSettled(self)
    // Resume before unsubscribing, including on timeout and task cancellation.
    pendingContinuation.resume(with: result)
    Screenshot.unsubscribe(self, result)
  }
  var pending: Bool {
    continuation.withLock { $0 != nil }
  }
}
enum Screenshot {
  static let defaultMaxDimension = 1920
  /// Fixture-only token so real SCShareableContent instances never leave ShareableContentCache.
  struct FixtureToken: Sendable {}
  typealias Callback = @Sendable (FixtureToken?, Error?) -> Void
  private struct CaptureWaiter: Sendable {
    let window: CaptureWindow?
    let pin: WindowPin?
    let display: CGDirectDisplayID?
    let screenRegion: CGRect?
    let crop: CGRect?
    let maxSize: Int
    let showsCursor: Bool
    let completion: CaptureCompletion
  }

  private struct Flight: Sendable {
    let id: UInt64
    var isCapture: Bool
    var callbacks = [ObjectIdentifier: Callback]()
    var waiters = [ObjectIdentifier: CaptureWaiter]()
  }

  // Keep the identity and placement of the selected window, never its pixels.
  // A fresh AX/CG resolution is required even when the SCK inventory survives an action.
  struct WindowPin: Sendable {
    let window: CaptureWindow
    let scale: CGFloat

    init?(
      _ window: CaptureWindow,
      displayScale: (CGDirectDisplayID) -> CGFloat? = { id in
        guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else { return nil }
        return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
      }
    ) {
      guard let cg = window.cg, cg.id == window.id, cg.pid == window.pid,
        cg.onScreen, cg.alpha > 0,
        let display = window.displayId, let scale = displayScale(display), scale.isFinite, scale > 0
      else { return nil }
      self.window = window
      self.scale = scale
    }

    func canReuse(_ previous: WindowPin?, fresh: Bool, inventoryFrame: CGRect?) -> Bool {
      guard window.matchesInventory(previous?.window, frame: inventoryFrame) else { return false }
      guard let previous, previous.window.id == window.id else { return fresh }
      return scale == previous.scale
    }
  }

  private struct FlightRegistry: Sendable {
    var nextFlightID: UInt64 = 1
    var cacheGeneration: UInt64 = 0
    var cachedFlightID: UInt64?
    var cachedExpires: ContinuousClock.Instant?
    var cachedHasPin = false
    var pendingID: UInt64?
    var flights = [UInt64: Flight]()
    var waiterFlights = [ObjectIdentifier: UInt64]()
  }

  private enum ContentAction: Sendable {
    case cancelled
    case join
    case start(UInt64)
  }

  // Confine SCShareableContent strictly to this actor so non-Sendable snapshots never leave it.
  private actor ShareableContentCache {
    private struct Inventory {
      let content: SCShareableContent
      let flightID: UInt64
      let generation: UInt64
      var pin: WindowPin?
    }

    private var cached: Inventory?

    func clear(throughGeneration generation: UInt64) {
      if let cached, cached.generation <= generation {
        self.cached = nil
      }
    }

    func resolveAndCapture(_ request: CaptureWaiter) async {
      let waiterID = ObjectIdentifier(request.completion)
      let snapshot = Screenshot.registry.withLock {
        state -> (Bool, UInt64?, UInt64, ContinuousClock.Instant?) in
        (
          request.completion.pending, state.cachedFlightID, state.cacheGeneration,
          state.cachedExpires
        )
      }
      guard snapshot.0 else { return }

      if let cachedFlightID = snapshot.1, let current = cached,
        current.flightID == cachedFlightID, current.generation == snapshot.2
      {
        let fresh = snapshot.3.map { ContinuousClock.now < $0 } ?? false
        let reuse: Bool
        if let window = request.window {
          let frame = current.content.captureWindow(window)?.frame
          reuse =
            request.pin?.canReuse(current.pin, fresh: fresh, inventoryFrame: frame)
            ?? (fresh && window.matchesInventory(current.pin?.window, frame: frame))
        } else {
          reuse =
            fresh
            && (request.display == nil
              || current.content.displays.contains { $0.displayID == request.display })
        }
        if reuse {
          let committed = Screenshot.registry.withLock { state -> Bool in
            guard request.completion.pending,
              state.cachedFlightID == cachedFlightID, state.cacheGeneration == snapshot.2,
              state.cachedExpires == snapshot.3
            else { return false }
            if request.pin != nil { state.cachedHasPin = true }
            state.waiterFlights[waiterID] = cachedFlightID
            return true
          }
          if committed {
            if let pin = request.pin { cached?.pin = pin }
            capture(from: current.content, request: request, reusedPin: request.pin)
            return
          }
        }
      }

      let action = Screenshot.registry.withLock { state -> ContentAction in
        guard request.completion.pending else { return .cancelled }
        if let pendingID = state.pendingID, state.flights[pendingID]?.isCapture == true {
          state.flights[pendingID]?.waiters[waiterID] = request
          state.waiterFlights[waiterID] = pendingID
          return .join
        }
        let flightID = state.nextFlightID
        state.nextFlightID &+= 1
        state.flights[flightID] = Flight(
          id: flightID, isCapture: true, waiters: [waiterID: request])
        state.pendingID = flightID
        state.waiterFlights[waiterID] = flightID
        return .start(flightID)
      }
      guard case .start(let flightID) = action else { return }

      do {
        let content = try await SCShareableContent.excludingDesktopWindows(
          false, onScreenWindowsOnly: true)
        let result = Screenshot.registry.withLock { state -> (Bool, UInt64, [CaptureWaiter]) in
          let shouldCache = state.pendingID == flightID
          if shouldCache {
            state.pendingID = nil
            state.cachedFlightID = flightID
            state.cachedExpires = .now + .milliseconds(400)
            state.cachedHasPin = request.pin != nil
          }
          let waiters =
            state.flights.removeValue(forKey: flightID).map { Array($0.waiters.values) } ?? []
          return (shouldCache, state.cacheGeneration, waiters)
        }
        if result.0 {
          cached = Inventory(
            content: content, flightID: flightID, generation: result.1, pin: request.pin)
        }
        for waiter in result.2 {
          capture(from: content, request: waiter, reusedPin: nil)
        }
      } catch {
        let waiters = Screenshot.registry.withLock { state -> [CaptureWaiter] in
          if state.pendingID == flightID { state.pendingID = nil }
          return state.flights.removeValue(forKey: flightID).map { Array($0.waiters.values) } ?? []
        }
        let failure = RPCError(.captureUnavailable, error.localizedDescription)
        for waiter in waiters {
          waiter.completion.finish(.failure(failure))
        }
      }
    }

    private func capture(
      from content: SCShareableContent, request: CaptureWaiter, reusedPin: WindowPin?
    ) {
      let completion = request.completion
      guard completion.pending else { return }
      let filter: SCContentFilter
      let size: CGSize
      var localCrop = request.crop
      if let w = request.window {
        guard let sc = content.captureWindow(w) else {
          completion.finish(
            .failure(
              RPCError(
                .captureUnavailable,
                "Window is off-display, missing, or represented by a scaled thumbnail.")))
          return
        }
        filter = SCContentFilter(desktopIndependentWindow: sc)
        size = w.frame.size
      } else {
        let selected: SCDisplay?
        if let screenRegion = request.screenRegion {
          func area(_ d: SCDisplay) -> CGFloat {
            let intersection = d.frame.intersection(screenRegion)
            return intersection.isNull ? 0 : intersection.width * intersection.height
          }
          selected = content.displays.max { area($0) < area($1) }
        } else {
          selected = content.displays.first { $0.displayID == request.display }
        }
        guard let d = selected else {
          completion.finish(.failure(RPCError(.targetNotFound, "Display not found.")))
          return
        }
        if let screenRegion = request.screenRegion {
          let visible = screenRegion.intersection(d.frame)
          guard visible.isMeasurable else {
            completion.finish(.failure(RPCError(.captureUnavailable, "Surface is off-display.")))
            return
          }
          localCrop = visible.offsetBy(dx: -d.frame.minX, dy: -d.frame.minY)
        }
        filter = SCContentFilter(display: d, excludingWindows: [])
        size = d.frame.size
      }
      let bounds = CGRect(origin: .zero, size: size)
      guard bounds.isMeasurable else {
        completion.finish(.failure(RPCError(.captureUnavailable, "Empty capture frame.")))
        return
      }
      let verifyWindow = request.window?.element == nil ? request.window : reusedPin?.window
      let initialSource: ScreenshotCrop?
      do {
        initialSource = try localCrop.map {
          try ScreenshotCrop(
            $0, in: bounds,
            pixelSize: screenshotSize(bounds.size, scale: CGFloat(filter.pointPixelScale)))
        }
      } catch {
        completion.finish(.failure(error))
        return
      }
      let nativeSize = screenshotSize(bounds.size, scale: CGFloat(filter.pointPixelScale))
      Task {
        await self.performCapture(
          filter: filter, bounds: bounds, nativeSize: nativeSize, crop: localCrop,
          initialSource: initialSource, maxSize: request.maxSize,
          showsCursor: request.showsCursor, verifyWindow: verifyWindow, completion: completion)
      }
    }

    private func performCapture(
      filter: SCContentFilter, bounds: CGRect, nativeSize: CGSize, crop: CGRect?,
      initialSource: ScreenshotCrop?, maxSize: Int, showsCursor: Bool,
      verifyWindow: CaptureWindow?, completion: CaptureCompletion
    ) async {
      var source = initialSource
      while true {
        guard completion.pending else { return }
        // Only a failed source capture needs the full native pixels for software cropping.
        let size =
          source == nil && crop != nil
          ? nativeSize : screenshotSize(source?.pixels.size ?? nativeSize, maxDimension: maxSize)
        guard let (width, height) = screenshotPixelDimensions(size) else {
          completion.finish(
            .failure(RPCError(.captureUnavailable, "Screenshot dimensions are invalid.")))
          return
        }
        let config = SCStreamConfiguration()
        if let source { config.sourceRect = source.logicalRect }
        config.width = width
        config.height = height
        config.showsCursor = showsCursor
        config.ignoreShadowsSingleWindow = true
        do {
          let image = try await SCScreenshotManager.captureImage(
            contentFilter: filter, configuration: config)
          if source != nil && (image.width != width || image.height != height) {
            source = nil
            continue
          }
          if let w = verifyWindow {
            let current = CGEntry.pinned(w.id)
            if !w.matches(current) || (try? processBirthToken(pid: w.pid)) != w.birth {
              completion.finish(.failure(CaptureWindowChanged(current: current)))
              return
            }
          }
          // An SCK crop already represents the expanded pixel edges, even after resizing.
          completion.finish(
            .success(
              ScreenshotRaster(
                image: image, logicalRect: source?.logicalRect ?? bounds,
                requestedCrop: source?.logicalRect ?? crop)))
          return
        } catch {
          if source != nil {
            source = nil
            continue
          }
          completion.finish(.failure(RPCError(.captureUnavailable, error.localizedDescription)))
          return
        }
      }
    }
  }

  private static let registry = OSAllocatedUnfairLock(initialState: FlightRegistry())
  private static let contentCache = ShareableContentCache()

  static func invalidateCache(afterAction: Bool = false) {
    let clearGeneration = registry.withLock { state -> UInt64? in
      state.pendingID = nil
      if afterAction, state.cachedHasPin {
        state.cachedExpires = nil
        return nil
      }
      state.cachedFlightID = nil
      state.cachedExpires = nil
      state.cachedHasPin = false
      let generation = state.cacheGeneration
      state.cacheGeneration &+= 1
      return generation
    }
    if let clearGeneration {
      Task { await contentCache.clear(throughGeneration: clearGeneration) }
    }
  }

  private static func removeWaiter(
    _ waiterID: ObjectIdentifier, flightID: UInt64, from state: inout FlightRegistry
  ) {
    guard state.flights[flightID] != nil else { return }
    state.flights[flightID]?.callbacks[waiterID] = nil
    state.flights[flightID]?.waiters[waiterID] = nil
    if state.flights[flightID]?.callbacks.isEmpty == true,
      state.flights[flightID]?.waiters.isEmpty == true
    {
      state.flights[flightID] = nil
      if state.pendingID == flightID { state.pendingID = nil }
    }
  }

  fileprivate static func markSettled(_ waiter: CaptureCompletion) {
    let waiterID = ObjectIdentifier(waiter)
    registry.withLock { state in
      guard let flightID = state.waiterFlights[waiterID] else { return }
      removeWaiter(waiterID, flightID: flightID, from: &state)
    }
  }

  fileprivate static func unsubscribe(
    _ waiter: CaptureCompletion, _ result: Result<ScreenshotRaster, Error>
  ) {
    let waiterID = ObjectIdentifier(waiter)
    let clearGeneration = registry.withLock { state -> UInt64? in
      guard let flightID = state.waiterFlights.removeValue(forKey: waiterID) else { return nil }
      var cleared: UInt64?
      // A late failure belongs only to the inventory that supplied this capture.
      if case .failure(let error) = result, !(error is CancellationError),
        state.cachedFlightID == flightID
      {
        state.cachedFlightID = nil
        state.cachedExpires = nil
        state.cachedHasPin = false
        cleared = state.cacheGeneration
        state.cacheGeneration &+= 1
      }
      removeWaiter(waiterID, flightID: flightID, from: &state)
      return cleared
    }
    if let clearGeneration {
      Task { await contentCache.clear(throughGeneration: clearGeneration) }
    }
  }

  fileprivate static func resolveAndCapture(
    window: CaptureWindow?, display: CGDirectDisplayID?, screenRegion: CGRect?,
    crop: CGRect?, maxSize: Int, showsCursor: Bool, completion: CaptureCompletion
  ) {
    let request = CaptureWaiter(
      window: window, pin: window.flatMap { WindowPin($0) }, display: display,
      screenRegion: screenRegion, crop: crop, maxSize: maxSize, showsCursor: showsCursor,
      completion: completion)
    Task { await contentCache.resolveAndCapture(request) }
  }

  // Fixture-only cancellation/coalescing seam. Production captures stay inside ShareableContentCache.
  static func content(
    for waiter: CaptureCompletion, window: CaptureWindow? = nil, display: CGDirectDisplayID? = nil,
    enumerate: (@escaping Callback) -> Void,
    _ callback: @escaping @Sendable (FixtureToken?, Error?, WindowPin?) -> Void
  ) {
    let waiterID = ObjectIdentifier(waiter)
    let action = registry.withLock { state -> ContentAction in
      guard waiter.pending else { return .cancelled }
      if let pendingID = state.pendingID, state.flights[pendingID]?.isCapture == false {
        state.flights[pendingID]?.callbacks[waiterID] = { callback($0, $1, nil) }
        state.waiterFlights[waiterID] = pendingID
        return .join
      }
      let flightID = state.nextFlightID
      state.nextFlightID &+= 1
      state.flights[flightID] = Flight(
        id: flightID, isCapture: false, callbacks: [waiterID: { callback($0, $1, nil) }])
      state.pendingID = flightID
      state.waiterFlights[waiterID] = flightID
      return .start(flightID)
    }
    guard case .start(let flightID) = action else { return }
    enumerate { content, error in
      let callbacks = registry.withLock { state -> [Callback] in
        // An invalidated in-flight read must not overwrite a newer generation.
        if state.pendingID == flightID {
          state.pendingID = nil
        }
        guard let flight = state.flights.removeValue(forKey: flightID) else { return [] }
        return Array(flight.callbacks.values)
      }
      for subscriber in callbacks { subscriber(content, error) }
    }
  }
}

extension CaptureWindow {
  // A missing CG entry or display mode prevents a durable pin, not short-lived
  // SCK reuse. Contradictory metadata always requires a fresh enumeration.
  func matchesInventory(_ previous: CaptureWindow?, frame inventoryFrame: CGRect?) -> Bool {
    guard inventoryFrame == (cg?.frame ?? frame) else { return false }
    if let cg, !matches(cg) || displayId == nil { return false }
    guard let previous, previous.id == id else { return true }
    return pid == previous.pid && birth == previous.birth && element == previous.element
      && frame == previous.frame
      && (cg == nil || (matches(previous.cg) && displayId == previous.displayId))
  }

  func matches(_ current: CGEntry?) -> Bool {
    guard let current else { return false }
    return current.id == id && current.pid == pid && current.onScreen
      && current.alpha > 0 && current.frame == cg?.frame && current.sharingState == cg?.sharingState
  }
}

extension SCShareableContent {
  fileprivate func captureWindow(_ w: CaptureWindow) -> SCWindow? {
    guard
      let sc = windows.first(where: {
        $0.windowID == w.id && $0.owningApplication?.processID == w.pid
      }), sc.isOnScreen, displays.contains(where: { sc.frame.intersects($0.frame) }),
      abs(w.frame.width - sc.frame.width) <= max(24, 0.15 * w.frame.width),
      abs(w.frame.height - sc.frame.height) <= max(24, 0.15 * w.frame.height)
    else { return nil }
    return sc
  }
}

/// Screen-space AX frames use a top-left origin. Translate to the display with
/// the largest visible intersection, including displays at negative origins.
@MainActor func screenshotRegion(
  _ p: Object, frame: CGRect, showsCursor: Bool = false, deadline: ContinuousClock.Instant? = nil
) async throws -> Object {
  guard frame.isMeasurable else {
    throw RPCError(.captureUnavailable, "Surface has no measurable frame.")
  }
  return try await screenshot(
    p, nil, showsCursor: showsCursor, screenRegion: frame, deadline: deadline)
}

@MainActor func screenshot(
  _ p: Object, _ window: NativeWindow, crop: CGRect? = nil, marks: [ScreenshotMark]? = nil,
  deadline: ContinuousClock.Instant? = nil
) async throws -> Object {
  try await screenshot(p, CaptureWindow(window), crop: crop, marks: marks, deadline: deadline)
}

// AppKit can animate WindowServer bounds on orderFront without changing the
// actual AX window. Only resolve AX again when presentation moved during OCR.
@MainActor func checkOCRPresentation(
  _ window: NativeWindow, current: (CGWindowID) -> CGEntry? = CGEntry.pinned,
  resolve: @escaping @Sendable (Object) throws -> NativeWindow = {
    try Discovery().resolveWindow($0)
  }
) async throws {
  guard let before = window.cg, let now = current(before.id), now.frame != before.frame else {
    return
  }
  let pid = window.pid
  let windowId = before.id
  let live = try await AXWorker.run { try resolve(["pid": pid, "windowId": windowId]) }
  try validateOCRFrame(live, window)
  // The presentation may already have returned to its original bounds during AX IPC.
  throw OCRFrameChanged()
}

@MainActor func ocrPage(in window: NativeWindow, options: Object = [:]) async throws -> OCRPage {
  // A small exported thumbnail must not lower recognition quality or prove a false absence.
  let dimension = max(Screenshot.defaultMaxDimension, try options.int("maxImageDimension", 0))
  let keepImage = try CaptureRequest(options).image
  let raster: ScreenshotRaster
  do {
    (raster, _) = try await captureRaster(
      ["maxImageDimension": dimension], CaptureWindow(window),
      showsCursor: keepImage && options.flag("showsCursor"))
  } catch let change as CaptureWindowChanged {
    // A reused inventory pin may detect the movement before Vision even runs.
    try await checkOCRPresentation(window, current: { _ in change.current })
    throw change.failure
  }
  let page = try await raster.ocrPage(retainingImage: keepImage)
  try await checkOCRPresentation(window)
  return page
}

@MainActor func screenshot(
  _ p: Object, _ window: CaptureWindow?, crop: CGRect? = nil, marks: [ScreenshotMark]? = nil,
  showsCursor: Bool = false, screenRegion: CGRect? = nil, deadline: ContinuousClock.Instant? = nil
) async throws -> Object {
  guard
    let image = try await withCaptureDeadline(
      deadline,
      {
        try await captureScreenshot(
          p, window, crop: crop, marks: marks, showsCursor: showsCursor, screenRegion: screenRegion)
      })
  else { throw RPCError(.captureUnavailable, "Request deadline expired during screen capture.") }
  return image
}

@MainActor private func captureScreenshot(
  _ p: Object, _ window: CaptureWindow?, crop: CGRect?, marks: [ScreenshotMark]?,
  showsCursor: Bool, screenRegion: CGRect?
) async throws -> Object {
  let raster: ScreenshotRaster
  let maxSize: Int
  do {
    (raster, maxSize) = try await captureRaster(
      p, window, crop: crop, showsCursor: showsCursor, screenRegion: screenRegion)
  } catch let change as CaptureWindowChanged { throw change.failure }
  if marks != nil, let window, let element = window.element, axFrame(element) != window.frame {
    throw RPCError(.captureUnavailable, "Window frame changed while capturing AX marks.")
  }
  return try await raster.result(
    p, crop: raster.requestedCrop, maxDimension: maxSize, marks: marks)
}

@MainActor private func captureRaster(
  _ p: Object, _ window: CaptureWindow?, crop: CGRect? = nil, showsCursor: Bool = false,
  screenRegion: CGRect? = nil
) async throws -> (ScreenshotRaster, Int) {
  let maxSize = try p.int("maxImageDimension", Screenshot.defaultMaxDimension)
  let ocr = try CaptureRequest.requestsOCR(p)
  let captureSize = ocr ? max(maxSize, Screenshot.defaultMaxDimension) : maxSize
  let cursor = try p.flag("showsCursor", showsCursor)
  let display: CGDirectDisplayID =
    try p["displayId"] == nil ? CGMainDisplayID() : p.integer("displayId")
  guard PermissionPrompt.onUse.screenCapture() else {
    throw RPCError(
      .permissionDenied,
      "Enable Macuse Helper in System Settings > Privacy & Security > Screen & System Audio Recording, then call macuse_reset({ restart: true })."
    )
  }
  let raster = try await CaptureCompletion.capture { completion in
    Screenshot.resolveAndCapture(
      window: window, display: screenRegion == nil ? display : nil, screenRegion: screenRegion,
      crop: crop, maxSize: captureSize, showsCursor: cursor, completion: completion)
  }
  try Task.checkCancellation()
  return (raster, maxSize)
}
