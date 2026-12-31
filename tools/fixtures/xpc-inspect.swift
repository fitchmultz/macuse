import AppKit
import ApplicationServices

@main enum XPCSheetInspector {
  @MainActor static func main() throws {
    let hostArgs = Array(CommandLine.arguments.dropFirst())
    let target: (pid: pid_t, sheetId: CGWindowID)?
    if hostArgs.isEmpty {
      target = nil
    } else {
      guard hostArgs.count == 2, let hostPid = pid_t(hostArgs[0]),
        let sheetId = CGWindowID(hostArgs[1])
      else {
        fputs("Usage: inspect-xpc-sheet [<hostPid> <sheetWindowId>]\n", stderr)
        exit(2)
      }
      target = (hostPid, sheetId)
    }
    try requireAX()
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let focus = front.flatMap { axElement(appAX($0), kAXFocusedWindowAttribute) }
      .flatMap { axWindowId(for: $0) }
    let discovery = Discovery()
    var report: Object = ["frontmostPid": nullable(front), "keyWindowId": nullable(focus)]
    if let target {
      let sheet = try discovery.resolveWindow(["windowId": target.sheetId, "pid": target.pid])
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
            item["windowBundleId"] =
              NSRunningApplication(processIdentifier: cg.pid)?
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
    try emitSheetReport(report)
  }
}
