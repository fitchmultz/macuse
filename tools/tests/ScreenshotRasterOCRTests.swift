import CoreGraphics
import CoreText
import Foundation

extension ScreenshotRasterTests {
  static func testOCR() async throws {
    try testOCRScope()
    try await testOCRMatching()
    let page = OCRPage(lines: [
      OCRMatch(
        text: "Hello World", confidence: 1, frame: CGRect(x: 10, y: 10, width: 100, height: 20))
    ])
    try check(
      try page.uniqueMatch(OCRQuery(text: "Hello World")) != nil,
      "An exact match should work without source geometry")
    let partials = [
      OCRQuery(text: "World", mode: .contains),
      OCRQuery(text: "Hello", mode: .prefix),
    ]
    for query in partials {
      try expectRPCError(.captureUnavailable, "sub-line match without source geometry") {
        _ = try page.matches(query)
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
      try expectRPCError(.ambiguousTarget, "one axis does not uniquely identify a card") {
        _ = try page.uniqueMatch(query)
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
      try expectRPCError(.ambiguousTarget, "ambiguous anchor") { _ = try page.matches(query) }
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
      try expectRPCError(.ambiguousTarget, "duplicate OCR label") {
        _ = try page.uniqueMatch(query)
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
    let expectedOCR = try requireField(clean, "ocr", as: [Object].self)
    try check(
      expectedOCR.count == 1 && expectedOCR.first?["text"] as? String == "Window Sample",
      "OCR failed to exclude text outside the crop")
    let hit = try requireValue(expectedOCR.first)
    try check(hit["confidence"] is Float, "OCR result did not report confidence")
    let frame = try requireField(hit, "frame", as: [String: CGFloat].self)
    let center = try requireField(hit, "center", as: [String: CGFloat].self)
    let x = try requireValue(frame["x"])
    let y = try requireValue(frame["y"])
    let width = try requireValue(frame["width"])
    let height = try requireValue(frame["height"])
    try check((110...120).contains(x) && (116...126).contains(y), "OCR crop coordinates were wrong")
    try check(
      center["x"] == x + width / 2 && center["y"] == y + height / 2,
      "OCR center did not match its frame")
    for result in [marked, textOnly] {
      let actual = try requireField(result, "ocr", as: [Object].self)
      try check(
        actual.count == 1 && actual.first?["text"] as? String == "Window Sample",
        "OCR text changed with output mode")
      let bounds = try requireField(
        try requireValue(actual.first), "frame", as: [String: CGFloat].self)
      let actualX = try requireValue(bounds["x"])
      let actualY = try requireValue(bounds["y"])
      try check(abs(actualX - x) < 1 && abs(actualY - y) < 1, "OCR moved with output mode")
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

}
