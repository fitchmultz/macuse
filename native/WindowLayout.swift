import AppKit

func requireWindowLayout(_ window: NativeWindow, _ verb: String) throws {
  if window.minimized {
    throw RPCError(
      .actionFailed,
      "Cannot \(verb) a minimized window; restore it with window_minimize (minimized: false) or window_focus first."
    )
  }
  if (window.fullScreen ?? (ax(window.el, "AXFullScreen") as? Bool)) == true {
    throw RPCError(
      .actionFailed,
      "Cannot \(verb) a full-screen window; exit full screen with window_fullscreen (fullscreen: false) first."
    )
  }
}

func windowPositionValue(_ origin: CGPoint) throws -> AXValue {
  var point = origin
  guard point.x.isFinite, point.y.isFinite, let value = AXValueCreate(.cgPoint, &point) else {
    throw RPCError(.invalidArgument, "Invalid position.")
  }
  return value
}

func windowSizeValue(_ dimensions: CGSize) throws -> AXValue {
  var size = dimensions
  guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0,
    let value = AXValueCreate(.cgSize, &size)
  else {
    throw RPCError(.invalidArgument, "Invalid size.")
  }
  return value
}

struct WindowTile {
  private enum Position: String {
    case left, right, top, bottom, fill, center
    case topLeft = "top_left"
    case topRight = "top_right"
    case bottomLeft = "bottom_left"
    case bottomRight = "bottom_right"
  }

  private let position: Position
  private let displayId: CGDirectDisplayID?

  init(_ action: Object) throws {
    guard let position = try Position(rawValue: action.string("position")) else {
      throw RPCError(.invalidArgument, "Unknown window_tile position.")
    }
    self.position = position
    displayId = try action["displayId"].map { _ in try action.integer("displayId") }
  }

  func frame(in visible: CGRect, currentSize: CGSize) -> CGRect {
    // Share a single cut so adjacent tiles cover odd-sized work areas without overlapping.
    let (left, right) = visible.divided(atDistance: floor(visible.width / 2), from: .minXEdge)
    let column: CGRect
    switch position {
    case .left, .topLeft, .bottomLeft: column = left
    case .right, .topRight, .bottomRight: column = right
    default: column = visible
    }
    let (top, bottom) = column.divided(atDistance: floor(column.height / 2), from: .minYEdge)
    switch position {
    case .top, .topLeft, .topRight: return top
    case .bottom, .bottomLeft, .bottomRight: return bottom
    case .center:
      let size = CGSize(
        width: min(currentSize.width, visible.width),
        height: min(currentSize.height, visible.height))
      // A fractional work area may not have room for a whole-point origin.
      func centered(_ start: CGFloat, space: CGFloat) -> CGFloat {
        min(max((start + space / 2).rounded(), start), start + space)
      }
      let origin = CGPoint(
        x: centered(visible.minX, space: visible.width - size.width),
        y: centered(visible.minY, space: visible.height - size.height))
      return CGRect(origin: origin, size: size)
    case .left, .right, .fill: return column
    }
  }

  func apply(
    on areas: [DisplayArea], readFrame: () -> CGRect?, canSet: (String) -> Bool,
    write: (String, AXValue) throws -> Void
  ) throws -> Object {
    guard let before = readFrame(), before.isMeasurable else {
      throw RPCError(.actionFailed, "Cannot read the window frame for tiling.")
    }
    let displays = areas.map(\.display)
    guard let id = displayId ?? displayPlacement(for: before, displays: displays).displayId else {
      throw RPCError(.targetNotFound, "Window is off display. Specify a displayId on window_tile.")
    }
    guard let area = areas.first(where: { $0.display.id == id }), area.visibleFrame.isMeasurable
    else {
      throw RPCError(
        .targetNotFound, "Display \(id) has no visible work area. List displays again.")
    }
    let target = frame(in: area.visibleFrame, currentSize: before.size)
    var changes = [(String, AXValue)]()
    if before.origin != target.origin {
      changes.append((kAXPositionAttribute, try windowPositionValue(target.origin)))
    }
    if before.size != target.size {
      changes.append((kAXSizeAttribute, try windowSizeValue(target.size)))
    }
    // Shrink before moving into a smaller space; move before growing on a larger display.
    if target.width <= before.width && target.height <= before.height { changes.reverse() }
    // setAX checks each attribute at dispatch. Reject a known unsupported second write up front.
    for (key, _) in changes.dropFirst() where !canSet(key) {
      throw RPCError(.unsupportedAction, "\(key) is not settable.")
    }
    var failure: RPCError?
    do {
      for (key, value) in changes { try write(key, value) }
    } catch {
      failure = errorFor(error)
    }
    // A second write can fail after the first changed the window. Never replay either write.
    let actual = readFrame().flatMap { $0.isMeasurable ? $0 : nil }
    let actualId = displayPlacement(for: actual, displays: displays).displayId
    if failure == nil, let actual, actual == target, actualId == id {
      return ["frame": actual.json, "displayId": id, "verified": true]
    }
    let reason =
      failure?.message
      ?? (actual == nil
        ? "Could not read back the window frame."
        : "The window did not match the requested frame. The app may have constrained it.")
    throw RPCError(
      failure?.code ?? .verificationFailed, "Window tiling: \(reason)",
      [
        "frame": nullable(actual?.json), "displayId": nullable(actualId), "verified": false,
        "requestedFrame": target.json,
      ], axError: failure?.axError)
  }
}
