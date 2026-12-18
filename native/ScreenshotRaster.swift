import CoreGraphics
import CoreText
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

struct ScreenshotMark {
  let ref: String
  let frame: CGRect
}

struct OCRMatch {
  let text: String
  let confidence: VNConfidence
  let frame: CGRect

  var json: Object {
    [
      "text": text, "confidence": confidence, "frame": frame.json,
      "center": ["x": frame.midX, "y": frame.midY],
    ]
  }
}

func screenshotSize(_ size: CGSize, scale: CGFloat = 1, maxDimension: Int? = nil) -> CGSize {
  let ratio = maxDimension.map { min(scale, CGFloat($0) / max(size.width, size.height)) } ?? scale
  return CGSize(
    width: max(1, (size.width * ratio).rounded()),
    height: max(1, (size.height * ratio).rounded()))
}

/// Use the same integral pixel boundaries for an SCK source rect and its software fallback.
struct ScreenshotCrop {
  let pixels: CGRect
  let logicalRect: CGRect

  init(_ crop: CGRect, in bounds: CGRect, pixelSize: CGSize) throws {
    let clipped = bounds.intersection(crop)
    guard !clipped.isEmpty else {
      throw RPCError(.captureUnavailable, "Screenshot crop does not intersect the target.")
    }
    let sampling = CGAffineTransform(
      scaleX: pixelSize.width / bounds.width, y: pixelSize.height / bounds.height)
    pixels = clipped.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
      .applying(sampling).integral
      .intersection(CGRect(origin: .zero, size: pixelSize))
    guard !pixels.isEmpty else {
      throw RPCError(.captureUnavailable, "Cannot sample screenshot crop.")
    }
    logicalRect = pixels.applying(sampling.inverted()).offsetBy(dx: bounds.minX, dy: bounds.minY)
  }
}

struct ScreenshotRaster {
  let image: CGImage
  /// Extent of these pixels in the original target's top-left logical coordinates.
  let logicalRect: CGRect
  var requestedCrop: CGRect? = nil

  private static let queue = DispatchQueue(
    label: "macuse.screenshot", qos: .userInitiated, attributes: .concurrent,
    autoreleaseFrequency: .workItem)

