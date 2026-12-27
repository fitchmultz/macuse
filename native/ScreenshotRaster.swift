import CoreGraphics
import CoreText
import CryptoKit
import Foundation
import ImageIO
import os
import UniformTypeIdentifiers
import Vision

struct ScreenshotMark: Sendable {
  let ref: String
  let frame: CGRect
}

/// A crop limits the pixels Vision reads. Only legacy boolean OCR makes the
/// image itself an implicit output alongside the recognized lines.
struct CaptureRequest: Sendable {
  let ocr: Bool
  let image: Bool
  var requested: Bool { ocr || image }
  var textOnly: Bool { ocr && !image }

  init(_ p: Object, afterAction options: Object? = nil) throws {
    let key = options == nil ? "ocr" : "ocrAfter"
    let text = p[key] as? String == "text"
    ocr = try text || p.flag(key)
    let geometry = options ?? p
    image = try p.flag(options == nil ? "screenshot" : "screenshotAfter")
      || geometry.flag("annotate") || p["saveImagePath"] != nil
      || (!text && (ocr || geometry["cropRect"] != nil || geometry["cropRef"] != nil))
  }
}

struct OCRQuery: Sendable {
  let text: String
  let mode: TextMatchMode
  let sameRowAs: String?, sameColumnAs: String?

  init(
    text: String, mode: TextMatchMode = .exact, sameRowAs: String? = nil, sameColumnAs: String? = nil
  ) {
    self.text = text
    self.mode = mode
    self.sameRowAs = sameRowAs
    self.sameColumnAs = sameColumnAs
  }

  init(_ value: Object, textKey: String = "ocr") throws {
    func label(_ key: String) throws -> String {
      let text = try value.string(key)
      guard !text.isEmpty else { throw RPCError(.invalidArgument, "\(key) must not be empty.") }
      return text
    }
    try self.init(
      text: label(textKey), mode: TextMatchMode(value["matchMode"] ?? "exact"),
      sameRowAs: value["sameRowAs"].map { _ in try label("sameRowAs") },
      sameColumnAs: value["sameColumnAs"].map { _ in try label("sameColumnAs") })
  }
}

/// Serializes lazy Vision bounding-box queries on the immutable candidate returned by Vision.
final class RecognizedTextSource: Sendable {
  private let candidate: OSAllocatedUnfairLock<VNRecognizedText>
  let logicalRect: CGRect

  init(candidate: VNRecognizedText, logicalRect: CGRect) {
    self.candidate = OSAllocatedUnfairLock(uncheckedState: candidate)
    self.logicalRect = logicalRect
  }

  func boundingBox(for range: Range<String.Index>) throws -> CGRect? {
    let raw = try candidate.withLockUnchecked { try $0.boundingBox(for: range)?.boundingBox }
    guard let raw, raw.hasFiniteOriginAndSize else { return nil }
    let frame = logicalRect.logicalOCRFrame(raw)
    return frame.hasFiniteOriginAndSize ? frame : nil
  }
}

struct OCRMatch: Sendable {
  let text: String
  let confidence: VNConfidence
  let frame: CGRect
  // Keep range geometry for future word lookups without holding the image.
  var source: RecognizedTextSource? = nil

  var json: Object {
    [
      "text": text, "confidence": confidence, "frame": frame.json,
      "center": ["x": frame.midX, "y": frame.midY],
    ]
  }
}

private extension CGRect {
  var hasFiniteOriginAndSize: Bool {
    origin.x.isFinite && origin.y.isFinite && width.isFinite && height.isFinite
  }
  var hasPositiveFiniteBounds: Bool {
    hasFiniteOriginAndSize && width > 0 && height > 0
  }
  func logicalOCRFrame(_ r: CGRect) -> CGRect {
    CGRect(
      x: minX + r.minX * width, y: minY + (1 - r.maxY) * height,
      width: r.width * width, height: r.height * height)
  }
}

/// Recognize once per lookup. Keep pixels only for an explicitly requested image.
struct OCRPage: Sendable {
  let lines: [OCRMatch]
  var raster: ScreenshotRaster?

  private func anchor(_ text: String?) throws -> CGRect? {
    guard let text else { return nil }
    var frame: CGRect?
    for line in lines where line.text == text {
      guard frame == nil else {
        throw RPCError(.ambiguousTarget, "Multiple OCR anchors for \(text.debugDescription).")
      }
      frame = line.frame
    }
    return frame
  }

