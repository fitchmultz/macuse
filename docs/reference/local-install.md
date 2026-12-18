# Local installation and permissions

## Requirements

- Apple Silicon Mac on macOS 14.0+.
- Node.js `24.22.3+` (24.x) or `26.13.1+`, and Pi `1.9.0+` from official Pi or `fitchmultz/pi` for the Pi package.
- Permissions for `Macuse Helper` (`com.fitchmultz.macuse.helper`): Accessibility for window listing, AX observation, native actions, and workflow recording; Screen Recording for `screenshot`, `ocr`, and `scope: "display"`; and per-browser Automation for Apple Events, including scripted tab URLs and page actions.

## Helper installation and updates

The first native call (including `macuse-doctor`) downloads the helper ZIP from public GitHub Releases and checks its SHA-256 hash against the value pinned in the package. The app is signed with Developer ID and has Apple's notarization ticket stapled to it. You don't need Xcode or a signing certificate.

Pi, Antigravity, the CLI, and MCP clients share `~/Library/Application Support/macuse/MacuseHelper.app` and its macOS permissions. Set `MACUSE_HELPER_DIR` to override the base directory. A package update that changes the pinned helper release triggers a download on next use. If download or verification fails, the call fails and the existing installation stays intact. `macuse` won't run an older release or compile a fallback.

### Building from source (developers only)

To test changes to `native/*.swift`, install Xcode Command Line Tools (`xcode-select --install`) for Swift and explicitly set `MACUSE_HELPER_SIGN_IDENTITY` to a local signing identity or `-` for ad-hoc signing. Use a separate `MACUSE_HELPER_DIR` to keep development builds away from the release app. Unset `MACUSE_HELPER_SIGN_IDENTITY` to return to signed releases.

`npm run validate:live-fixture` skips screenshots and OCR by default. Keep capture tests off the user's active desktop and out of temporary build directories.

For screenshot and OCR tests (`npm run validate:live-fixture -- --with-capture`), use a dedicated test desktop. Keep one fixed `MACUSE_HELPER_DIR` and a persistent signing identity. Test builds one at a time, replacing the app in place. Set `MACUSE_ISOLATED_HELPER=1` to isolate the process without changing the app path.

## Granting macOS permissions

There are no install-time prompts. Pi, Antigravity, the CLI and MCP clients request missing permissions as needed on the logged-in Mac. Approve **Macuse Helper** in System Settings > Privacy & Security.

1. **Accessibility** is requested on the first window listing, UI inspection, targeted interaction, or workflow recording that needs it. The macOS prompt is asynchronous, so the first call can return `permission_denied`. After approving, check with `macuse_list({ includeWindows: false })` before continuing. Dismissing the request keeps subsequent calls quiet for that helper build.
2. **Screen Recording** is requested when capturing a window, surface, or display, including OCR. Enable Macuse Helper under Screen & System Audio Recording, then call `macuse_reset({ restart: true })` if the running helper still lacks access.
3. **Automation** is requested separately for each supported browser when reading scripted tabs or metadata, navigating a pinned browser window or sending page scripts via Apple Events. Limit native window discovery to one browser with `app` or `pid`. If denied, enable the browser under Automation > Macuse Helper. Tab inventory can still fall back to Accessibility; Apple Events page actions cannot.

If a post-action observation fails, inspect the target again before deciding the next step. Never edit TCC databases.

### Checking or requesting access explicitly

`node tools/macuse-doctor.mjs --json` checks permissions without prompting. Listing apps or displays with `includeWindows: false` also stays quiet. For unattended work, set `MACUSE_NO_PERMISSION_PROMPT=1` before starting the client to disable Macuse's automatic permission requests. These are off by default in CI, Node tests, and direct helper launches without LaunchServices.

The saved Screen Recording grant is separate from macOS's alert about bypassing the private window picker. Actual capture can trigger that alert for each new app path. `MACUSE_NO_PERMISSION_PROMPT=1` cannot suppress it.

