# Architecture

`macuse` v1.0 is a self-contained native macOS automation system. Primary desktop inspection and control run directly against macOS frameworks inside an owned, signed Swift helper (`MacuseHelper.app`), with zero dependency on ChatGPT, Codex Computer Use, or vendor Sky.

## System overview

```text
Pi extension (extensions/macuse.ts)
CLI (tools/macuse.mjs)              ──▶ MacuseSession (lib/macuse-session.mjs)
MCP server (tools/macuse-mcp.mjs)         │
                                          ├── 5 primary tools (lazy)
                                          │     └── NativeClient (lib/native-client.mjs)
                                          │           └── lib/helper-bundle.mjs (build, sign, LaunchServices)
                                          │                 └── Unix socket (or --stdio)
                                          │                       └── MacuseHelper.app (native/*.swift)
                                          │                             ├── Accessibility (AXUIElement)
                                          │                             ├── CoreGraphics / Quartz (CGEvent)
                                          │                             ├── ScreenCaptureKit (window/display)
                                          │                             ├── Vision (VNRecognizeTextRequest)
                                          │                             └── AppKit (NSWorkspace, NSPasteboard)
                                          │
                                          └── 8 deferred auxiliary tools (lazy, optional)
                                                └── AuxiliaryRuntime (lib/auxiliary-runtime.mjs)
                                                      └── Optional Codex app-server (event-stream, computer-history)
```

## Native Swift helper (`native/*.swift`)

The native Swift sources compile into one optimized binary:

| File                              | Responsibility                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `native/Protocol.swift`           | 12 typed `ErrorCode` cases, `RPCError`, strict JSON argument extractors, `CGRect` encoding, `delay`.                                                                                                                                                                                                                                 |
| `native/Discovery.swift`          | Running app inventory (`.regular` + `.accessory`), `processBirthToken`, `_AXUIElementGetWindow`, `AXWindow`/`AXSheet`/`AXPopover` discovery (with bounded BFS fallback for unmatched on-screen windows and `parentWindowId`), Dock/Notification Center/menu target resolution, `resolveApp`, `resolveWindow`, `listDisplays`, `permissions`. |
| `native/BrowserMetadata.swift`    | Opt-in, read-only URL and tab scan of the resolved window's AX chrome. Stops at web areas and does not create snapshot refs.                                                                                                                                                                                                         |
| `native/Accessibility.swift`      | `SnapshotStore` (16 retained snapshots), `WindowSnapshot` and unified `SurfaceSnapshot` (`extras`, `dock`, `notifications`, `menus`) identity validation, AX tree walk (`subrole`, `AXAttributedDescription` fallback, `AXNotificationCenter*` compact preservation, `compact`, `interactiveOnly`, `query`, `rootRef`, `maxDepth`, `maxElements`), `AXSecureTextField` redaction, Chromium/Electron `AXManualAccessibility` auto-enable. |
| `native/Observer.swift`           | Request-scoped `AXWake`: best-effort AX subscriptions and workspace lifecycle events wake predicate checks. A single buffered stream and cancellable timer also implement quiet-window settling.                                                                                                                                     |
| `native/Screenshot.swift`         | `ScreenCaptureKit` desktop-independent window and display capture, minimized/off-display/thumbnail guards, and a 10-second single-settlement timeout.                                                                                                                                                                                |
| `native/ScreenshotRaster.swift`   | Screenshot cropping, ref labels, Vision OCR and JPEG/PNG encoding.                                                                                                                                                                                                                                                                   |
| `native/Input.swift`              | `focusState` telemetry, pure AX actions, exact `set_value` readback, `focusWindow` verified activation, `PointerTarget` window-local Quartz routing (`CGEventSetWindowLocation` + `postToPid`), Unicode `type` + `key`, `NSPasteboard.general` snapshot/restore `paste`, `launch_app`, window geometry, and `focus_required` guards. |
| `native/ClipboardWorkspace.swift` | Named or general pasteboard representation I/O and private, verified output publication shared with Shortcuts.                                                                                                                                                                                                                       |
| `native/Shortcut.swift`           | Owns the running Shortcuts CLI child and its staged output.                                                                                                                                                                                                                                                                          |
| `native/Main.swift`               | `@main MacuseHelper` (`NSApplication.shared`, `.prohibited` activation policy), Unix socket / `--stdio` newline-delimited JSON RPC loop, `observe`/`act`/`waitFor`/`dispatch` orchestration, auto-exit on EOF.                                                                                                                       |