  // Check cancellation on the calling task; a GCD work item has no Swift task context.
  private static func process<T>(_ body: @escaping () throws -> T) async throws -> T {
    try Task.checkCancellation()
    let result: T = try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result(catching: body)) }
    }
    try Task.checkCancellation()
    return result
  }

  private func cropped(to crop: CGRect) throws -> Self {
    let sample = try ScreenshotCrop(
      crop, in: logicalRect, pixelSize: CGSize(width: image.width, height: image.height))
    guard let sampled = image.cropping(to: sample.pixels) else {
      throw RPCError(.captureUnavailable, "Cannot sample screenshot crop.")
    }
    return Self(image: sampled, logicalRect: sample.logicalRect)
  }

  func ocrMatch(text: String, mode: TextMatchMode = .exact) async throws -> OCRMatch? {
    try await Self.process { try recognize(text: text, mode: mode).first }
  }

  private func recognize(
    text query: String? = nil, mode: TextMatchMode = .exact
  ) throws -> [OCRMatch] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image).perform([request])
    var matches: [OCRMatch] = []
    for item in request.results ?? [] {
      guard let text = item.topCandidates(1).first else { continue }
      let line = text.string
      var r = item.boundingBox
      if let query {
        var ambiguous: RPCError {
          RPCError(.ambiguousTarget, "Multiple OCR matches for \(query.debugDescription).")
        }
        if line != query {
          guard mode != .exact,
            let range = line.range(of: query, options: mode == .prefix ? .anchored : [])
          else { continue }
          // Comparing first and last also catches overlapping occurrences.
          if mode == .contains, line.range(of: query, options: .backwards) != range {
            throw ambiguous
          }
          // Vision's .accurate boundingBox(for:) locates whole words, even for a subword.
          guard let box = try text.boundingBox(for: range) else {
            throw RPCError(.captureUnavailable, "Cannot locate the matched text within its line.")
          }
          r = box.boundingBox
        }
        guard matches.isEmpty else { throw ambiguous }
      }
      let frame = CGRect(
        x: logicalRect.minX + r.minX * logicalRect.width,
        y: logicalRect.minY + (1 - r.maxY) * logicalRect.height,
        width: r.width * logicalRect.width, height: r.height * logicalRect.height)
      matches.append(OCRMatch(text: query ?? line, confidence: text.confidence, frame: frame))
    }
    return matches
  }

  private func rendered(maxDimension: Int, marks: [ScreenshotMark]) throws -> (image: CGImage, drawn: Int) {
    let original = CGSize(width: image.width, height: image.height)
    let size = screenshotSize(original, maxDimension: maxDimension)
    let bounds = CGRect(origin: .zero, size: size)
    // Reuse the resize destination for badges. Otherwise allocate only for a visible badge.
    var context = size == original ? nil : try image.canvas(size: size)
    guard !marks.isEmpty else { return (try context?.finishedImage() ?? image, 0) }
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 13, nil)
    let attributes: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor.white,
    ]
    var occupied: [CGRect] = []
    for mark in marks {
      let visible = mark.frame.intersection(logicalRect)
      guard !visible.isEmpty else { continue }
      let line = CTLineCreateWithAttributedString(
        NSAttributedString(string: mark.ref, attributes: attributes))
      var ascent: CGFloat = 0
      var descent: CGFloat = 0
      let width = CTLineGetTypographicBounds(line, &ascent, &descent, nil)
      // Bitmap contexts and Core Text both draw upright from the lower left.
      let left = floor((visible.minX - logicalRect.minX) * bounds.width / logicalRect.width)
      let top =
        bounds.height
        - floor((visible.minY - logicalRect.minY) * bounds.height / logicalRect.height)
      let bottom =
        bounds.height
        - ceil((visible.maxY - logicalRect.minY) * bounds.height / logicalRect.height)
      let height = ceil(ascent + descent) + 4
      // Anchor outside the visible control, above it when possible and otherwise below it.
      let badge = CGRect(
        x: left, y: top + height <= bounds.height ? top : bottom - height,
        width: ceil(width) + 6, height: height)
      guard bounds.contains(badge), !occupied.contains(where: { $0.intersects(badge) }) else {
        continue
      }
      let canvas = try context ?? image.canvas(size: size)
      context = canvas
      canvas.setFillColor(CGColor.white)
      canvas.fill(badge)
      canvas.setFillColor(CGColor.black)
      canvas.fill(badge.insetBy(dx: 1, dy: 1))
      canvas.textPosition = CGPoint(x: left + 3, y: badge.minY + 2 + descent)
      CTLineDraw(line, canvas)
      occupied.append(badge.insetBy(dx: -2, dy: -2))
    }
    return (try context?.finishedImage() ?? image, occupied.count)
  }

  func result(
    _ p: Object, crop: CGRect?, maxDimension: Int, marks: [ScreenshotMark]?
  ) async throws -> Object {
    let format = (p["screenshotFormat"] ?? p["format"]) as? String ?? "jpeg"
    guard ["jpeg", "png"].contains(format) else {
      throw RPCError(.invalidArgument, "screenshotFormat must be jpeg or png.")
    }
    let quality = try p["screenshotQuality"] == nil ? 0.85 : p.number("screenshotQuality")
    guard (0...1).contains(quality) else {
      throw RPCError(.invalidArgument, "screenshotQuality must be 0...1.")
    }
    let wantsOCR = try p.flag("ocr")
    let source: Self
    if let crop, crop != logicalRect {
      source = try await Self.process { try cropped(to: crop) }
    } else {
      source = self
    }

    // Only Vision requires a separate, clean snapshot of a resized image.
    let clean: Self
    if wantsOCR && max(source.image.width, source.image.height) > maxDimension {
      let resized = try await Self.process {
        try source.rendered(maxDimension: maxDimension, marks: []).image
      }
      clean = Self(image: resized, logicalRect: source.logicalRect)
    } else {
      clean = source
    }
    async let recognized: [Object]? = wantsOCR
      ? Self.process { try clean.recognize().map(\.json) } : nil
    let marked = try await Self.process {
      try clean.rendered(maxDimension: maxDimension, marks: marks ?? [])
    }
    let output = marked.image
    let bytes = try await Self.process { try output.encoded(format: format, quality: quality) }
    let digest = try await Self.process {
      SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }
    let rect = clean.logicalRect
    var result: Object = [
      "mimeType": "image/" + format, "format": format, "bytes": bytes.count, "sha256": digest,
      "width": output.width, "height": output.height, "logicalWidth": rect.width,
      "logicalHeight": rect.height, "pixelScale": CGFloat(output.width) / rect.width,
    ]
    if crop != nil { result["cropRect"] = rect.json }
    if let marks {
      result["marksDrawn"] = marked.drawn
      result["marksOmitted"] = marks.count - marked.drawn
    }
    result["base64"] = try await Self.process { bytes.base64EncodedString() }
    result["ocr"] = try await recognized
    return result
  }
}

extension CGImage {
  fileprivate func encoded(format: String, quality: Double) throws -> Data {
    let data = NSMutableData()
    let type: UTType = format == "jpeg" ? .jpeg : .png
    guard let dst = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil)
    else {
      throw RPCError(.captureUnavailable, "Image encoder unavailable.")
    }
    CGImageDestinationAddImage(
      dst, self, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dst) else {
      throw RPCError(.captureUnavailable, "Image encoding failed.")
    }
    return data as Data
  }

  fileprivate func canvas(size: CGSize) throws -> CGContext {
    guard
      let context = CGContext(
        data: nil, width: Int(size.width), height: Int(size.height), bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace ?? CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { throw RPCError(.captureUnavailable, "Cannot allocate screenshot bitmap.") }
    context.interpolationQuality = .high
    context.draw(self, in: CGRect(origin: .zero, size: size))
    return context
  }
}

extension CGContext {
  fileprivate func finishedImage() throws -> CGImage {
    guard let image = makeImage() else {
      throw RPCError(.captureUnavailable, "Cannot render screenshot bitmap.")
    }
    return image
  }
}
