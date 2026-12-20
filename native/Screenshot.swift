import AppKit
import ScreenCaptureKit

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
final class CaptureCompletion: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<ScreenshotRaster, Error>?
  fileprivate weak var flight: Screenshot.Flight?  // Protected by Screenshot.lock.

  static func capture(_ start: (CaptureCompletion) -> Void) async throws -> ScreenshotRaster {
    let completion = CaptureCompletion()
    let timeout = DispatchWorkItem {
      completion.finish(
        .failure(RPCError(.captureUnavailable, "Screen capture exceeded 10 seconds.")))
    }
    defer { timeout.cancel() }
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        completion.lock.withLock { completion.continuation = continuation }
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
    lock.lock()
    let c = continuation
    continuation = nil
    lock.unlock()
    guard let c else { return }
    // Unsubscribe before resuming, including on timeout and task cancellation.
    Screenshot.unsubscribe(self, result)
    c.resume(with: result)
  }
  var pending: Bool {
    lock.lock()
    defer { lock.unlock() }
    return continuation != nil
  }
}
enum Screenshot {
  static let defaultMaxDimension = 1920
  typealias Callback = (SCShareableContent?, Error?) -> Void
  fileprivate final class Flight { var callbacks = [ObjectIdentifier: Callback]() }

  // Keep the identity and placement of the selected window, never its pixels.
  // A fresh AX/CG resolution is required even when the SCK inventory survives an action.
  struct WindowPin {
    let window: CaptureWindow
    let scale: CGFloat

    init?(_ window: CaptureWindow, displayScale: (CGDirectDisplayID) -> CGFloat? = { id in
      guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else { return nil }
      return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
    }) {
      guard let cg = window.cg, cg.id == window.id, cg.pid == window.pid,
        cg.onScreen, cg.alpha > 0,
        let display = window.displayId, let scale = displayScale(display), scale > 0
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

  private struct Inventory {
    let content: SCShareableContent
    let flight: Flight
    var expires: ContinuousClock.Instant? = .now + .milliseconds(400)
    var pin: WindowPin?
  }

  private static let lock = NSLock()
  private static var cached: Inventory?
  private static var pending: Flight?

  static func invalidateCache(afterAction: Bool = false) {
    lock.withLock {
      if afterAction, cached?.pin != nil { cached?.expires = nil }
      else { cached = nil }
      pending = nil
    }
  }

  fileprivate static func unsubscribe(_ waiter: CaptureCompletion, _ result: Result<ScreenshotRaster, Error>) {
    lock.withLock {
      guard let flight = waiter.flight else { return }
      waiter.flight = nil
      // A late failure belongs only to the inventory that supplied this capture.
      if case .failure(let error) = result, !(error is CancellationError), cached?.flight === flight {
        cached = nil
      }
      flight.callbacks[ObjectIdentifier(waiter)] = nil
      if flight === pending, flight.callbacks.isEmpty { pending = nil }
    }
  }

  static func content(
    for waiter: CaptureCompletion, window: CaptureWindow? = nil, display: CGDirectDisplayID? = nil,
    enumerate: (@escaping Callback) -> Void = {
      SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true, completionHandler: $0)
    },
    _ callback: @escaping (SCShareableContent?, Error?, WindowPin?) -> Void
  ) {
    let pin = window.flatMap { WindowPin($0) }
    lock.lock()
    guard waiter.pending else { lock.unlock(); return }
    if let cached {
      let fresh = cached.expires.map { ContinuousClock.now < $0 } ?? false
      let reuse: Bool
      if let window {
        let frame = cached.content.captureWindow(window)?.frame
        reuse = pin?.canReuse(cached.pin, fresh: fresh, inventoryFrame: frame)
          ?? (fresh && window.matchesInventory(cached.pin?.window, frame: frame))
      } else {
        reuse = fresh && (display == nil || cached.content.displays.contains { $0.displayID == display })
      }
      if reuse {
        if let pin { self.cached?.pin = pin }
        waiter.flight = cached.flight
        lock.unlock()
        callback(cached.content, nil, pin)
        return
      }
    }
    let flight = pending ?? Flight()
    flight.callbacks[ObjectIdentifier(waiter)] = { callback($0, $1, nil) }
    waiter.flight = flight
    if pending != nil { lock.unlock(); return }
    pending = flight
    lock.unlock()
    enumerate { content, error in
      let callbacks = lock.withLock {
        // An invalidated in-flight read must not overwrite a newer generation.
        if pending === flight {
          pending = nil
          if let content, error == nil { cached = Inventory(content: content, flight: flight, pin: pin) }
        }
        defer { flight.callbacks.removeAll() }
        return flight.callbacks.values
      }
      for callback in callbacks { callback(content, error) }
    }
  }

