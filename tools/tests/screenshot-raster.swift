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

  static func decode(_ result: Object) -> CGImage {
    let data = Data(base64Encoded: result["base64"] as! String)!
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

  static func testOCRMatching() async throws {
    let context = canvas(840, 450)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 840, height: 450))
    draw("Launch Review Archive", in: context, x: 40, y: 370)
    draw("Window Sample", in: context, x: 40, y: 270)
    draw("Window Sample", in: context, x: 40, y: 170)
    draw("Save Save", in: context, x: 40, y: 70)
    let raster = ScreenshotRaster(
      image: context.makeImage()!, logicalRect: CGRect(x: 100, y: 200, width: 420, height: 225))

    let line = try await raster.ocrMatch(text: "Launch Review Archive")!
    let json = line.json
    precondition(json["text"] as? String == "Launch Review Archive" && json["confidence"] is Float)
    precondition(json["frame"] as! [String: CGFloat] == line.frame.json as! [String: CGFloat])
    precondition(json["center"] as! [String: CGFloat] == ["x": line.frame.midX, "y": line.frame.midY])
    precondition((115...125).contains(line.frame.minX) && (228...238).contains(line.frame.midY))
    // Subword matches must hit the first and last words, never "Review" in the middle.
    let launch = try await raster.ocrMatch(text: "Laun", mode: .prefix)!
    let archive = try await raster.ocrMatch(text: "chive", mode: .contains)!
    precondition(launch.text == "Launch Review Archive" && archive.text == "Launch Review Archive")
    precondition((120...180).contains(launch.frame.midX) && (245...310).contains(archive.frame.midX))
    precondition((228...238).contains(launch.frame.midY) && (228...238).contains(archive.frame.midY))
    for (text, mode) in [
      ("Launch", TextMatchMode.exact), ("Archive", .prefix), ("launch", .contains),
      ("Missing", .exact),
    ] {
      let match = try await raster.ocrMatch(text: text, mode: mode)
      precondition(match == nil)
    }
    let repeated = try await raster.ocrMatch(text: "Save Save")
    precondition(repeated != nil, "The repeated words must be recognized as a single line.")
    for (text, mode) in [("Window Sample", TextMatchMode.exact), ("Save", .contains)] {
      do {
        _ = try await raster.ocrMatch(text: text, mode: mode)
        preconditionFailure("A duplicate label was not rejected.")
      } catch let error as RPCError {
        precondition(error.code == .ambiguousTarget)
      }
    }
  }

  static func testMarksAndOCR() async throws {
    let context = canvas(760, 480)
    context.setFillColor(CGColor.white)
    context.fill(CGRect(x: 0, y: 0, width: 760, height: 480))
    draw("Window Sample", in: context, x: 230, y: 210)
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
    try await testMarksAndOCR()
    try await testOCRMatching()
    print(
      "Passed crop sampling, PNG/JPEG encoding, mark placement, and Vision OCR on generated images."
    )
  }
}
