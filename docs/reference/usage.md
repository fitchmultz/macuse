# Tool and session reference

`macuse` v1.0 exposes eight native macOS tools across Pi, CLI, and MCP. Five are active by default in Pi; the three recorder tools are deferred.

## Tool selection

In Pi on macOS:

- The five main tools start active by default. Reach deferred tools with `tool_search` or `codemode`. Macuse activates the host's `tool_search` when needed and available, unless it was explicitly removed on the branch. Pi's tool exposure and allowlists still apply.
- Off macOS, the Pi extension registers no tools, commands, or prompt guidance.
- Pi slash commands: `/macuse-status` (inspect helper status without starting it), `/macuse-stop` (stop this session's helper), `/macuse-reset` (clear held snapshots without undoing GUI actions).

In MCP (`tools/macuse-mcp.mjs`), all eight tools are exposed directly. `MacuseHelper.app` starts only when a tool call needs it.

## Structured results

All eight tools publish an `outputSchema`. MCP clients get the matching result in `structuredContent`; Pi codemode returns that object directly from `tools.macuse_*()`. It includes tool-specific data such as `windows`, `snapshotId`, or `observation`, and carries `isError`, `error`, `dispatched`, `outcome`, `steps`, `completedCount`, `totalCount`, and `savedImage` even on error. A `null` value means the field is unknown or does not apply. An empty `steps` array means no steps were reported; it does not prove nothing ran. Check the outcome before continuing an action batch, and never replay a dispatched or unknown-outcome action automatically.

In Pi codemode, display a capture without exporting it with `saveImagePath` or reading it back:

```js
const res = await tools.macuse_observe({ windowId: 412, screenshot: true });
if (res.isError) text(res.error.message);
if (res.image) image(res.image);
```

`macuse_observe`, `macuse_act`, and `macuse_wait` can return `image` in Pi codemode. In MCP the image bytes appear only in the `content` image block. Read the `screenshot` metadata and `savedImage` file information from `structuredContent`.

When an MCP reply nears the stdio limit, the server removes duplicate metadata and text. If the reply still cannot fit, it may omit the inline screenshot or verbose observation details and report what was omitted in `structuredContent.mcpNotice`. Action dispatch, outcome, and step status remain available even when the screenshot or other details are omitted. An omission does not mean the action failed or is safe to retry.

## 1. `macuse_list`

List running applications (`.regular` and `.accessory`, including Dock, Control Center, Notification Center, Menu Bar extras, and Spotlight), Accessibility windows, displays, and permission status.

| Parameter             | Type    | Default | Notes                                                                                                                                                    |
| --------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `includeApps`         | boolean | `true`  | Include running app metadata (`pid`, `name`, `bundleId`, `path`, `windowCount`).                                                                         |
| `includeWindows`      | boolean | `true`  | Include AX windows, sheets (`AXSheet`), and popovers (`AXPopover`) with distinct `windowId`s sorted by `zOrder` (including `role` and `parentWindowId`). |
| `includeDisplays`     | boolean | `false` | Include displays (`displayId`, `frame`, `visibleFrame`, `scaleFactor`, `isMain`).                                                                        |
| `includeMinimized`    | boolean | `true`  | Include minimized windows in `windows`.                                                                                                                  |
| `app`                 | string  | —       | Filter to one app by bundle ID, bundle path, or localized name.                                                                                          |
| `pid`                 | integer | —       | Filter to one process ID.                                                                                                                                |
| `promptAccessibility` | boolean | `false` | Trigger the macOS Accessibility prompt if `Macuse Helper` is not yet trusted.                                                                            |
| `promptScreenCapture` | boolean | `false` | Trigger the macOS Screen Recording prompt if `Macuse Helper` is not yet granted.                                                                         |
| `promptAutomation`    | boolean | `false` | Request macOS Automation consent for running supported browsers. Honors `app` and `pid`, and works with `includeWindows: false`.                         |
| `includeBrowserTabs`  | boolean | `false` | Add `browser` metadata to each returned supported browser window.                                                                                        |

```json
{ "app": "TextEdit", "includeApps": false, "includeDisplays": true }
```

When `promptAutomation` is true, `permissions.automation` reports per-browser `pid`, `bundleId`, `status`, and `hint`. A failed or timed-out scan reports `permissions.automationError` instead.

Always inspect `permissions` (`accessibility`, `screenCapture`) and pin the exact `windowId` returned in `windows`. If unfiltered window enumeration hits an app whose AX tree is unavailable, `unavailable` lists the affected PIDs and errors without failing the rest of the list.

Display `frame` and `visibleFrame` use global top-left logical points, the same coordinates as window frames and `window_move`. For example, a display above the primary display has a negative `y`. `visibleFrame` excludes space reserved by the menu bar and Dock.

## 2. `macuse_observe`

Inspect a pinned window (including sheets and popovers), an app's menu bar, a display, a non-window Accessibility surface, or one explicitly requested clipboard representation. Pass `windowId`, `pid`, `app`, `displayId`, or set `scope` to `"display"`, `"extras"`, `"dock"`, `"notifications"`, `"menus"`, or `"clipboard"`. Window observations can include browser metadata.

| Parameter                | Type    | Default                   | Notes                                                                                                                                                                                             |
| ------------------------ | ------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `windowId`               | integer | —                         | Preferred exact window target (required to target `AXSheet` or `AXPopover` child surfaces).                                                                                                       |
| `pid` / `app`            | int/str | —                         | Target app's single non-minimized top-level `AXWindow` (fails with `ambiguous_target` if multiple match).                                                                                         |
| `displayId`              | integer | main                      | Target a specific display. `scope: "display"` without an ID uses the main display.                                                                                                                |
| `scope`                  | string  | `"window"`                | `"window"`, `"menubar"`, `"display"`, `"extras"`, `"dock"`, `"notifications"`, `"menus"`, or `"clipboard"`.                                                                                       |
| `includeAx`              | boolean | `true`                    | Walk the AX tree and retain a `snapshotId` with `e1..eN` refs.                                                                                                                                    |
| `includeBrowserMetadata` | boolean | `false`                   | Return `window.browser` for a window only. Works with `includeAx: false`.                                                                                                                         |
| `compact`                | boolean | `true`                    | Collapse anonymous single-child `AXGroup`/`AXSplitGroup`/`AXScrollArea` wrappers.                                                                                                                 |
| `interactiveOnly`        | boolean | `false`                   | Keep only interactive controls (buttons, inputs, links, tabs, menu items, etc.).                                                                                                                  |
| `includeBounds`          | boolean | `false`                   | Include `frame` (`{ x, y, width, height }`) on each element record and text line.                                                                                                                 |
| `query`                  | string  | —                         | Case-insensitive filter over each attribute (`title`, `description`, `identifier`, `role`, `subrole`, `value`, plus surface-specific fields on `extras`/`dock`/`menus`), governed by `matchMode`. |
| `role`                   | string  | —                         | Filter AX elements by exact `AXRole` (for example, `"AXButton"`). Applies across all AX scopes.                                                                                                   |
| `matchMode`              | string  | `"contains"`              | How `query` matches each candidate attribute: `"contains"`, `"exact"`, or `"prefix"` (case-insensitive).                                                                                          |
| `rootRef`                | string  | —                         | Scope the AX walk to a subtree from an earlier `snapshotId` (requires `snapshotId`).                                                                                                              |
| `snapshotId`             | string  | —                         | Previous snapshot ID for `rootRef`, `textRange`, or `cropRef`.                                                                                                                                    |
| `textRange`              | object  | —                         | Read a UTF-16 slice `{ location, length }` from `rootRef` (`window` scope only; never reads secure fields).                                                                                       |
| `diffFromSnapshotId`     | string  | —                         | Compare fresh window or menu bar AX records with those from this retained snapshot.                                                                                                               |
| `maxDepth`               | integer | `24` (`48` when filtered) | Maximum AX walk depth (`1`–`60`). Defaults to `24` unfiltered, or `48` when `query` or `role` is set.                                                                                             |
| `maxElements`            | integer | `600`                     | Maximum returned AX refs or visited browser scan elements (`1`–`2000`).                                                                                                                           |
| `enableManualAX`         | boolean | `false`                   | Sets `AXManualAccessibility` on the target app (auto-enabled on empty Chromium/Electron `AXWebArea`).                                                                                             |
| `screenshot`             | boolean | `false`                   | Capture via ScreenCaptureKit without raising the window (`showsCursor = false`).                                                                                                                  |
| `cropRef`                | string  | —                         | Crop to a ref from an earlier window `snapshotId`. Can be used with `includeAx: false`.                                                                                                           |
| `cropRect`               | object  | —                         | Crop to `{ x, y, width, height }` in top-left window- or display-local logical points.                                                                                                            |
| `annotate`               | boolean | `false`                   | Label interactive controls with refs from the new window AX tree. Requires AX in this observation.                                                                                                |
| `screenshotFormat`       | string  | `"jpeg"`                  | `"jpeg"` or `"png"`.                                                                                                                                                                              |
| `screenshotQuality`      | number  | `0.85`                    | JPEG compression quality (`0.1`–`1`).                                                                                                                                                             |
| `maxImageDimension`      | integer | `1920`                    | Maximum pixel width/height (`256`–`4096`).                                                                                                                                                        |
| `ocr`                    | boolean | `false`                   | Run Apple Vision OCR (`.accurate`); returns `{ text, confidence, frame, center }` in logical points.                                                                                              |
| `saveImagePath`          | string  | —                         | Save the returned PNG/JPEG to a private (`0o600`) file without overwriting.                                                                                                                       |
| `timeoutMs`              | integer | —                         | Optional RPC deadline in milliseconds (`>= 1`). Also bounds the AX walk deadline (default soft scan budget `10000` ms when omitted).                                                              |

```json
{
  "windowId": 412,
  "interactiveOnly": true,
  "annotate": true,
  "ocr": true,
  "saveImagePath": ".scratch/window-412.jpg"
}
```

**Accessibility text:** `axText` includes distinct identifiers such as `id="save-btn"` and flags disabled controls with `disabled` when Accessibility reports that state.

**Scan budgets and truncation reporting:** AX observations return `visitedCount` (distinct AX nodes visited) and `truncated`. When `truncated` is `true`, `truncatedReasons` lists the ordered, deduplicated reasons encountered: `"max_elements"`, `"visit_limit"`, `"max_depth"`, `"timeout"`, and/or `"ax_error"`. Unfiltered walks default to `maxDepth: 24` and visit up to `max(maxElements * 12, 8000)` nodes. Filtered walks (`query` or `role`) default to `maxDepth: 48` (unless `maxDepth` is set explicitly) and decouple the visit cap from small `maxElements` (`max(maxElements * 12, 50000)` nodes), bounded by `timeoutMs` (or the 10-second soft scan budget).

**App menu bar:** Observe the target window with `scope: "menubar"` to get localized menu titles. Menu items in this view and in `scope: "menus"` show known shortcuts in `axText`, such as `shortcut=⇧⌘S`. The element records can include `cmdChar`, `cmdModifiers`, `cmdVirtualKey`, and `cmdGlyph`, when available.

**Rich text & table/outline metadata:** Window AX observations include compact, role-gated metadata without walking extra subtrees or reading secure fields:

- Non-secure text controls (`AXTextField`, `AXTextArea`, `AXComboBox`, `AXSearchField`, or elements with settable `AXSelectedTextRange`) report `characterCount`, `selectedRange` (`{ location, length }` in UTF-16 code units), and `selectedText` (when `selectedRange.length > 0`, truncated cleanly at 200 UTF-16 code units with `selectedTextTruncated: true`). `AXSecureTextField` elements never expose any of these attributes.
- `AXTable` and `AXOutline` containers report `rowCount` and `columnCount`.
- `AXRow`, `AXCell`, and `AXOutlineRow` elements report available `index`, `selected`, `disclosing`, and `disclosureLevel` fields and remain visible under `interactiveOnly: true` only when the enclosing table/outline has settable `AXSelectedRows` or the row/cell itself has settable `AXSelected` or `AXDisclosing`.

**Targeted UTF-16 text slices (`textRange`):** Pass `windowId`, `snapshotId`, `rootRef`, and `textRange: { location, length }` (non-negative UTF-16 integers, window scope only) to read a specific slice via `AXStringForRange`. Honors `includeAx` normally (`includeAx: true` performs the `rootRef`-scoped AX walk and retains a fresh snapshot; pass `includeAx: false` to read only the slice without walking AX or churning snapshots). Returns `textSlice: { text, range, characterCount, selectedRange }` and a concise `axText` block. Out-of-bounds slices fail with `invalid_argument`; secure fields fail with `permission_denied`.

**Non-window Accessibility surfaces:** All four non-window AX scopes (`"extras"`, `"dock"`, `"notifications"`, `"menus"`) are Accessibility-only and reject `windowId`, `displayId`, `screenshot: true`, `ocr: true`, `saveImagePath`, `cropRef`, `cropRect`, `annotate: true`, `diffFromSnapshotId`, and `includeBrowserMetadata: true`.

- **`scope: "extras"`:** Lists menu bar status items exposed by Accessibility; optionally filter by owner `pid` or `app`. Returns `snapshotId`, `elements` (with owner info and actions), and `unavailable` for unreadable owners.
- **`scope: "dock"`:** Lists `com.apple.dock` `AXDockItem` entries with `role`, `subrole`, `title`, `badge` (`AXStatusLabel`, preserving `""` for dot badges and `null` when absent), `isRunning`, `url`, `hasShownMenu`, `enabled`, `actions`, and optional `frame`. When present, `axText` shows the `url=` as a local path or URL. Rejects `app` and `pid`.
- **`scope: "notifications"`:** Walks active `com.apple.notificationcenterui` windows with `AXAttributedDescription` fallback and `subrole` preservation (never collapsing `AXNotificationCenter*` containers under `compact: true`). Returns `elements: []` with a retained `snapshotId` when idle. Rejects `app` and `pid`.
- **`scope: "menus"`:** Finds currently open `AXMenu`s (context menus, popup menus, Dock item menus, status item menus, and open menu bar menus) across running apps plus `com.apple.dock`, or filtered by `app`/`pid`. Walks open menus and open submenus emitting `AXMenu` and `AXMenuItem` records (`markChar`, `cmdChar`/`cmdModifiers`/`cmdVirtualKey`/`cmdGlyph`, `hasSubmenu`, owner `pid`/`bundleId`/`appName`). Returns `elements: []` cleanly when no menus are open.

### Read one clipboard format

```json
{
  "scope": "clipboard",
  "clipboard": { "format": "text" },
  "safetyNote": "Read only the copied text for the requested translation."
}
```

Use only `scope`, `clipboard`, `safetyNote`, and optional `timeoutMs` for a clipboard read. The helper reads only the requested representation, without AX, screenshots or a window. `clipboard.itemIndex` is zero-based. Text, HTML, RTF and PNG default to item 0. Without an index, `fileURLs` returns ordered URL/path references from all file items without opening them.

Text, HTML, and file references arrive as a separate JSON text block (`clipboardData`), outside the evidence footer. In MCP, read the value from `structuredContent.clipboardData`. The MCP server budgets the complete serialized reply against the stdio limit: when both copies would exceed the budget, it drops `_meta` and replaces the inline text copy with a pointer to `structuredContent`; if `structuredContent.clipboardData` alone cannot fit, the server omits the payload and reports the omission in `structuredContent.mcpNotice`.

For `rtf` and `png`, provide `clipboard.outputPath` as an absolute or tilde-prefixed path in an existing directory. The helper exports exact bytes to a new private file; `artifact` reports its path, byte count, SHA-256, and (PNG only) dimensions.

Metadata includes `changeCount`, `itemCount`, and macOS clipboard `accessBehavior`: `default`, `ask`, `always_allow`, `always_deny`, or `unavailable`. A denied read returns `permission_denied`; a missing representation returns `target_not_found`; failed retrieval returns `action_failed`; a concurrent clipboard change returns `target_changed`.

### Compare two AX observations

After a full `macuse_observe`, pass its `snapshotId` as `diffFromSnapshotId` on a new call for the same window, scope, and AX projection. Reuse `compact`, `interactiveOnly`, `includeBounds`, `query`, `role`, `matchMode`, `maxDepth`, and `maxElements`; omitted defaults match their explicit values. For a subtree, `rootRef` and `snapshotId` must resolve to the same AX element as the baseline root, even if its ref was renumbered. Diffs are unavailable for non-window AX scopes (`extras`, `dock`, `notifications`, `menus`), display observations (including `displayId`), or `includeAx: false`.

The helper walks the tree again and returns the new `window`, `snapshotId`, `focusedRef`, and `truncated`. `diff` replaces `elements`:

- `fromSnapshotId` and `baselineTruncated` identify the baseline and whether its tree was truncated.
- `added` and `removed` contain complete element records. Added refs belong to the new snapshot; removed refs belong to the baseline.
- `removalsUnknown` is `true` (and `removed` is empty) when the new scan hit a `timeout` (`truncatedReasons` includes `"timeout"`), so unvisited baseline elements are not falsely reported as removed. `added` and `changed` still reflect elements visited before the deadline.
- Each `changed` entry contains `beforeRef`, the new `element`, and `changes`, keyed by field with `{ "before": ..., "after": ... }`. An absent field has a `null` side.

Macuse matches elements by native Accessibility identity. Ref renumbering and movement alone do not count as changes. A removed element may still exist outside the query, depth, or size limits. Check both `baselineTruncated` and `truncated` before assuming the diff covers the whole projection. The new snapshot retains unchanged elements too, but refs belong to their individual snapshots; use refs confirmed in the new snapshot for actions. If you need the full list with current refs, observe without `diffFromSnapshotId`.

Navigation within the same pinned window can appear in a diff. Action checks still reject document or target drift under their usual rules. An unknown or evicted baseline returns `stale_snapshot`; a different pinned window or menu bar returns `target_changed`; different projection settings or subtree roots return `invalid_argument`.

```json
{
  "windowId": 412,
  "interactiveOnly": true,
  "diffFromSnapshotId": "snapshot-id-from-earlier-observe"
}
```

### Snapshot retention and OCR

**Snapshot retention:** `MacuseHelper.app` retains the 16 most recent snapshots per session. Window snapshots store the window's `pid`, `processBirthToken`, `windowId`, `AXUIElement`, `document` (when present), and `frame` (`windowFrame`), plus element refs (`e1..eN`) — tolerating live window-title updates during a batch. Non-window surface snapshots (`extras`, `dock`, `notifications`, `menus`) pin each ref to the item, its surface root, and its owning process instead of a window.

**Crops and labels:** Pass either `cropRect` or `cropRef`. `cropRect` accepts numeric coordinates with positive width and height. For example, `{"displayId": 2, "cropRect": {"x": 0, "y": 0, "width": 300, "height": 200}}` captures the upper-left portion of that display. `screenshot.cropRect` reports the rectangle actually delivered, after clipping to the target. A crop that misses the target fails with `capture_unavailable`.

For `cropRef`, pass the original window target and an earlier window `snapshotId` with the ref. The window frame must still match that snapshot and stay fixed during capture. `annotate: true` labels interactive controls from the current AX result; it does not add public element bounds unless you also pass `includeBounds: true`. `screenshot.marksDrawn` and `screenshot.marksOmitted` count drawn and omitted labels among controls with measurable bounds.

A crop, `annotate: true`, or `ocr: true` requests an image even with `screenshot: false`. Crop and annotation options are available on `macuse_observe` and inside `macuse_act`'s `observeOptions` for window targets; they cannot be used for app menu bars or non-window AX scopes (`extras`, `dock`, `notifications`, `menus`). Display observations support `cropRect` and do not support AX refs or annotations.

**Browser metadata:** Observe one window with `{"windowId":412,"includeAx":false,"includeBrowserMetadata":true}` or list browser windows with `{"includeBrowserTabs":true}`. Both require Accessibility. The browser scan ignores the snapshot's `maxElements`, `query`, and `rootRef`. It scans up to 4,000 chrome nodes, with a minimum depth budget of 24. It stops at web areas and does not read the address bar or page content.

| `window.browser` field                   | Meaning                                                                                                                                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                                 | `"applescript"` for browser scripting results. `"ax"` for Accessibility fallback.                                                                                                                                                               |
| `url`, `urlSource`                       | The selected scripted tab URL, or the window's absolute `AXDocument` URL. AX may infer `"AXURL"` only if the scan completed and found one distinct absolute web area URL with no missing URLs.                                                  |
| `webAreaUrls`, `truncated`               | URLs exposed by top-level Accessibility web areas and whether the chrome scan was incomplete. This does not describe the scriptable tab list.                                                                                                   |
| `tabs`                                   | Scriptable browsers return `{title, url, selected, index}` for every tab, including hidden and inactive tabs. `index` starts at 1. Fallback returns `{title, url, selected}` only for tabs exposed to Accessibility; missing fields are `null`. |
| `automationPermission`, `automationHint` | Per-browser consent status and how to request access when blocked. Missing consent (`"denied"` or `"not_determined"`) does not fail the Accessibility read.                                                                                     |
| `automationError`                        | If scripting could not verify or read the browser window, why it used Accessibility instead. Chromium requires an on-screen standard window for correlation.                                                                                    |

Use `agent_browser --auto-connect --background` for ordinary page DOM work. Use macuse for authorized native browser chrome and OS dialogs. See [how to use a separate browser window](../../skills/macuse/SKILL.md#use-a-separate-browser-window).

**Vision OCR coordinates:** OCR runs on the captured region without the annotation labels. Its `frame` and `center` use top-left logical points relative to the full window or display, even when the image is cropped. For a window, pass these coordinates directly to `macuse_act` `click`, `drag`, or `scroll`.

## 3. `macuse_act`

Execute one action (`action`) or a sequential batch of 1–25 actions (`actions`) against an authorized target. The session rejects requests with both fields or neither before dispatch.

| Parameter                  | Type    | Required     | Notes                                                                                        |
| -------------------------- | ------- | ------------ | -------------------------------------------------------------------------------------------- |
| `allowMutating`            | `true`  | Yes          | Must be literal `true`.                                                                      |
| `safetyNote`               | string  | Yes          | Non-empty note naming the authorized target, intended effect, and stop boundary.             |
| `action` / `actions`       | obj/arr | One          | Single action object or array of 1–25 action objects executed in order.                      |
| `windowId` / `pid` / `app` | int/str | —            | Target window/app. If `windowId` is omitted and `snapshotId` is set, inherits from snapshot. |
| `snapshotId`               | string  | For refs     | Required whenever any step uses `ref`, `fromRef`, or `toRef`.                                |
| `allowFocus`               | boolean | No (`false`) | Opt in only when raising the target or changing key focus is explicitly authorized.          |
| `settleMs`                 | integer | No (`0`)     | Wait for a quiet period after a successful batch (`0`–`5000` ms), even without capture.      |
| `observeAfter`             | boolean | No (`false`) | Capture a fresh AX snapshot after the batch completes.                                       |
| `observeOptions`           | object  | No           | Filtered observation options for the action's own target and scope (see below).              |
| `screenshotAfter`          | boolean | No (`false`) | Capture a screenshot after the batch completes.                                              |
| `ocrAfter`                 | boolean | No (`false`) | Run Vision OCR after the batch completes.                                                    |
| `screenshotFormat`         | string  | No           | `"jpeg"` or `"png"` for post-action capture.                                                 |
| `screenshotQuality`        | number  | No           | JPEG compression quality (`0.1`–`1`, default `0.85`).                                        |
| `maxImageDimension`        | integer | No           | Max pixel dimension for post-action capture (`256`–`4096`, default `1920`).                  |
| `saveImagePath`            | string  | No           | Save post-action screenshot to a private (`0o600`) file without overwriting.                 |
| `timeoutMs`                | integer | No           | Optional RPC deadline in milliseconds (`>= 1`).                                              |

### Supported action types (27)

| Category                   | `type`               | Fields                                                                                                        | Behavior & focus contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Pure AX (background)**   | `press`              | `ref`                                                                                                         | Performs `AXPress`. No cursor, no focus change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                            | `action`             | `ref`, `name`                                                                                                 | Performs `AXPress` or any action listed on the element.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                            | `set_value`          | `ref`, `value` (string/number); optional `verify` (`exact`\|`normalized`\|`changed`\|`none`, default `exact`) | Replaces `AXValue` and verifies readback (`AXObserver` wake with bounded fallback in `AXWebArea`). Default `exact` allows invisible `\uFEFF`/`\u200B` and `\r\n`→`\n` normalization inside `AXWebArea` (`readbackMatched: "normalized"`, bounded `actualValue`); failures report bounded `actual` in `verification_failed`. On `AXSecureTextField`, writes strings and verifies `AXNumberOfCharacters` only without exposing plaintext (`verify: "changed"` requires a readable baseline count and a different post-write count; `secure: true`, `actualRedacted: true` on failure). |
|                            | `set_selected_text`  | `ref`, `text`                                                                                                 | Replaces `AXSelectedText` without reading back the field value (works on settable `AXSecureTextField` while keeping reads redacted).                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|                            | `set_selected_range` | `ref`, `location`, `length` (non-negative UTF-16 integers)                                                    | Sets `AXSelectedTextRange` and verifies exact readback (`AXObserver` wake with bounded fallback in `AXWebArea`). Refuses `AXSecureTextField`, out-of-bounds ranges, and non-settable controls.                                                                                                                                                                                                                                                                                                                                                                                       |
|                            | `select_rows`        | `ref` (table/outline), `rowRefs` (array of row refs; `[]` clears)                                             | Sets `AXSelectedRows` (with exact per-row `AXSelected` replacement fallback) and verifies `CFEqual` readback. All refs must resolve from the same pinned snapshot.                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                            | `set_disclosing`     | `ref` (row/outline item), `disclosing` (boolean)                                                              | Sets `AXDisclosing` to expand or collapse an outline row and verifies exact readback. Refuses non-disclosable controls.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                            | `focus_element`      | `ref`                                                                                                         | Sets `AXFocused = true` on element inside the window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                            | `scroll_to_visible`  | `ref`                                                                                                         | Performs `AXScrollToVisible`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **App menu command**       | `select_menu`        | `path` (at least two non-empty titles)                                                                        | Presses the named menu command using Accessibility. Requires an exact window target and checks which window will receive the command.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Window-targeted Quartz** | `click`              | `ref` or `x`,`y`; optional `button` (`left`\|`right`\|`middle`), `clickCount`, `modifiers`, `durationMs`      | Window-local `CGEvent.postToPid`; zero cursor warp. Left click on a non-key window of the _frontmost_ app requires `allowFocus: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
|                            | `drag`               | `fromRef` or `fromX`,`fromY`; `toRef` or `toX`,`toY`; optional `durationMs` (default `150`)                   | Window-local mouse down → drag → up with optional `modifiers`. Non-key window of the _frontmost_ app requires `allowFocus: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                            | `scroll`             | `ref` or `x`,`y`; `direction` (`up`\|`down`\|`left`\|`right`); optional `amount` (default `120` px)           | Window-local pixel scroll event via `postToPid` with optional `modifiers`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Keyboard & paste**       | `type`               | `text`; optional `ref`                                                                                        | Full Unicode via `keyboardSetUnicodeString` per character. Refuses with `focus_required` if another window of the app is key (unless `allowFocus: true`) or if `ref` is not `AXFocusedUIElement`.                                                                                                                                                                                                                                                                                                                                                                                    |
|                            | `key`                | `key`, optional `modifiers`, `durationMs`                                                                     | Named keys (`return`/`enter`, `tab`, `space`, `backspace`/`delete`, `forwarddelete`, `escape`/`esc`, `left`/`right`/`up`/`down`, `home`, `end`, `pageup`, `pagedown`, `f1`–`f12`) or ANSI single characters; modifiers: `cmd`/`command`, `shift`, `alt`/`option`, `ctrl`/`control`, `fn`/`function`. Same focus guard as `type`.                                                                                                                                                                                                                                                     |
|                            | `paste`              | `text`; optional `format` (`text`\|`md`\|`html`), `ref`                                                       | Saves `NSPasteboard.general`, pastes via Cmd+V, waits 150ms, restores clipboard if `changeCount` is unchanged (`pasteboardRestored`). Same focus guard as `type`.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **App & window**           | `launch_app`         | `app`; optional `activate` (`false`), `newInstance` (`false`)                                                 | Launches by running app, `.app` path, bundle ID, or name; returns `pid` and `app`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                            | `window_move`        | `x`, `y`                                                                                                      | Sets `AXPosition`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                            | `window_resize`      | `width`, `height`                                                                                             | Sets `AXSize` (`width > 0`, `height > 0`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                            | `window_minimize`    | optional `minimized` (`true`)                                                                                 | Sets `AXMinimized`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
|                            | `window_close`       | optional `confirmSheet` (`false`)                                                                             | Press the pinned window's AX close button and report closed, blocked by a sheet, or pending.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|                            | `window_focus`       | —                                                                                                             | Requires `allowFocus: true`. Activates app, raises window, sets `AXMain`, verifies key focus.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Clipboard**              | `clipboard_write`    | `items`: nonempty array of objects                                                                            | One object per item: combine `text`, `html`, `rtfPath`, `pngPath`, and/or `fileURL` as alternate representations. All are prepared before the clipboard is cleared. No paste or restoration.                                                                                                                                                                                                                                                                                                                                                                                         |
| **Browser**                | `navigate_url`       | `url`; optional `newTab` (`false`)                                                                            | Navigate the active tab of the pinned browser window. `newTab: true` creates a tab in that exact window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Workspace / Browser**    | `open_url`           | `url`; optional `application` or action-level `windowId` and `newTab` (`true` when pinned)                    | Open an absolute non-file URL. Without action-level `windowId`, the receiving app chooses the window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                            | `open_file`          | `path`; optional `application`                                                                                | Open an existing local path with the default or explicitly selected app.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Shortcuts**              | `run_shortcut`       | `shortcut`; optional `inputPaths`, `outputPath`, `outputType`                                                 | Run the named shortcut or identifier with existing input files. Specify an output type as a UTI. A requested output is published privately without overwrite and reported as `artifact` with path, bytes and SHA-256.                                                                                                                                                                                                                                                                                                                                                                |
| **Timing**                 | `sleep`              | `ms`                                                                                                          | Clamped to `0`–`5000` ms. Prefer `macuse_wait` for UI state changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

If a paste is interrupted by a client disconnect or helper termination (`SIGTERM`), the helper attempts to restore the saved clipboard before exiting. If the clipboard's change count has changed, it leaves the newer clipboard contents in place.

### File picker sheets

For a file picker sheet backed by `openAndSavePanelService`, observe the sheet by its own `windowId`. Use fresh refs for background Accessibility actions such as `press` and `set_value`, even when the control belongs to the panel service.

`click`, `drag`, and `scroll` return `unsupported_action` for these sheets. `key`, `type`, and `paste` require the host app to be frontmost and the sheet to have key focus before each key press. Pass `allowFocus: true` only if you are authorized to bring the sheet forward. Run `node tools/validate-xpc-sheet.mjs` on a Mac with Accessibility access to validate a sandboxed file picker without taking focus.

Closing a background sheet can change the host's `targetFocusedWindowId` and report `focusChanged: true`. Check `frontmostPid` and `frontmostWindowId` to see whether desktop focus also changed.

### Close a window

`window_close` sends a background AX press and waits briefly for evidence:

- `closed: true, verified: true`: The pinned window is gone. If requested, post-action observation is skipped with `observationSkipped: "window_closed"`.
- `closed: false, verified: true, blockingSheet`: A new sheet or popover blocks close. `blockingSheet` includes `windowId` (or `null` if it shares the parent's ID), `role`, `title`, `parentWindowId`, and `buttons` (button titles).
- `closed: false, verified: false`: Close was dispatched but the outcome is pending. Observe before taking another action.

Set `confirmSheet: true` only if the user's authorization covers the close confirmation. macuse presses only a single explicit Close or Leave button on an `AXSheet`. It never confirms popovers or presses generic buttons such as OK or Confirm. The step includes `confirmedSheet`, the original `blockingSheet`, and whether the window was verified closed. If no safe confirmation can be identified, `confirmedSheet: false` leaves the sheet or popover untouched.

### Navigate a pinned browser window

Use `{"type":"navigate_url","url":"https://example.com/"}` with a top-level window target or window snapshot. For the new-tab default, use `{"type":"open_url","url":"https://example.com/","windowId":412}` inside `action`. Set `newTab: false` on that form to navigate the active tab instead. If both the action and batch specify a window, they must match. Pinned navigation does not accept `application`.

Both forms send an AppleEvent to the specific running browser without requesting focus or opening another window. Safari and Chromium browsers require macOS Automation consent. If consent is missing, use `macuse_list({promptAutomation: true})` when authorized. Unsupported apps and unverified window matches fail before navigation. A successful reply confirms dispatch to the pinned browser, not page load. Observe the pinned window to verify the result.

### Clipboard, Workspace, and Shortcuts

For these clipboard, Workspace and Shortcuts actions, use absolute or tilde-prefixed filesystem paths. A clipboard `fileURL` can also be a local file URL. For example, `{"type":"clipboard_write","items":[{"text":"Hello","html":"<b>Hello</b>"}]}` writes one item with two representations.

Global `open_url` and `open_file` request no activation or system prompts. A top-level `windowId` alone selects the follow-up observation; it does not constrain global `open_url`. A named app, bundle ID or explicit app path that cannot be resolved is an error, never a fallback to the default handler. Success reports the receiving PID, bundle ID, focus evidence, and `verified: false`; verify the effect separately. Targetless global-only batches cannot request post-action observation, screenshot, OCR, or `settleMs > 0` unless they include `launch_app`; passing an explicit `windowId`, `pid`, `app`, or window `snapshotId` still allows post-action observation or settling. Mixed batches preserve the original window pin.

### Menu commands and non-window surfaces

After observing an app's menu bar, use `{"type": "select_menu", "path": ["File", "Export", "PDF…"]}` with the pinned window. Copy the localized titles in order, from the top-level menu to the command. A trailing `...` can match `…` when there is no exact match. Missing, ambiguous, disabled, or submenu-only commands are refused. `select_menu` (and `press` or `action` on a menu command ref) can return `focus_required` if the command cannot reach the pinned window; use `allowFocus: true` only if changing key focus is authorized. A successful `select_menu` reports the actual `matchedPath`, `dispatched: true`, and `verified: false`. Observe or wait for the expected effect.

For a non-window surface snapshot (`extras`, `dock`, `notifications`, or `menus`), pass its fresh `snapshotId` and omit `windowId`, `displayId`, `screenshotAfter`, `ocrAfter`, and `saveImagePath`. `extras`, `dock`, and `menus` allow `press`, `action`, and `sleep`; `notifications` also allows `set_value`, `set_selected_text`, `focus_element`, and `scroll_to_visible`. Optional owner `pid` or `app` is accepted only on `extras` and `menus` and must match the item. `observeAfter: true` (or surface-supported AX filters in `observeOptions`) re-reads the same surface scope; window-only `observeOptions` (`cropRef`, `cropRect`, `annotate`, `diffFromSnapshotId`, `includeBrowserMetadata`, `textRange`, `rootRef`, `enableManualAX`) are rejected upfront.

### Batch example

```json
{
  "windowId": 412,
  "snapshotId": "uuid-from-observe",
  "allowMutating": true,
  "safetyNote": "Notes window 412 only: replace the title field and press Done.",
  "actions": [
    { "type": "set_value", "ref": "e4", "value": "Meeting Notes — Café" },
    { "type": "press", "ref": "e9" }
  ],
  "observeAfter": true
}
```

Each step reports whether it dispatched a mutation. The batch reports `dispatched: true` if any step dispatched, even if a later step refused or the post-action observation failed. A refusal before any dispatch reports `outcome: "not_dispatched"`; an unknown action outcome reports `outcome: "unknown"`.

Within a batch, the first window-targeted step pins the exact process birth token and `AXUIElement` window. If the target changes mid-batch, or any step fails, execution stops immediately and returns `steps`, `completedCount`, `totalCount`, `focusBefore`, `focusAfter`, `focusChanged`, and `isError: true`. Pointer and keyboard steps report `dispatched: true, verified: false` because OS event queues do not guarantee UI effect; use `observeAfter: true` or `macuse_wait` to verify.

When `settleMs` is greater than zero, the helper waits after a successful batch for that many milliseconds without a delivered Accessibility change, up to twice the requested duration — even when `observeAfter`, `screenshotAfter`, and `ocrAfter` are all `false`. `settle.elapsedMs` reports the actual wait; `settle.reason` is `quiet`, `deadline` (changes continued), or `timer_only` (no supported notification). None guarantees the app has finished rendering. If the pinned target disappears, any requested post-action observation fails but completed action steps remain in the result. Do not replay them.

`observeOptions` accepts the same filtered observation properties as `macuse_observe` (`compact`, `interactiveOnly`, `includeBounds`, `query`, `role`, `matchMode`, `rootRef`, `snapshotId`, `textRange`, `diffFromSnapshotId`, `maxDepth`, `maxElements`, `enableManualAX`, `includeBrowserMetadata`, `cropRef`, `cropRect`, `annotate`) and never accepts target or scope overrides (`scope`, `windowId`, `pid`, `app`, `displayId`, `clipboard`, `safetyNote`, `timeoutMs`). Post-action observation always inherits the action's resolved target and scope (including `"menubar"` when acting from a menu bar snapshot) and defaults `observeOptions.snapshotId` to top-level `snapshotId` when `rootRef`, `cropRef`, or `textRange` is set without its own `snapshotId`. AX options in `observeOptions` automatically imply `observeAfter: true` (and fail before dispatch if `observeAfter: false` is passed); `cropRef`, `cropRect`, and `annotate: true` imply `screenshotAfter: true`. Invalid `observeOptions` (shape, scope/target compatibility, snapshot/ref validity, and secure-field refusal) fail upfront before any step dispatches; post-action `textRange` length bounds against live `AXNumberOfCharacters` are checked after the batch executes because the actions themselves can populate or lengthen the text field.

## 4. `macuse_wait`

Check a window or Accessibility condition immediately and return the requested observation when it matches. Supported notifications can trigger an earlier check. Bursts are coalesced; the fallback poll still checks apps that omit notifications.

| Parameter                  | Type    | Default  | Notes                                                                                                                                    |
| -------------------------- | ------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `windowId` / `pid` / `app` | int/str | —        | Target window/app (inherits from `snapshotId` or `condition.snapshotId` when omitted).                                                   |
| `snapshotId`               | string  | —        | Retained window or surface snapshot ID to pin the target, infer `scope`, or resolve `condition.ref`.                                     |
| `scope`                    | string  | `window` | `window`, `extras`, `dock`, `notifications`, or `menus`. A retained surface snapshot implies its scope.                                  |
| `condition`                | object  | required | Leaf `{ kind, text?, matchMode?, role?, title?, value?, ref?, snapshotId? }`, or `{ kind: "anyOf", conditions: [2–10 leaf conditions] }` |
| `timeoutMs`                | integer | `10000`  | Wait deadline (`1`–`120000` ms).                                                                                                         |
| `intervalMs`               | integer | `150`    | Fallback polling interval (`50`–`5000` ms).                                                                                              |
| `includeAx`                | boolean | `true`   | Return fresh AX snapshot when matched.                                                                                                   |
| `screenshot`               | boolean | `false`  | Capture screenshot when matched (window presence/element waits only).                                                                    |
| `screenshotFormat`         | string  | `"jpeg"` | `"jpeg"` or `"png"` for matched screenshot capture.                                                                                      |
| `screenshotQuality`        | number  | `0.85`   | JPEG compression quality (`0.1`–`1`).                                                                                                    |
| `maxImageDimension`        | integer | `1920`   | Maximum pixel width/height (`256`–`4096`).                                                                                               |
| `ocr`                      | boolean | `false`  | Run Vision OCR when matched (window presence/element waits only).                                                                        |
| `saveImagePath`            | string  | —        | Save matched screenshot to a private (`0o600`) file without overwriting (implies `screenshot: true`).                                    |

Supported `condition.kind` values (11):

- `window_present` — Target window resolves.
- `window_absent` — Target window is not found.
- `title_contains` — Window `title` contains `condition.text`.
- `document_contains` — Window `document` contains `condition.text`.
- `window_title` — Window `title` matches non-empty `condition.text` using optional `condition.matchMode` (`"contains"`, `"exact"`, or `"prefix"`; case-sensitive, default `"contains"`). Window scope only.
- `window_url` — Pinned browser window's active URL (via AX-only `AXDocument` or single complete `AXWebArea` `AXURL`, with no AppleEvents prompts) matches non-empty `condition.text` using optional `condition.matchMode` (`"contains"`, `"exact"`, or `"prefix"`; case-sensitive, default `"contains"`). Window scope only; returns `observation.url` and `observation.urlSource` on match.
- `element_present` — An element matches `role`/`title`/`text` (and `ref` + `snapshotId` if provided). Optional `condition.matchMode` (`"contains"`, `"exact"`, or `"prefix"`; defaults to `"contains"`, case-sensitive) applies to `condition.text` on `element_*` conditions and requires `condition.text`. `condition.title` stays exact on `element_*` waits.
- `element_absent` — No element matches (requires a non-truncated AX scan).
- `element_value` — Matching element's scalar value equals `condition.value`.
- `element_enabled` — Matching element has `enabled === true`.
- `anyOf` — Composite wait taking `conditions` (2–10 leaf conditions; nested `anyOf` is rejected). Evaluates all branches in one shared wait loop and one shared AX walk per poll, returning the lowest-index confirmed match in `conditions` order with `matchedIndex` (0-based) and `matchedCondition`. On truncated AX scans, `element_absent` is never confirmed, while another confirmed branch (for example, a later matching `element_present` or `window_*` condition) can still satisfy the `anyOf` disjunction. On timeout, returns `matched: false`, `timedOut: true`, and any `observation.truncated` / `observation.truncatedReasons` / `observation.visitedCount` evidence. On non-window surface scopes, every branch must be an `element_*` condition. If any branch is `window_absent`, `screenshot: true`, `ocr: true`, and `saveImagePath` are rejected upfront.

```json
{
  "windowId": 412,
  "condition": { "kind": "element_enabled", "role": "AXButton", "title": "Export" },
  "timeoutMs": 15000,
  "intervalMs": 200,
  "includeAx": true
}
```

Returns `matched` (`true`/`false`), `elapsedMs`, and `observation` (plus `axText` and optional image/OCR on match; `anyOf` also returns `matchedIndex` and `matchedCondition` on match, or `timedOut: true` on timeout).

To wait for a child window, pass the parent `windowId` and set `condition.role` to `AXSheet` or `AXPopover` on `window_present` or `window_absent`. You can also pass the child's own ID, or select its owner by `pid` or `app`. Use `condition.title` to narrow matches by substring. Multiple matches give `ambiguous_target`. On a presence match, `observation.window` describes the **child**. Use its `windowId` with the returned `observation.snapshotId` and refs.

Use the four `element_*` conditions (or an `anyOf` composed solely of `element_*` conditions) with non-window scopes. For example, `{"scope":"menus","pid":42,"condition":{"kind":"element_present","role":"AXMenuItem","title":"Copy"}}` returns the open menu and the matching `observation.element` with its fresh ref. Omit `windowId`, `screenshot: true`, `ocr: true`, and `saveImagePath`. Only `extras` and `menus` accept `pid` or `app`.

To check an observed element directly, pass `condition.ref` and its `snapshotId` (or `condition.snapshotId`). The check reads the live element without searching from the root. If the element detaches from the live target, `element_absent` matches. Set `includeAx: false` if you do not need a fresh snapshot. Without a ref, a window wait walks up to 50,000 visited nodes and 48 levels within the wait `timeoutMs` deadline, stopping immediately once the earliest undecided branch is resolved (including across multiple `element_*` branches inside `anyOf` in one shared pass). A timeout with `observation.truncated: true` (and `observation.truncatedReasons` / `observation.visitedCount`) means the search was incomplete; it does not establish absence. `condition.kind: "window_absent"` (standalone or inside `anyOf`) rejects `screenshot: true`, `ocr: true`, and `saveImagePath` upfront because no window exists when matched.

## 5. `macuse_reset`

```json
{ "restart": false }
```

Cancels queued/active session calls and clears all held snapshots in `MacuseHelper.app`. An active recording continues. Pass `restart: true` to end the recording and launch a fresh helper process. Reset never undoes or replays GUI actions.

## 6. Workflow recording

Use `tool_search` or `codemode` in Pi to reach the three deferred tools. MCP and CLI expose them directly. Use the same Pi, MCP, or persistent CLI session for all three calls.

1. **`macuse_record_start`** takes `allowRecording: true`, a non-blank `safetyNote`, and an optional integer `maxDurationSec` (1–1800; defaults to 1800). For example:
   ```json
   {
     "allowRecording": true,
     "safetyNote": "Record my demonstration of exporting a sample document. Stop when I say done.",
     "maxDurationSec": 300
   }
   ```
   The caller needs exact authorization to record and the helper needs Accessibility access. Returns the session ID, start time, duration cap, directory, and artifact paths. A second start in the same active session returns `already_recording`.
2. **`macuse_record_status`** takes `{}` and reports whether a recording is active, the current or last session ID, timestamps, elapsed milliseconds, event, step, and redaction counts, and artifact paths. With no recording in the helper session, it reports `active: false`.
3. **`macuse_record_stop`** takes `{}` and finalizes the active recording. Returns the stopped session summary and a size-bounded `stepsPreview`; if `previewTruncated` is true, read `stepsPath` for the full workflow. Repeat calls return the last result, or `active: false` if there was no recording. The recorder also finalizes on helper restart, disconnect, or the duration cap. `stopReason` is `requested`, `disconnect`, or `duration_limit`. `enrichmentIncomplete: true` means some queued events were not processed before stop.

The recorder observes desktop-wide activity while active. It captures no video or clipboard payloads. Detected secure input is redacted, and keys are not decoded if Accessibility focus cannot be verified. macOS may suppress secure key events entirely, so the redaction count is not a count of every secure keystroke.

Each recording gets a private `0o700` `macuse-recordings/<sessionId>` directory under the helper's system temporary directory. Files are `0o600`:

| File           | Content                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------- |
| `events.jsonl` | Ordered input and Accessibility events, with detected secure input redacted.             |
| `steps.json`   | Version 1 workflow with session/timing metadata, redaction count, and coalesced `steps`. |
| `session.json` | Session state, counts, timing, and directory and artifact paths.                         |

Steps can include typed text, keys and modifiers, app activation, clicks, drags, scrolls, and menu selections with exact AX title paths when available. Pointer locations use the topmost Accessibility element at the recorded point when available. Use recorded roles, titles, identifiers, and descriptions to find controls in a fresh `macuse_observe` before drafting `macuse_act` calls. A recorded `windowId` or point is only a hint; recording does not replay a workflow, and snapshot refs do not persist across sessions.

To run the authorized live lifecycle probe with Accessibility already granted, use `MACUSE_TEST_RECORDING_LIVE=1 node --test tools/tests/recorder-live.test.mjs`. It records briefly without posting input and removes its test artifacts.

## Screenshots and `saveImagePath`

Pass `saveImagePath` to `macuse_observe`, `macuse_act`, or `macuse_wait` whenever you need a saved PNG/JPEG artifact:

- `saveImagePath` automatically requests a screenshot on `macuse_observe`, `macuse_act`, and `macuse_wait` (pass `screenshotFormat: "png"` for PNG encoding instead of default JPEG). On `macuse_wait`, an unmatched wait returns normally without writing a file, and `window_absent` and non-window scopes reject `saveImagePath`.
- Relative paths use the active working directory of the current Pi tool call (honoring `change_dir`, falling back to `ctx.cwd`; `MACUSE_CWD` in MCP). `~` expands to the home directory.
- Writes with `flag: "wx"` and mode `0o600` (never overwrites an existing file).
- Verifies base64 integrity, PNG/JPEG header dimensions against metadata, and exact written bytes; returns `savedImage: { path, bytes, sha256, mimeType, width, height }` in `details.macuse` and the JSON footer.
- On vision-capable OpenAI Responses API models (`openai-responses`, `openai-codex-responses`, `azure-openai-responses` with `"image"` input), `lib/pi-images.mjs` restores original macuse image bytes for `macuse_observe`, `macuse_act`, and `macuse_wait` only when Pi resized a matching retained tool output.

### Two-window fixture validation

`npm run validate:live-fixture` skips screenshots and OCR by default. To verify capture with Screen Recording permission, run `npm run validate:live-fixture -- --with-capture`. The `--skip-capture` flag also explicitly skips capture.

## Native error codes

| Error code            | Meaning                                                                                                                          | Recommended recovery                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permission_denied`   | Missing Accessibility or Screen Recording grant, AX `apiDisabled`, or a missing action or recording gate.                        | Grant permission to `Macuse Helper` in System Settings, or supply valid gates.                                                                        |
| `already_recording`   | The helper already has an active workflow recording.                                                                             | Check it with `macuse_record_status`; stop it when the authorized recording ends.                                                                     |
| `ambiguous_target`    | Multiple running processes or windows matched; candidates are returned in `error.details`.                                       | Pin one `pid` or `windowId` from the returned candidates.                                                                                             |
| `target_not_found`    | App, window, menu bar, display, or `.app` bundle does not exist.                                                                 | Call `macuse_list` to verify live targets.                                                                                                            |
| `stale_snapshot`      | Unknown/expired `snapshotId` (>16 snapshots old) or unknown `ref`.                                                               | Call `macuse_observe` to capture a fresh snapshot.                                                                                                    |
| `target_changed`      | Process birth token, PID, window, document, frame, element, or pasteboard drifted.                                               | Re-observe with `macuse_observe` and verify the new target before acting.                                                                             |
| `focus_required`      | Action would leak into another key window, `ref` is not focused, or `window_focus` lacked `allowFocus: true`.                    | Use pure AX (`press`/`set_value`), `agent_browser` for web pages, or pass `allowFocus: true` if authorized.                                           |
| `capture_unavailable` | Minimized, off-display, missing, or scaled thumbnail window; 10s timeout; empty crop; window moved during annotation.            | Restore or unminimize the window and check it intersects a display. If cropping, check that the crop intersects the target.                           |
| `unsupported_action`  | Element is disabled, attribute not settable, action unlisted, or `AXSecureTextField` `set_selected_range`.                       | Inspect listed `actions`/`settable` flags; hand off unauthorized credential entry.                                                                    |
| `invalid_argument`    | Bad argument type/range, point outside target window, or unknown key/modifier/condition.                                         | Fix the request parameters against the schema above.                                                                                                  |
| `action_failed`       | AX error, CGEvent failure, app refused activation, or pre-dispatch cancellation.                                                 | Inspect the error and current state before retrying.                                                                                                  |
| `verification_failed` | `set_value` readback differed (includes bounded `actual` or `actualRedacted: true`) or `focusWindow` could not verify key focus. | Inspect `error.details.actual` (or fresh state) before retrying; use `verify: "normalized"`, `"changed"`, or `"none"` when a control reformats input. |
| `unknown_outcome`     | AX `.cannotComplete`, pasteboard restore failed, or helper reply was lost after dispatch.                                        | Inspect fresh state with `macuse_observe`; **never** automatically replay.                                                                            |

## CLI and session mode

```bash
# Inspect JSON schemas for all tools
node tools/macuse.mjs tools --pretty

# One-shot calls: inline JSON, --file <path>, or omit both for {}
node tools/macuse.mjs call macuse_list
node tools/macuse.mjs call macuse_list '{"includeDisplays":true}'
node tools/macuse.mjs call macuse_observe --file .scratch/observe-args.json

# Persistent JSONL session (shares snapshots across calls in one helper process)
node tools/macuse.mjs session <<'EOF'
{"tool":"macuse_list","input":{"app":"Activity Monitor","includeApps":false}}
{"tool":"macuse_observe","input":{"app":"Activity Monitor","interactiveOnly":true}}
EOF
```

Supported CLI commands are `tools [--pretty]`, `call <tool> [json] [--file path]`, `session`, and `--help` (`--pretty` applies only to `tools`).

Snapshots live inside the `MacuseHelper.app` process owned by a `MacuseSession`. Separate `macuse call` invocations start separate sessions and cannot share `snapshotId`s; use `macuse session`, Pi, or MCP for multi-step `observe` → `act` flows.