  /// A missing anchor cannot prove presence or absence. Only an established scope can be empty.
  func matches(_ query: OCRQuery) throws -> [OCRMatch]? {
    let row = try anchor(query.sameRowAs)
    let column = try anchor(query.sameColumnAs)
    guard query.sameRowAs == nil || row != nil, query.sameColumnAs == nil || column != nil
    else { return nil }

    var hits: [OCRMatch] = []
    func include(_ match: OCRMatch) {
      let frame = match.frame
      if let row, min(row.maxY, frame.maxY) <= max(row.minY, frame.minY) { return }
      if let column, min(column.maxX, frame.maxX) <= max(column.minX, frame.minX) { return }
      hits.append(match)
    }
    for line in lines {
      if line.text == query.text {
        include(line)
        continue
      }
      guard query.mode != .exact else { continue }
      let text = line.text
      var start = text.startIndex
      while let range = text.range(
        of: query.text, options: query.mode == .prefix ? .anchored : [], range: start..<text.endIndex)
      {
        // Vision's accurate mode locates whole words even for a subword. Apply the
        // column test to these bounds, not to the entire recognized line.
        guard let source = line.source, let frame = try source.boundingBox(for: range) else {
          throw RPCError(.captureUnavailable, "Cannot locate the matched text within its line.")
        }
        include(OCRMatch(text: text, confidence: line.confidence, frame: frame))
        if query.mode == .prefix { break }
        // A second occurrence can overlap the first (e.g. "ana" in "banana").
        start = text.index(after: range.lowerBound)
      }
    }
    return hits
  }

  func uniqueMatch(_ query: OCRQuery) throws -> OCRMatch? {
    guard let hits = try matches(query) else { return nil }
    guard hits.count < 2 else {
      throw RPCError(.ambiguousTarget, "Multiple OCR matches for \(query.text.debugDescription).")
    }
    return hits.first
  }

  nonisolated(nonsending) func result(_ p: Object) async throws -> Object {
    if try CaptureRequest(p).textOnly { return ["ocr": lines.map(\.json)] }
    guard let raster else { throw RPCError(.captureUnavailable, "Missing OCR image.") }
    return try await raster.result(
      p, crop: nil, maxDimension: p.int("maxImageDimension", max(raster.image.width, raster.image.height)),
      marks: nil, recognizedLines: lines)
  }
}

func screenshotSize(_ size: CGSize, scale: CGFloat = 1, maxDimension: Int? = nil) -> CGSize {
  guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0,
    scale.isFinite, scale > 0
  else { return CGSize(width: 1, height: 1) }
  let largest = max(size.width, size.height)
  let ratio = maxDimension.map { min(scale, CGFloat(max(1, $0)) / largest) } ?? scale
  guard ratio.isFinite, ratio > 0 else { return CGSize(width: 1, height: 1) }
  let width = (size.width * ratio).rounded()
  let height = (size.height * ratio).rounded()
  return CGSize(
    width: width.isFinite ? max(1, width) : 1,
    height: height.isFinite ? max(1, height) : 1)
}

func screenshotPixelDimensions(_ size: CGSize) -> (width: Int, height: Int)? {
  // On arm64, CGFloat(Int.max) rounds up to 2^63, so validate with Int(exactly:) instead.
  guard size.width.isFinite, size.height.isFinite, size.width >= 1, size.height >= 1,
    let width = Int(exactly: size.width.rounded(.towardZero)), width >= 1,
    let height = Int(exactly: size.height.rounded(.towardZero)), height >= 1
  else { return nil }
  return (width, height)
}

/// Use the same integral pixel boundaries for an SCK source rect and its software fallback.
struct ScreenshotCrop: Sendable {
  let pixels: CGRect
  let logicalRect: CGRect

