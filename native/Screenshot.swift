import AppKit
import ScreenCaptureKit

// ScreenCaptureKit XPC callbacks (SCShareableContent/SCScreenshotManager) can stall indefinitely
// on minimized, off-Space, or Stage Manager windows. A structured task group waits for cancelled
// children, so race an unstructured completion against a 10s deadline (well below the 30s RPC
// timeout so the persistent helper and its retained AX snapshots survive a stuck capture).
final class CaptureCompletion: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<ScreenshotRaster, Error>?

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
    c?.resume(with: result)
  }
  var pending: Bool {
    lock.lock()
    defer { lock.unlock() }
    return continuation != nil
  }
}
func screenshot(
  _ p: Object, _ window: NativeWindow?, crop: CGRect? = nil, marks: [ScreenshotMark]? = nil
) async throws -> Object {
  if window?.minimized == true {
    throw RPCError(.captureUnavailable, "Cannot capture a minimized window.")
  }
  let maxSize = try p.int("maxImageDimension", 1920)
  guard maxSize > 0 else { throw RPCError(.invalidArgument, "maxImageDimension must be positive.") }
  let display: CGDirectDisplayID =
    try p["displayId"] == nil ? CGMainDisplayID() : p.integer("displayId")
  guard PermissionPrompt.onUse.screenCapture() else {
    throw RPCError(
      .permissionDenied,
      "Enable Macuse Helper in System Settings > Privacy & Security > Screen & System Audio Recording, then call macuse_reset({ restart: true }).")
  }
  let raster = try await CaptureCompletion.capture { completion in
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) {
      content, error in
      guard completion.pending else { return }
      do {
        guard let content else {
          throw RPCError(
            .captureUnavailable,
            error?.localizedDescription ?? "Cannot enumerate shareable content.")
        }
        let filter: SCContentFilter
        let size: CGSize
        if let w = window {
          guard
            let sc = content.windows.first(where: {
              $0.windowID == w.id && $0.owningApplication?.processID == w.pid
            }), sc.isOnScreen,
            content.displays.contains(where: { sc.frame.intersects($0.frame) }),
            let frame = w.frame, !frame.isEmpty,
            abs(frame.width - sc.frame.width) <= 1, abs(frame.height - sc.frame.height) <= 1
          else {
            throw RPCError(
              .captureUnavailable,
              "Window is off-display, missing, or represented by a scaled thumbnail.")
          }
          filter = SCContentFilter(desktopIndependentWindow: sc)
          size = frame.size
        } else {
          guard let d = content.displays.first(where: { $0.displayID == display }) else {
            throw RPCError(.targetNotFound, "Display not found.")
          }
          filter = SCContentFilter(display: d, excludingWindows: [])
          size = d.frame.size
        }
        guard size.width > 0, size.height > 0 else {
          throw RPCError(.captureUnavailable, "Empty capture frame.")
        }
        let nativeScale = CGFloat(filter.pointPixelScale)
        let scale =
          crop == nil
          ? min(nativeScale, CGFloat(maxSize) / max(size.width, size.height)) : nativeScale
        let config = SCStreamConfiguration()
        config.width = max(1, Int((size.width * scale).rounded()))
        config.height = max(1, Int((size.height * scale).rounded()))
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        guard completion.pending else { return }
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, err in
          guard let img else {
            completion.finish(
              .failure(
                RPCError(.captureUnavailable, err?.localizedDescription ?? "No image returned.")))
            return
          }
          completion.finish(
            .success(ScreenshotRaster(image: img, logicalRect: CGRect(origin: .zero, size: size))))
        }
      } catch {
        completion.finish(.failure(error))
      }
    }
  }
  try Task.checkCancellation()
  if marks != nil, let window, axFrame(window.el) != window.frame {
    throw RPCError(.captureUnavailable, "Window frame changed while capturing AX marks.")
  }
  return try raster.result(p, crop: crop, maxDimension: maxSize, marks: marks)
}
