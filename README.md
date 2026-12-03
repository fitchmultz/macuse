# macuse

**Background-first native macOS desktop automation for Pi, CLI, and MCP clients.**

`macuse` lets coding agents inspect, wait on, and operate native macOS applications and system surfaces without moving your cursor or stealing focus from the window you are working in.

GUI automation runs locally through macuse's signed Swift helper (`MacuseHelper.app`) using Accessibility, CoreGraphics/Quartz, ScreenCaptureKit, and Apple Vision OCR.

> [!NOTE]
> Observations, screenshots, and workflow recordings can contain private content. Keep captures and transcripts local unless sharing is authorized. Read the [safety policy](docs/reference/safety-policy.md) before granting permissions or starting a recording.

## Why native macuse

- **Background-first action ladder:** Starts with pure Accessibility mutations (`press`, `set_value`, `set_selected_text`, `set_selected_range`, `select_rows`, `set_disclosing`, `scroll_to_visible`) that work safely even while you type in another window of the _same_ app, then window-targeted Quartz events (`click`, `drag`, `scroll`) with zero cursor warp.
- **Fail-closed focus guards:** Keyboard, paste, and same-app frontmost left-click/drag actions refuse with `focus_required` rather than leaking input into your active window, unless `allowFocus: true` is explicitly authorized.
- **Multi-window pinning:** Every observation returns a `windowId` and `snapshotId` bound to the window's PID, process birth token, `AXUIElement`, document, and frame — rejecting drift before acting.
- **Occlusion-proof screenshots + Vision OCR:** Captures covered background windows via `ScreenCaptureKit` without raising them and extracts text with window-local logical coordinates via Apple Vision (`ocr: true`).
- **Unicode everywhere:** Full Unicode `type`, clipboard-preserving `paste` (`text`, `md`, `html`), and exact-readback-verified `set_value`.
- **Single macOS permission identity:** `MacuseHelper.app` (`com.fitchmultz.macuse.helper`) launches through LaunchServices so one Accessibility grant (plus Screen Recording for captures) covers Pi, CLI, and MCP hosts.

## Requirements

- **macOS 14.0+** with Xcode Command Line Tools (`xcrun swiftc`)
- **Node.js** `24.22.3+` (24.x) or `26.13.1+`
- **Pi** `1.8.0+` (official Pi or `fitchmultz/pi`) for the Pi package
- **macOS permissions for `Macuse Helper`** (`com.fitchmultz.macuse.helper`):
  - **Accessibility** (required for window listing, AX inspection, actions, and workflow recording)
  - **Screen Recording** (required only for screenshots, Vision OCR, and display capture)

See [local installation & permissions](docs/reference/local-install.md) for code signing, permission prompting, and troubleshooting.

## Install in Pi

```bash
pi install git:github.com/fitchmultz/macuse
pi
```

The package bundles the Pi extension (`extensions/macuse.ts`) and the usage skill (`skills/macuse/SKILL.md`). Off macOS, the extension registers no tools or commands.

## Tools

Eight native tools total. The five entry tools are active by default in Pi (unless deferred by host `toolExposure`), and all eight tools are exposed directly in MCP and the CLI:

| Tool             | Purpose                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `macuse_list`    | List running apps, windows (`windowId`, `pid`, bounds, z-order), displays, and permission status.   |
| `macuse_observe` | Read a pinned window's AX tree (`snapshotId` + refs), menu bar, or display, with screenshot & OCR.  |
| `macuse_act`     | Run 1–25 authorized actions in order with `allowMutating: true` and `safetyNote` + optional verify. |
| `macuse_wait`    | Wait for a window or AX condition (`window_present`, `element_value`, etc.) without mutating state. |
| `macuse_reset`   | Clear held snapshots, or end recording and restart `MacuseHelper.app` (`restart: true`).            |