  init(_ crop: CGRect, in bounds: CGRect, pixelSize: CGSize) throws {
    guard bounds.hasPositiveFiniteBounds, crop.hasFiniteOriginAndSize,
      pixelSize.width.isFinite, pixelSize.height.isFinite, pixelSize.width > 0, pixelSize.height > 0
    else {
      throw RPCError(.captureUnavailable, "Screenshot crop bounds are invalid.")
    }
    let clipped = bounds.intersection(crop)
    guard !clipped.isEmpty, clipped.hasPositiveFiniteBounds else {
      throw RPCError(.captureUnavailable, "Screenshot crop does not intersect the target.")
    }
    let sampling = CGAffineTransform(
      scaleX: pixelSize.width / bounds.width, y: pixelSize.height / bounds.height)
    pixels = clipped.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
      .applying(sampling).integral
      .intersection(CGRect(origin: .zero, size: pixelSize))
    guard !pixels.isEmpty, pixels.hasPositiveFiniteBounds else {
      throw RPCError(.captureUnavailable, "Cannot sample screenshot crop.")
    }
    let computedLogical = pixels.applying(sampling.inverted())
      .offsetBy(dx: bounds.minX, dy: bounds.minY)
    guard computedLogical.hasPositiveFiniteBounds else {
      throw RPCError(.captureUnavailable, "Cannot compute screenshot crop coordinates.")
    }
    logicalRect = computedLogical
  }
}

struct ScreenshotRaster: Sendable {
  let image: CGImage
  /// Extent of these pixels in the original target's top-left logical coordinates.
  let logicalRect: CGRect
  var requestedCrop: CGRect? = nil

  private static let queue = DispatchQueue(
    label: "macuse.screenshot", qos: .userInitiated, attributes: .concurrent,
    autoreleaseFrequency: .workItem)