  fileprivate static func capture(
    filter: SCContentFilter, bounds: CGRect, crop: CGRect?, maxSize: Int, showsCursor: Bool,
    verifyWindow: CaptureWindow?, completion: CaptureCompletion
  ) {
    let nativeSize = screenshotSize(bounds.size, scale: CGFloat(filter.pointPixelScale))
    func run(source: ScreenshotCrop?) {
      guard completion.pending else { return }
      // Only a failed source capture needs the full native pixels for software cropping.
      let size = source == nil && crop != nil
        ? nativeSize : screenshotSize(source?.pixels.size ?? nativeSize, maxDimension: maxSize)
      let config = SCStreamConfiguration()
      if let source { config.sourceRect = source.logicalRect }
      config.width = Int(size.width)
      config.height = Int(size.height)
      config.showsCursor = showsCursor
      config.ignoreShadowsSingleWindow = true
      SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, error in
        if source != nil && (error != nil || image?.width != config.width || image?.height != config.height) {
          run(source: nil)
        } else if let image {
          if let w = verifyWindow {
            let current = CGEntry.pinned(w.id)
            if !w.matches(current) || (try? processBirthToken(pid: w.pid)) != w.birth {
              completion.finish(.failure(CaptureWindowChanged(current: current)))
              return
            }
          }
          // An SCK crop already represents the expanded pixel edges, even after resizing.
          completion.finish(.success(ScreenshotRaster(
            image: image, logicalRect: source?.logicalRect ?? bounds,
            requestedCrop: source?.logicalRect ?? crop)))
        } else {
          completion.finish(.failure(RPCError(
            .captureUnavailable, error?.localizedDescription ?? "No image returned.")))
        }
      }
    }
    do {
      run(source: try crop.map { try ScreenshotCrop($0, in: bounds, pixelSize: nativeSize) })
    } catch {
      completion.finish(.failure(error))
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
      && frame == previous.frame && (cg == nil || (matches(previous.cg) && displayId == previous.displayId))
  }

