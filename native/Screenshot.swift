import AppKit
import CryptoKit
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

private struct Capture { let image: CGImage, logicalSize: CGSize }

// ScreenCaptureKit XPC callbacks (SCShareableContent/SCScreenshotManager) can stall indefinitely
// on minimized, off-Space, or Stage Manager windows. A structured task group waits for cancelled
// children, so race an unstructured completion against a 10s deadline (well below the 30s RPC
// timeout so the persistent helper and its retained AX snapshots survive a stuck capture).
private final class CaptureCompletion: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Capture, Error>?
  init(_ continuation: CheckedContinuation<Capture, Error>) { self.continuation = continuation }
  func finish(_ result: Result<Capture, Error>) {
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
private func capture(_ p: Object, _ window: NativeWindow?) async throws -> Capture {
  guard CGPreflightScreenCaptureAccess() else {
    throw RPCError(.permissionDenied, "Screen Recording access is required for Macuse Helper.")
  }
  if window?.minimized == true {
    throw RPCError(.captureUnavailable, "Cannot capture a minimized window.")
  }
  let maxSize = try p.int("maxImageDimension", 1920)
  guard maxSize > 0 else { throw RPCError(.invalidArgument, "maxImageDimension must be positive.") }
  let display: CGDirectDisplayID =
    try p["displayId"] == nil ? CGMainDisplayID() : p.integer("displayId")
  return try await withCheckedThrowingContinuation { continuation in
    let completion = CaptureCompletion(continuation)
    let timeout = DispatchWorkItem {
      completion.finish(
        .failure(RPCError(.captureUnavailable, "Screen capture exceeded 10 seconds.")))
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 10, execute: timeout)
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
        let scale = min(
          CGFloat(filter.pointPixelScale), CGFloat(maxSize) / max(size.width, size.height))
        let config = SCStreamConfiguration()
        config.width = max(1, Int((size.width * scale).rounded()))
        config.height = max(1, Int((size.height * scale).rounded()))
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        guard completion.pending else { return }
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, err in
          defer { timeout.cancel() }
          guard let img else {
            completion.finish(
              .failure(
                RPCError(.captureUnavailable, err?.localizedDescription ?? "No image returned.")))
            return
          }
          completion.finish(.success(Capture(image: img, logicalSize: size)))
        }
      } catch {
        timeout.cancel()
        completion.finish(.failure(error))
      }
    }
  }
}
private func recognize(_ c: Capture) throws -> [Object] {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  try VNImageRequestHandler(cgImage: c.image).perform([request])
  let s = c.logicalSize
  return (request.results ?? []).compactMap { item in
    guard let text = item.topCandidates(1).first else { return nil }
    let r = item.boundingBox
    let frame = CGRect(
      x: r.minX * s.width, y: (1 - r.maxY) * s.height, width: r.width * s.width,
      height: r.height * s.height)
    return [
      "text": text.string, "confidence": text.confidence, "frame": frame.json,
      "center": ["x": frame.midX, "y": frame.midY],
    ]
  }
}
func screenshot(_ p: Object, _ w: NativeWindow?) async throws -> Object {
  let c = try await capture(p, w)
  let format = (p["screenshotFormat"] ?? p["format"]) as? String ?? "jpeg"
  guard ["jpeg", "png"].contains(format) else {
    throw RPCError(.invalidArgument, "screenshotFormat must be jpeg or png.")
  }
  let quality = try p["screenshotQuality"] == nil ? 0.85 : p.number("screenshotQuality")
  guard (0...1).contains(quality) else {
    throw RPCError(.invalidArgument, "screenshotQuality must be 0...1.")
  }
  let data = NSMutableData()
  let type: UTType = format == "jpeg" ? .jpeg : .png
  guard let dst = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else {
    throw RPCError(.captureUnavailable, "Image encoder unavailable.")
  }
  CGImageDestinationAddImage(
    dst, c.image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
  guard CGImageDestinationFinalize(dst) else {
    throw RPCError(.captureUnavailable, "Image encoding failed.")
  }
  let bytes = data as Data
  var result: Object = [
    "base64": bytes.base64EncodedString(), "mimeType": "image/" + format, "bytes": bytes.count,
    "sha256": SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
    "width": c.image.width, "height": c.image.height, "logicalWidth": c.logicalSize.width,
    "logicalHeight": c.logicalSize.height,
    "pixelScale": CGFloat(c.image.width) / c.logicalSize.width,
  ]
  if try p.flag("ocr") { result["ocr"] = try recognize(c) }
  return result
}
