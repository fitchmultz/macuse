import AppKit
import Foundation

// A real disposable AppKit app, not an Accessibility or screenshot mock.

struct LaunchConfig {
  var stateFile: String?
  var bundleId: String
  var titlePrefix: String
  var twoWindows: Bool
  var paintedBoard: Bool
  var statusItemTitle: String?

  static func parse(arguments: [String]) -> LaunchConfig {
    var stateFile: String?
    var bundleId = Bundle.main.bundleIdentifier ?? "com.macuse.actuator-fixture"
    var titlePrefix = "MAC-203 Fixture"
    var twoWindows = true
    var paintedBoard = false
    var statusItemTitle: String?

    func requireValue(for flag: String) -> String {
      guard index + 1 < arguments.count else {
        fputs("Missing value for \(flag)\n", stderr)
        exit(2)
      }
      let next = arguments[index + 1]
      guard !next.hasPrefix("--") else {
        fputs("Missing value for \(flag) before \(next)\n", stderr)
        exit(2)
      }
      index += 1
      return next
    }

    var index = 1
    while index < arguments.count {
      let arg = arguments[index]
      switch arg {
      case "--state-file":
        stateFile = requireValue(for: arg)
      case "--bundle-id":
        bundleId = requireValue(for: arg)
      case "--title-prefix":
        titlePrefix = requireValue(for: arg)
      case "--two-windows":
        twoWindows = true
      case "--painted-board":
        paintedBoard = true
      case "--status-item":
        statusItemTitle = requireValue(for: arg)
      case "--single-window":
        twoWindows = false
      default:
        fputs("Unknown argument: \(arg)\n", stderr)
        exit(2)
      }
      index += 1
    }
    return LaunchConfig(
      stateFile: stateFile,
      bundleId: bundleId,
      titlePrefix: titlePrefix,
      twoWindows: twoWindows,
      paintedBoard: paintedBoard,
      statusItemTitle: statusItemTitle
    )
  }
}

struct WindowAState: Encodable {
  let title: String
  let isKey: Bool
  let isSelectedTab: Bool
  let userInputValue: String
  let becameKeyCount: Int
  let cardMoved: Bool?
}

struct WindowBState: Encodable {
  let title: String
  let isKey: Bool
  let pressCount: Int
  let agentInputValue: String
  let checkboxState: Bool
  let mouseClickCount: Int
  let rightClickCount: Int
  let scrollCount: Int
  let scrollOffset: Double
  let sheetOpen: Bool
  let sheetConfirmCount: Int
  let sheetInputValue: String
  let popoverOpen: Bool
  let popoverActionCount: Int
  let popupMenuCount: Int
  let lastPopupCommand: String
  let richTextValue: String
  let richTextSelectedLocation: Int
  let richTextSelectedLength: Int
  let outlineSelectedTitles: [String]
  let outlineExpandedTitles: [String]
  let outlinePinnedTitles: [String]
  let outlineVisibleTitles: [String]
}

final class OutlineNode: NSObject {
  let title: String
  let children: [OutlineNode]

  init(title: String, children: [OutlineNode] = []) {
    self.title = title
    self.children = children
    super.init()
  }
}

struct FixtureState: Encodable {
  let pid: Int32
  let bundleId: String
  let menuInvocations: Int
  let lastMenuCommand: String
  let lastMenuWindowTitle: String
  let windowA: WindowAState
  let windowB: WindowBState
}

final class ContextChangingField: NSTextField {
  var onWrite: (() -> Void)?
  override func setAccessibilityValue(_ accessibilityValue: Any?) {
    if let value = accessibilityValue as? String {
      stringValue = value
    }
    onWrite?()
  }
}

final class TrackedTextField: NSTextField {
  var onValueChange: ((String) -> Void)?

  override func setAccessibilityValue(_ accessibilityValue: Any?) {
    if let value = accessibilityValue as? String {
      stringValue = value
      onValueChange?(value)
    }
  }