On `macuse_list`, set `promptAccessibility: false` or `promptAutomation: false` to suppress that request. Setting a prompt flag to `true` requests only the selected permissions, even if automatic requests are off:

- `macuse_list({ includeWindows: false, promptAccessibility: true })`
- `macuse_list({ includeWindows: false, promptScreenCapture: true })`
- `macuse_list({ includeWindows: false, app: "com.apple.Safari", promptAutomation: true })`

To request all three, including Automation for **all running supported browsers**, run `node tools/macuse-doctor.mjs --prompt`. macOS may require changing a previous denial in System Settings.

## Install and reload

```bash
# Pi package (remote or local checkout after npm ci --ignore-scripts):
pi install git:github.com/fitchmultz/macuse
pi install /absolute/path/to/macuse

# Standalone CLI, Antigravity, or MCP:
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --ignore-scripts
```

See [MCP and Antigravity setup](cursor-mcp-setup.md) for client configuration. Extension-only TypeScript edits can use Pi `/reload`; start a fresh Pi, CLI, or MCP process after dependency or `native/*.swift` updates.

When overriding saved tool selections through the Pi SDK, apply `setActiveToolsByName` after `bindExtensions`. Host allowlists, exclusions, `defaultTools`, and `toolExposure` remain binding, and deferred recording tools are reached via `tool_search`, `codemode`, or explicit selection:

```ts
const selected = ["macuse_list", "macuse_observe", "macuse_act", "macuse_wait", "macuse_reset"];
const { session } = await createAgentSession({ ...options, tools: selected });
await session.bindExtensions(bindings);
session.setActiveToolsByName(selected);
```

## Browser setup

Use a linked Chrome or Brave profile to work in existing tabs or open an inactive tab. Use Apple Events for an existing Safari tab or a scriptable Chromium window without an extension. Both routes use the browser's own sign-in. Neither requires a debugging port, a separate browser executable or a copy of the profile.

### Link Chrome or Brave