  func matches(_ current: CGEntry?) -> Bool {
    guard let current else { return false }
    return current.id == id && current.pid == pid && current.onScreen
      && current.alpha > 0 && current.frame == cg?.frame && current.sharingState == cg?.sharingState
  }
}

private extension SCShareableContent {
  func captureWindow(_ w: CaptureWindow) -> SCWindow? {
    guard let sc = windows.first(where: {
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
func screenshotRegion(
  _ p: Object, frame: CGRect, showsCursor: Bool = false, deadline: ContinuousClock.Instant? = nil
) async throws -> Object {
  guard frame.isMeasurable else {
    throw RPCError(.captureUnavailable, "Surface has no measurable frame.")
  }
  return try await screenshot(p, nil, showsCursor: showsCursor, screenRegion: frame, deadline: deadline)
}

func screenshot(
  _ p: Object, _ window: NativeWindow, crop: CGRect? = nil, marks: [ScreenshotMark]? = nil,
  deadline: ContinuousClock.Instant? = nil
) async throws -> Object {
  try await screenshot(p, CaptureWindow(window), crop: crop, marks: marks, deadline: deadline)
}

// AppKit can animate WindowServer bounds on orderFront without changing the
// actual AX window. Only resolve AX again when presentation moved during OCR.
@MainActor func checkOCRPresentation(
  _ window: NativeWindow, current: (CGWindowID) -> CGEntry? = CGEntry.pinned,
  resolve: @escaping (Object) throws -> NativeWindow = { try Discovery().resolveWindow($0) }
) async throws {
  guard let before = window.cg, let now = current(before.id), now.frame != before.frame else { return }
  let live = try await AXWorker.run { try resolve(["pid": window.pid, "windowId": before.id]) }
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
    (raster, _) = try await captureRaster(["maxImageDimension": dimension], CaptureWindow(window))
  } catch let change as CaptureWindowChanged {
    // A reused inventory pin may detect the movement before Vision even runs.
    try await checkOCRPresentation(window, current: { _ in change.current })
    throw change.failure
  }
  let page = try await raster.ocrPage(retainingImage: keepImage)
  try await checkOCRPresentation(window)
  return page
}

func screenshot(
  _ p: Object, _ window: CaptureWindow?, crop: CGRect? = nil, marks: [ScreenshotMark]? = nil,
  showsCursor: Bool = false, screenRegion: CGRect? = nil, deadline: ContinuousClock.Instant? = nil
) async throws -> Object {
  guard let image = try await withCaptureDeadline(deadline, {
    try await captureScreenshot(
      p, window, crop: crop, marks: marks, showsCursor: showsCursor, screenRegion: screenRegion)
  }) else { throw RPCError(.captureUnavailable, "Request deadline expired during screen capture.") }
  return image
}

private func captureScreenshot(
  _ p: Object, _ window: CaptureWindow?, crop: CGRect?, marks: [ScreenshotMark]?,
  showsCursor: Bool, screenRegion: CGRect?
) async throws -> Object {
  let raster: ScreenshotRaster, maxSize: Int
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

private func captureRaster(
  _ p: Object, _ window: CaptureWindow?, crop: CGRect? = nil, showsCursor: Bool = false,
  screenRegion: CGRect? = nil
) async throws -> (ScreenshotRaster, Int) {
  let maxSize = try p.int("maxImageDimension", Screenshot.defaultMaxDimension)
  guard (1...8192).contains(maxSize) else {
    throw RPCError(.invalidArgument, "maxImageDimension must be 1...8192.")
  }
  let cursor = try p.flag("showsCursor", showsCursor)
  let display: CGDirectDisplayID =
    try p["displayId"] == nil ? CGMainDisplayID() : p.integer("displayId")
  guard PermissionPrompt.onUse.screenCapture() else {
    throw RPCError(
      .permissionDenied,
      "Enable Macuse Helper in System Settings > Privacy & Security > Screen & System Audio Recording, then call macuse_reset({ restart: true }).")
  }
  let raster = try await CaptureCompletion.capture { completion in
    Screenshot.content(for: completion, window: window, display: screenRegion == nil ? display : nil) {
      content, error, reusedPin in
      guard completion.pending else { return }
      guard let content else {
        completion.finish(.failure(RPCError(.captureUnavailable,
          error?.localizedDescription ?? "Cannot enumerate shareable content.")))
        return
      }
      let filter: SCContentFilter
      let size: CGSize
      var localCrop = crop
      if let w = window {
        guard let sc = content.captureWindow(w) else {
          completion.finish(.failure(RPCError(.captureUnavailable,
            "Window is off-display, missing, or represented by a scaled thumbnail.")))
          return
        }
        filter = SCContentFilter(desktopIndependentWindow: sc)
        size = w.frame.size
      } else {
        let selected: SCDisplay?
        if let screenRegion {
          func area(_ d: SCDisplay) -> CGFloat {
            let intersection = d.frame.intersection(screenRegion)
            return intersection.isNull ? 0 : intersection.width * intersection.height
          }
          selected = content.displays.max { area($0) < area($1) }
        } else {
          selected = content.displays.first { $0.displayID == display }
        }
        guard let d = selected else {
          completion.finish(.failure(RPCError(.targetNotFound, "Display not found.")))
          return
        }
        if let screenRegion {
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
      Screenshot.capture(filter: filter, bounds: bounds, crop: localCrop, maxSize: maxSize,
        showsCursor: cursor, verifyWindow: window?.element == nil ? window : reusedPin?.window,
        completion: completion)
    }
  }
  try Task.checkCancellation()
  return (raster, maxSize)
}
