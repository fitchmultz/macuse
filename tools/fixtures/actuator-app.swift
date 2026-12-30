import AppKit
import Foundation

@MainActor
final class FixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate,
  NSTextViewDelegate, NSOutlineViewDataSource, NSOutlineViewDelegate, NSPopoverDelegate
{
  let config: LaunchConfig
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
  var board: PaintedBoard?
  var userInput: TrackedTextField?
  var agentInput: TrackedTextField?
  var agentStatusLabel: NSTextField?
  var agentCheckbox: NSButton?
  var agentScrollView: TrackedScrollView?
  private var activeSheet: NSWindow?
  private var sheetInput: TrackedTextField?
  private var activePopover: NSPopover?
  var popoverButton: NSButton?
  var menuButton: NSButton?
  var agentRichText: NSTextView?
  var agentOutline: NSOutlineView?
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

  var userInputValue = ""
  private var windowABecameKeyCount = 0
  private var pressCount = 0
  var agentInputValue = ""
  private var checkboxState = false
  var mouseClickCount = 0
  var rightClickCount = 0
  var scrollCount = 0
  var scrollOffset: Double = 0
  var handlingScrollWheel = false
  var sawBoundsChangeDuringScrollWheel = false
  private var sheetOpen = false
  private var sheetConfirmCount = 0
  private var sheetInputValue = ""
  private var popoverOpen = false
  private var popoverActionCount = 0
  private var popupMenuCount = 0
  private var lastPopupCommand = ""
  var richTextValue = "Alpha 🦊 Beta\nLine 2: Ω🎉 End"
  var richTextSelectedLocation = 0
  var richTextSelectedLength = 0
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
    export.addItem(withTitle: "PDF…", action: #selector(invoked(_:)), keyEquivalent: "p").target =
      self
    for title in ["Disabled Item", "Duplicate", "Duplicate"] {
      let item = fixture.addItem(
        withTitle: title, action: #selector(invoked(_:)), keyEquivalent: "")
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

  // MARK: - Actions & Delegates

  @objc func incrementPressed(_ sender: NSButton) {
    pressCount += 1
    agentStatusLabel?.stringValue = "Count: \(pressCount)"
    writeState()
  }

  @objc func checkboxToggled(_ sender: NSButton) {
    checkboxState = sender.state == .on
    writeState()
  }

  @objc func openSheetPressed(_ sender: NSButton) {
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

  @objc func openPopoverPressed(_ sender: NSButton) {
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

  @objc func openMenuPressed(_ sender: NSButton) {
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

  @objc func notesBoundsDidChange(_ notification: Notification) {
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

  @objc func syncOutlineState(_ notification: Notification? = nil) {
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

  func writeState() {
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

@main
enum ActuatorFixtureMain {
  static func main() {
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
  }
}