1. From the Macuse package directory with dependencies installed, run `node tools/macuse.mjs browser install`. This installs the extension files and native messaging host under `~/Library/Application Support/macuse/` for your macOS account. It doesn't load the extension or change browser settings.
2. Once in **each profile you want to link**, open `chrome://extensions` or `brave://extensions`. Turn on **Developer mode**, choose **Load unpacked** and select the printed folder: `~/Library/Application Support/macuse/browser`. If you previously loaded Macuse from the package directory, load this folder instead. Leave Macuse enabled with site access for the pages you want to use. See [Chrome's instructions](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked).
3. Only for custom `page_eval` expressions, open **Macuse → Details → Allow User Scripts**. [Chrome 138 and later use this per-extension switch](https://developer.chrome.com/docs/extensions/reference/api/userScripts); earlier versions use Developer mode and need Chrome 135+ for `userScripts.execute`. Built-in reads, waits and form actions don't need this switch or JavaScript from Apple Events.
4. With the profile running, check the link from the package directory:

   ```bash
   node tools/macuse.mjs call macuse_list '{"includeBrowserTabs":true,"includeWindows":false,"includeApps":false,"query":"example.org"}'
   ```

   Replace `example.org` with part of an open tab's title or URL. Look in `browsers[]` for `browserId` and `tabs[].tabId`. Remove `query` to list all linked tabs. Omitting native windows avoids asking for Automation just to find a linked tab.

After updating Macuse or moving Node, rerun `node tools/macuse.mjs browser install` from the current package directory, then reload Macuse on the extensions page in each linked profile. You don't need to keep the original package directory.

Refresh the inventory after a reconnect: `browserId` identifies the connection, not a permanent profile name. If the link is missing, check that the intended profile is open and the extension is enabled, then reload the extension.

### Use Apple Events without an extension

Allow **Macuse Helper** to control the browser under **System Settings → Privacy & Security → Automation** when prompted. For **all** `page_*` actions on this route, also enable the browser's JavaScript permission yourself:

- **Safari:** Under **Safari → Settings → Advanced**, select **Show features for web developers**. In **Settings → Developer**, enable [Allow JavaScript from Apple Events](https://developer.apple.com/documentation/safari-developer-tools/developer-settings).
- **Chrome and Chromium browsers that offer the option:** Choose **View → Developer → Allow JavaScript from Apple Events** in the [browser menu](https://support.google.com/chrome/?p=applescript).

This lets apps with Automation access run JavaScript in the browser. It is separate from allowing a site's own JavaScript. Macuse does not change these settings. With the browser open, try:

```bash
node tools/macuse.mjs call macuse_list '{"app":"Safari","includeBrowserTabs":true,"query":"example.org"}'
node tools/macuse.mjs call macuse_act '{"windowId":418,"tabIndex":3,"action":{"type":"page_read","format":"links"}}'
```

Replace the example domain and numbers with your target and the returned `windows[].windowId` and `browser.tabs[].index` (one-based). For Chromium prefer its scripted `tabId` instead of `tabIndex`. These are **not** the identifiers from `browsers[]`. Apple Events supports existing tabs only, synchronous expressions and no `page_open`, `page_navigate` or `page_close`.

Complete setup before unattended work. Browser-internal pages, cross-origin frame contents, suspended tabs and actions requiring a trusted gesture may be unavailable. If page scripting isn't available, Accessibility can sometimes inspect the selected page of a background window, not arbitrary hidden tabs. See [page targeting, verification and fallback](../../skills/macuse/SKILL.md#signed-in-browser-tabs).

## CLI and session lifetime

From a checkout with dependencies installed:

```bash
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

To keep snapshots or an active recording across multiple CLI calls, run `node tools/macuse.mjs session` and send one `{"tool":"...","input":{...}}` JSON line per request. See [MCP and Antigravity setup](cursor-mcp-setup.md) for client configuration.

If you know the document name, pass `app: "TextEdit", windowTitle: "Report.txt"` to observe, act or wait without looking up a window ID. Titles match exactly by default. When only part is known, use `windowTitleMatchMode: "prefix"` or `"contains"` for a unique, case-sensitive match. After a tab switch, Macuse can still target a previously seen, accessible window by title or `windowId`. It rechecks the window's identity without switching tabs. An unseen inactive tab may be unavailable.

Window observations with Accessibility enabled return `window.windowId` and a `snapshotId`. With a string reference like `ref: "e2"`, pass that `snapshotId` at the top level of `macuse_act`. Stale or mismatched references fail before dispatch. Image-only observations (`includeAx: false`) return no `snapshotId` or AX element references.

For controls that appear during a batch, prefer a live Accessibility selector such as `ref: { role: "AXButton", text: "Save" }`. If a label is visible only on screen, use `action: { type: "click", ref: { ocr: "Continue" } }`. This captures the target window and requires Screen Recording. Verify the result with `ocrAfter: true` or another observation; delivered input alone doesn't confirm the app responded. See the [action example](../../skills/macuse/SKILL.md#core-loop).

For repeated buttons, add `within: { role: "AXRow", text: "Staging" }` to the live ref and the `element_*` condition that checks the result. A neighboring cell can supply the row name. Use `read_rows` to inspect a range of rows or `select_rows` with `rowRefs: [{ text: "Staging" }]` to select a unique row by name. If `read_rows` already returned Staging at index 23, use `rowRefs: [{ index: 23, text: "Staging" }]` to check and select just that position. For these two actions, omit `ref` when the window has one outer table or outline. Pass a live or snapshot `ref` to choose among multiple tables or target a nested one. See [repeated controls and tables](../../skills/macuse/SKILL.md#repeated-controls-and-tables).

To link actions on one target, put `{ type: "wait", condition }` in `macuse_act` before the step that depends on it. Use a `macuse_wait` condition, including `anyOf`, and optional `timeoutMs` and `intervalMs`. A timeout returns `verification_failed` and skips the rest of the batch. Inspect what changed before continuing; don't replay earlier actions.

To move text between apps, use `{ type: "read_text", ref: { role: "AXTextArea" } }` to read a unique editor's entire nonsecure AX string from `steps[0].text`. Like `wait`, the read sends no input. In Pi, [use one codemode script](../../skills/macuse/SKILL.md#link-actions-across-apps-in-pi) to transform it, write to the other app with `replace_text` or `set_value`, and verify by readback. Use `allowFocus: false` on both calls and leave the keyboard and clipboard alone.

By default, clients connect to a shared `MacuseHelper.app` Unix-socket daemon (set `MACUSE_ISOLATED_HELPER=1` for an isolated per-client process). After 5 minutes of client inactivity with no active recording, the client closes its socket cleanly and reconnects automatically on the next tool call (set `MACUSE_IDLE_TIMEOUT_MS` to customize, or `0` to disable). Call `macuse_reset({ restart: true })` to explicitly shut down and relaunch the helper.

## Tools

Pi activates the five core tools by default and loads the three workflow-recording tools on demand through `tool_search` or `codemode`. Antigravity, the CLI, and MCP clients expose all eight tools directly:

| Tool                   | Purpose                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `macuse_list`          | List running apps, windows including sheets and popovers, browser tabs, displays, and permission state.                                    |
| `macuse_observe`       | Inspect a pinned window, menu bar, Dock, notifications, extras, menus, display, or clipboard (AX, screenshots, OCR, diffs, and UTIs).      |
| `macuse_act`           | Run up to 200 ordered actions on a single page or use native actions with automatic focus and session fallback unless `allowFocus: false`. |
| `macuse_wait`          | Wait for a window, title/URL, sheet/popover, element, or `anyOf` condition without polling loops (up to 10 minutes).                       |
| `macuse_reset`         | Clear held snapshots, or stop recording and restart `MacuseHelper.app` with `restart: true`.                                               |
| `macuse_record_start`  | Record a user demonstration via Accessibility (no video; optional `maxDurationSec` up to 86400, default 1800).                             |
| `macuse_record_status` | Inspect active or recent recording state in the current helper session.                                                                    |
| `macuse_record_stop`   | Stop recording and write semantic steps to private local files with password redaction.                                                    |

No ceremony flags (`allowMutating`, `safetyNote`, `allowRecording`) are required; they remain accepted as optional fields for legacy callers. Dispatched or `unknown_outcome` results report `dispatched` and `outcome` evidence so callers can inspect fresh state before continuing; `macuse_reset` clears snapshots without undoing app state. Observations, screenshots, clipboard reads, and workflow recordings can contain private screen data, so keep files local unless sharing is authorized.

## Troubleshooting

| Symptom / Error                                        | Fix                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Helper download failed                                 | Check access to GitHub Releases and retry `node tools/macuse-doctor.mjs`.                                                            |
| `unable to find utility "swiftc"`                      | Unset `MACUSE_HELPER_SIGN_IDENTITY` for releases. For source builds, run `xcode-select --install`.                                   |
| `permission_denied` (Accessibility / Screen Recording) | Enable Macuse Helper in System Settings (`macuse-doctor --prompt`), then run `macuse_reset({ restart: true })` for Screen Recording. |
| Permission re-prompts after rebuilds                   | Keep `MACUSE_HELPER_DIR` fixed and use a persistent signing identity instead of ad-hoc signing for source builds.                    |
| `capture_unavailable`                                  | Unminimize the window or move it onto an active display; scaled thumbnails are rejected.                                             |
| Diagnostics without permission prompts                 | `node tools/macuse-doctor.mjs [--out .scratch/doctor] [--json]`.                                                                     |
