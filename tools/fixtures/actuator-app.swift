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
        guard gesture == .dragged, cell(2, 0).contains(convert(event.locationInWindow, from: nil)) else {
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
                let label = NSAttributedString(string: text, attributes: [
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

@MainActor
final class FixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate,
    NSTextViewDelegate, NSOutlineViewDataSource, NSOutlineViewDelegate, NSPopoverDelegate
{
    private let config: LaunchConfig
    private var signalSources: [DispatchSourceSignal] = []
    private var statusItem: NSStatusItem?
    private var menuInvocations = 0
    private var lastMenuCommand = ""
    private var lastMenuWindowTitle = ""

    // Legacy single-window state
    private var legacyWindow: NSWindow?
    private var radios: [NSButton] = []

    // Two-window state
    private var windowA: NSWindow?
    private var windowB: NSWindow?
    private var board: PaintedBoard?
    private var userInput: TrackedTextField?
    private var agentInput: TrackedTextField?
    private var agentStatusLabel: NSTextField?
    private var agentCheckbox: NSButton?
    private var agentScrollView: TrackedScrollView?
    private var activeSheet: NSWindow?
    private var sheetInput: TrackedTextField?
    private var activePopover: NSPopover?
    private var popoverButton: NSButton?
    private var menuButton: NSButton?
    private var agentRichText: NSTextView?
    private var agentOutline: NSOutlineView?
    private let outlineRoots: [OutlineNode] = [
        OutlineNode(
            title: "Group A",
            children: [
                OutlineNode(title: "Item A1"),
                OutlineNode(title: "Item A2"),
            ]),
        OutlineNode(
            title: "Group B",
            children: (1...8).map { OutlineNode(title: "Item B\($0)") }),
    ]

    private var userInputValue = ""
    private var windowABecameKeyCount = 0
    private var pressCount = 0
    private var agentInputValue = ""
    private var checkboxState = false
    private var mouseClickCount = 0
    private var rightClickCount = 0
    private var scrollCount = 0
    private var scrollOffset: Double = 0
    private var handlingScrollWheel = false
    private var sawBoundsChangeDuringScrollWheel = false
    private var sheetOpen = false
    private var sheetConfirmCount = 0
    private var sheetInputValue = ""
    private var popoverOpen = false
    private var popoverActionCount = 0
    private var popupMenuCount = 0
    private var lastPopupCommand = ""
    private var richTextValue = "Alpha 🦊 Beta\nLine 2: Ω🎉 End"
    private var richTextSelectedLocation = 0
    private var richTextSelectedLength = 0
    private var outlineSelectedTitles: [String] = []
    private var outlineExpandedTitles: [String] = []
    private var outlinePinnedTitles: Set<String> = []
    private var outlineVisibleTitles: [String] = []

    init(config: LaunchConfig) {
        self.config = config
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installSignalHandlers()
        if let title = config.statusItemTitle {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item.button?.title = title
            item.button?.setAccessibilityTitle(title)
            item.button?.target = self
            item.button?.action = #selector(invoked(_:))
            statusItem = item
        } else {
            installMenu()
            if config.twoWindows {
                setupTwoWindows()
            } else {
                setupSingleWindow()
            }
        }
        writeState()
        print("{\"ready\":true,\"pid\":\(ProcessInfo.processInfo.processIdentifier)}")
        fflush(stdout)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func installMenu() {
        let main = NSMenu()
        let appMenu = main.addItem(withTitle: "Application", action: nil, keyEquivalent: "")
        appMenu.submenu = NSMenu()
        let fixture = NSMenu(title: "Fixture")
        fixture.autoenablesItems = false
        main.addItem(withTitle: fixture.title, action: nil, keyEquivalent: "").submenu = fixture
        let export = NSMenu(title: "Export")
        fixture.addItem(withTitle: export.title, action: nil, keyEquivalent: "").submenu = export
        export.addItem(withTitle: "PDF…", action: #selector(invoked(_:)), keyEquivalent: "p").target = self
        for title in ["Disabled Item", "Duplicate", "Duplicate"] {
            let item = fixture.addItem(withTitle: title, action: #selector(invoked(_:)), keyEquivalent: "")
            item.target = self
            item.isEnabled = title != "Disabled Item"
        }
        if config.twoWindows {
            fixture.addItem(
                withTitle: "Group Windows", action: #selector(groupWindows(_:)), keyEquivalent: ""
            ).target = self
        }
        NSApp.mainMenu = main
    }

    @objc private func groupWindows(_ sender: NSMenuItem) {
        guard let windowA, let windowB else { return }
        windowA.addTabbedWindow(windowB, ordered: .below)
        windowA.tabGroup?.selectedWindow = windowA
        invoked(sender)
    }

    @objc private func invoked(_ sender: AnyObject) {
        menuInvocations += 1
        lastMenuCommand = (sender as? NSMenuItem)?.title ?? statusItem?.button?.title ?? ""
        lastMenuWindowTitle = NSApp.keyWindow?.title ?? ""
        writeState()
    }

    private func installSignalHandlers() {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in
                self?.writeState()
                NSApplication.shared.terminate(nil)
            }
            source.resume()
            signalSources.append(source)
        }
    }

    // MARK: - Single-window legacy qualification fixture

    private func setupSingleWindow() {
        let window = NSWindow(
            contentRect: NSRect(x: 180, y: 180, width: 480, height: 220),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "macuse disposable actuator fixture"
        window.isReleasedWhenClosed = false
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        for title in ["CPU", "Memory", "Energy"] {
            let button = NSButton(
                radioButtonWithTitle: title,
                target: self,
                action: #selector(selectTab(_:))
            )
            button.state = title == "Energy" ? .on : .off
            radios.append(button)
            stack.addArrangedSubview(button)
        }
        let field = NSTextField(string: "prefix ORIGINAL suffix")
        field.setAccessibilityIdentifier("macuse-fixture-field")
        field.widthAnchor.constraint(equalToConstant: 420).isActive = true
        stack.addArrangedSubview(field)
        let changing = ContextChangingField(string: "postwrite ORIGINAL")
        changing.setAccessibilityIdentifier("macuse-fixture-context-field")
        changing.widthAnchor.constraint(equalToConstant: 420).isActive = true
        changing.onWrite = { [weak self] in
            guard let self, let cpu = self.radios.first else { return }
            self.selectTab(cpu)
        }
        stack.addArrangedSubview(changing)
        if let contentView = window.contentView {
            contentView.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 24),
                stack.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 20),
            ])
        }
        window.orderFront(nil)
        legacyWindow = window
    }

    @objc private func selectTab(_ sender: NSButton) {
        for button in radios {
            button.state = button === sender ? .on : .off
        }
    }

    // MARK: - Two-window MAC-203 fixture

    private func setupTwoWindows() {
        NSWindow.allowsAutomaticWindowTabbing = false
        let winB = buildWindowB()
        let winA = buildWindowA()
        windowB = winB
        windowA = winA

        winB.orderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        winA.order(.above, relativeTo: winB.windowNumber)
        winA.makeKeyAndOrderFront(nil)
    }

    private func buildWindowA() -> NSWindow {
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

    private func buildWindowB() -> NSWindow {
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

    // MARK: - Actions & Delegates

    @objc private func incrementPressed(_ sender: NSButton) {
        pressCount += 1
        agentStatusLabel?.stringValue = "Count: \(pressCount)"
        writeState()
    }

    @objc private func checkboxToggled(_ sender: NSButton) {
        checkboxState = sender.state == .on
        writeState()
    }

    @objc private func openSheetPressed(_ sender: NSButton) {
        guard let parent = windowB, activeSheet == nil else { return }
        let sheet = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 320, height: 140),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        sheet.title = "Fixture Sheet"
        sheet.isReleasedWhenClosed = false
        sheet.appearance = NSAppearance(named: .aqua)

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false

        let input = TrackedTextField(string: "")
        input.placeholderString = "Sheet input"
        input.identifier = NSUserInterfaceItemIdentifier("sheet-input")
        input.setAccessibilityIdentifier("sheet-input")
        input.delegate = self
        input.widthAnchor.constraint(equalToConstant: 260).isActive = true
        input.onValueChange = { [weak self] value in
            self?.sheetInputValue = value
            self?.writeState()
        }
        sheetInput = input
        stack.addArrangedSubview(input)

        let confirm = NSButton(
            title: "Confirm Sheet",
            target: self,
            action: #selector(confirmSheetPressed(_:))
        )
        confirm.identifier = NSUserInterfaceItemIdentifier("sheet-confirm-button")
        confirm.setAccessibilityIdentifier("sheet-confirm-button")
        stack.addArrangedSubview(confirm)

        if let content = sheet.contentView {
            content.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
                stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            ])
        }
        activeSheet = sheet
        sheetOpen = true
        parent.beginSheet(sheet) { [weak self] _ in
            self?.activeSheet = nil
            self?.sheetInput = nil
            self?.sheetOpen = false
            self?.writeState()
        }
        writeState()
    }

    @objc private func confirmSheetPressed(_ sender: NSButton) {
        sheetConfirmCount += 1
        if let parent = windowB, let sheet = activeSheet {
            parent.endSheet(sheet)
        } else {
            activeSheet = nil
            sheetInput = nil
            sheetOpen = false
        }
        writeState()
    }

    @objc private func openPopoverPressed(_ sender: NSButton) {
        guard activePopover?.isShown != true else { return }
        let popover = NSPopover()
        popover.behavior = .semitransient
        popover.delegate = self
        let controller = NSViewController()
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 220, height: 80))
        let action = NSButton(
            title: "Popover Action",
            target: self,
            action: #selector(popoverActionPressed(_:))
        )
        action.identifier = NSUserInterfaceItemIdentifier("popover-action-button")
        action.setAccessibilityIdentifier("popover-action-button")
        action.frame = NSRect(x: 20, y: 24, width: 160, height: 32)
        view.addSubview(action)
        controller.view = view
        popover.contentViewController = controller
        popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .maxY)
        activePopover = popover
        popoverOpen = true
        writeState()
    }

    @objc private func popoverActionPressed(_ sender: NSButton) {
        popoverActionCount += 1
        activePopover?.close()
        activePopover = nil
        popoverOpen = false
        writeState()
    }

    func popoverDidClose(_ notification: Notification) {
        activePopover = nil
        popoverOpen = false
        writeState()
    }

    @objc private func openMenuPressed(_ sender: NSButton) {
        // Let AXPress return before modal menu tracking starts.
        DispatchQueue.main.async { [weak self, weak sender] in
            guard let self, let sender else { return }
            let menu = NSMenu(title: "Fixture Popup")
            menu.autoenablesItems = false
            let primary = menu.addItem(
                withTitle: "Popup Action",
                action: #selector(self.popupItemInvoked(_:)),
                keyEquivalent: "k"
            )
            primary.target = self
            let disabled = menu.addItem(
                withTitle: "Popup Disabled",
                action: #selector(self.popupItemInvoked(_:)),
                keyEquivalent: ""
            )
            disabled.target = self
            disabled.isEnabled = false
            let subHolder = menu.addItem(withTitle: "Popup Submenu", action: nil, keyEquivalent: "")
            let subMenu = NSMenu(title: "Popup Submenu")
            let subItem = subMenu.addItem(
                withTitle: "Submenu Action",
                action: #selector(self.popupItemInvoked(_:)),
                keyEquivalent: ""
            )
            subItem.target = self
            subHolder.submenu = subMenu
            menu.popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height), in: sender)
        }
    }

    @objc private func popupItemInvoked(_ sender: NSMenuItem) {
        popupMenuCount += 1
        lastPopupCommand = sender.title
        writeState()
    }

    @objc private func notesBoundsDidChange(_ notification: Notification) {
        guard let scrollView = agentScrollView else { return }
        let newOffset = Double(scrollView.contentView.bounds.origin.y)
        if abs(newOffset - scrollOffset) > 0.01 {
            scrollOffset = newOffset
            scrollCount += 1
            if handlingScrollWheel {
                sawBoundsChangeDuringScrollWheel = true
            }
            writeState()
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if let window = notification.object as? NSWindow, window === windowA {
            windowABecameKeyCount += 1
        }
        writeState()
    }

    func windowDidResignKey(_ notification: Notification) {
        writeState()
    }

    func controlTextDidChange(_ obj: Notification) {
        syncTextField(from: obj)
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        syncTextField(from: obj)
    }

    private func syncTextField(from notification: Notification) {
        guard let field = notification.object as? NSTextField else { return }
        if field === userInput {
            userInputValue = field.stringValue
            writeState()
        } else if field === agentInput {
            agentInputValue = field.stringValue
            writeState()
        } else if field === sheetInput {
            sheetInputValue = field.stringValue
            writeState()
        }
    }

    func textDidChange(_ notification: Notification) {
        syncRichText(from: notification)
    }

    func textViewDidChangeSelection(_ notification: Notification) {
        syncRichText(from: notification)
    }

    private func syncRichText(from notification: Notification) {
        guard let textView = notification.object as? NSTextView, textView === agentRichText else {
            return
        }
        richTextValue = textView.string
        let sel = textView.selectedRange()
        richTextSelectedLocation = sel.location == NSNotFound ? 0 : sel.location
        richTextSelectedLength = sel.location == NSNotFound ? 0 : sel.length
        writeState()
    }

    func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        if let node = item as? OutlineNode {
            return node.children.count
        }
        return outlineRoots.count
    }

    func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        if let node = item as? OutlineNode {
            return node.children[index]
        }
        return outlineRoots[index]
    }

    func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
        guard let node = item as? OutlineNode else { return false }
        return !node.children.isEmpty
    }

    func outlineView(
        _ outlineView: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any
    ) -> NSView? {
        guard let node = item as? OutlineNode else { return nil }
        if tableColumn !== outlineView.outlineTableColumn {
            let title = outlinePinnedTitles.contains(node.title) ? "Unpin" : "Pin"
            let button = NSButton(title: title, target: self, action: #selector(togglePin(_:)))
            button.controlSize = .small
            return button
        }
        let cellId = NSUserInterfaceItemIdentifier("outline-cell")
        let cell: NSTableCellView
        if let existing = outlineView.makeView(withIdentifier: cellId, owner: self)
            as? NSTableCellView
        {
            cell = existing
        } else {
            cell = NSTableCellView(frame: NSRect(x: 0, y: 0, width: 380, height: 20))
            cell.identifier = cellId
            let label = NSTextField(labelWithString: "")
            label.translatesAutoresizingMaskIntoConstraints = false
            cell.addSubview(label)
            cell.textField = label
            NSLayoutConstraint.activate([
                label.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 4),
                label.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            ])
        }
        cell.textField?.stringValue = node.title
        return cell
    }

    @objc private func togglePin(_ sender: NSButton) {
        guard let outline = agentOutline,
            let node = outline.item(atRow: outline.row(for: sender)) as? OutlineNode
        else { return }
        if !outlinePinnedTitles.insert(node.title).inserted {
            outlinePinnedTitles.remove(node.title)
        }
        sender.title = outlinePinnedTitles.contains(node.title) ? "Unpin" : "Pin"
        writeState()
    }

    func outlineViewSelectionDidChange(_ notification: Notification) {
        syncOutlineState()
    }

    func outlineViewItemDidExpand(_ notification: Notification) {
        syncOutlineState()
    }

    func outlineViewItemDidCollapse(_ notification: Notification) {
        syncOutlineState()
    }

    @objc private func syncOutlineState(_ notification: Notification? = nil) {
        guard let outline = agentOutline else { return }
        let visible = outline.rows(in: outline.visibleRect)
        outlineVisibleTitles = (visible.location..<NSMaxRange(visible)).compactMap { row in
            (outline.item(atRow: row) as? OutlineNode)?.title
        }
        outlineSelectedTitles = outline.selectedRowIndexes.compactMap { row in
            (outline.item(atRow: row) as? OutlineNode)?.title
        }
        outlineExpandedTitles = outlineRoots.compactMap { node in
            outline.isItemExpanded(node) ? node.title : nil
        }
        writeState()
    }

    // MARK: - Atomic JSON State Persistence

    private var windowASelectedTab: Bool {
        guard let windowA, let windowB, let group = windowA.tabGroup else { return false }
        return group.selectedWindow === windowA && group.windows.contains(windowB)
    }

    private func writeState() {
        guard let stateFile = config.stateFile, !stateFile.isEmpty else { return }
        let snapshot = FixtureState(
            pid: ProcessInfo.processInfo.processIdentifier,
            bundleId: config.bundleId,
            menuInvocations: menuInvocations,
            lastMenuCommand: lastMenuCommand,
            lastMenuWindowTitle: lastMenuWindowTitle,
            windowA: WindowAState(
                title: windowA?.title ?? "\(config.titlePrefix) User Active",
                isKey: windowA?.isKeyWindow ?? false,
                isSelectedTab: windowASelectedTab,
                userInputValue: userInputValue,
                becameKeyCount: windowABecameKeyCount,
                cardMoved: board?.cardMoved
            ),
            windowB: WindowBState(
                title: windowB?.title ?? "\(config.titlePrefix) Agent Target",
                isKey: windowB?.isKeyWindow ?? false,
                pressCount: pressCount,
                agentInputValue: agentInputValue,
                checkboxState: checkboxState,
                mouseClickCount: mouseClickCount,
                rightClickCount: rightClickCount,
                scrollCount: scrollCount,
                scrollOffset: scrollOffset,
                sheetOpen: sheetOpen,
                sheetConfirmCount: sheetConfirmCount,
                sheetInputValue: sheetInputValue,
                popoverOpen: popoverOpen,
                popoverActionCount: popoverActionCount,
                popupMenuCount: popupMenuCount,
                lastPopupCommand: lastPopupCommand,
                richTextValue: richTextValue,
                richTextSelectedLocation: richTextSelectedLocation,
                richTextSelectedLength: richTextSelectedLength,
                outlineSelectedTitles: outlineSelectedTitles,
                outlineExpandedTitles: outlineExpandedTitles,
                outlinePinnedTitles: outlinePinnedTitles.sorted(),
                outlineVisibleTitles: outlineVisibleTitles
            )
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let url = URL(fileURLWithPath: stateFile)
        do {
            let data = try encoder.encode(snapshot)
            try data.write(to: url, options: .atomic)
        } catch {
            fputs("Failed to write fixture state to \(stateFile): \(error)\n", stderr)
        }
    }
}

let config = LaunchConfig.parse(arguments: CommandLine.arguments)
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = FixtureDelegate(config: config)
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) {
        app.run()
    }
}
