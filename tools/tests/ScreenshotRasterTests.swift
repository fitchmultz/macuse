import CoreGraphics
import CoreText
import CryptoKit
import Foundation
import ImageIO

private func requireRectMap(
  _ value: Any?, _ label: String, file: StaticString = #fileID, line: UInt = #line
) throws -> [String: CGFloat] {
  guard let map = value as? [String: CGFloat] else {
    throw TestFailure("Expected [String: CGFloat] for \(label)", file: file, line: line)
  }
  return map
}

private func requireCGImage(
  _ context: CGContext, _ label: String, file: StaticString = #fileID, line: UInt = #line
) throws -> CGImage {
  guard let image = context.makeImage() else {
    throw TestFailure("Failed to make CGImage for \(label)", file: file, line: line)
  }
  return image
}

private func requireCrop(
  _ image: CGImage, to rect: CGRect, _ label: String, file: StaticString = #fileID,
  line: UInt = #line
) throws -> CGImage {
  guard let cropped = image.cropping(to: rect) else {
    throw TestFailure("Failed to crop CGImage for \(label)", file: file, line: line)
  }
  return cropped
}

private func requireMatch(
  _ match: OCRMatch?, _ label: String, file: StaticString = #fileID, line: UInt = #line
) throws -> OCRMatch {
  guard let match else {
    throw TestFailure("Expected OCR match for \(label)", file: file, line: line)
  }
  return match
}

// Offline: compile with native/{Protocol,ScreenshotRaster}.swift. No capture or AX code is linked.
@main struct ScreenshotRasterTests {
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
    let bytesPerRow = try bytes.withUnsafeMutableBytes { buffer -> Int in
      guard let base = buffer.baseAddress,
        let context = CGContext(
          data: base, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      else {
        throw TestFailure("Failed to allocate 1x1 pixel canvas")
      }
      context.draw(cropped, in: CGRect(x: 0, y: 0, width: 1, height: 1))
      return context.bytesPerRow
    }
    try check(bytesPerRow >= 4, "Pixel canvas bytesPerRow too small: \(bytesPerRow)")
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
    try check(
      screenshotSize(source.pixels.size, maxDimension: 20) == CGSize(width: 12, height: 20),
      "Unexpected thumbnail resize calculation")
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
    for x in [200, 201] {
      do {
        _ = try await raster.result(
          png, crop: CGRect(x: x, y: 10, width: 5, height: 5), maxDimension: 100, marks: nil)
        throw TestFailure("An empty intersection returned a screenshot.")
      } catch let error as RPCError {
        try check(
          error.code == .captureUnavailable,
          "Expected captureUnavailable, got \(error.code)")
      }
    }
  }