  // Check cancellation on the calling task; a GCD work item has no Swift task context.
  static func process<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    try Task.checkCancellation()
    let result: T = try await withCheckedThrowingContinuation { continuation in
      queue.async {
        autoreleasepool {
          continuation.resume(with: Result(catching: body))
        }
      }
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

  func ocrPage(retainingImage: Bool) async throws -> OCRPage {
    try await Self.process { try OCRPage(lines: recognize(), raster: retainingImage ? self : nil) }
  }

  private func recognize() throws -> [OCRMatch] {
    guard logicalRect.hasPositiveFiniteBounds else {
      throw RPCError(.captureUnavailable, "Screenshot logical bounds are invalid.")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image).perform([request])
    guard let results = request.results else {
      throw RPCError(.captureUnavailable, "Vision did not return OCR results.")
    }
    return results.compactMap { item in
      guard item.boundingBox.hasFiniteOriginAndSize,
        let text = item.topCandidates(1).first
      else { return nil }
      let frame = logicalRect.logicalOCRFrame(item.boundingBox)
      guard frame.hasFiniteOriginAndSize else { return nil }
      return OCRMatch(
        text: text.string, confidence: text.confidence, frame: frame,
        source: RecognizedTextSource(candidate: text, logicalRect: logicalRect))
    }
  }

  private func rendered(maxDimension: Int, marks: [ScreenshotMark]) throws -> (image: CGImage, drawn: Int) {
    let original = CGSize(width: image.width, height: image.height)
    guard original.width > 0, original.height > 0 else {
      throw RPCError(.captureUnavailable, "Screenshot image has empty dimensions.")
    }
    let size = screenshotSize(original, maxDimension: maxDimension)
    guard let (pixelWidth, pixelHeight) = screenshotPixelDimensions(size) else {
      throw RPCError(.captureUnavailable, "Screenshot bitmap dimensions are invalid.")
    }
    let bounds = CGRect(origin: .zero, size: CGSize(width: pixelWidth, height: pixelHeight))
    // Reuse the resize destination for badges. Otherwise allocate only for a visible badge.
    var context = size == original ? nil : try image.canvas(size: bounds.size)
    guard !marks.isEmpty else { return (try context?.finishedImage() ?? image, 0) }
    guard logicalRect.hasPositiveFiniteBounds else {
      throw RPCError(.captureUnavailable, "Screenshot logical bounds are invalid.")
    }
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 13, nil)
    let attributes: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor.white,
    ]
    var occupied: [CGRect] = []
    for mark in marks {
      guard mark.frame.hasPositiveFiniteBounds else { continue }
      let visible = mark.frame.intersection(logicalRect)
      guard !visible.isEmpty, visible.hasPositiveFiniteBounds else { continue }
      let line = CTLineCreateWithAttributedString(
        NSAttributedString(string: mark.ref, attributes: attributes))
      var ascent: CGFloat = 0
      var descent: CGFloat = 0
      let width = CTLineGetTypographicBounds(line, &ascent, &descent, nil)
      guard width.isFinite, ascent.isFinite, descent.isFinite else { continue }
      // Bitmap contexts and Core Text both draw upright from the lower left.
      let left = floor((visible.minX - logicalRect.minX) * bounds.width / logicalRect.width)
      let top =
        bounds.height
        - floor((visible.minY - logicalRect.minY) * bounds.height / logicalRect.height)
      let bottom =
        bounds.height
        - ceil((visible.maxY - logicalRect.minY) * bounds.height / logicalRect.height)
      let height = ceil(ascent + descent) + 4
      let badgeWidth = ceil(width) + 6
      let badgeY = top + height <= bounds.height ? top : bottom - height
      guard left.isFinite, top.isFinite, bottom.isFinite, height.isFinite, badgeWidth.isFinite,
        badgeY.isFinite, badgeWidth > 0, height > 0
      else { continue }
      // Anchor outside the visible control, above it when possible and otherwise below it.
      let badge = CGRect(x: left, y: badgeY, width: badgeWidth, height: height)
      guard badge.hasPositiveFiniteBounds, bounds.contains(badge),
        !occupied.contains(where: { $0.intersects(badge) })
      else { continue }
      let canvas = try context ?? image.canvas(size: bounds.size)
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

  nonisolated(nonsending) func result(
    _ p: Object, crop: CGRect?, maxDimension: Int, marks: [ScreenshotMark]?,
    recognizedLines: [OCRMatch]? = nil
  ) async throws -> Object {
    let format = (p["screenshotFormat"] ?? p["format"]) as? String ?? "jpeg"
    guard ["jpeg", "png"].contains(format) else {
      throw RPCError(.invalidArgument, "screenshotFormat must be jpeg or png.")
    }
    let quality = try p["screenshotQuality"] == nil ? 0.85 : p.number("screenshotQuality")
    guard (0...1).contains(quality) else {
      throw RPCError(.invalidArgument, "screenshotQuality must be 0...1.")
    }
    let request = try CaptureRequest(p)
    let source: Self
    if let crop, crop != logicalRect {
      source = try await Self.process { try cropped(to: crop) }
    } else {
      source = self
    }

    // Only Vision requires a separate, clean snapshot of a resized image.
    let clean: Self
    if request.ocr && recognizedLines == nil && max(source.image.width, source.image.height) > maxDimension {
      let resized = try await Self.process {
        try source.rendered(maxDimension: maxDimension, marks: []).image
      }
      clean = Self(image: resized, logicalRect: source.logicalRect)
    } else {
      clean = source
    }
    async let recognized: [OCRMatch] = request.ocr
      ? Self.process { try recognizedLines ?? clean.recognize() } : []
    if request.textOnly { return ["ocr": try await recognized.map(\.json)] }
    let marked = try await Self.process {
      try clean.rendered(maxDimension: maxDimension, marks: marks ?? [])
    }
    let output = marked.image
    let bytes = try await Self.process { try output.encoded(format: format, quality: quality) }
    let digest = try await Self.process {
      SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }
    let rect = clean.logicalRect
    guard rect.hasPositiveFiniteBounds else {
      throw RPCError(.captureUnavailable, "Screenshot logical bounds are invalid.")
    }
    let pixelScale = CGFloat(output.width) / rect.width
    guard pixelScale.isFinite, pixelScale > 0 else {
      throw RPCError(.captureUnavailable, "Screenshot pixel scale is invalid.")
    }
    var result: Object = [
      "mimeType": "image/" + format, "format": format, "bytes": bytes.count, "sha256": digest,
      "width": output.width, "height": output.height, "logicalWidth": rect.width,
      "logicalHeight": rect.height, "pixelScale": pixelScale,
    ]
    if crop != nil { result["cropRect"] = rect.json }
    if let marks {
      result["marksDrawn"] = marked.drawn
      result["marksOmitted"] = marks.count - marked.drawn
    }
    result["base64"] = try await Self.process { bytes.base64EncodedString() }
    if request.ocr { result["ocr"] = try await recognized.map(\.json) }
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
    guard let (width, height) = screenshotPixelDimensions(size) else {
      throw RPCError(.captureUnavailable, "Screenshot bitmap dimensions are invalid.")
    }
    guard
      let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace ?? CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { throw RPCError(.captureUnavailable, "Cannot allocate screenshot bitmap.") }
    context.interpolationQuality = .high
    context.draw(self, in: CGRect(origin: .zero, size: CGSize(width: width, height: height)))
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