See [tool selection](docs/reference/usage.md#tool-selection) for Pi's tool settings.

**Workflow recording:** Load `macuse_record_start`, `macuse_record_status`, and `macuse_record_stop` through Pi's `tool_search` or `codemode`. MCP and the CLI expose them directly. With explicit authorization, record a demonstration as semantic steps in private local files. Recording lasts at most 30 minutes and needs Accessibility only. See the [recording reference](docs/reference/usage.md#6-workflow-recording).

## Quick examples

**1. List windows and check permissions (`macuse_list`)**

```json
{ "app": "Activity Monitor", "includeApps": false }
```

**2. Observe a pinned window with AX refs + Vision OCR (`macuse_observe`)**

```json
{
  "windowId": 412,
  "interactiveOnly": true,
  "screenshot": true,
  "ocr": true
}
```

**3. Perform authorized background actions and verify (`macuse_act`)**

```json
{
  "windowId": 412,
  "snapshotId": "uuid-from-observe",
  "allowMutating": true,
  "safetyNote": "Activity Monitor window 412 only: press the Memory tab; do not stop processes.",
  "action": { "type": "press", "ref": "e14" },
  "observeAfter": true
}
```

**4. Wait for an async UI condition (`macuse_wait`)**

```json
{
  "windowId": 412,
  "condition": { "kind": "element_present", "role": "AXStaticText", "text": "Memory Pressure" },
  "timeoutMs": 5000
}
```

**5. Clear held snapshots or restart the helper (`macuse_reset`)**

```json
{ "restart": false }
```

## Safety and routing

- **Observe before acting:** Pin `windowId` and pass a fresh `snapshotId` for element refs.
- **Explicit mutation gates:** Every `macuse_act` call requires `allowMutating: true` and a non-empty `safetyNote` naming the target, intended effect, and stop boundary.
- **No blind replay:** Never automatically replay a dispatched or `unknown_outcome` mutation after an error, timeout, or reset.
- **Prefer browser tools for web pages:** For ordinary web page DOM clicking and typing (especially when you have another window open in the same browser), use a browser/CDP tool such as `agent_browser` when available; use `macuse` for native macOS UI and browser chrome/dialogs.

## CLI and MCP

Clone the repository for standalone CLI or MCP server use:

```bash
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --ignore-scripts
cd macuse

# Inspect schemas and list windows
node tools/macuse.mjs tools --pretty
node tools/macuse.mjs call macuse_list '{"includeDisplays":true}'
node tools/macuse.mjs call macuse_observe --file observe-args.json

# Generate MCP config for Cursor, Claude Desktop, or a generic MCP client
node tools/macuse-config.mjs cursor --pretty
node tools/macuse-config.mjs claude-desktop --pretty
node tools/macuse-config.mjs generic --pretty
```

Use `node tools/macuse.mjs session` (one JSON `{ "tool": "...", "input": { ... } }` per line) to share snapshots or maintain a recording across calls. See [MCP setup](docs/reference/cursor-mcp-setup.md) for client configuration.

## Further reading

- [Tool & action reference](docs/reference/usage.md) — all eight tools, including workflow recording, actions, wait conditions, OCR, and CLI/session usage.
- [Architecture](docs/reference/architecture.md) — `MacuseHelper.app` Swift helper, LaunchServices transport, focus guards, ScreenCaptureKit, and Vision OCR.
- [Safety policy](docs/reference/safety-policy.md) — authorization boundaries, focus reporting, unknown-outcome recovery, and macOS permissions.
- [Local installation & permissions](docs/reference/local-install.md) — macOS 14+ setup, code signing, Accessibility/Screen Recording, Pi/SDK selection, and troubleshooting.
- [MCP setup](docs/reference/cursor-mcp-setup.md) — Cursor, Claude Desktop, and standard MCP clients.
- [Agent usage skill](skills/macuse/SKILL.md) — concise playbook for coding agents.
- [Documentation index](docs/README.md) — full documentation map.
- [Changelog](CHANGELOG.md) — release history.

## License

[MIT](LICENSE) · Created by [Mitch Fultz](https://github.com/fitchmultz).
