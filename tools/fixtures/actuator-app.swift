import AppKit
import Foundation

// A real disposable AppKit app, not an Accessibility or screenshot mock.

struct LaunchConfig {
    var stateFile: String?
    var bundleId: String
    var titlePrefix: String
    var twoWindows: Bool
    var statusItemTitle: String?

    static func parse(arguments: [String]) -> LaunchConfig {
        var stateFile: String?
        var bundleId = Bundle.main.bundleIdentifier ?? "com.macuse.actuator-fixture"
        var titlePrefix = "MAC-203 Fixture"
        var twoWindows = true
        var statusItemTitle: String?

        var index = 1
        while index < arguments.count {
            let arg = arguments[index]
            switch arg {
            case "--state-file":
                if index + 1 < arguments.count {
                    stateFile = arguments[index + 1]
                    index += 1
                }
            case "--bundle-id":
                if index + 1 < arguments.count {
                    bundleId = arguments[index + 1]
                    index += 1
                }
            case "--title-prefix":
                if index + 1 < arguments.count {
                    titlePrefix = arguments[index + 1]
                    index += 1
                }
            case "--two-windows":
                twoWindows = true
            case "--status-item":
                if index + 1 < arguments.count {
                    statusItemTitle = arguments[index + 1]
                    index += 1
                }
            case "--single-window":
                twoWindows = false
            default:
                break
            }
            index += 1
        }
        return LaunchConfig(
            stateFile: stateFile,
            bundleId: bundleId,
            titlePrefix: titlePrefix,
            twoWindows: twoWindows,
            statusItemTitle: statusItemTitle
        )
    }
}

struct WindowAState: Encodable {
    let title: String
    let isKey: Bool
    let userInputValue: String
    let becameKeyCount: Int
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
            if range.location != NSNotFound && range.location + range.length <= current.length {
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

final class TrackedScrollView: NSScrollView {
    var onScrollWheelEvent: (() -> Void)?

    override func scrollWheel(with event: NSEvent) {
        super.scrollWheel(with: event)
        onScrollWheelEvent?()
    }
}

@MainActor
final class FixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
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
    private var userInput: TrackedTextField?
    private var agentInput: TrackedTextField?
    private var agentStatusLabel: NSTextField?
    private var agentCheckbox: NSButton?
    private var agentScrollView: TrackedScrollView?

    private var userInputValue = ""
    private var windowABecameKeyCount = 0
    private var pressCount = 0
    private var agentInputValue = ""
    private var checkboxState = false
    private var mouseClickCount = 0
    private var rightClickCount = 0
    private var scrollCount = 0
    private var scrollOffset: Double = 0
    private var sawBoundsChangeDuringScrollWheel = false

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
        NSApp.mainMenu = main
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
            contentRect: NSRect(x: 170, y: 170, width: 500, height: 480),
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
        scrollView.onScrollWheelEvent = { [weak self] in
            guard let self else { return }
            let newOffset = Double(scrollView.contentView.bounds.origin.y)
            if !self.sawBoundsChangeDuringScrollWheel {
                self.scrollCount += 1
                self.scrollOffset = newOffset
                self.writeState()
            }
            self.sawBoundsChangeDuringScrollWheel = false
        }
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

    @objc private func notesBoundsDidChange(_ notification: Notification) {
        guard let scrollView = agentScrollView else { return }
        let newOffset = Double(scrollView.contentView.bounds.origin.y)
        if abs(newOffset - scrollOffset) > 0.01 {
            scrollOffset = newOffset
            scrollCount += 1
            sawBoundsChangeDuringScrollWheel = true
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
        }
    }

    // MARK: - Atomic JSON State Persistence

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
                userInputValue: userInputValue,
                becameKeyCount: windowABecameKeyCount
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
                scrollOffset: scrollOffset
            )
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(snapshot) else { return }
        let url = URL(fileURLWithPath: stateFile)
        try? data.write(to: url, options: .atomic)
    }
}

let config = LaunchConfig.parse(arguments: CommandLine.arguments)
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = FixtureDelegate(config: config)
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
}
