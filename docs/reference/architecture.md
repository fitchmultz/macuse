# Architecture

```text
Pi extension (extensions/macuse.ts)
CLI (tools/macuse.mjs)              ──▶ MacuseSession (lib/macuse-session.mjs)
MCP server (tools/macuse-mcp.mjs)         └── NativeClient (lib/native-client.mjs)
                                                ├── lib/helper-bundle.mjs + helper-install.swift
                                                └── Unix socket (or --stdio) ──▶ MacuseHelper.app (native/*.swift)
```

## Swift helper modules (`native/*.swift`)

- `Protocol.swift` & `Main.swift`: 13 typed `ErrorCode`s, `TruncationTracker`, `.prohibited` `NSApplication` lifecycle, newline-delimited JSON RPC over Unix socket/`--stdio`, and EOF/`SIGTERM` cleanup.
- `Discovery.swift`, `BrowserMetadata.swift` & `BrowserScripting.swift`: `.regular`/`.accessory` app inventory, `processBirthToken` (`proc_pidinfo`), `AXWindow`/`AXSheet`/`AXPopover` discovery (with `_AXUIElementGetWindow`, `parentWindowId`, and bounded BFS fallback), display logical frames, bounded AX browser chrome scans (4,000 nodes, stopping at `AXWebArea`), and off-main-actor AppleEvents correlation/navigation.
- `Accessibility.swift`, `Observer.swift` & `Wait.swift`: 16-entry `SnapshotStore` (`WindowSnapshot` + `SurfaceSnapshot`), deadline-aware AX walks (`maxDepth` 24 / 48 filtered, up to 50k visits), `AXStringForRange` UTF-16 slices, `AXSecureTextField` redaction, native `AXUIElement` snapshot diffs, `AXWake` notification + timer settling, and single-pass `macuse_wait` / `anyOf` evaluation.
- `Input.swift`, `ClipboardWorkspace.swift` & `Shortcut.swift`: pure AX actions (`performSetValue` readback), `PointerTarget` window-local Quartz events (`CGEventSetWindowLocation` + `postToPid`), focus-guarded Unicode `type`/`key`, lock-guarded `PendingPasteRestore` clipboard backup/restore, `RENAME_EXCL` `0o600` artifact staging, and owned `/usr/bin/shortcuts` child execution.
- `Screenshot.swift`, `ScreenshotRaster.swift`, `Recorder.swift` & `RecorderArtifacts.swift`: `SCContentFilter(desktopIndependentWindow:)` 10s single-settlement capture, ref annotations + `.accurate` Vision OCR in target-local logical coordinates, and Accessibility/AppKit-only session workflow recording (`0o700`/`0o600` artifacts).

## Build, signing, and LaunchServices transport (`lib/helper-bundle.mjs`)

1. `ensureHelperBundle()` hashes arch/target (`<arch>-apple-macosx14.0`), linked frameworks, `Info.plist` (`com.fitchmultz.macuse.helper`, `LSUIElement = true`), AppleEvents entitlements, signing identity, `native/*.swift`, and `lib/helper-install.swift` into `~/Library/Application Support/macuse/bundles/<sha256>/MacuseHelper.app` (`MACUSE_HELPER_DIR` overrides base).
2. Signing selects `MACUSE_HELPER_SIGN_IDENTITY` → `Developer ID Application` (`--options runtime`) → `Apple Development` (`--options runtime`) → ad-hoc (`-`).
3. `helper-install.swift` takes an exclusive lock and `ditto`-swaps changed builds into `~/Library/Application Support/macuse/MacuseHelper.app` so ScreenCaptureKit and TCC approvals stay bound to one real directory URL.
4. `launchHelperSession()` binds `mu-*/s.sock` and launches `/usr/bin/open -n -g -W <appPath> --args --socket <path>` (falling back to `--stdio`), attributing TCC grants once to `Macuse Helper`. On EOF/`SIGTERM`, the helper restores any owned pasteboard, reaps any Shortcuts child, cleans staged files, and exits; `NativeClient` unrefs idle handles.

## Identity pinning, dispatch, and capture invariants

- **Pinning & remote elements:** Windows/sheets/popovers pin `windowId`, `pid`, `processBirthToken`, `CFEqual` `AXUIElement`, `document`, and (for pointer actions) `windowFrame`; each ref also pins its actual AX PID + remote birth token (detecting ViewBridge/out-of-process file pickers, where pointer actions fail closed with `unsupported_action` and keyboard steps recheck host frontmost + sheet key focus before each key-down). `SurfaceSnapshot` pins owner `pid`, birth token, live surface root/open menu frame, and membership.
- **Browser correlation:** Safari scripting IDs match `CGWindowID`; Chromium requires a unique match on logical bounds + active URL + title across all Spaces plus on-screen layer-0 order before rechecking AX identity prior to AppleEvent dispatch.
- **Focus & capture guards:** Left `click`/`drag` on a non-key window of the frontmost app and keyboard/paste on a non-key window or unfocused `ref` fail closed with `focus_required` unless `allowFocus: true` (`focusWindow` verifies key focus up to 250 ms). `Screenshot.swift` rejects minimized, off-display, or `>1pt` frame-mismatched thumbnail windows with `capture_unavailable`; `cropRef` resolves prior snapshot bounds before eviction, and Vision OCR runs on unannotated pixels before projecting bottom-left Vision boxes into full-target top-left logical points.

## Session, cancellation, and Pi host integration

- `MacuseSession` (`lib/macuse-session.mjs`) validates inputs via AJV against `lib/tools.mjs`, serializes calls in a FIFO queue, writes `saveImagePath` via `lib/image-save.mjs` (`0o600`, `wx`, header + SHA-256 verification), and bounds MCP stdio replies in `tools/macuse-mcp.mjs`.
- `NativeClient` (`lib/native-client.mjs`) returns `not_dispatched` if aborted before writing to the socket, and closes the helper raising `NativeRpcError("unknown_outcome", { dispatched: true, outcome: "unknown" })` on post-write timeout or disconnect.
- `extensions/macuse.ts` & `lib/pi-images.mjs` register 5 direct + 3 deferred tools on macOS only, activate `tool_search` when available and unremoved, dispose sessions on `session_start`/`session_tree`/`session_shutdown`, and restore original image bytes on vision-capable OpenAI Responses APIs (`openai-responses`, `openai-codex-responses`, `azure-openai-responses`) only when Pi's `resizeImage` + `formatDimensionNote` produced the retained block (with synchronous fast-path when no eligible images/resizes are pending).