## Build, signing, and LaunchServices transport (`lib/helper-bundle.mjs`)

1. **Lazy compilation:** On the first native tool call, `ensureHelperBundle()` hashes the target (`<arch>-apple-macosx14.0`), linked frameworks (`AppKit`, `ApplicationServices`, `CoreGraphics`, `ScreenCaptureKit`, `Vision`, `CoreImage`, `UniformTypeIdentifiers`), `Info.plist`, signing identity, compiler flags (`-O`, `-parse-as-library`), the sorted `native/*.swift` file contents, and `lib/helper-install.swift`.
2. **Content-addressed cache:** Built bundles live at `~/Library/Application Support/macuse/bundles/<sha256>/MacuseHelper.app` (override base directory with `MACUSE_HELPER_DIR`). The build writes the signed bundle and the installer executable into a `.build-*` staging directory before renaming it into the cache.
3. **Code signing & identity:** `Info.plist` sets `CFBundleIdentifier = com.fitchmultz.macuse.helper`, `CFBundleName = Macuse Helper`, `LSUIElement = true`, and `NSScreenCaptureUsageDescription`. Signing selects:
   - `MACUSE_HELPER_SIGN_IDENTITY` if configured (`mode: "configured"`), else
   - First local `Developer ID Application` identity (with `--options runtime`), else
   - First local `Apple Development` identity (with `--options runtime`), else
   - Ad-hoc (`-`, `mode: "adhoc"`).
4. **Stable launch path:** The installer takes an exclusive file lock and checks the build-hash stamp on `~/Library/Application Support/macuse/MacuseHelper.app`. If the build differs, it copies the cached bundle with `ditto`, stamps and verifies the copy, then atomically swaps it into place. The launch path is a real directory. On macOS versions that bind direct ScreenCaptureKit approvals to the bundle URL, rebuilding no longer changes that URL.
5. **LaunchServices socket transport:** `launchHelperSession()` opens a temporary Unix domain socket (`mu-*/s.sock`), runs `/usr/bin/open -n -g -W <appPath> --args --socket <path>`, and hands off the accepted socket. Launching via LaunchServices ensures macOS attributes Accessibility and Screen Recording TCC grants to `Macuse Helper` once across Pi, CLI, and MCP hosts rather than separately to each terminal or editor. If LaunchServices fails (or `stdio: true`), it falls back to spawning `MacuseHelper --stdio`.
6. **Zero-daemon cleanup:** When the parent closes the socket or stdin, the helper receives EOF. On EOF or SIGTERM it terminates and reaps an active Shortcuts child, removes staged output, and exits. On the Node side, `NativeClient` unrefs the child process and socket between requests so idle sessions never block process exit.

## Identity pinning and drift protection

`macuse` defends against PID reuse, window replacement, and UI drift at every layer:

