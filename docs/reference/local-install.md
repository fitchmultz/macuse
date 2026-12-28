# Local installation and permissions

To use Macuse in Pi, run these commands in Terminal:

```bash
pi install git:github.com/fitchmultz/macuse
pi
```

Open a Finder window and ask Pi:

> Which folder is my Finder window showing? Leave the selection alone.

No setup is required for Mac apps. Macuse installs its signed helper on the first native request and asks for access as needed. For the Finder example, grant **Macuse Helper** Accessibility access when prompted. If the prompt interrupted the lookup, ask Pi again.

- **Want to grant access ahead of time?** Run `/macuse-setup` in Pi and choose **Mac apps** or **Screenshots and OCR**.
- **Working in a signed-in tab?** Set up [Chrome or Brave](#link-chrome-or-brave) or [Safari](#use-apple-events-without-an-extension).
- **Using the CLI, Antigravity or MCP?** [Install a local checkout](#install-and-reload).

## Requirements

You need an Apple Silicon Mac running macOS 14.0+ and arm64 Node.js `24.22.3+` (24.x) or `26.13.1+`. CI qualifies Node 26; Node 24 remains within the declared range but is not CI-qualified. The Pi package works with [Pi](https://github.com/earendil-works/pi) or [Fitch Pi](https://github.com/fitchmultz/pi) 1.10.0+. You don’t need Xcode or a signing certificate.

## Helper installation and updates

Update Macuse in Terminal, then start a fresh Pi:

```bash
pi update git:github.com/fitchmultz/macuse
pi
```

- **Mac apps:** The next native request updates the helper if needed. `/macuse-status` shows this Pi session’s connection without starting the helper. An idle session is normal before first use.
- **Chrome Web Store:** The browser [updates the extension automatically](https://developer.chrome.com/docs/extensions/develop/concepts/extensions-update-lifecycle) after a release is published. Updating Macuse in Pi doesn’t update the Store extension. If an update is pending, restart the browser when convenient.
- **Unpacked Chrome or Brave extension:** List linked tabs to refresh the files on disk. Older installs can keep running the previous worker even after a browser restart. To apply the update immediately, click **Reload** on the Macuse card at `chrome://extensions` or `brave://extensions` in that profile, then [list tabs again](#check-browser-tabs-from-the-cli) and check `supportedActions`. You don’t need to link the profile again.

[List tabs again](#check-browser-tabs-from-the-cli) to check what the running extension supports. New files on disk don’t mean an open profile has loaded them.

Pi, Antigravity, the CLI and MCP clients share `~/Library/Application Support/macuse/MacuseHelper.app` and its permissions. To use a different installation folder, set `MACUSE_HELPER_DIR` in the client’s environment.

The app is signed with Developer ID and notarized by Apple. Macuse verifies the SHA-256 hash of the ZIP from GitHub Releases against the value in the package. If download or verification fails, Macuse leaves the existing app in place without running an older version or building a replacement.

## Browser setup

Macuse uses the sign-in you already have in your browser. You don’t need to copy a profile or open a debugging port.

### Link Chrome or Brave

**Once on this Mac**, run `/macuse-setup` in Pi and choose **Chrome** or **Brave**. This prepares the extension and registers its local connection for both browsers. It doesn’t change any profiles. Without Pi, run `node tools/macuse.mjs browser install` from a [local checkout](#install-and-reload) instead.

**Once per profile** you want to use:

- **Chrome Web Store (unlisted, recommended):** Open the unlisted [Macuse Chrome Web Store listing](https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl) and click **Add to Chrome** or **Add to Brave** in that profile. The Store edition omits custom `page_eval` expressions under Manifest V3 Store policy.
- **Unpacked (for custom `page_eval` or local development):**
  1. Open `chrome://extensions` in Chrome or `brave://extensions` in Brave.
  2. Turn on **Developer mode** and choose [**Load unpacked**](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked).
  3. Press **Command-Shift-G**, paste the path below, press Return and select the folder:

     ```text
     ~/Library/Application Support/macuse/browser
     ```

     If you previously loaded Macuse from a checkout, switch to this folder so updates reach your profile.

**Check the link.** Leave the profile open with a webpage you recognize. Ask Pi, replacing `example.org` with part of the title or URL:

> Find the example.org tab in my linked profiles and tell me its title. Don’t switch tabs.

If the tab is missing, check that Macuse is enabled in the intended profile and ask again. If Macuse finds the tab but can’t read it, check **Macuse → Details → Site access** for that site.

Built-in reads, waits and form actions work without Apple Events or user scripts. Only custom `page_eval` expressions need **Macuse → Details → Allow User Scripts** on [Chrome 138 and later](https://developer.chrome.com/docs/extensions/reference/api/userScripts). Chrome 135–137 uses Developer mode for this; earlier versions lack `userScripts.execute`. After turning on **Allow User Scripts**, click **Reload** on the Macuse card at `chrome://extensions` or `brave://extensions` in that profile. Linked `page_eval` runs in an isolated `USER_SCRIPT` world, separate from the page’s own JavaScript globals.

### Check a stalled page

Some pages [pause updates while hidden](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API). If a list looks incomplete or a sign-in challenge stalls, inspect `page_read` first. Don’t ask the user to switch tabs. Check `browsers[].supportedActions` on the live link: both editions include the actions below from 1.3.0, but an open profile may still run older code.

1. If the page is hidden, `action: { type: "page_show" }` moves an inactive `page_open` tab into a separate unfocused window. For a tab Macuse didn’t open, consider another view on the site or use `page_open` on the same profile for an authorized read-only page. Never replay a mutation to recreate a view.
2. Keep the same `browserId` and `tabId`. Run `page_read` again and check both `visibilityState` and the expected content. A [selected tab](https://developer.chrome.com/docs/extensions/reference/api/tabs#type-Tab) can still be hidden when covered; a [visible page can lack focus](https://developer.chrome.com/docs/web-platform/page-lifecycle-api) (`documentHasFocus: false`). Honor no-focus requests. If authorized work needs focus, use a separate native call to focus only the identified dedicated window.
3. Use `action: { type: "page_return" }` to move the tab back inactive. For both moves, check `verified`, `browserWindowId`, `dispatched` and focus changes. Inspect fresh state if uncertain.

### Sign in on a linked tab

Reuse the existing session when possible. For an authorized sign-in:

1. **Identify the prompt.** Use page actions only for the site. Inspect browser controls and software passkey choosers separately with native Accessibility and choose the intended account. If local approval is pending, wait for success or expiry. Try the site’s authorized alternatives before asking the user to intervene. Only the user can complete a required biometric check.
2. **Enter a numeric one-time code privately.** In interactive Pi or Roam with private prompts, verify the HTTPS site (or local loopback page) and get a fresh `ref` for the intended top-level input with `page_read`. Call `macuse_act({ browserId, tabId, action: { type: "page_enter_code", target: { ref } } })` alone. The user checks the host in **Pi’s “Sign-in code: …” terminal prompt** or **Roam’s private drawer** and types into the masked field. In the terminal, press Enter to confirm or Escape to cancel. Never request a chat reply or use an external composer that may save drafts. Without this prompt, the user enters the code on the site.
3. **Verify the result.** Macuse rechecks the origin and field before filling. It doesn’t submit or return the code, but the site and its scripts can read or submit it immediately. Check a separate success indicator, not the filled field. Don’t capture or evaluate the code.

### Use Apple Events without an extension

For **Safari**, two settings let Macuse work in an existing tab, even when another tab is selected:

1. Open Safari. In Pi, run `/macuse-setup`, choose **Safari** and allow **Macuse Helper** to control Safari. Without Pi, approve the Automation request when you first ask for Safari tabs. Listing browser windows also needs [Accessibility](#granting-macos-permissions).
2. In **Safari → Settings → Advanced**, turn on [**Show features for web developers**](https://developer.apple.com/documentation/safari-developer-tools/enabling-developer-features). Then go to **Settings → Developer** and turn on [**Allow JavaScript from Apple Events**](https://developer.apple.com/documentation/safari-developer-tools/developer-settings).

For **Chrome or another scriptable Chromium browser** without the extension, approve Automation for that browser and choose **View → Developer → Allow JavaScript from Apple Events** if available.

**Check both settings.** Ask Pi to read the first link in a specific background tab without switching to it. If Pi can list tabs but can’t read a page, check **Allow JavaScript from Apple Events**. It lets apps with Automation access run scripts on pages, independently of a site’s own JavaScript setting.

**Without scripting**, Macuse can still read and edit accessible controls on Safari’s selected page, even in a background window. Accessibility alone won’t reach arbitrary inactive tabs. See [how to target a page and verify an edit](../../skills/macuse/SKILL.md#signed-in-browser-tabs).

## Granting macOS permissions

If you dismissed a request or see `permission_denied`, open **System Settings → Privacy & Security**. Grant access to **Macuse Helper** (`com.fitchmultz.macuse.helper`) there. Never edit the macOS permissions database directly.

- **Accessibility** lets Macuse list windows, inspect and control apps, and record workflows. The first request can finish before you approve it. If you dismiss the prompt, Macuse won’t automatically ask again for that build. After enabling access, ask Pi to list your Finder windows to check.
- **Screen & System Audio Recording** allows screenshots and text recognition (OCR), including display capture. If the helper still can’t capture after approval, ask Pi to restart it with `macuse_reset({ restart: true })`.
- **Automation → Macuse Helper** lists browsers separately. Enable the one you want to control via Apple Events. Linked profiles don’t need this permission. When requesting native tab details, specify `app` or `pid` to limit discovery to one browser.

### Checking or requesting access explicitly

For a quiet check in Pi, ask for `macuse_list({ includeWindows: false })` and look at `permissions`. This starts the helper if needed without requesting access.

From a [checkout](#install-and-reload), run `node tools/macuse-doctor.mjs --json` to check installation, signing, permissions and discovery without prompts. Add `--out .scratch/doctor` to save the report. If the command exits with code 1, check which test failed. For example, if only Screen Recording is missing, you can still work with app controls without taking screenshots or using OCR.

To request one permission, run the matching command from your checkout:

- **Accessibility:** `node tools/macuse.mjs call macuse_list '{"includeWindows":false,"promptAccessibility":true}'`
- **Screen Recording:** `node tools/macuse.mjs call macuse_list '{"includeWindows":false,"promptScreenCapture":true}'`
- **Safari Automation** (open Safari first): `node tools/macuse.mjs call macuse_list '{"includeWindows":false,"app":"com.apple.Safari","promptAutomation":true}'`

Each JSON object is the input to `macuse_list`. An explicit `true` requests only the selected permission, even with automatic requests off. Use `promptAccessibility: false` or `promptAutomation: false` to suppress that request. In contrast, adding `--prompt` to the doctor requests all three, including Automation for **every running supported browser**.

For unattended use, set `MACUSE_NO_PERMISSION_PROMPT=1` before starting the client. Automatic requests are already off in CI, Node tests and direct helper launches without LaunchServices. macOS can still show a separate private window picker alert on capture for each new app path, even with Screen Recording granted.

## Install and reload

For the **CLI, Antigravity, MCP or a local Pi installation**, clone the repository and install its runtime dependencies:

```bash
git clone https://github.com/fitchmultz/macuse.git
cd macuse
npm ci --omit=dev --ignore-scripts
```

Run the `node` commands in this guide from that `macuse` folder.

To print a client configuration, run `node tools/macuse-config.mjs cursor --pretty`. Substitute `antigravity`, `claude-desktop`, `claude-code`, `codex` or `generic` as needed. See [MCP and Antigravity setup](cursor-mcp-setup.md) to merge it with your existing configuration.

To use this checkout in Pi instead of the Git package, run `node scripts/prepare.mjs` to build the extension, then `pi install "$PWD"` from that folder and start `pi`.

**To update a checkout on `main`**, run these commands in the same folder, then restart Pi or your MCP server if it’s running:

```bash
git pull --ff-only
npm ci --omit=dev --ignore-scripts
```

For local Pi installs, run `node scripts/prepare.mjs` again after each update. CLI, MCP and Antigravity installs do not need this step.

**Contributing to Macuse?** Use `npm ci --ignore-scripts` instead of the `--omit=dev` command for both installation and updates. This includes the development tools. Contributors also need `npm@12.2.3`, `shellcheck` and `actionlint`. After editing the extension, run `npm run build` before Pi’s `/reload`. Restart after dependency or native Swift changes.

## CLI and session lifetime

Inspect the tools or list just your displays without requesting window access:

```bash
node tools/macuse.mjs tools --pretty
node tools/macuse.mjs call macuse_list '{"includeDisplays":true,"includeWindows":false,"includeApps":false}'
```

You can pass a file instead of inline JSON. For example, save `{"app":"TextEdit","windowTitle":"Report.txt"}` as `observe-args.json`. With that document open, run `node tools/macuse.mjs call macuse_observe --file observe-args.json`.

Each `call` starts a new session. To reuse an observation or keep a workflow recording active, run `node tools/macuse.mjs session` and send one JSON object per line. For example, with `Report.txt` open in TextEdit:

```jsonl
{"tool":"macuse_observe","input":{"app":"TextEdit","windowTitle":"Report.txt"}}
{"tool":"macuse_act","input":{"app":"TextEdit","windowTitle":"Report.txt","allowFocus":false,"action":{"type":"read_text","ref":{"role":"AXTextArea"}}}}
```

Each request returns one JSON result. The second reads the document into `structuredContent.steps[0].text` without using the keyboard or clipboard. It expects one matching text area. See [how to transform text and verify it in another app](../../skills/macuse/SKILL.md#link-actions-across-apps-in-pi).

A client disconnects after five idle minutes unless it’s recording, then reconnects on the next request. Set `MACUSE_IDLE_TIMEOUT_MS` to change the timeout or `0` to disable it. A disconnect clears that session’s snapshots and ends its recording. Restarting the shared helper with `macuse_reset({ restart: true })` affects all connected clients. For a separate process per client, set `MACUSE_ISOLATED_HELPER=1`.

### Diagnose focus changes

Run either command from a [checkout](#install-and-reload), or replace `node tools/macuse.mjs` with `macuse` if it’s on your `PATH`:

```bash
node tools/macuse.mjs focus
node tools/macuse.mjs focus --last 10m
```

Both write timestamped JSON Lines to standard output on this Mac. Redirect to a local file to keep a trace. If the reader falls behind, a `dropped` event counts missed notifications or action markers. This opt-in CLI diagnostic is separate from agent tools and workflow recording. It doesn’t capture keystrokes, control values, window titles, URLs, page content, clipboard contents or screenshots.

- **Live:** `macuse focus` watches until you press Ctrl+C. Without Accessibility access, macOS observations are limited to app activations and the frontmost app. Macuse won’t prompt. With access, compare the keyboard recipient (app, window ID, control role and anonymous sequence number) with the pointer target. Macuse also watches for window and sheet events in the frontmost app and in running Chrome and Brave apps, even in the background. Updated Macuse clients emit separate action markers with their process ID (PID).
- **History:** `macuse focus --last 10m` reads only WindowServer events from the last ten minutes of the [macOS unified log](https://developer.apple.com/documentation/os/viewing-log-messages). These can show the frontmost app, window ordering and the reason macOS reported. Some events also identify the app receiving keyboard input. Window order alone doesn’t establish keyboard focus. History can’t recover past pointer targets or focused controls.

For example, if dictation lands in the wrong app:

1. In history, find `StealKeyFocusReturningID` and `ReleaseKeyFocusWithID`. A dictation utility can temporarily receive keyboard input while another app stays frontmost. Did `frontmost.app` change before the utility released the keyboard?
2. For a live trace, compare `keyboard` and `pointer` in `initial` and `sample` rows. An `AXSheetCreated` event identifies the app that opened a dialog. A background Save dialog alone doesn’t mean the browser took the keyboard.
3. Match Macuse `start` and `end` rows by `clientPid` and `batchId`. Check what happened **after** the action too: pressing a browser toolbar button can open a popover and move focus after the call returns. Timing alone doesn’t prove cause. `null` or a gap means unknown, not unchanged.

### Target a window or control

- **By title:** `windowTitle` matches exactly. Use `windowTitleMatchMode: "prefix"` or `"contains"` for a unique, case-sensitive partial match. After a tab switch, Macuse rechecks a previously seen window by title or `windowId` without switching back. An unseen inactive tab may be inaccessible.
- **From an observation:** Use `window.windowId` and pass `snapshotId` at the top level of `macuse_act` for a string reference like `ref: "e2"`. Image-only observations (`includeAx: false`) don’t provide snapshots or Accessibility references. If a reference is stale or mismatched, [observe again](../../skills/macuse/SKILL.md#core-loop).
- **As controls appear:** Use a live reference like `ref: { role: "AXButton", text: "Save" }`. For a label drawn on screen, `action: { type: "click", ref: { ocr: "Continue" } }` requires Screen Recording. Check the result with `ocrAfter: true` or a fresh observation.
- **In a row:** Add `within: { role: "AXRow", text: "Staging" }` to a button reference and the `element_*` condition that checks it. A neighboring cell can supply the row name. If `read_rows` found Staging at index 23, `select_rows` with `rowRefs: [{ index: 23, text: "Staging" }]` checks that position before selecting. Omit the index to find a unique name. Omit `ref` for a single outer table or outline; specify it for nested or multiple tables. See [repeated controls and tables](../../skills/macuse/SKILL.md#repeated-controls-and-tables).
- **Blank or missing cells:** `where: [{ column: "Owner", text: "" }]` matches an explicitly empty value, never a missing or redacted one. If a table omits its width and you didn’t request specific columns, a sparse row can return `columnIndices`. Pair each `cells[i]` with `columnIndices[i]` for its original zero-based column.
- **Between windows:** Pin the source with `windowId` and set `toWindowId` on the [drag](../../skills/macuse/SKILL.md#drag-and-verify). Each endpoint uses its own window’s coordinates. Without a separate destination, `toX` and `toY` can extend beyond the source. When Macuse can route events to the source window, `auto` tries the drag in the background without moving your pointer. Some apps ignore it or take focus themselves. Check the destination and `userFocusChanged` before deciding what to do next. For an intentional foreground drag, use `delivery: "session"` with top-level `allowFocus: true`.

### Check browser tabs from the CLI

For **linked profiles**, omit `pid`. Set `app` to `Brave` or `Chrome` to filter by browser, or omit it for both. Exclude native windows to avoid requesting Accessibility or Automation just to find a tab:

```bash
node tools/macuse.mjs call macuse_list '{"includeBrowserTabs":true,"includeWindows":false,"includeApps":false,"query":"example.org"}'
```

Replace `example.org` with part of a tab’s title or URL, or omit `query` to list all linked tabs. In `structuredContent.browsers[]`, pair `browserId` with the matching `tabs[].tabId`. List again after reconnecting: `browserId` identifies a connection, not a permanent profile. Only linked profiles support `page_open` (opens an inactive tab), `page_navigate` and `page_close` (inactive tabs only).

Check that profile’s `supportedActions` before batching steps, especially `page_scroll`, `page_press` and `page_upload`. A site can upload attached files immediately. If support is missing or unconfirmed, Macuse returns `unsupported_action` before any step runs.

For a same-origin iframe, include `frame: ["iframe#editor"]` on each step that targets its contents, including `page_wait`, `page_scroll`, `page_press` and `page_upload`. If the frame loads late, wait for a control inside it before acting.

Attach multiple files to one input with `paths` in a single `page_upload`. A second call replaces the selection. On links that support splitting requests, large fills and uploads can span multiple [Chrome native messages](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging). The local link accepts up to 64 MiB per encoded request, including JSON and base64. That leaves **less than 48 MiB** for file contents. Older extensions without this support must fit the request into one 1 MiB message. Sites and clients can impose smaller limits.

`extensionVersion` is the running extension’s reported version. `versionSkew` is `true` if it differs from the expected release for that `installation`, `false` if it matches and `null` if either version or the edition is unknown. The Store extension, unpacked extension and Macuse package have separate release versions. `versionSkew` is informational; only `supportedActions` determines which actions the profile supports.

If a built-in action is missing, check `installation` (`store`, `unpacked` or `unknown`), [update the right edition](#helper-installation-and-updates) and list again. If the edition is unknown, check the profile’s extensions page. Custom `page_eval` requires `pageEvalAvailable: true` on an unpacked install.

For **Apple Events**, discover the window first. Replace the sample numbers in the second command with `windows[].windowId` and that window’s `browser.tabs[].index` from the first result. Safari’s index starts at one. For Chromium, prefer the scripted `tabId` instead of `tabIndex`.

```bash
node tools/macuse.mjs call macuse_list '{"app":"Safari","includeBrowserTabs":true,"query":"example.org"}'
node tools/macuse.mjs call macuse_act '{"windowId":418,"tabIndex":3,"allowFocus":false,"action":{"type":"page_read","format":"links"}}'
```

Apple Events works with existing tabs and synchronous expressions only. Don’t mix its identifiers with those from `browsers[]`. Chromium requires an on-screen standard window for Apple Events. For a minimized window, use a linked profile instead of bringing it forward. Neither route can guarantee access to browser settings pages, suspended tabs, cross-origin frames or controls that require a real gesture.

## Tools

Pi exposes five tools by default. The CLI, Antigravity and MCP also expose all three recording tools directly.

- `macuse_list` finds apps, windows, sheets, popovers, tabs and displays and reports permissions.
- `macuse_observe` inspects a window, menu, menu bar extra, Dock, notification, display or clipboard. It can return Accessibility data, screenshots, OCR, changes since a previous observation or clipboard types.
- `macuse_act` runs actions in order. By default, `allowFocus: false` blocks native focus fallback and foreground input. Apps, dialogs, `focus_element`, `navigate_url` and scripts can still change focus. A focus change alone isn’t a failure. Verify the result and continue.
- `macuse_wait` waits for a window, title, URL, sheet, popover or element. Set `timeoutMs` (default 10 seconds) and optionally `intervalMs`. Combine alternatives with `anyOf` in priority order. Inside a batch, put `{ type: "wait", condition }` before the dependent step. A timed-out step returns `verification_failed` and skips later steps.
- `macuse_reset` clears snapshots without undoing app changes.

For screenshots on observe, act or wait, set `showsCursor: true` to include the pointer. `maxImageDimension` limits the longest side (default 1920 pixels). If you wait for an error or a window closing, Macuse can capture the error. If `window_absent` wins, there’s no screenshot, OCR result or file to save.

Keep `page_*` actions pinned to one tab. Don’t substitute the selected tab or foreground input. Use a separate native call for browser controls such as **Reload** on the extensions page or a [sign-in chooser](#sign-in-on-a-linked-tab).

In Pi, use `tool_search`, `codemode` or explicit tool selection for `macuse_record_start`, `macuse_record_status` and `macuse_record_stop`. Recording saves Accessibility steps locally with password redaction, not video. `maxDurationSec` defaults to 1800 (30 minutes). Recordings, screenshots and clipboard reads can still include private content.

Older callers can still pass `allowMutating` and `safetyNote`; `macuse_record_start` still accepts the optional legacy `allowRecording` flag. None is required. If a check fails after an action, inspect `dispatched`, `outcome` and the current app state. Don’t automatically repeat a dispatched action or one with `unknown_outcome`.

### Selecting tools in the Pi SDK

To override a saved selection, call `setActiveToolsByName` **after** `bindExtensions`. This example selects just the five core tools:

```ts
const selected = ["macuse_list", "macuse_observe", "macuse_act", "macuse_wait", "macuse_reset"];
const { session } = await createAgentSession({ ...options, tools: selected });
await session.bindExtensions(bindings);
session.setActiveToolsByName(selected);
```

Host allowlists, exclusions, `defaultTools` and `toolExposure` still apply. If your host doesn’t enable `tool_search` or `codemode`, select the recording tools explicitly to use them.

## Troubleshooting

- **Helper download failed:** Check access to [GitHub Releases](https://github.com/fitchmultz/macuse/releases). Retry a read-only request in Pi or run `node tools/macuse-doctor.mjs` from your checkout.
- **`permission_denied`:** Check [the permission for your task](#granting-macos-permissions). For a scripted page, check [the browser’s JavaScript setting](#use-apple-events-without-an-extension) too. A tab list can come from Accessibility even when scripting is off.
- **`focus_required`:** For native controls, try Accessibility or window-targeted events first. If you’ve ruled out focus changes, stay in the background. Otherwise, an agent can set `allowFocus: true` at the top level of `macuse_act` without asking separately when authorized work needs brief foreground access.
- **SDL3 and FreeRDP:** Set `allowFocus: true` with `delivery: "auto"` (default) or `"session"` for keyboard input to an unfocused SDL3 window and for pointer actions (`click`, `mouse_down`, `mouse_up`, `drag` or `hover`) in `sdl-freerdp`. Screenshots and OCR with `macuse_observe`, `macuse_wait` and window-targeted `scroll` still work in the background. For text-only background input, launch `sdl-freerdp` with `/kbd:pipe:<fifo>` and write to that pipe.
- **`unknown_outcome` after `page_open` or `page_navigate`:** Inspect the returned `tabId` with `page_read` on the same link before doing anything else. Don’t automatically retry, switch tabs or take focus. Verify the expected page content. Neither a requested or pending URL nor a browser error page proves the site loaded. Never bypass site protections. Set navigation `timeoutMs` on `macuse_act`, not on the navigation step. `page_wait` accepts its own `timeoutMs`.
- **New Brave tabs stay blank but existing tabs work:** A [Brave update on macOS](https://github.com/brave/brave-browser/issues/59560) can remove the running version’s framework, preventing new renderer processes from starting. A timeout alone doesn’t establish this. If confirmed, save your work, fully quit Brave and reopen it. Reloading the extension won’t restore the renderer. List tabs again and inspect the restored tab if present.
- **Missing extension actions:** Check `supportedActions` and `extensionVersion` in `macuse_list`, not the toolbar icon. A `null` version means unknown. For an older worker, [update or reload the extension](#helper-installation-and-updates) and list again.
- **`capture_unavailable`:** Restore a minimized window or move it onto an active display. Macuse rejects scaled thumbnails.
- **`unable to find utility "swiftc"`:** Unset `MACUSE_HELPER_SIGN_IDENTITY` to use the signed release. Only a source build needs Swift.

### Building from source (developers only)

To test changes to `native/*.swift`, install Xcode Command Line Tools with `xcode-select --install`. Set `MACUSE_HELPER_DIR` to a separate, stable development directory and `MACUSE_HELPER_SIGN_IDENTITY` to a local signing identity or `-` for ad-hoc signing. A persistent identity avoids repeated permission requests after rebuilds. Unset both variables to return to the standard release installation.

`npm run validate:live-fixture` skips screenshots and OCR by default. Run `npm run validate:live-fixture -- --with-capture` only on a dedicated test desktop, never on someone’s active desktop. Use one fixed app path and a persistent signing identity, replacing builds in place one at a time. For process isolation, set `MACUSE_ISOLATED_HELPER=1` rather than changing the app path.
