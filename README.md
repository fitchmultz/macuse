# macuse

`macuse` lets coding agents inspect and control native macOS apps, menu bars, notifications, the Dock, and displays without moving the cursor. It dispatches actions in the background whenever macOS Accessibility allows so it does not steal focus from the window you are working in. For ordinary web page DOM work, use a browser/CDP tool instead; use `macuse` for native apps, system UI, and browser chrome or dialogs.

`MacuseHelper.app` drives macOS Accessibility, window-targeted Quartz events, ScreenCaptureKit, and Apple Vision OCR. Pi, Google Antigravity (`agy`), the CLI, and MCP clients launch the same app and share its macOS permissions.

## Install

Requires an Apple Silicon Mac on macOS 14.0+ and Node.js `24.22.3+` (24.x) or `26.13.1+`. No Xcode or local signing is required.

On first use, `macuse` downloads the signed, notarized helper from GitHub Releases and verifies the ZIP against the SHA-256 hash pinned in the package. It reuses the installed helper until a package update specifies a different helper release.

### Pi

Requires Pi `1.9.0+` from official Pi or [fitchmultz/pi](https://github.com/fitchmultz/pi):

```bash
pi install git:github.com/fitchmultz/macuse
pi
```

The package bundles the Pi extension `extensions/macuse.ts`, which registers `/macuse-status`, `/macuse-reset`, and `/macuse-stop`, along with the agent skill [skills/macuse/SKILL.md](skills/macuse/SKILL.md). Off macOS, the extension registers nothing.

### Google Antigravity

Install from a local checkout with production dependencies installed, either as an Antigravity plugin that bundles the `macuse` MCP server and `/macuse` skill or by merging into `~/.gemini/config/mcp_config.json`:

```bash
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --omit=dev --ignore-scripts

# Install the Antigravity plugin (MCP server and skill)
agy plugin install ./macuse

# Or merge into global Antigravity MCP config
node ./macuse/tools/macuse-config.mjs antigravity --pretty --out ~/.gemini/config/mcp_config.json
```

Opening a `macuse` checkout directly in Antigravity also discovers `skills/macuse/SKILL.md` through `.agents/skills.json`.

### Permissions

Installation doesn’t open any dialogs. On first use, `Macuse Helper` asks macOS for Accessibility when inspecting or controlling windows and desktop UI, Screen Recording when capturing pixels (including OCR), and Automation for each browser whose tabs you request or whose window you navigate. Only you can approve access.

To check permissions without prompting, run `node tools/macuse-doctor.mjs --json` or call `macuse_list({ includeWindows: false })`. See [local installation and permissions](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md) for explicit requests, unattended runs, and how to recover after a denial.

## How background control works

Every window observation returns a `windowId` and `snapshotId` pinned to the target's PID, process birth token, `AXUIElement`, document, and frame. Stale or drifted snapshots fail before dispatch. After 5 minutes of inactivity with no active recording, the client stops `MacuseHelper.app` (clearing in-memory `SnapshotStore` refs) and relaunches it automatically on the next tool call—call `macuse_observe` again to obtain fresh refs (set `MACUSE_IDLE_TIMEOUT_MS` to customize, or `0` to disable).

Actions step up only when needed:

1. Window Accessibility mutations (`press`, `action`, `set_value` with readback verification, `set_selected_text`, `set_selected_range`, `select_rows`, `set_disclosing`, `focus_element`, `scroll_to_visible`) never move the cursor and normally avoid raising the window or stealing focus, even alongside another window of the same app. Because target apps execute their own AX handlers and `focus_element` updates `AXFocused`, `macuse` tracks focus before and after dispatch and reports `focusChanged`.
2. Window-targeted Quartz pointer events (`click`, `drag`, `scroll`) dispatch in window-local coordinates without moving the cursor, though a target app can still raise or activate a clicked window.
3. Actions that require or intentionally shift focus (`type`, `key`, clipboard-preserving `paste`, menu bar leaf selection, `window_focus`, and left `click` or `drag` on a non-key window of the frontmost app) refuse with `focus_required` unless `allowFocus: true` is passed explicitly.

`ScreenCaptureKit` captures occluded background windows without raising them, and `ocr: true` extracts text in window-local coordinates through Apple Vision. Beyond windows, sheets, and popovers, `macuse_observe` also reads app menu bars, menu bar extras, the Dock, notifications, open menus, displays, and authorized clipboard formats.

## Tools

Pi activates the five core tools by default and loads the three workflow-recording tools on demand through `tool_search` or `codemode`. Antigravity, the CLI, and MCP clients expose all eight tools directly:

| Tool                   | Purpose                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| `macuse_list`          | List running apps, windows including sheets and popovers, browser tabs, displays, and permission state.     |
| `macuse_observe`       | Inspect a pinned window, menu bar, Dock, notifications, extras, menus, display, or clipboard.               |
| `macuse_act`           | Run one action or an ordered batch with `allowMutating: true`, `safetyNote`, and optional post-observe.     |
| `macuse_wait`          | Wait for a window, title/URL, sheet/popover, element, or `anyOf` condition without polling loops.           |
| `macuse_reset`         | Clear held snapshots, or stop recording and restart `MacuseHelper.app` with `restart: true`.                |
| `macuse_record_start`  | Record an authorized user demonstration with `allowRecording: true` and `safetyNote` via Accessibility.     |
| `macuse_record_status` | Inspect active or recent recording state in the current helper session.                                     |
| `macuse_record_stop`   | Stop recording and write semantic steps to private local files with a 30-minute cap and password redaction. |

Every `macuse_act` call requires `allowMutating: true` and a `safetyNote` stating the target, intended change, and stop boundary. Dispatched or `unknown_outcome` mutations are reported as such and must be re-observed rather than blindly replayed; `macuse_reset` clears snapshots without undoing app state. Observations, screenshots, clipboard reads, and workflow recordings can contain private screen data, so keep files local unless sharing is authorized.

## CLI and MCP

For standalone CLI or MCP use:

```bash
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --ignore-scripts
cd macuse

# Check helper installation, signing, and macOS permissions
node tools/macuse-doctor.mjs

# Inspect tool schemas or call a tool once
node tools/macuse.mjs tools --pretty
node tools/macuse.mjs call macuse_list '{"includeDisplays":true}'
node tools/macuse.mjs call macuse_observe --file observe-args.json

# Print or merge MCP client config (antigravity, cursor, claude-desktop, or generic)
node tools/macuse-config.mjs antigravity --pretty
node tools/macuse-config.mjs cursor --pretty
```

To keep snapshots or an active recording across multiple CLI calls, run `node tools/macuse.mjs session` and send one `{"tool":"...","input":{...}}` JSON line per request. See [MCP and Antigravity setup](https://github.com/fitchmultz/macuse/blob/main/docs/reference/cursor-mcp-setup.md) for client configuration.

## Docs

- [Local installation and permissions](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md)
- [MCP and Antigravity setup](https://github.com/fitchmultz/macuse/blob/main/docs/reference/cursor-mcp-setup.md)
- [Agent usage skill](skills/macuse/SKILL.md)
- [Documentation index](https://github.com/fitchmultz/macuse/blob/main/docs/README.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