- **Process birth token:** `proc_pidinfo(pid, PROC_PIDTBSDINFO, ...)` records `pbi_start_tvsec:pbi_start_tvusec`. A recycled PID fails validation with `target_changed`.
- **Window, sheet, and popover pinning:** `Discovery.windows` collects `AXWindow`, `AXSheet`, and `AXPopover` elements from app windows/children, window `AXSheets`/direct children, extras status items' children, and a bounded BFS fallback (depth 24 / 600 nodes matching `Tree.walk`'s defaults, skipping `AXWebArea`, `AXMenuBar`, `AXTable`, and `AXOutline`) when on-screen `CGWindowList` entries remain unmatched. Sheets and popovers are emitted as separate `NativeWindow` entries (with `parentWindowId`) only when they have a distinct non-nil `CGWindowID` not colliding with their parent window. `resolveWindow` pins by `windowId`, `pid`, `processBirthToken`, and `CFEqual` `AXUIElement`, keeping `app`/`pid`-only matching on top-level `AXWindow`s (so child surfaces require explicit `windowId`) and returning `ambiguous_target` when multiple targets match.
- **Window snapshot validation:** `SnapshotStore` keeps the latest 16 snapshots. Before a ref-based window action, `WindowSnapshot.resolve` verifies PID, process birth token, `windowId`, `CFEqual(w.el, windowElement)`, `document` (when present at snapshot time), menu bar identity (when scoped to `menubar`), element PID, role, enabled state, secure-field state, and element ancestry. Title changes are tolerated. Pointer actions additionally verify unchanged `windowFrame`.
- **AX observation diffs:** The same `SnapshotStore` holds immutable element records in traversal order, with native identities and effective AX projection settings. `macuse_observe` checks that the baseline and new observation pin the same window, scope, and resolved projection root, then matches the fresh walk against the retained records by `AXUIElement` equality. It retains the whole new snapshot. Document and frame changes do not invalidate the diff; action validation remains separate.
- **Non-window AX surface identity (`SurfaceSnapshot`):** `scope: "extras"`, `"dock"`, `"notifications"`, and `"menus"` share `SurfaceSnapshot` in `SnapshotStore`. Each ref pins its owner PID, process birth token, surface root (extras menu bar, Dock `AXList`, Notification Center `AXWindow`, or open `AXMenu`), and element identity. On `macuse_act`, each step revalidates process liveness, birth token, live root or open menu frame, membership, and element state before dispatch. `extras`, `dock`, and `menus` allow `press`, `action`, and `sleep`; `notifications` also allows `set_value`, `set_selected_text`, `focus_element`, and `scroll_to_visible`. Non-window surface snapshots never accept window/display targets or image capture.
- **Batch pinning:** In `macuse_act`, the first window-targeted step pins the window's birth token and `AXUIElement`; every later step in the batch rejects drift with `target_changed`. The after-observation rechecks the pinned identity and preserves completed steps on failure. `macuse_wait` pins the same identity across checks. Its bounded AX walk stops at the first match and only builds a full record for that match; a truncated walk cannot prove absence.

## Background-first dispatch and focus guards

1. **Pure AX actions:** `press`, `action`, `set_value`, `set_selected_text`, `focus_element`, and `scroll_to_visible` call `AXUIElementPerformAction` / `AXUIElementSetAttributeValue` directly on the pinned `AXUIElement` — never moving the mouse or activating the app. `set_value` verifies exact UTF-16 string or CFType-matched numeric readback (waiting 50ms when `inWebArea` is true).
2. **Window-local Quartz pointer routing:** `PointerTarget` creates `NSEvent.mouseEvent` (or `CGEvent(scrollWheelEvent2Source:)`) with window-local coordinates, applies `CGEventSetWindowLocation`, tags `mouseEventWindowUnderMousePointer` and `mouseEventWindowUnderMousePointerThatCanHandleThisEvent` with the pinned `CGWindowID`, and dispatches via `CGEvent.postToPid(w.pid)`. It never warps the hardware cursor.
   - **Same-app frontmost guard:** When `drag` or left `click` targets a non-key window of the _currently frontmost_ application, macOS may still promote that window to key. `Input.swift` therefore refuses with `focus_required` unless `allowFocus: true`. Right/middle clicks, scrolls, and clicks on backgrounded apps proceed without focus theft.
3. **Focus-guarded keyboard & paste:** `type` (Unicode via `keyboardSetUnicodeString`), `key` (HIToolbox virtual keys + modifiers), and `paste` (atomic `NSPasteboard.general` backup/write/Cmd+V/150ms/restore verified by `changeCount`) post via `CGEvent.postToPid`. Because macOS routes keyboard events to an app's key window, `Input.swift` checks `kAXFocusedWindowAttribute`: if the app has a different focused window, it refuses with `focus_required` unless `allowFocus: true` (in which case `focusWindow` activates, raises, sets `AXMain`, and verifies key focus for up to 250ms before posting). If `ref` is supplied, `kAXFocusedUIElementAttribute` must also equal that element.
4. **Per-step focus telemetry:** Every step in `macuse_act` captures `focusBefore` and `focusAfter` (`frontmostPid`, `frontmostApp`, `frontmostWindowId`, `targetFocusedWindowId`) and reports `focusChanged`.

