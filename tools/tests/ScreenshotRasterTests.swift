import CoreGraphics
import CryptoKit
import Foundation
import ImageIO

func requireRectMap(
  _ value: Any?, _ label: String, file: StaticString = #fileID, line: UInt = #line
) throws -> [String: CGFloat] {
  guard let map = value as? [String: CGFloat] else {
    throw TestFailure("Expected [String: CGFloat] for \(label)", file: file, line: line)
  }
  return map
}

func requireCGImage(
  _ context: CGContext, _ label: String, file: StaticString = #fileID, line: UInt = #line
) throws -> CGImage {
  guard let image = context.makeImage() else {
    throw TestFailure("Failed to make CGImage for \(label)", file: file, line: line)
  }
  return image
}

func requireCrop(
  _ image: CGImage, to rect: CGRect, _ label: String, file: StaticString = #fileID,
  line: UInt = #line
) throws -> CGImage {
  guard let cropped = image.cropping(to: rect) else {
    throw TestFailure("Failed to crop CGImage for \(label)", file: file, line: line)
  }
  return cropped
}

func requireMatch(
  _ match: OCRMatch?, _ label: String, file: StaticString = #fileID, line: UInt = #line
) throws -> OCRMatch {
  guard let match else {
    throw TestFailure("Expected OCR match for \(label)", file: file, line: line)
  }
  return match
}

@main struct ScreenshotRasterTests {
  static func main() async throws {
    try await testDimensionLimits()
    try await testSampling()
    try await testMarksAndOCR()
    try await testOCR()
    try await testFailureModes()
    print("Passed native screenshot raster and offline OCR")
  }

  static func canvas(_ width: Int, _ height: Int) throws -> CGContext {
    guard
      let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else {
      throw TestFailure("Failed to allocate CGContext(\(width)x\(height))")
    }
    return context
  }

