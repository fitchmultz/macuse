import CoreGraphics
import CoreText
import CryptoKit
import Foundation
import ImageIO

// Offline: compile with native/{Protocol,ScreenshotRaster}.swift. No capture or AX code is linked.
@main struct ScreenshotRasterTests {
  static func canvas(_ width: Int, _ height: Int) -> CGContext {
    CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  }

  static func decode(_ result: Object, staged: Data? = nil) -> CGImage {
    let data = staged ?? Data(base64Encoded: result["base64"] as! String)!
    precondition(result["bytes"] as! Int == data.count)
    precondition(
      result["sha256"] as! String
        == SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined())
    let source = CGImageSourceCreateWithData(data as CFData, nil)!
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
    precondition(image.width == result["width"] as! Int && image.height == result["height"] as! Int)
    return image
  }

  static func pixel(_ image: CGImage, x: Int, y: Int) -> [UInt8] {
    let pixel = image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1))!
    let context = canvas(1, 1)
    context.draw(pixel, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    return Array(
      UnsafeBufferPointer(start: context.data!.assumingMemoryBound(to: UInt8.self), count: 4))
  }

  static func testSampling() async throws {
    // Unequal x/y sampling exposes accidental use of one pixel scale for both axes.
    let context = canvas(400, 300)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
    context.setFillColor(CGColor.black)
    context.fill(CGRect(x: 360, y: 290, width: 40, height: 10))
    let raster = ScreenshotRaster(
      image: context.makeImage()!, logicalRect: CGRect(x: 0, y: 0, width: 200, height: 100))
    let crop = CGRect(x: 180.25, y: -3.25, width: 50, height: 25.5)
    let png: Object = ["format": "png"]
    let result = try await raster.result(png, crop: crop, maxDimension: 1920, marks: nil)
    let rect = result["cropRect"] as! [String: CGFloat]
    precondition(rect["x"] == 180 && rect["y"] == 0 && rect["width"] == 20)
    precondition(abs(rect["height"]! - 67.0 / 3) < 1e-10)
    let image = decode(result)
    precondition(image.width == 40 && image.height == 67)
    precondition(pixel(image, x: 0, y: 0) == [0, 0, 0, 255])
    precondition(pixel(image, x: 0, y: 10) == [255, 255, 255, 255])
    let small = try await raster.result([:], crop: crop, maxDimension: 20, marks: nil)
    let thumbnail = decode(small)
    precondition(
      thumbnail.width == 12 && thumbnail.height == 20
        && small["mimeType"] as! String == "image/jpeg")
    precondition(small["cropRect"] as! [String: CGFloat] == rect)
    // The source rectangle passed to SCK must describe exactly the pixels software would sample.
    let source = try ScreenshotCrop(
      crop, in: raster.logicalRect, pixelSize: CGSize(width: 400, height: 300))
    precondition(source.pixels == CGRect(x: 360, y: 0, width: 40, height: 67))
    precondition(source.logicalRect.json as! [String: CGFloat] == rect)
    precondition(screenshotSize(source.pixels.size, maxDimension: 20) == CGSize(width: 12, height: 20))
    let captured = ScreenshotRaster(
      image: raster.image.cropping(to: source.pixels)!, logicalRect: source.logicalRect,
      requestedCrop: source.logicalRect)
    let fast = try await captured.result(
      png, crop: captured.requestedCrop, maxDimension: 1920, marks: nil)
    precondition(fast["cropRect"] as! [String: CGFloat] == rect)
    precondition(fast["sha256"] as! String == result["sha256"] as! String)
    for x in [200, 201] {
      do {
        _ = try await raster.result(
          png, crop: CGRect(x: x, y: 10, width: 5, height: 5), maxDimension: 100, marks: nil)
        preconditionFailure("An empty intersection returned a screenshot.")
      } catch let error as RPCError {
        precondition(error.code == .captureUnavailable)
      }
    }
  }

  static func testStaging() async throws {
    let files = FileManager.default
    let dir = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try files.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: dir) }

    // Generate opaque, poorly compressible pixels so both encoders exceed the threshold.
    let context = canvas(256, 256)
    let buffer = context.data!.assumingMemoryBound(to: UInt32.self)
    var seed: UInt32 = 1
    for i in 0..<(256 * 256) {
      seed = 1_664_525 &* seed &+ 1_013_904_223
      buffer[i] = seed | 0xff00_0000
    }
    let raster = ScreenshotRaster(
      image: context.makeImage()!, logicalRect: CGRect(x: 0, y: 0, width: 128, height: 128))
    let tiny = try await raster.result(
      ["format": "png"], crop: CGRect(x: 0, y: 0, width: 8, height: 8),
      maxDimension: 1920, marks: nil, stagingDir: dir.path)
    precondition((tiny["bytes"] as! Int) < 32 * 1024 && tiny["imageTransferFile"] == nil)
    precondition(decode(tiny).width == 16)
    let contents = try files.contentsOfDirectory(atPath: dir.path)
    precondition(contents.isEmpty)

    let missing = dir.appendingPathComponent("removed")
    for format in ["jpeg", "png"] {
      let options: Object = ["format": format]
      let staged = try await raster.result(
        options, crop: nil, maxDimension: 1920, marks: nil, stagingDir: dir.path)
      precondition(staged["bytes"] as! Int >= 32 * 1024 && staged["base64"] == nil)
      precondition(
        staged["format"] as? String == format && staged["mimeType"] as? String == "image/" + format)
      precondition(
        staged["logicalWidth"] as? CGFloat == 128 && staged["logicalHeight"] as? CGFloat == 128)
      let filename = staged["imageTransferFile"] as! String
      let uuid = String(filename.prefix(36))
      precondition(UUID(uuidString: uuid) != nil && filename == uuid + "." + format)
      let file = dir.appendingPathComponent(filename)
      let attributes = try files.attributesOfItem(atPath: file.path)
      precondition(attributes[.posixPermissions] as! Int == 0o600)
      let bytes = try Data(contentsOf: file)
      precondition(decode(staged, staged: bytes).width == 256)
      for directory in [nil, missing.path] {
        let inline = try await raster.result(
          options, crop: nil, maxDimension: 1920, marks: nil, stagingDir: directory)
        precondition(inline["imageTransferFile"] == nil)
        precondition(inline["base64"] as! String == bytes.base64EncodedString())
        precondition(inline["sha256"] as! String == staged["sha256"] as! String)
      }
    }
    precondition(!files.fileExists(atPath: missing.path))
  }

  static func testMarksAndOCR() async throws {
    let context = canvas(760, 480)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 760, height: 480))
    let text = NSAttributedString(
      string: "Window Sample",
      attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName(
          "Helvetica" as CFString, 36, nil),
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor.black,
      ])
    context.textPosition = CGPoint(x: 230, y: 210)
    CTLineDraw(CTLineCreateWithAttributedString(text), context)
    let raster = ScreenshotRaster(
      image: context.makeImage()!, logicalRect: CGRect(x: 0, y: 0, width: 380, height: 240))
    let crop = CGRect(x: 100, y: 100, width: 210, height: 100)
    let options: Object = ["screenshotFormat": "png", "ocr": true]
    let clean = try await raster.result(options, crop: crop, maxDimension: 315, marks: nil)
    let anchor = CGRect(x: 110, y: 120, width: 36, height: 20)
    let marks = [
      ScreenshotMark(ref: "e1234", frame: anchor),
      ScreenshotMark(ref: "e2", frame: anchor),
      ScreenshotMark(ref: "e3", frame: CGRect(x: 0, y: 0, width: 5, height: 5)),
      ScreenshotMark(ref: "e4", frame: CGRect(x: 308, y: 110, width: 5, height: 5)),
    ]
    let marked = try await raster.result(options, crop: crop, maxDimension: 315, marks: marks)
    precondition(marked["marksDrawn"] as! Int == 1 && marked["marksOmitted"] as! Int == 3)
    precondition(clean["marksDrawn"] == nil && clean["marksOmitted"] == nil)
    let cleanImage = decode(clean)
    let markedImage = decode(marked)
    precondition(cleanImage.width == 315 && cleanImage.height == 150)
    precondition(pixel(cleanImage, x: 16, y: 28) == [255, 255, 255, 255])
    precondition(pixel(markedImage, x: 16, y: 28) == [0, 0, 0, 255])
    let fused = try await raster.result(
      ["format": "png"], crop: crop, maxDimension: 315, marks: marks)
    precondition(fused["sha256"] as! String == marked["sha256"] as! String)
    precondition(fused["marksDrawn"] as! Int == 1 && fused["marksOmitted"] as! Int == 3)
    precondition(fused["ocr"] == nil && marked["mimeType"] as? String == "image/png")
    let firstOnly = try await raster.result(
      ["format": "png"], crop: crop, maxDimension: 315, marks: [marks[0]])
    precondition(firstOnly["sha256"] as! String == fused["sha256"] as! String)
    for result in [clean, marked] {
      let ocr = result["ocr"] as! [Object]
      precondition(ocr.count == 1 && ocr[0]["text"] as? String == "Window Sample")
      let frame = ocr[0]["frame"] as! [String: CGFloat]
      let center = ocr[0]["center"] as! [String: CGFloat]
      precondition((110...120).contains(frame["x"]!) && (116...126).contains(frame["y"]!))
      precondition(
        center["x"] == frame["x"]! + frame["width"]! / 2
          && center["y"] == frame["y"]! + frame["height"]! / 2)
    }
    let control = CGRect(x: 110, y: 116, width: 145, height: 28)
    let label = [ScreenshotMark(ref: "e1234", frame: control)]
    let png: Object = ["format": "png"]
    let tight = try await raster.result(png, crop: control, maxDimension: 315, marks: label)
    let unmarked = try await raster.result(png, crop: control, maxDimension: 315, marks: nil)
    precondition(
      tight["marksDrawn"] as! Int == 0 && tight["marksOmitted"] as! Int == 1,
      "A control filling the crop must not be covered by its badge.")
    precondition(tight["base64"] as! String == unmarked["base64"] as! String)
    let roomBelow = CGRect(x: 110, y: 116, width: 145, height: 50)
    let below = try await raster.result(png, crop: roomBelow, maxDimension: 315, marks: label)
    precondition(below["marksDrawn"] as! Int == 1 && below["marksOmitted"] as! Int == 0)
    precondition(pixel(decode(below), x: 1, y: 57) == [0, 0, 0, 255])
    let plain = try await raster.result(["format": "png"], crop: nil, maxDimension: 1920, marks: nil)
    let empty = try await raster.result(["format": "png"], crop: nil, maxDimension: 1920, marks: [])
    precondition(
      empty["cropRect"] == nil && plain["sha256"] as! String == empty["sha256"] as! String)
    precondition(empty["marksDrawn"] as! Int == 0 && empty["marksOmitted"] as! Int == 0)
  }

  static func main() async throws {
    try await testSampling()
    try await testStaging()
    try await testMarksAndOCR()
    print(
      "Passed crop sampling, PNG/JPEG encoding, mark placement, and Vision OCR on generated images."
    )
  }
}
