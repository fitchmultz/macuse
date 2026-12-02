import AppKit
import ApplicationServices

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
    let args = CommandLine.arguments.dropFirst()
    if args.first == "--inspect" {
      try requireAX()
      let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
      let focus = front.flatMap { axElement(appAX($0), kAXFocusedWindowAttribute) }
        .flatMap { axWindowId(for: $0) }
      let discovery = Discovery()
      var report: Object = ["frontmostPid": nullable(front), "keyWindowId": nullable(focus)]
      if let hostPid = args.dropFirst().first.flatMap(pid_t.init),
        let sheetId = args.last.flatMap(CGWindowID.init)
      {
        let sheet = try discovery.resolveWindow(["windowId": sheetId, "pid": hostPid])
        var seen = Set<AXUIElement>()
        var controls = [Object]()
        func visit(_ el: AXUIElement) {
          guard seen.insert(el).inserted else { return }
          if let identifier = ax(el, kAXIdentifierAttribute) as? String,
            ["Search", "name", "CancelButton"].contains(identifier)
          {
            var item: Object = ["identifier": identifier]
            item["role"] = ax(el, kAXRoleAttribute) as? String
            var pid: pid_t = 0
            if AXUIElementGetPid(el, &pid) == .success { item["pid"] = pid }
            if let wid = axWindowId(for: el), let cg = discovery.cg.first(where: { $0.id == wid }) {
              item["windowId"] = wid
              item["windowPid"] = cg.pid
              item["windowBundleId"] = NSRunningApplication(processIdentifier: cg.pid)?
                .bundleIdentifier
            }
            controls.append(item)
          }
          for child in (try? childrenAX(el)) ?? [] { visit(child) }
        }
        visit(sheet.el)
        report["controls"] = controls
        let relevant = [focus, sheet.parentWindowId, sheet.id].compactMap { $0 }
        report["windows"] = discovery.cg.filter { relevant.contains($0.id) }.map {
          ["id": $0.id, "layer": $0.layer, "onScreen": $0.onScreen]
        }
      }
      try emit(report)
      return
    }

    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let window = BackgroundWindow(
      contentRect: CGRect(x: 80, y: 80, width: 680, height: 480), styleMask: [.titled],
      backing: .buffered, defer: false)
    window.title = "macuse disposable XPC sheet fixture"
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
    defer {
      workspace.removeObserver(activationWatch)
      NotificationCenter.default.removeObserver(keyWatch)
    }
    window.orderBack(nil)
    let panel = NSOpenPanel()
    panel.directoryURL = FileManager.default.temporaryDirectory
    panel.beginSheetModal(for: window) { response in
      try? emit([
        "cancelled": response == .cancel, "activations": audit.activations,
        "becameKey": audit.becameKey,
        "fixtureActive": app.isActive,
      ])
    }
    try emit(["pid": getpid(), "parentWindowId": window.windowNumber])
    app.run()
  }

  private static func emit(_ report: Object) throws {
    let data = try JSONSerialization.data(withJSONObject: report)
    FileHandle.standardOutput.write(data + Data([10]))
  }
}