  override func setAccessibilitySelectedText(_ accessibilitySelectedText: String?) {
    if currentEditor() != nil {
      super.setAccessibilitySelectedText(accessibilitySelectedText)
    } else if let replacement = accessibilitySelectedText {
      let current = stringValue as NSString
      let range = accessibilitySelectedTextRange()
      if range.location != NSNotFound,
        range.location >= 0,
        range.length >= 0,
        range.location <= current.length,
        range.length <= current.length - range.location
      {
        stringValue = current.replacingCharacters(in: range, with: replacement)
      } else {
        stringValue = replacement
      }
    }
    onValueChange?(stringValue)
  }
}

final class ClickTargetView: NSView {
  var onLeftClick: (() -> Void)?
  var onRightClick: (() -> Void)?

  override var acceptsFirstResponder: Bool { true }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func mouseDown(with event: NSEvent) {
    onLeftClick?()
  }

  override func rightMouseDown(with event: NSEvent) {
    onRightClick?()
  }

  override func isAccessibilityElement() -> Bool { true }

  override func accessibilityRole() -> NSAccessibility.Role? { .button }

  override func accessibilityLabel() -> String? { "Click Target" }

  override func accessibilityTitle() -> String? { "Click Target" }

  override func accessibilityPerformPress() -> Bool {
    onLeftClick?()
    return true
  }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6)
    NSColor(calibratedWhite: 0.92, alpha: 1.0).setFill()
    path.fill()
    NSColor(calibratedWhite: 0.25, alpha: 1.0).setStroke()
    path.lineWidth = 1.5
    path.stroke()

    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 14, weight: .semibold),
      .foregroundColor: NSColor.black,
    ]
    let label = NSAttributedString(string: "Click Target", attributes: attrs)
    let size = label.size()
    let point = NSPoint(
      x: (bounds.width - size.width) / 2,
      y: (bounds.height - size.height) / 2
    )
    label.draw(at: point)
  }
}

// No AX labels: the controls and their row/column headings exist only in the drawing.
final class PaintedBoard: NSView {
  var onDrop: (() -> Void)?
  private(set) var cardMoved = false
  private enum Gesture { case idle, pickedUp, dragged }
  private var gesture = Gesture.idle

  override var intrinsicContentSize: NSSize { NSSize(width: 492, height: 288) }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  private func cell(_ column: Int, _ row: Int) -> NSRect {
    NSRect(x: column * 164, y: row * 96, width: 164, height: 96).insetBy(dx: 24, dy: 20)
  }

  override func mouseDown(with event: NSEvent) {
    gesture = cell(1, 0).contains(convert(event.locationInWindow, from: nil)) ? .pickedUp : .idle
  }

  override func mouseDragged(with event: NSEvent) {
    if gesture == .pickedUp { gesture = .dragged }
  }

  override func mouseUp(with event: NSEvent) {
    defer { gesture = .idle }
    guard gesture == .dragged, cell(2, 0).contains(convert(event.locationInWindow, from: nil))
    else {
      return
    }
    cardMoved = true
    display()
    onDrop?()
  }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.white.setFill()
    bounds.fill()
    let rows = [
      cardMoved ? ["Staging", "Drop", "Card"] : ["Staging", "Card", "Drop"],
      ["Testing", "Card", "Drop"],
      ["", "Queue", "Ready"],
    ]
    for (row, labels) in rows.enumerated() {
      for (column, text) in labels.enumerated() {
        let label = NSAttributedString(
          string: text,
          attributes: [
            .font: NSFont.systemFont(ofSize: 26, weight: .semibold),
            .foregroundColor: NSColor.black,
          ])
        let frame = cell(column, row)
        let size = label.size()
        label.draw(at: NSPoint(x: frame.midX - size.width / 2, y: frame.midY - size.height / 2))
      }
    }
  }
}