  static func decode(_ result: Object) throws -> CGImage {
    let encoded = try requireField(result, "base64", as: String.self, "decode")
    guard let data = Data(base64Encoded: encoded) else {
      throw TestFailure("Invalid base64 image payload")
    }
    try check(
      try requireField(result, "bytes", as: Int.self, "decode") == data.count, "Byte count mismatch"
    )
    try check(
      try requireField(result, "sha256", as: String.self, "decode")
        == SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
      "SHA-256 mismatch")
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
      throw TestFailure("Failed to create CGImageSource from image bytes")
    }
    guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
      throw TestFailure("Failed to decode CGImage at index 0")
    }
    try check(
      try image.width == requireField(result, "width", as: Int.self, "decode")
        && image.height == requireField(result, "height", as: Int.self, "decode"),
      "Decoded image dimensions mismatch")
    return image
  }

  static func pixel(_ image: CGImage, x: Int, y: Int) throws -> [UInt8] {
    let cropped = try requireCrop(
      image, to: CGRect(x: x, y: y, width: 1, height: 1), "pixel(\(x),\(y))")
    var bytes = [UInt8](repeating: 0, count: 4)
    try bytes.withUnsafeMutableBytes { buffer in
      guard let base = buffer.baseAddress,
        let context = CGContext(
          data: base, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      else {
        throw TestFailure("Failed to allocate 1x1 pixel canvas")
      }
      context.draw(cropped, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    }
    return bytes
  }

  static func testDimensionLimits() async throws {
    let raster = ScreenshotRaster(
      image: try requireCGImage(try canvas(10_000, 10), "dimension limit source"),
      logicalRect: CGRect(x: 0, y: 0, width: 5000, height: 5))
    for (limit, width, height) in [(1, 1, 1), (9000, 9000, 9), (9_007_199_254_740_991, 10_000, 10)]
    {
      let p: Object = ["maxImageDimension": limit, "format": "png"]
      try p.validateImageLimits()
      let result = try await raster.result(p, crop: nil, maxDimension: limit, marks: nil)
      let image = try decode(result)
      try check(
        image.width == width && image.height == height, "Unexpected size for limit \(limit)")
      try check(
        result["logicalWidth"] as? CGFloat == 5000 && result["logicalHeight"] as? CGFloat == 5,
        "Logical dimensions changed under limit \(limit)")
    }
  }

  static func testSampling() async throws {
    // Unequal x/y sampling exposes accidental use of one pixel scale for both axes.
    let context = try canvas(400, 300)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
    context.setFillColor(CGColor.black)
    context.fill(CGRect(x: 360, y: 290, width: 40, height: 10))
    let raster = ScreenshotRaster(
      image: try requireCGImage(context, "sampling source"),
      logicalRect: CGRect(x: 0, y: 0, width: 200, height: 100))
    let crop = CGRect(x: 180.25, y: -3.25, width: 50, height: 25.5)
    let png: Object = ["format": "png"]
    let result = try await raster.result(png, crop: crop, maxDimension: 1920, marks: nil)
    let rect = try requireRectMap(result["cropRect"], "result.cropRect")
    guard let rectHeight = rect["height"] else {
      throw TestFailure("Missing cropRect height")
    }
    try check(
      rect["x"] == 180 && rect["y"] == 0 && rect["width"] == 20,
      "Unexpected cropRect bounds: \(rect)")
    try check(abs(rectHeight - 67.0 / 3) < 1e-10, "Unexpected cropRect height: \(rectHeight)")
    let image = try decode(result)
    try check(image.width == 40 && image.height == 67, "Unexpected cropped image dimensions")
    try check(try pixel(image, x: 0, y: 0) == [0, 0, 0, 255], "Expected black top-left pixel")
    try check(
      try pixel(image, x: 0, y: 10) == [255, 255, 255, 255], "Expected white interior pixel")
    let small = try await raster.result([:], crop: crop, maxDimension: 20, marks: nil)
    let thumbnail = try decode(small)
    let smallMimeType = try requireField(small, "mimeType", as: String.self, "small")
    try check(
      thumbnail.width == 12 && thumbnail.height == 20 && smallMimeType == "image/jpeg",
      "Unexpected thumbnail size or MIME type")
    try check(
      try requireRectMap(small["cropRect"], "small.cropRect") == rect,
      "Thumbnail cropRect diverged")
    // The source rectangle passed to SCK must describe exactly the pixels software would sample.
    let source = try ScreenshotCrop(
      crop, in: raster.logicalRect, pixelSize: CGSize(width: 400, height: 300))
    try check(
      source.pixels == CGRect(x: 360, y: 0, width: 40, height: 67), "Unexpected SCK source pixels")
    try check(
      try requireRectMap(source.logicalRect.json, "source.logicalRect") == rect,
      "SCK logical rect diverged")
    let captured = ScreenshotRaster(
      image: try requireCrop(raster.image, to: source.pixels, "sck source crop"),
      logicalRect: source.logicalRect,
      requestedCrop: source.logicalRect)
    let fast = try await captured.result(
      png, crop: captured.requestedCrop, maxDimension: 1920, marks: nil)
    try check(
      try requireRectMap(fast["cropRect"], "fast.cropRect") == rect,
      "Pre-cropped cropRect diverged")
    try check(
      try requireField(fast, "sha256", as: String.self, "fast")
        == requireField(result, "sha256", as: String.self, "result"),
      "Pre-cropped output bytes differed from software crop")
    try await expectRPCError(.captureUnavailable, "crop touches edge without overlap") {
      _ = try await raster.result(
        png, crop: CGRect(x: 200, y: 10, width: 5, height: 5), maxDimension: 100, marks: nil)
    }
  }

  private static func testFailureModes() async throws {
    let context = try canvas(200, 120)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 200, height: 120))
    let raster = ScreenshotRaster(
      image: try requireCGImage(context, "failure mode source"),
      logicalRect: CGRect(x: 0, y: 0, width: 200, height: 120))

    for key in ["screenshotFormat", "format"] {
      try await expectRPCError(.invalidArgument, "unsupported \(key)") {
        _ = try await raster.result([key: "bmp"], crop: nil, maxDimension: 200, marks: nil)
      }
    }
    for quality: Any in [-0.1, 1.1, Double.nan, "0.5", true] {
      try await expectRPCError(.invalidArgument, "invalid screenshotQuality \(quality)") {
        _ = try await raster.result(
          ["screenshotQuality": quality], crop: nil, maxDimension: 200, marks: nil)
      }
    }

    let bounds = CGRect(x: 0, y: 0, width: 200, height: 120)
    let crop = CGRect(x: 10, y: 10, width: 20, height: 20)
    let pixels = bounds.size
    let invalid: [(CGRect, CGRect, CGSize)] = [
      (CGRect(x: CGFloat.nan, y: 0, width: 20, height: 20), bounds, pixels),
      (CGRect(x: 10, y: 10, width: 0, height: 20), bounds, pixels),
      (crop, CGRect(x: 0, y: 0, width: CGFloat.infinity, height: 120), pixels),
      (crop, bounds, .zero),
    ]
    for (crop, bounds, pixels) in invalid {
      try expectRPCError(.captureUnavailable, "Invalid crop or source geometry") {
        _ = try ScreenshotCrop(crop, in: bounds, pixelSize: pixels)
      }
    }

    let badMarks: [CGRect] = [
      CGRect(x: CGFloat.nan, y: 30, width: 40, height: 20),
      CGRect(x: 20, y: 30, width: 0, height: 20),
      .null,
      .infinite,
    ]
    let invalidMarks = badMarks.enumerated().map {
      ScreenshotMark(ref: "bad-\($0.offset)", frame: $0.element)
    }
    let plain = try await raster.result(["format": "png"], crop: nil, maxDimension: 200, marks: nil)
    let skipped = try await raster.result(
      ["format": "png"], crop: nil, maxDimension: 200, marks: invalidMarks)
    try check(
      try requireField(skipped, "marksDrawn", as: Int.self, "invalid marks") == 0
        && requireField(skipped, "marksOmitted", as: Int.self, "invalid marks")
          == invalidMarks.count,
      "Invalid mark frames were not omitted cleanly")
    try check(
      try requireField(skipped, "sha256", as: String.self, "invalid marks")
        == requireField(plain, "sha256", as: String.self, "plain"),
      "Invalid mark frames altered output bytes")

    let validMark = ScreenshotMark(ref: "e9", frame: CGRect(x: 20, y: 40, width: 40, height: 20))
    let mixed = try await raster.result(
      ["format": "png"], crop: nil, maxDimension: 200, marks: invalidMarks + [validMark])
    try check(
      try requireField(mixed, "marksDrawn", as: Int.self, "mixed marks") == 1
        && requireField(mixed, "marksOmitted", as: Int.self, "mixed marks") == invalidMarks.count,
      "Valid mark alongside invalid mark frames did not render cleanly")
  }
}
