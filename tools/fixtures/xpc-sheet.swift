import AppKit

@MainActor private final class FocusAudit {
  var activations = 0
  var becameKey = 0
}

private final class BackgroundWindow: NSWindow {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

@main enum XPCSheetFixture {
  @MainActor static func main() throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let window = BackgroundWindow(
      contentRect: CGRect(x: 80, y: 80, width: 680, height: 480), styleMask: [.titled],
      backing: .buffered, defer: false)
    window.title = "macuse disposable XPC sheet fixture"
    window.isReleasedWhenClosed = false
    // AppKit orders an attached sheet with its parent; keep both below regular windows.
    window.level = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue - 1)
    let workspace = NSWorkspace.shared.notificationCenter
    let audit = FocusAudit()
    let activationWatch = workspace.addObserver(
      forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
    ) { _ in
      MainActor.assumeIsolated { audit.activations += 1 }
    }
    let keyWatch = NotificationCenter.default.addObserver(
      forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main
    ) { _ in
      MainActor.assumeIsolated { audit.becameKey += 1 }
    }
    try withExtendedLifetime((activationWatch, keyWatch)) {
      window.orderBack(nil)
      let panel = NSOpenPanel()
      panel.directoryURL = FileManager.default.temporaryDirectory
      panel.beginSheetModal(for: window) { response in
        do {
          try emitSheetReport([
            "cancelled": response == .cancel,
            "activations": audit.activations,
            "becameKey": audit.becameKey,
            "fixtureActive": app.isActive,
          ])
        } catch {
          fputs("Failed to emit XPC sheet fixture receipt: \(error)\n", stderr)
        }
      }
      try emitSheetReport(["pid": getpid(), "parentWindowId": window.windowNumber])
      app.run()
    }
  }
}
