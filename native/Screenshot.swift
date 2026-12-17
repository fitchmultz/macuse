import AppKit
import ScreenCaptureKit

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
    Screenshot.unsubscribe(self)
    c.resume(with: result)
  }
  var pending: Bool {
    lock.lock()
    defer { lock.unlock() }
    return continuation != nil
  }
}
enum Screenshot {
  typealias Callback = (SCShareableContent?, Error?) -> Void
  fileprivate final class Flight { var callbacks = [ObjectIdentifier: Callback]() }
  private static let lock = NSLock()
  private static var cached: (content: SCShareableContent, expires: ContinuousClock.Instant)?
  private static var pending: Flight?

  static func invalidateCache(detachPending: Bool = true) {
    lock.withLock {
      cached = nil
      if detachPending { pending = nil }
    }
  }

  fileprivate static func unsubscribe(_ waiter: CaptureCompletion) {
    lock.withLock {
      guard let flight = waiter.flight else { return }
      waiter.flight = nil
      flight.callbacks[ObjectIdentifier(waiter)] = nil
      if flight === pending, flight.callbacks.isEmpty { pending = nil }
    }
  }

  static func content(
    for waiter: CaptureCompletion,
    enumerate: (@escaping Callback) -> Void = {
      SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true, completionHandler: $0)
    },
    _ callback: @escaping Callback
  ) {
    lock.lock()
    guard waiter.pending else { lock.unlock(); return }
    if let cached, ContinuousClock.now < cached.expires {
      lock.unlock()
      callback(cached.content, nil)
      return
    }
    let flight = pending ?? Flight()
    flight.callbacks[ObjectIdentifier(waiter)] = callback
    waiter.flight = flight
    if pending != nil { lock.unlock(); return }
    pending = flight
    lock.unlock()
    enumerate { content, error in
      let callbacks = lock.withLock {
        // An invalidated in-flight read must not overwrite a newer generation.
        if pending === flight {
          pending = nil
          if let content, error == nil { cached = (content, .now + .milliseconds(400)) }
        }
        defer { flight.callbacks.removeAll() }
        return flight.callbacks.values
      }
      for callback in callbacks { callback(content, error) }
    }
  }

  fileprivate static func capture(
    filter: SCContentFilter, bounds: CGRect, crop: CGRect?, maxSize: Int, showsCursor: Bool,
    completion: CaptureCompletion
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

/// Screen-space AX frames use a top-left origin. Translate to the display with
/// the largest visible intersection, including displays at negative origins.
func screenshotRegion(
  _ p: Object, frame: CGRect, showsCursor: Bool = false, stagingDir: String? = nil
) async throws -> Object {
  guard frame.isMeasurable else {
    throw RPCError(.captureUnavailable, "Surface has no measurable frame.")
  }
  return try await screenshot(
    p, nil, showsCursor: showsCursor, screenRegion: frame, stagingDir: stagingDir)
}

func screenshot(
  _ p: Object, _ window: NativeWindow?, crop: CGRect? = nil, marks: [ScreenshotMark]? = nil,
  showsCursor: Bool = false, screenRegion: CGRect? = nil, stagingDir: String? = nil
) async throws -> Object {
  if window?.minimized == true {
    throw RPCError(.captureUnavailable, "Cannot capture a minimized window.")
  }
  let maxSize = try p.int("maxImageDimension", 1920)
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
  let raster: ScreenshotRaster
  do {
    raster = try await CaptureCompletion.capture { completion in
      Screenshot.content(for: completion) { content, error in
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
          guard
            let sc = content.windows.first(where: {
              $0.windowID == w.id && $0.owningApplication?.processID == w.pid
            }), sc.isOnScreen,
            content.displays.contains(where: { sc.frame.intersects($0.frame) }),
            let frame = w.frame, !frame.isEmpty,
            abs(frame.width - sc.frame.width) <= max(24, 0.15 * frame.width),
            abs(frame.height - sc.frame.height) <= max(24, 0.15 * frame.height)
          else {
            completion.finish(.failure(RPCError(.captureUnavailable,
              "Window is off-display, missing, or represented by a scaled thumbnail.")))
            return
          }
          filter = SCContentFilter(desktopIndependentWindow: sc)
          size = frame.size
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
          showsCursor: cursor, completion: completion)
      }
    }
  } catch {
    if !(error is CancellationError) { Screenshot.invalidateCache(detachPending: false) }
    throw error
  }
  try Task.checkCancellation()
  if marks != nil, let window, axFrame(window.el) != window.frame {
    throw RPCError(.captureUnavailable, "Window frame changed while capturing AX marks.")
  }
  return try await raster.result(
    p, crop: raster.requestedCrop, maxDimension: maxSize, marks: marks, stagingDir: stagingDir)
}
