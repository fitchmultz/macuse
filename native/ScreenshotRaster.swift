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

struct ScreenshotRaster {
  let image: CGImage
  /// Extent of these pixels in the original target's top-left logical coordinates.
  let logicalRect: CGRect
  var requestedCrop: CGRect? = nil

  private func cropped(to crop: CGRect, maxDimension: Int) throws -> Self {
    if crop == logicalRect && max(image.width, image.height) <= maxDimension { return self }
    let clipped = logicalRect.intersection(crop)
    guard !clipped.isEmpty else {
      throw RPCError(.captureUnavailable, "Screenshot crop does not intersect the target.")
    }
    let sampling = CGAffineTransform(
      scaleX: CGFloat(image.width) / logicalRect.width,
      y: CGFloat(image.height) / logicalRect.height)
    let pixels = clipped.offsetBy(dx: -logicalRect.minX, dy: -logicalRect.minY)
      .applying(sampling).integral
      .intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height))
    guard !pixels.isEmpty, var sampled = image.cropping(to: pixels) else {
      throw RPCError(.captureUnavailable, "Cannot sample screenshot crop.")
    }
    let delivered = pixels.applying(sampling.inverted())
      .offsetBy(dx: logicalRect.minX, dy: logicalRect.minY)
    if max(sampled.width, sampled.height) > maxDimension {
      let scale = CGFloat(maxDimension) / CGFloat(max(sampled.width, sampled.height))
      let width = max(1, Int((CGFloat(sampled.width) * scale).rounded()))
      let height = max(1, Int((CGFloat(sampled.height) * scale).rounded()))
      sampled = try sampled.canvas(width: width, height: height).finishedImage()
    }
    return Self(image: sampled, logicalRect: delivered)
  }

  private func recognize() throws -> [Object] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image).perform([request])
    return (request.results ?? []).compactMap { item in
      guard let text = item.topCandidates(1).first else { return nil }
      let r = item.boundingBox
      let frame = CGRect(
        x: logicalRect.minX + r.minX * logicalRect.width,
        y: logicalRect.minY + (1 - r.maxY) * logicalRect.height,
        width: r.width * logicalRect.width, height: r.height * logicalRect.height)
      return [
        "text": text.string, "confidence": text.confidence, "frame": frame.json,
        "center": ["x": frame.midX, "y": frame.midY],
      ]
    }
  }

  private func annotated(with marks: [ScreenshotMark]) throws -> (image: CGImage, drawn: Int) {
    guard !marks.isEmpty else { return (image, 0) }
    let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 13, nil)
    let attributes: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor.white,
    ]
    var context: CGContext?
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
      let canvas = try context ?? image.canvas(width: image.width, height: image.height)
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

  func result(_ p: Object, crop: CGRect?, maxDimension: Int, marks: [ScreenshotMark]?) throws
    -> Object
  {
    let delivered = try crop.map { try cropped(to: $0, maxDimension: maxDimension) } ?? self
    let format = (p["screenshotFormat"] ?? p["format"]) as? String ?? "jpeg"
    guard ["jpeg", "png"].contains(format) else {
      throw RPCError(.invalidArgument, "screenshotFormat must be jpeg or png.")
    }
    let quality = try p["screenshotQuality"] == nil ? 0.85 : p.number("screenshotQuality")
    guard (0...1).contains(quality) else {
      throw RPCError(.invalidArgument, "screenshotQuality must be 0...1.")
    }
    // Vision reads the original pixels even when the encoder receives a marked copy.
    var recognized: Result<[Object], Error>?
    let ocr = DispatchWorkItem { recognized = Result { try delivered.recognize() } }
    let wantsOCR = try p.flag("ocr")
    if wantsOCR { DispatchQueue.global(qos: .userInitiated).async(execute: ocr) }
    let marked = try marks.map { try delivered.annotated(with: $0) }
    let output = marked?.image ?? delivered.image
    let data = NSMutableData()
    let type: UTType = format == "jpeg" ? .jpeg : .png
    guard let dst = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil)
    else {
      throw RPCError(.captureUnavailable, "Image encoder unavailable.")
    }
    CGImageDestinationAddImage(
      dst, output, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dst) else {
      throw RPCError(.captureUnavailable, "Image encoding failed.")
    }
    let bytes = data as Data
    let rect = delivered.logicalRect
    var result: Object = [
      "base64": bytes.base64EncodedString(), "mimeType": "image/" + format, "bytes": bytes.count,
      "sha256": SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
      "width": output.width, "height": output.height, "logicalWidth": rect.width,
      "logicalHeight": rect.height, "pixelScale": CGFloat(output.width) / rect.width,
    ]
    if crop != nil { result["cropRect"] = rect.json }
    if let marks, let marked {
      result["marksDrawn"] = marked.drawn
      result["marksOmitted"] = marks.count - marked.drawn
    }
    if wantsOCR {
      ocr.wait()
      result["ocr"] = try recognized?.get()
    }
    return result
  }
}

extension CGImage {
  fileprivate func canvas(width: Int, height: Int) throws -> CGContext {
    guard
      let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace ?? CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { throw RPCError(.captureUnavailable, "Cannot allocate screenshot bitmap.") }
    context.interpolationQuality = .high
    context.draw(self, in: CGRect(x: 0, y: 0, width: width, height: height))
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
