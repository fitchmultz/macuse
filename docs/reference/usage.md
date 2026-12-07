# Tool and session reference

`macuse` exposes eight native macOS tools across Pi, CLI, and MCP.

## Tool selection

- **Pi (macOS):** `macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, and `macuse_reset` start active by default; `macuse_record_start`, `macuse_record_status`, and `macuse_record_stop` register as `deferred` (reach them via `tool_search` or `codemode`; `macuse` activates a registered `tool_search` unless removed on the branch, while Pi's `toolExposure` and allowlists remain binding). Slash commands: `/macuse-status`, `/macuse-stop`, `/macuse-reset`. Off macOS, nothing is registered.
- **MCP & CLI:** All eight tools are exposed directly; `MacuseHelper.app` launches lazily on first call.

## Structured results

All eight tools publish an `outputSchema` returned in MCP `structuredContent` and directly from Pi codemode `tools.macuse_*()`, carrying `isError`, `error`, `dispatched`, `outcome`, `steps`, `completedCount`, `totalCount`, and `savedImage` even on failure (`null` when inapplicable; never auto-replay a `dispatched` or `unknown` outcome).

- **Pi codemode images:** `const res = await tools.macuse_observe({ windowId: 412, screenshot: true }); if (res.image) image(res.image);` (also on `macuse_act` and `macuse_wait`).
- **MCP stdio budgeting:** Image bytes travel in the `content` image block while metadata lives in `structuredContent`. Near the stdio limit, `tools/macuse-mcp.mjs` trims duplicate text and, if still oversized, omits inline images/verbose details and sets `structuredContent.mcpNotice` while preserving `dispatched`, `outcome`, and `steps`.

## 1. `macuse_list`

List running `.regular`/`.accessory` apps (Dock, Control Center, Notification Center, Menu Bar extras, Spotlight), AX windows/sheets/popovers, displays, and permissions.

| Parameter             | Type    | Default | Notes                                                                                                                                                                |
| --------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `includeApps`         | boolean | `true`  | Include app `pid`, `name`, `bundleId`, `path`, `windowCount`.                                                                                                        |
| `includeWindows`      | boolean | `true`  | Include `AXWindow`, `AXSheet`, and `AXPopover` entries with distinct `windowId`s sorted by `zOrder` (`role`, `parentWindowId`); `unavailable` lists unreadable PIDs. |
| `includeDisplays`     | boolean | `false` | Include displays (`displayId`, `frame`, `visibleFrame` in global top-left logical points, `scaleFactor`, `isMain`).                                                  |
| `includeMinimized`    | boolean | `true`  | Include minimized windows.                                                                                                                                           |
| `app` / `pid`         | str/int | —       | Filter to one app (bundle ID, path, or localized name) or PID.                                                                                                       |
| `promptAccessibility` | boolean | `false` | Prompt for Accessibility if `Macuse Helper` is untrusted.                                                                                                            |
| `promptScreenCapture` | boolean | `false` | Prompt for Screen Recording if ungranted.                                                                                                                            |
| `promptAutomation`    | boolean | `false` | Prompt Automation consent for running supported browsers (reports `permissions.automation` or `automationError`).                                                    |
| `includeBrowserTabs`  | boolean | `false` | Include `browser` tab/URL metadata on supported browser windows.                                                                                                     |

## 2. `macuse_observe`

Inspect a window/sheet/popover, app menu bar, display, non-window AX surface, or clipboard item.

| Parameter                                            | Type    | Default              | Notes                                                                                                                                                                                                                                    |
| ---------------------------------------------------- | ------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `windowId`                                           | integer | —                    | Exact window target (required for `AXSheet`/`AXPopover`).                                                                                                                                                                                |
| `pid` / `app`                                        | int/str | —                    | Single non-minimized top-level `AXWindow` (`ambiguous_target` if multiple).                                                                                                                                                              |
| `displayId`                                          | integer | main                 | Display target (`scope: "display"` without ID uses main display).                                                                                                                                                                        |
| `scope`                                              | string  | `"window"`           | `"window"`, `"menubar"`, `"display"`, `"extras"`, `"dock"`, `"notifications"`, `"menus"`, or `"clipboard"`.                                                                                                                              |
| `includeAx`                                          | boolean | `true`               | Walk AX tree and retain `snapshotId` (`e1..eN`; 16 snapshots retained per session).                                                                                                                                                      |
| `includeBrowserMetadata`                             | boolean | `false`              | Return `window.browser` (`source: "applescript"                                                                                                                                                                                          | "ax"`, `url`, `urlSource`, `webAreaUrls`, `tabs`, `automationPermission`, `automationHint`, `automationError`; scans up to 4,000 chrome nodes, stops at `AXWebArea`). See [separate browser windows](../../skills/macuse/SKILL.md#use-a-separate-browser-window). |
| `compact`                                            | boolean | `true`               | Collapse anonymous single-child `AXGroup`/`AXSplitGroup`/`AXScrollArea` wrappers.                                                                                                                                                        |
| `interactiveOnly`                                    | boolean | `false`              | Keep interactive controls (plus selectable/disclosable `AXRow`/`AXCell`/`AXOutlineRow` items).                                                                                                                                           |
| `includeBounds`                                      | boolean | `false`              | Include logical `frame` on elements and `axText`.                                                                                                                                                                                        |
| `query` / `role` / `matchMode`                       | string  | `"contains"`         | Case-insensitive `query` (`contains`                                                                                                                                                                                                     | `exact`                                                                                                                                                                                                                                                           | `prefix`) and/or exact `AXRole` filter. |
| `rootRef` + `snapshotId`                             | string  | —                    | Scope walk (or `textRange` / `cropRef`) to a prior snapshot's element.                                                                                                                                                                   |
| `textRange`                                          | object  | —                    | Read UTF-16 `{ location, length }` slice from `rootRef` via `AXStringForRange` (`window` scope only; refuses secure fields with `permission_denied`).                                                                                    |
| `diffFromSnapshotId`                                 | string  | —                    | Diff fresh `window`/`menubar` walk against retained baseline with matching projection/root; returns `diff: { fromSnapshotId, baselineTruncated, added, removed, removalsUnknown, changed }` (`removalsUnknown: true` on scan `timeout`). |
| `maxDepth` / `maxElements`                           | integer | `24`(`48`) / `600`   | Depth (`1`–`60`; `48` when filtered) and element cap (`1`–`2000`). Reports `visitedCount`, `truncated`, and `truncatedReasons` (`max_elements`, `visit_limit`, `max_depth`, `timeout`, `ax_error`).                                      |
| `enableManualAX`                                     | boolean | `false`              | Force `AXManualAccessibility` (auto-enabled on empty Chromium/Electron `AXWebArea`).                                                                                                                                                     |
| `screenshot`                                         | boolean | `false`              | Occlusion-proof `ScreenCaptureKit` capture without raising (`showsCursor = false`).                                                                                                                                                      |
| `cropRef` / `cropRect`                               | str/obj | —                    | Crop to prior window ref + `snapshotId` (unchanged window frame) or logical `{ x, y, width, height }`; `screenshot.cropRect` reports clipped region.                                                                                     |
| `annotate`                                           | boolean | `false`              | Draw interactive ref badges on window captures (`marksDrawn`, `marksOmitted`; requires `includeAx: true`).                                                                                                                               |
| `screenshotFormat` / `Quality` / `maxImageDimension` | —       | `jpeg`/`0.85`/`1920` | `"jpeg"                                                                                                                                                                                                                                  | "png"`, quality `0.1`–`1`, max px `256`–`4096`.                                                                                                                                                                                                                   |
| `ocr`                                                | boolean | `false`              | Unannotated Vision OCR (`.accurate`); `frame`/`center` use full-target top-left logical points even when cropped.                                                                                                                        |
| `saveImagePath` / `timeoutMs`                        | str/int | — / `10000`          | Private `0o600` non-overwriting file export; optional RPC/scan deadline (`>= 1` ms).                                                                                                                                                     |

- **Role metadata:** Non-secure text controls report `characterCount`, UTF-16 `selectedRange`, and `selectedText` (up to 200 code units, `selectedTextTruncated`); secure fields redact all value/range fields. `AXTable`/`AXOutline` report `rowCount`/`columnCount`; `menubar`/`menus` items report `cmdChar`/`cmdModifiers`/`cmdVirtualKey`/`cmdGlyph`.
- **Non-window AX scopes (`extras`, `dock`, `notifications`, `menus`):** AX-only (reject `windowId`, `displayId`, captures, crops, annotations, diffs, and browser metadata; `dock` and `notifications` also reject `app`/`pid`).
- **Clipboard (`scope: "clipboard"`):** Pass `clipboard: { format: "text"|"html"|"fileURLs"|"rtf"|"png", itemIndex?, outputPath? }` + `safetyNote` (`rtf`/`png` require a new local `outputPath` and return `artifact`; text/HTML/URLs return `clipboardData` plus `changeCount`, `itemCount`, and `accessBehavior`).

## 3. `macuse_act`

Execute `action` or `actions` (1–25 steps, never both). Requires `allowMutating: true` and non-empty `safetyNote`. Optional top-level parameters: `windowId`/`pid`/`app`, `snapshotId` (required for refs), `allowFocus` (`false`), `settleMs` (`0`–`5000` ms quiet wait capped at 2× duration, reporting `settle.reason`: `quiet`|`deadline`|`timer_only`), `observeAfter`, `observeOptions` (same filter/capture keys as `macuse_observe` on the batch's own target/scope; AX keys imply `observeAfter: true`, crop/annotate keys imply `screenshotAfter: true`), `screenshotAfter`, `ocrAfter`, `screenshotFormat`, `screenshotQuality`, `maxImageDimension`, `saveImagePath`, `timeoutMs`.

### Supported action types (27)

| Category                  | `type`                                              | Fields                                                                          | Contract                                                                                                                                                                                                              |
| ------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pure AX**               | `press` / `action`                                  | `ref` (`+ name`)                                                                | `AXPress` or listed action; zero cursor/focus change.                                                                                                                                                                 |
|                           | `set_value`                                         | `ref`, `value`, `verify?` (`exact`                                              | `normalized`                                                                                                                                                                                                          | `changed`       | `none`)                                                                                                                                                       | Replaces `AXValue` and verifies readback (`exact` tolerates `\uFEFF`/`\u200B` and `\r\n`→`\n` in `AXWebArea`; `AXSecureTextField` checks character count only with `secure: true`, `actualRedacted: true`). |
|                           | `set_selected_text`                                 | `ref`, `text`                                                                   | Replaces `AXSelectedText` without reading back plaintext.                                                                                                                                                             |
|                           | `set_selected_range`                                | `ref`, `location`, `length`                                                     | Sets UTF-16 `AXSelectedTextRange` with exact readback; refuses secure fields.                                                                                                                                         |
|                           | `select_rows`                                       | `ref`, `rowRefs` (`[]` clears)                                                  | Sets `AXSelectedRows` (or per-row `AXSelected`) and verifies `CFEqual` readback.                                                                                                                                      |
|                           | `set_disclosing`                                    | `ref`, `disclosing`                                                             | Expands/collapses outline row (`AXDisclosing`) with exact readback.                                                                                                                                                   |
|                           | `focus_element` / `scroll_to_visible`               | `ref`                                                                           | Sets `AXFocused = true` / performs `AXScrollToVisible`.                                                                                                                                                               |
| **Menu**                  | `select_menu`                                       | `path` (`>= 2` titles; `...` matches `…`)                                       | Presses localized menu command on pinned window (`focus_required` if unroutable without focus; reports `matchedPath`, `verified: false`).                                                                             |
| **Quartz pointer**        | `click`                                             | `ref` or `x,y`, `button?`, `clickCount?`, `modifiers?`, `durationMs?`           | Window-local `postToPid`, zero cursor warp. Left click on non-key window of _frontmost_ app requires `allowFocus: true`; remote file-picker sheets return `unsupported_action`.                                       |
|                           | `drag`                                              | `fromRef`/`fromX,fromY`, `toRef`/`toX,toY`, `modifiers?`, `durationMs?` (`150`) | Window-local drag; same frontmost non-key & remote-sheet guards as `click`.                                                                                                                                           |
|                           | `scroll`                                            | `ref` or `x,y`, `direction` (`up`                                               | `down`                                                                                                                                                                                                                | `left`          | `right`), `amount?` (`120`), `modifiers?`                                                                                                                     | Window-local pixel scroll (`unsupported_action` on remote sheets).                                                                                                                                          |
| **Keyboard & paste**      | `type`                                              | `text`, `ref?`                                                                  | Unicode via `keyboardSetUnicodeString`; `focus_required` if another window is key (unless `allowFocus: true`) or `ref` ≠ `AXFocusedUIElement` (remote sheets require host frontmost + sheet key).                     |
|                           | `key`                                               | `key`, `modifiers?`, `durationMs?`                                              | Named keys (`return`, `tab`, `space`, `backspace`, `forwarddelete`, `escape`, arrows, `home`, `end`, `pageup`, `pagedown`, `f1`–`f12`) or ANSI char; modifiers `cmd`, `shift`, `alt`, `ctrl`, `fn`. Same focus guard. |
|                           | `paste`                                             | `text`, `format?` (`text`                                                       | `md`                                                                                                                                                                                                                  | `html`), `ref?` | Backs up `NSPasteboard.general`, Cmd+V, restores after 150 ms (or on disconnect/`SIGTERM`) if `changeCount` matches (`pasteboardRestored`). Same focus guard. |
| **App & window**          | `launch_app`                                        | `app`, `activate?` (`false`), `newInstance?` (`false`)                          | Launches by running app, `.app` path, bundle ID, or name; returns `pid` + `app`.                                                                                                                                      |
|                           | `window_move` / `window_resize` / `window_minimize` | `x,y` / `width,height` / `minimized?` (`true`)                                  | Sets `AXPosition` / `AXSize` / `AXMinimized`.                                                                                                                                                                         |
|                           | `window_close`                                      | `confirmSheet?` (`false`)                                                       | Presses AX close button; reports `closed`, `verified`, and any `blockingSheet` (`confirmSheet: true` only presses a single explicit Close/Leave button on an `AXSheet`, never popovers or generic OK/Confirm).        |
|                           | `window_focus`                                      | —                                                                               | Requires `allowFocus: true`; activates, raises, sets `AXMain`, and verifies key focus.                                                                                                                                |
| **Clipboard & Browser**   | `clipboard_write`                                   | `items` (nonempty array of `{ text?, html?, rtfPath?, pngPath?, fileURL? }`)    | Persistently replaces clipboard without backup.                                                                                                                                                                       |
|                           | `navigate_url`                                      | `url`, `newTab?` (`false`)                                                      | Scripted navigation on pinned Safari/Chromium window (requires Automation consent; `verified: false`).                                                                                                                |
| **Workspace & Shortcuts** | `open_url` / `open_file`                            | `url` (`+ windowId?, newTab?`) / `path`, `application?`                         | Without action-level `windowId`, opens globally without activation (targetless global-only batches disallow post-action capture/`settleMs` unless `launch_app` is included).                                          |
|                           | `run_shortcut`                                      | `shortcut`, `inputPaths?`, `outputPath?`, `outputType?`                         | Runs `/usr/bin/shortcuts`; publishes private `0o600` non-overwriting `artifact`.                                                                                                                                      |
| **Timing**                | `sleep`                                             | `ms` (`0`–`5000`)                                                               | In-batch delay; prefer `macuse_wait` for async UI.                                                                                                                                                                    |

Non-window surface snapshots (`extras`, `dock`, `menus`) allow `press`, `action`, and `sleep`; `notifications` also allows `set_value`, `set_selected_text`, `focus_element`, and `scroll_to_visible`.

## 4. `macuse_wait`

Poll + AX-notification wait without mutating state. Parameters: `windowId`/`pid`/`app`, `snapshotId`, `scope` (`window` default, `extras`, `dock`, `notifications`, `menus`), required `condition`, `timeoutMs` (`10000`, `1`–`120000`), `intervalMs` (`150`, `50`–`5000`), `includeAx` (`true`), `screenshot` (`false`), `screenshotFormat`, `screenshotQuality`, `maxImageDimension`, `ocr` (`false`), `saveImagePath`.

Condition `kind`s (11):

- `window_present` / `window_absent` (pass parent `windowId` + `role: "AXSheet"|"AXPopover"` for child surfaces; `window_absent` rejects capture/OCR/`saveImagePath`).
- `title_contains` / `document_contains` (substring `text`).
- `window_title` / `window_url` (window-only non-empty `text` with case-sensitive `matchMode`: `"contains"` default, `"exact"`, `"prefix"`; `window_url` uses AX-only `AXDocument`/`AXWebArea` without AppleEvents prompts).
- `element_present` / `element_absent` / `element_value` (`value`) / `element_enabled` (match `role`, exact `title`, `text` + case-sensitive `matchMode`, or direct `ref` + `snapshotId`; `element_absent` requires a non-truncated scan).
- `anyOf` (`conditions`: 2–10 leaf conditions, no nesting; single shared AX pass per poll; returns lowest-index `matchedIndex` + `matchedCondition` or `timedOut: true` with truncation diagnostics).

## 5. `macuse_reset`

`{ "restart": false }` cancels queued/active session calls and clears held snapshots while leaving any active recording running; `{ "restart": true }` ends any recording and restarts `MacuseHelper.app`. Never undoes GUI actions.

## 6. Workflow recording

Use one persistent Pi, MCP, or `macuse session` process:

1. `macuse_record_start`: `{ allowRecording: true, safetyNote, maxDurationSec?: 1..1800 }` (requires explicit user authorization + Accessibility; returns `already_recording` if active).
2. `macuse_record_status`: `{}` — active state, session ID, counts, elapsed ms, and paths.
3. `macuse_record_stop`: `{}` — finalizes private `0o700` `macuse-recordings/<sessionId>/` (`0o600` `events.jsonl`, `steps.json`, `session.json`; `stopReason`: `requested`|`disconnect`|`duration_limit`, `enrichmentIncomplete`). Read `stepsPath` when `previewTruncated: true`, and resolve recorded roles/titles in a fresh `macuse_observe` before acting.

Opt-in live probe (only when authorized): `MACUSE_TEST_RECORDING_LIVE=1 node --test tools/tests/recorder-live.test.mjs`.

## Screenshots, `saveImagePath`, and fixture validation

`saveImagePath` resolves relative to the active Pi cwd (`MACUSE_CWD` in MCP; `~` expands), implies screenshot capture (`screenshotFormat: "png"|"jpeg"`), writes mode `0o600` with `flag: "wx"`, verifies PNG/JPEG headers and SHA-256, and populates `savedImage`. Vision-capable OpenAI Responses models restore original image bytes via `lib/pi-images.mjs` when Pi resized a retained output.

Two-window live fixture: `npm run validate:live-fixture` (skips capture by default; pass `-- --with-capture` with Screen Recording granted).

## Native error codes

| Error code                           | Meaning & recovery                                                                                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permission_denied`                  | Missing Accessibility/Screen Recording/gate or secure-field `textRange` → grant `Macuse Helper` in System Settings (`macuse_reset({ restart: true })` after Screen Recording) or pass valid gates. |
| `already_recording`                  | Active recording exists → check `macuse_record_status` or stop when done.                                                                                                                          |
| `ambiguous_target`                   | Multiple apps/windows matched → pin one `pid` or `windowId` from `error.details`.                                                                                                                  |
| `target_not_found`                   | Target missing → recheck with `macuse_list`.                                                                                                                                                       |
| `stale_snapshot` / `target_changed`  | Evicted/unknown `snapshotId`/`ref` or drifted birth token/window/document/frame/pasteboard → re-observe with `macuse_observe`.                                                                     |
| `focus_required`                     | Action would leak or change key focus without `allowFocus: true` → use Rung 1 AX, `agent_browser`, or authorized `allowFocus: true`.                                                               |
| `capture_unavailable`                | Minimized/off-display/thumbnail window, empty crop, or 10s timeout → unminimize/move onto display or fix crop.                                                                                     |
| `unsupported_action`                 | Disabled/non-settable control, remote-sheet pointer action, or secure-field `set_selected_range` → use listed AX actions or hand off credentials.                                                  |
| `invalid_argument` / `action_failed` | Schema/bounds error or AX/CGEvent/activation failure → inspect error and live state.                                                                                                               |
| `verification_failed`                | Readback mismatch (`error.details.actual` or `actualRedacted`) or unverified `focusWindow` → inspect state; use `verify: "normalized"                                                              | "changed" | "none"` for reformatted fields. |
| `unknown_outcome`                    | AX `.cannotComplete`, pasteboard restore error, or post-write disconnect/timeout → re-observe with `macuse_observe`; **never** auto-replay.                                                        |

## CLI and session mode

```bash
node tools/macuse.mjs tools --pretty
node tools/macuse.mjs call macuse_list '{"includeDisplays":true}'
node tools/macuse.mjs call macuse_observe --file .scratch/observe-args.json
node tools/macuse.mjs session <<'EOF'
{"tool":"macuse_list","input":{"app":"Activity Monitor","includeApps":false}}
{"tool":"macuse_observe","input":{"app":"Activity Monitor","interactiveOnly":true}}
EOF
```

Separate `macuse call` invocations start separate helpers and cannot share `snapshotId`s; use `macuse session`, Pi, or MCP for multi-step flows.