**App menu commands:** `select_menu` resolves a localized title path in the pinned app's Accessibility menu bar and presses the command directly. Because a menu command can affect a different window of the app, `select_menu` and ref-based menu command presses check the intended window before dispatch. Menubar observations expose shortcut metadata when Accessibility supplies it; command selection does not synthesize those keystrokes.

**Window-independent actions:** `GlobalAction` in `native/Input.swift` identifies steps that bypass window resolution. These leave an existing batch pin intact. Workspace open calls request no activation or prompts; focus telemetry still measures what happened. A targetless global-only batch cannot observe a window afterward unless it includes `launch_app`, which supplies the receiving PID (supplying `windowId`, `pid`, `app`, or a window `snapshotId` still permits post-action observation).

**Clipboard and Shortcuts output:** Binary data stays native. The helper stages output beside its destination in a private directory, checks the regular file, sets mode `0600`, computes its size and SHA-256, and publishes with `renamex_np(RENAME_EXCL)`. Clipboard export also checks the staged bytes against the requested representation and reports PNG dimensions. Shortcuts runs only on request, via `/usr/bin/shortcuts` with an argument vector and no inherited input or output streams.

## Occlusion-proof capture and Vision OCR

- **Desktop-independent capture:** Window screenshots use `SCContentFilter(desktopIndependentWindow: sc)` with `showsCursor = false` and `ignoreShadowsSingleWindow = true`, capturing occluded background windows cleanly without raising them.
- **Fail-closed guards:** Refuses minimized windows (`capture_unavailable`), missing/off-display windows (`!sc.isOnScreen` or not intersecting any display), or windows whose ScreenCaptureKit frame differs by more than 1 point from the AX frame (preventing scaled thumbnail captures). A `CaptureCompletion` lock guarantees ScreenCaptureKit's async callbacks settle exactly once within a 10-second deadline.
- **AX geometry:** `cropRef` resolves against the prior window snapshot before the new walk can evict it. Its global AX bounds become target-local by subtracting the window origin, and the helper checks the window frame again after capture. For `annotate: true`, the final AX tree walk provides local bounds for interactive refs from the new snapshot.
- **Apple Vision OCR:** `VNRecognizeTextRequest` runs at `.accurate` level on the crop or full image without labels. It projects normalized Vision boxes (bottom-left origin) into top-left logical coordinates relative to the full window or display (`frame` and `center`).

## Session serialization, cancellation, and image hooks

- **`MacuseSession` (`lib/macuse-session.mjs`):** Validates primary inputs with AJV against `lib/tools.mjs` schemas and auxiliary inputs against `lib/auxiliary-schema.mjs`, serializes tool calls per session in a FIFO queue, exports `saveImagePath` via `lib/image-save.mjs` (`0o600`, `flag: "wx"`, SHA-256 + PNG/JPEG header dimension checks), and attaches structured `details.macuse` metadata plus a JSON summary footer.
- **Cancellation vs. unknown outcome (`lib/native-client.mjs`):** Aborts before writing the JSON RPC line return `outcome: "not_dispatched"`. Once an `act` RPC has been written, any disconnect or timeout closes the helper connection and raises `NativeRpcError("unknown_outcome", ..., { outcome: "unknown", dispatched: true })` so callers inspect fresh state instead of replaying.
- **Pi integration (`extensions/macuse.ts`, `lib/pi-images.mjs`):** Registers the 5 primary tools (active by default) and 8 auxiliary tools (`exposure: "deferred"`) on macOS only, activates `tool_search` when registered and not removed on the branch, resets owned sessions on `session_start`/`session_tree`/`session_shutdown`, and restores original macuse image bytes for `macuse_observe`/`macuse_act`/`macuse_wait` on `gpt-6-astra` and `gpt-6.2-astra` only when Pi resized matching retained outputs.

## Optional lazy `AuxiliaryRuntime` (`lib/auxiliary-runtime.mjs`)

The 8 Record & Replay and Computer History tools remain isolated in `AuxiliaryRuntime`. It is imported and started only when one of those deferred tools is called, disabling inherited MCP servers/plugins and the `apps` feature while preserving existing authentication and `CODEX_HOME`. Unavailability of auxiliary software never affects any of the 5 primary native tools.