  static func draw(_ string: String, in context: CGContext, x: CGFloat, y: CGFloat) {
    let text = NSAttributedString(
      string: string,
      attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName(
          "Helvetica" as CFString, 36, nil),
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor.black,
      ])
    context.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(CTLineCreateWithAttributedString(text), context)
  }

  static func testOCRScope() throws {
    func line(_ text: String, _ x: CGFloat, _ y: CGFloat) -> OCRMatch {
      OCRMatch(text: text, confidence: 1, frame: CGRect(x: x, y: y, width: 40, height: 20))
    }
    let card = line("Card", 140, 119)
    let page = OCRPage(lines: [
      line("Staging", 20, 100), line("Queue", 101, 15), line("Ready", 250, 15),
      card, line("Card", 250, 100), line("Card", 101, 160),
      line("Touch", 141, 100), line("Touch", 101, 120),
    ])
    let target = OCRQuery(text: "Card", sameRowAs: "Staging", sameColumnAs: "Queue")
    let match = try page.uniqueMatch(target)
    try check(match?.frame == card.frame, "Even one point of positive overlap counts on each axis.")
    let touched = try page.matches(
      OCRQuery(text: "Touch", sameRowAs: "Staging", sameColumnAs: "Queue"))
    try check(touched?.isEmpty == true, "Edge contact must not count as overlap.")
    let moved = try page.uniqueMatch(
      OCRQuery(text: "Card", sameRowAs: "Staging", sameColumnAs: "Ready"))
    try check(moved?.frame.minX == 250 && moved?.frame.minY == 100, "Moved card mismatch")
    for query in [
      OCRQuery(text: "Card", sameRowAs: "Staging"), OCRQuery(text: "Card", sameColumnAs: "Queue"),
    ] {
      let hits = try page.matches(query)
      try check(hits?.count == 2, "Expected 2 hits for single-axis query")
      do {
        _ = try page.uniqueMatch(query)
        throw TestFailure("One axis did not uniquely identify a card.")
      } catch let error as RPCError {
        try check(error.code == .ambiguousTarget, "Expected ambiguousTarget, got \(error.code)")
      }
    }
    for query in [
      OCRQuery(text: "Card", sameRowAs: "staging"),
      OCRQuery(text: "Car", mode: .prefix, sameColumnAs: "Que"),
      OCRQuery(text: "Missing", mode: .contains, sameRowAs: "Staging", sameColumnAs: "ead"),
    ] {
      let hits = try page.matches(query)
      try check(hits == nil, "Anchor matching must be exact, regardless of target mode.")
    }
    for query in [
      OCRQuery(text: "Missing", sameRowAs: "Card"), OCRQuery(text: "Queue", sameColumnAs: "Card"),
    ] {
      do {
        _ = try page.matches(query)
        throw TestFailure("An ambiguous anchor must not prove presence or absence.")
      } catch let error as RPCError {
        try check(error.code == .ambiguousTarget, "Expected ambiguousTarget, got \(error.code)")
      }
    }
  }

  static func testOCRMatching() async throws {
    let context = try canvas(840, 650)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 840, height: 650))
    draw("Launch Review Archive", in: context, x: 40, y: 570)
    draw("Window Sample", in: context, x: 40, y: 470)
    draw("Window Sample", in: context, x: 40, y: 370)
    draw("Save Save", in: context, x: 40, y: 270)
    draw("Keep", in: context, x: 150, y: 170)
    draw("Banana", in: context, x: 40, y: 70)
    let raster = ScreenshotRaster(
      image: try requireCGImage(context, "OCR matching source"),
      logicalRect: CGRect(x: 100, y: 200, width: 420, height: 325))

    let page = try await raster.ocrPage(retainingImage: true)
    let labels = OCRPage(lines: page.lines)
    let line = try requireMatch(
      try page.uniqueMatch(OCRQuery(text: "Launch Review Archive")), "Launch Review Archive")
    let json = line.json
    try check(
      json["text"] as? String == "Launch Review Archive" && json["confidence"] is Float,
      "Unexpected OCR JSON fields")
    try check(
      try requireRectMap(json["frame"], "line.frame")
        == requireRectMap(line.frame.json, "line.frame.json"),
      "OCR JSON frame mismatch")
    try check(
      try requireRectMap(json["center"], "line.center")
        == ["x": line.frame.midX, "y": line.frame.midY],
      "OCR JSON center mismatch")
    try check(
      (115...125).contains(line.frame.minX) && (228...238).contains(line.frame.midY),
      "OCR line bounds outside expected range: \(line.frame)")
    // Subword matches must hit the first and last words, never "Review" in the middle.
    let launch = try requireMatch(
      try labels.uniqueMatch(OCRQuery(text: "Laun", mode: .prefix)), "Laun prefix")
    let archive = try requireMatch(
      try labels.uniqueMatch(OCRQuery(text: "chive", mode: .contains)), "chive contains")
    try check(
      launch.text == "Launch Review Archive" && archive.text == "Launch Review Archive",
      "Subword match returned unexpected line text")
    try check(
      (120...180).contains(launch.frame.midX) && (245...310).contains(archive.frame.midX),
      "Subword match X bounds mismatch")
    try check(
      (228...238).contains(launch.frame.midY) && (228...238).contains(archive.frame.midY),
      "Subword match Y bounds mismatch")
    for (text, mode) in [
      ("Launch", TextMatchMode.exact), ("Archive", .prefix), ("launch", .contains),
      ("Missing", .exact),
    ] {
      let match = try page.uniqueMatch(OCRQuery(text: text, mode: mode))
      try check(match == nil, "Unexpected match for \(text) (\(mode))")
    }
    let repeated = try page.uniqueMatch(OCRQuery(text: "Save Save"))
    try check(repeated != nil, "The repeated words must be recognized as a single line.")
    let second = try requireMatch(
      try page.uniqueMatch(OCRQuery(text: "Save", mode: .contains, sameColumnAs: "Keep")),
      "Save sameColumnAs Keep")
    try check(
      second.text == "Save Save" && (175...210).contains(second.frame.midX),
      "Column-scoped Save match unexpected: \(second.frame)")
    for (text, mode) in [
      ("Window Sample", TextMatchMode.exact), ("Save", .contains), ("ana", .contains),
    ] {
      let query = OCRQuery(text: text, mode: mode)
      let hits = try page.matches(query)
      try check(hits?.count == 2, "Count both occurrences of \(text), even when they overlap.")
      do {
        _ = try page.uniqueMatch(query)
        throw TestFailure("A duplicate label was not rejected.")
      } catch let error as RPCError {
        try check(error.code == .ambiguousTarget, "Expected ambiguousTarget, got \(error.code)")
      }
    }
    // A thumbnail cannot be recognized at this size. Reuse the probe's original lines and bounds.
    let thumbnail = try await page.result(["maxImageDimension": 32, "ocr": true])
    try check(try decode(thumbnail).width == 32, "Thumbnail width was not 32")
    let lines = try requireField(thumbnail, "ocr", as: [Object].self, "thumbnail")
    guard let exported = lines.first(where: { $0["text"] as? String == line.text }) else {
      throw TestFailure("Thumbnail OCR missing expected line \(line.text)")
    }
    try check(
      try requireRectMap(exported["frame"], "exported.frame")
        == requireRectMap(line.frame.json, "line.frame.json"),
      "Thumbnail OCR frame diverged")
    let imageOnly = try await page.result(["maxImageDimension": 32])
    let imageOnlyHash = try requireField(imageOnly, "sha256", as: String.self, "imageOnly")
    let thumbnailHash = try requireField(thumbnail, "sha256", as: String.self, "thumbnail")
    try check(
      imageOnly["ocr"] == nil && imageOnlyHash == thumbnailHash,
      "Image-only result differed from thumbnail with OCR")
    // OCR must recognize at capture resolution, not at the exported thumbnail size.
    let direct = try await raster.result(
      ["maxImageDimension": 32, "ocr": true, "format": "png"], crop: nil, maxDimension: 32,
      marks: nil)
    try check(try decode(direct).width == 32, "Direct OCR export width was not 32")
    let directLines = try requireField(direct, "ocr", as: [Object].self, "direct")
    guard let directLine = directLines.first(where: { $0["text"] as? String == line.text }) else {
      throw TestFailure("Direct OCR missed \(line.text) when exporting at 32px")
    }
    try check(
      try requireRectMap(directLine["frame"], "direct.frame")
        == requireRectMap(line.frame.json, "line.frame.json"),
      "Direct OCR frame diverged from full-resolution recognition")
    for option: Object in [["screenshot": true], ["saveImagePath": "out.jpg"]] {
      var request = option
      request["ocr"] = "text"
      request["maxImageDimension"] = 32
      let requested = try await page.result(request)
      try check(
        try requireField(requested, "sha256", as: String.self, "requested")
          == requireField(thumbnail, "sha256", as: String.self, "thumbnail"),
        "Requested OCR thumbnail bytes differed")
      let requestedLines = try requireField(requested, "ocr", as: [Object].self, "requested")
      try check(
        CFEqual(requestedLines as CFArray, lines as CFArray),
        "Requested OCR lines differed from thumbnail OCR")
    }
  }

  static func testMarksAndOCR() async throws {
    let context = try canvas(760, 480)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 760, height: 480))
    draw("Outside Crop", in: context, x: 40, y: 400)
    draw("Window Sample", in: context, x: 230, y: 210)
    let raster = ScreenshotRaster(
      image: try requireCGImage(context, "marks source"),
      logicalRect: CGRect(x: 0, y: 0, width: 380, height: 240))
    let crop = CGRect(x: 100, y: 100, width: 210, height: 100)
    let options: Object = ["screenshotFormat": "png", "ocr": true]
    let clean = try await raster.result(options, crop: crop, maxDimension: 315, marks: nil)
    let textOnly = try await raster.result(
      ["ocr": "text", "screenshot": false], crop: crop, maxDimension: 315, marks: nil)
    try check(Set(textOnly.keys) == ["ocr"], "Text-only response returned unexpected keys")
    let anchor = CGRect(x: 110, y: 120, width: 36, height: 20)
    let marks = [
      ScreenshotMark(ref: "e1234", frame: anchor),
      ScreenshotMark(ref: "e2", frame: anchor),
      ScreenshotMark(ref: "e3", frame: CGRect(x: 0, y: 0, width: 5, height: 5)),
      ScreenshotMark(ref: "e4", frame: CGRect(x: 308, y: 110, width: 5, height: 5)),
    ]
    let marked = try await raster.result(
      ["screenshotFormat": "png", "ocr": "text", "annotate": true],
      crop: crop, maxDimension: 315, marks: marks)
    try check(
      try requireField(marked, "marksDrawn", as: Int.self, "marked") == 1
        && requireField(marked, "marksOmitted", as: Int.self, "marked") == 3,
      "Unexpected marked badge counts")
    try check(
      clean["marksDrawn"] == nil && clean["marksOmitted"] == nil, "Clean image reported mark counts"
    )
    let cleanImage = try decode(clean)
    let markedImage = try decode(marked)
    try check(cleanImage.width == 315 && cleanImage.height == 150, "Unexpected clean dimensions")
    try check(try pixel(cleanImage, x: 16, y: 28) == [255, 255, 255, 255], "Clean pixel not white")
    try check(
      try pixel(markedImage, x: 16, y: 28) == [0, 0, 0, 255], "Marked badge pixel not black")
    let fused = try await raster.result(
      ["format": "png"], crop: crop, maxDimension: 315, marks: marks)
    try check(
      try requireField(fused, "sha256", as: String.self, "fused")
        == requireField(marked, "sha256", as: String.self, "marked"),
      "Fused annotated bytes differed")
    try check(
      try requireField(fused, "marksDrawn", as: Int.self, "fused") == 1
        && requireField(fused, "marksOmitted", as: Int.self, "fused") == 3,
      "Fused mark counts mismatch")
    try check(
      fused["ocr"] == nil && marked["mimeType"] as? String == "image/png",
      "Fused OCR or MIME type mismatch")
    let firstOnly = try await raster.result(
      ["format": "png"], crop: crop, maxDimension: 315, marks: [marks[0]])
    try check(
      try requireField(firstOnly, "sha256", as: String.self, "firstOnly")
        == requireField(fused, "sha256", as: String.self, "fused"),
      "Colliding marks affected output bytes")
    for result in [clean, marked, textOnly] {
      let ocr = try requireField(result, "ocr", as: [Object].self, "marks")
      try check(
        ocr.count == 1 && ocr[0]["text"] as? String == "Window Sample",
        "Unexpected OCR output in marked comparison")
      try check(ocr[0]["confidence"] is Float, "Missing OCR confidence float")
      let frame = try requireRectMap(ocr[0]["frame"], "ocr.frame")
      let center = try requireRectMap(ocr[0]["center"], "ocr.center")
      let fx = try requireField(
        ocr[0]["frame"] as? Object ?? [:], "x", as: CGFloat.self, "ocr.frame")
      let fy = try requireField(
        ocr[0]["frame"] as? Object ?? [:], "y", as: CGFloat.self, "ocr.frame")
      let fw = try requireField(
        ocr[0]["frame"] as? Object ?? [:], "width", as: CGFloat.self, "ocr.frame")
      let fh = try requireField(
        ocr[0]["frame"] as? Object ?? [:], "height", as: CGFloat.self, "ocr.frame")
      try check(frame.count == 4, "Unexpected frame dictionary keys")
      try check(
        (110...120).contains(fx) && (116...126).contains(fy), "OCR frame origin out of range")
      try check(
        center["x"] == fx + fw / 2 && center["y"] == fy + fh / 2,
        "OCR center did not match frame midpoint")
    }
    let control = CGRect(x: 110, y: 116, width: 145, height: 28)
    let label = [ScreenshotMark(ref: "e1234", frame: control)]
    let png: Object = ["format": "png"]
    let tight = try await raster.result(png, crop: control, maxDimension: 315, marks: label)
    let unmarked = try await raster.result(png, crop: control, maxDimension: 315, marks: nil)
    try check(
      try requireField(tight, "marksDrawn", as: Int.self, "tight") == 0
        && requireField(tight, "marksOmitted", as: Int.self, "tight") == 1,
      "A control filling the crop must not be covered by its badge.")
    try check(
      try requireField(tight, "base64", as: String.self, "tight")
        == requireField(unmarked, "base64", as: String.self, "unmarked"),
      "Tight crop unexpectedly modified image bytes")
    let roomBelow = CGRect(x: 110, y: 116, width: 145, height: 50)
    let below = try await raster.result(png, crop: roomBelow, maxDimension: 315, marks: label)
    try check(
      try requireField(below, "marksDrawn", as: Int.self, "below") == 1
        && requireField(below, "marksOmitted", as: Int.self, "below") == 0,
      "Expected badge drawn below control")
    try check(
      try pixel(try decode(below), x: 1, y: 57) == [0, 0, 0, 255],
      "Expected black badge pixel below control")
    let plain = try await raster.result(
      ["format": "png"], crop: nil, maxDimension: 1920, marks: nil)
    let empty = try await raster.result(["format": "png"], crop: nil, maxDimension: 1920, marks: [])
    let plainHash = try requireField(plain, "sha256", as: String.self, "plain")
    let emptyHash = try requireField(empty, "sha256", as: String.self, "empty")
    try check(
      empty["cropRect"] == nil && plainHash == emptyHash,
      "Empty marks array changed output")
    try check(
      try requireField(empty, "marksDrawn", as: Int.self, "empty") == 0
        && requireField(empty, "marksOmitted", as: Int.self, "empty") == 0,
      "Empty marks array reported non-zero counts")
  }

  static func testFailureModes() async throws {
    let context = try canvas(200, 120)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 200, height: 120))
    let raster = ScreenshotRaster(
      image: try requireCGImage(context, "failure mode source"),
      logicalRect: CGRect(x: 0, y: 0, width: 200, height: 120))

    // 1. Unsupported screenshotFormat / format ("bmp").
    for key in ["screenshotFormat", "format"] {
      try await expectRPCError(.invalidArgument, "unsupported \(key)") {
        _ = try await raster.result([key: "bmp"], crop: nil, maxDimension: 200, marks: nil)
      }
    }

    // 2. Out-of-range and non-finite screenshotQuality.
    for badQuality: Any in [-0.1, 1.1, Double.nan, Double.infinity, -Double.infinity, "0.5", true] {
      try await expectRPCError(.invalidArgument, "invalid screenshotQuality \(badQuality)") {
        _ = try await raster.result(
          ["screenshotQuality": badQuality], crop: nil, maxDimension: 200, marks: nil)
      }
    }

    // 3. Non-finite and zero-size ScreenshotCrop arguments.
    let validBounds = CGRect(x: 0, y: 0, width: 200, height: 120)
    let validPixels = CGSize(width: 200, height: 120)
    let invalidCrops: [(CGRect, CGRect, CGSize, String)] = [
      (CGRect(x: CGFloat.nan, y: 0, width: 20, height: 20), validBounds, validPixels, "NaN crop x"),
      (
        CGRect(x: 0, y: CGFloat.infinity, width: 20, height: 20), validBounds, validPixels,
        "Inf crop y"
      ),
      (
        CGRect(x: 0, y: 0, width: CGFloat.nan, height: 20), validBounds, validPixels,
        "NaN crop width"
      ),
      (CGRect(x: 10, y: 10, width: 0, height: 20), validBounds, validPixels, "zero crop width"),
      (CGRect(x: 10, y: 10, width: 20, height: 0), validBounds, validPixels, "zero crop height"),
      (
        CGRect(x: 10, y: 10, width: 20, height: 20), CGRect(x: 0, y: 0, width: 0, height: 120),
        validPixels, "zero bounds width"
      ),
      (
        CGRect(x: 10, y: 10, width: 20, height: 20),
        CGRect(x: 0, y: 0, width: CGFloat.infinity, height: 120), validPixels, "Inf bounds width"
      ),
      (
        CGRect(x: 10, y: 10, width: 20, height: 20), validBounds, CGSize(width: 0, height: 120),
        "zero pixel width"
      ),
      (
        CGRect(x: 10, y: 10, width: 20, height: 20), validBounds,
        CGSize(width: CGFloat.nan, height: 120), "NaN pixel width"
      ),
    ]
    for (crop, bounds, pixels, label) in invalidCrops {
      try expectRPCError(.captureUnavailable, "ScreenshotCrop \(label)") {
        _ = try ScreenshotCrop(crop, in: bounds, pixelSize: pixels)
      }
    }

    // 4. OCRPage.matches with source == nil rejects sub-line matches with captureUnavailable.
    let pageWithoutSource = OCRPage(
      lines: [
        OCRMatch(
          text: "Hello World", confidence: 1, frame: CGRect(x: 10, y: 10, width: 100, height: 20),
          source: nil)
      ],
      raster: nil)
    let exactHits = try pageWithoutSource.matches(OCRQuery(text: "Hello World", mode: .exact))
    try check(exactHits?.count == 1, "Exact match without source should still succeed")
    try expectRPCError(.captureUnavailable, "contains match with source == nil") {
      _ = try pageWithoutSource.matches(OCRQuery(text: "World", mode: .contains))
    }
    try expectRPCError(.captureUnavailable, "prefix match with source == nil") {
      _ = try pageWithoutSource.matches(OCRQuery(text: "Hello", mode: .prefix))
    }

    // 5. Non-finite and zero-size ScreenshotMark frames are omitted safely without altering bytes.
    let invalidMarks = [
      ScreenshotMark(ref: "e1", frame: CGRect(x: CGFloat.nan, y: 30, width: 40, height: 20)),
      ScreenshotMark(ref: "e2", frame: CGRect(x: 20, y: CGFloat.infinity, width: 40, height: 20)),
      ScreenshotMark(ref: "e3", frame: CGRect(x: 20, y: 30, width: 0, height: 20)),
      ScreenshotMark(ref: "e4", frame: CGRect(x: 20, y: 30, width: 40, height: 0)),
      ScreenshotMark(ref: "e5", frame: .null),
      ScreenshotMark(ref: "e6", frame: .infinite),
    ]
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

  static func main() async throws {
    try await testDimensionLimits()
    try await testSampling()
    try await testMarksAndOCR()
    try testOCRScope()
    try await testOCRMatching()
    try await testFailureModes()
    print(
      "Passed crop sampling, PNG/JPEG encoding, mark placement, and Vision OCR on generated images."
    )
  }
}