final class TrackedScrollView: NSScrollView {
  var onScrollWheelWillBegin: (() -> Void)?
  var onScrollWheelEvent: (() -> Void)?

  override func scrollWheel(with event: NSEvent) {
    onScrollWheelWillBegin?()
    super.scrollWheel(with: event)
    onScrollWheelEvent?()
  }
}

extension FixtureDelegate {
  func buildWindowA() -> NSWindow {
    let window = NSWindow(
      contentRect: NSRect(x: 160, y: 160, width: 540, height: 520),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "\(config.titlePrefix) User Active"
    window.isReleasedWhenClosed = false
    window.appearance = NSAppearance(named: .aqua)
    window.backgroundColor = .white
    window.delegate = self

    let stack = NSStackView()
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false

    let status = NSTextField(labelWithString: "User Active Window")
    status.font = NSFont.systemFont(ofSize: 20, weight: .semibold)
    status.textColor = .black
    status.identifier = NSUserInterfaceItemIdentifier("user-status")
    status.setAccessibilityIdentifier("user-status")
    stack.addArrangedSubview(status)

    let field = TrackedTextField(string: "")
    field.placeholderString = "User input"
    field.identifier = NSUserInterfaceItemIdentifier("user-input")
    field.setAccessibilityIdentifier("user-input")
    field.delegate = self
    field.widthAnchor.constraint(equalToConstant: 460).isActive = true
    field.onValueChange = { [weak self] value in
      self?.userInputValue = value
      self?.writeState()
    }
    userInput = field
    stack.addArrangedSubview(field)

    if config.paintedBoard {
      let board = PaintedBoard()
      board.translatesAutoresizingMaskIntoConstraints = false
      board.onDrop = { [weak self] in self?.writeState() }
      self.board = board
      stack.addArrangedSubview(board)
    }

    if let contentView = window.contentView {
      contentView.addSubview(stack)
      NSLayoutConstraint.activate([
        stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 24),
        stack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 24),
      ])
    }
    return window
  }

  func buildWindowB() -> NSWindow {
    let window = NSWindow(
      contentRect: NSRect(x: 170, y: 120, width: 500, height: 720),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = "\(config.titlePrefix) Agent Target"
    window.isReleasedWhenClosed = false
    window.appearance = NSAppearance(named: .aqua)
    window.backgroundColor = .white
    window.delegate = self

    let stack = NSStackView()
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 12
    stack.translatesAutoresizingMaskIntoConstraints = false

    let status = NSTextField(labelWithString: "Count: 0")
    status.font = NSFont.monospacedDigitSystemFont(ofSize: 32, weight: .bold)
    status.textColor = .black
    status.backgroundColor = .white
    status.drawsBackground = true
    status.identifier = NSUserInterfaceItemIdentifier("agent-status")
    status.setAccessibilityIdentifier("agent-status")
    agentStatusLabel = status
    stack.addArrangedSubview(status)

    let button = NSButton(
      title: "Increment",
      target: self,
      action: #selector(incrementPressed(_:))
    )
    button.identifier = NSUserInterfaceItemIdentifier("agent-button")
    button.setAccessibilityIdentifier("agent-button")
    stack.addArrangedSubview(button)

    let field = TrackedTextField(string: "")
    field.placeholderString = "Agent input"
    field.identifier = NSUserInterfaceItemIdentifier("agent-input")
    field.setAccessibilityIdentifier("agent-input")
    field.delegate = self
    field.widthAnchor.constraint(equalToConstant: 440).isActive = true
    field.onValueChange = { [weak self] value in
      self?.agentInputValue = value
      self?.writeState()
    }
    agentInput = field
    stack.addArrangedSubview(field)

    let checkbox = NSButton(
      checkboxWithTitle: "Enable Feature",
      target: self,
      action: #selector(checkboxToggled(_:))
    )
    checkbox.state = .off
    checkbox.identifier = NSUserInterfaceItemIdentifier("agent-checkbox")
    checkbox.setAccessibilityIdentifier("agent-checkbox")
    agentCheckbox = checkbox
    stack.addArrangedSubview(checkbox)

    let scrollView = buildNotesScrollView()
    agentScrollView = scrollView
    stack.addArrangedSubview(scrollView)

    stack.addArrangedSubview(buildRichTextScrollView())
    stack.addArrangedSubview(buildOutlineScrollView())

    let clickTarget = ClickTargetView(frame: NSRect(x: 0, y: 0, width: 220, height: 44))
    clickTarget.translatesAutoresizingMaskIntoConstraints = false
    clickTarget.widthAnchor.constraint(equalToConstant: 220).isActive = true
    clickTarget.heightAnchor.constraint(equalToConstant: 44).isActive = true
    clickTarget.identifier = NSUserInterfaceItemIdentifier("agent-click-target")
    clickTarget.setAccessibilityIdentifier("agent-click-target")
    clickTarget.onLeftClick = { [weak self] in
      self?.mouseClickCount += 1
      self?.writeState()
    }
    clickTarget.onRightClick = { [weak self] in
      self?.rightClickCount += 1
      self?.writeState()
    }
    stack.addArrangedSubview(clickTarget)

    let surfaceRow = NSStackView()
    surfaceRow.orientation = .horizontal
    surfaceRow.spacing = 10
    let openSheet = NSButton(
      title: "Open Sheet",
      target: self,
      action: #selector(openSheetPressed(_:))
    )
    openSheet.identifier = NSUserInterfaceItemIdentifier("agent-sheet-button")
    openSheet.setAccessibilityIdentifier("agent-sheet-button")
    surfaceRow.addArrangedSubview(openSheet)

    let openPopover = NSButton(
      title: "Open Popover",
      target: self,
      action: #selector(openPopoverPressed(_:))
    )
    openPopover.identifier = NSUserInterfaceItemIdentifier("agent-popover-button")
    openPopover.setAccessibilityIdentifier("agent-popover-button")
    popoverButton = openPopover
    surfaceRow.addArrangedSubview(openPopover)

    let openMenu = NSButton(
      title: "Open Menu",
      target: self,
      action: #selector(openMenuPressed(_:))
    )
    openMenu.identifier = NSUserInterfaceItemIdentifier("agent-menu-button")
    openMenu.setAccessibilityIdentifier("agent-menu-button")
    menuButton = openMenu
    surfaceRow.addArrangedSubview(openMenu)
    stack.addArrangedSubview(surfaceRow)

    if let contentView = window.contentView {
      contentView.addSubview(stack)
      NSLayoutConstraint.activate([
        stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 24),
        stack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 20),
      ])
    }
    return window
  }

  private func buildNotesScrollView() -> TrackedScrollView {
    let scrollView = TrackedScrollView(frame: NSRect(x: 0, y: 0, width: 440, height: 120))
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.widthAnchor.constraint(equalToConstant: 440).isActive = true
    scrollView.heightAnchor.constraint(equalToConstant: 120).isActive = true
    scrollView.hasVerticalScroller = true
    scrollView.borderType = .bezelBorder
    scrollView.identifier = NSUserInterfaceItemIdentifier("agent-notes-scroll")
    scrollView.setAccessibilityIdentifier("agent-notes-scroll")

    let textView = NSTextView(frame: NSRect(x: 0, y: 0, width: 420, height: 120))
    textView.isEditable = true
    textView.isSelectable = true
    textView.isVerticallyResizable = true
    textView.isHorizontallyResizable = false
    textView.autoresizingMask = [.width]
    textView.font = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
    textView.textColor = .black
    textView.backgroundColor = .white
    textView.identifier = NSUserInterfaceItemIdentifier("agent-notes")
    textView.setAccessibilityIdentifier("agent-notes")

    let lines = (1...40).map { String(format: "Line %02d: Agent target scrollable notes", $0) }
    textView.string = lines.joined(separator: "\n")
    scrollView.documentView = textView

    scrollView.contentView.postsBoundsChangedNotifications = true
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(notesBoundsDidChange(_:)),
      name: NSView.boundsDidChangeNotification,
      object: scrollView.contentView
    )
    scrollView.onScrollWheelWillBegin = { [weak self] in
      guard let self else { return }
      self.handlingScrollWheel = true
      self.sawBoundsChangeDuringScrollWheel = false
    }
    scrollView.onScrollWheelEvent = { [weak self] in
      guard let self else { return }
      defer {
        self.handlingScrollWheel = false
        self.sawBoundsChangeDuringScrollWheel = false
      }
      let newOffset = Double(scrollView.contentView.bounds.origin.y)
      if !self.sawBoundsChangeDuringScrollWheel {
        self.scrollCount += 1
        self.scrollOffset = newOffset
        self.writeState()
      }
    }
    return scrollView
  }

  private func buildRichTextScrollView() -> NSScrollView {
    let scrollView = NSScrollView(frame: NSRect(x: 0, y: 0, width: 440, height: 68))
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.widthAnchor.constraint(equalToConstant: 440).isActive = true
    scrollView.heightAnchor.constraint(equalToConstant: 68).isActive = true
    scrollView.hasVerticalScroller = true
    scrollView.borderType = .bezelBorder
    scrollView.identifier = NSUserInterfaceItemIdentifier("agent-rich-text-scroll")
    scrollView.setAccessibilityIdentifier("agent-rich-text-scroll")

    let textView = NSTextView(frame: NSRect(x: 0, y: 0, width: 420, height: 68))
    textView.isEditable = true
    textView.isSelectable = true
    textView.isRichText = true
    textView.isVerticallyResizable = true
    textView.isHorizontallyResizable = false
    textView.autoresizingMask = [.width]
    textView.font = NSFont.systemFont(ofSize: 13)
    textView.textColor = .black
    textView.backgroundColor = .white
    textView.identifier = NSUserInterfaceItemIdentifier("agent-rich-text")
    textView.setAccessibilityIdentifier("agent-rich-text")
    textView.string = richTextValue
    textView.setSelectedRange(NSRange(location: 0, length: 0))
    textView.delegate = self
    agentRichText = textView
    scrollView.documentView = textView
    return scrollView
  }

  private func buildOutlineScrollView() -> NSScrollView {
    let scrollView = NSScrollView(frame: NSRect(x: 0, y: 0, width: 440, height: 110))
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.widthAnchor.constraint(equalToConstant: 440).isActive = true
    scrollView.heightAnchor.constraint(equalToConstant: 110).isActive = true
    scrollView.hasVerticalScroller = true
    scrollView.borderType = .bezelBorder
    scrollView.identifier = NSUserInterfaceItemIdentifier("agent-outline-scroll")
    scrollView.setAccessibilityIdentifier("agent-outline-scroll")

    let outline = NSOutlineView(frame: NSRect(x: 0, y: 0, width: 420, height: 110))
    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("name"))
    column.title = "Items"
    column.width = 300
    outline.addTableColumn(column)
    outline.outlineTableColumn = column
    let pin = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("pin"))
    pin.title = "Action"
    pin.width = 90
    outline.addTableColumn(pin)
    outline.headerView = nil
    outline.allowsMultipleSelection = true
    outline.allowsEmptySelection = true
    outline.identifier = NSUserInterfaceItemIdentifier("agent-outline")
    outline.setAccessibilityIdentifier("agent-outline")
    outline.dataSource = self
    outline.delegate = self
    outline.reloadData()
    agentOutline = outline
    scrollView.documentView = outline
    scrollView.contentView.postsBoundsChangedNotifications = true
    NotificationCenter.default.addObserver(
      self, selector: #selector(syncOutlineState(_:)),
      name: NSView.boundsDidChangeNotification, object: scrollView.contentView
    )
    return scrollView
  }

}
