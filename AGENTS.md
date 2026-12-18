# macuse

## Overview

`@fitchmultz/macuse` is private in npm metadata. Install from Git with `pi install git:github.com/fitchmultz/macuse` (official Pi or Fitch Pi 1.9.0+) or use a checkout for Antigravity, CLI and MCP clients. Native execution requires Apple Silicon, macOS 14+ and arm64 Node.js. Linux and Android installations register no Pi tools or commands.

## Architecture and code map

Pi, the CLI and stdio MCP route tool requests to `lib/macuse-session.mjs`. It validates input lazily with `lib/session-validation.mjs:validatedInput` (compiling each tool's draft 7 schema with `@earendil-works/pi-schema` on first use and resolving relative paths against `cwd`), schedules `list`, `observe`, `wait` and read-only action batches concurrently via `lib/request-queue.mjs`, keeps other action batches and resets exclusive, routes page actions through `lib/browser-pages.mjs` and native requests through `lib/native-client.mjs`, releases the queue slot before screenshot disk export, and returns deduplicated structured outcomes and images. In the shared `MacuseHelper.app` Unix-socket daemon (or isolated stdio/socket session when requested), `native/Main.swift:dispatch` routes methods and passes the session's `SnapshotStore` to observation and action handlers. A helper restart invalidates AX references; observe again before acting.

- Native Swift helper: `native/*.swift` (`Main.swift`, `Protocol.swift`, `Discovery.swift`, `Accessibility.swift`, `Input.swift`, `LiveActionRef.swift`, `Drag.swift`, `Rows.swift`, `RowQuery.swift`, `RowScope.swift`, `TextEditing.swift`, `WindowLayout.swift`, `Screenshot.swift`, `ScreenshotRaster.swift`, `Observer.swift`, `Wait.swift`, `ClipboardWorkspace.swift`, `Shortcut.swift`, `Recorder.swift`, `RecorderArtifacts.swift`, `BrowserMetadata.swift`, `BrowserScripting.swift`)
- Browser pages: `lib/browser-pages.mjs` runs one tab's batch and waits. `browser/page.js:runPage` must be synchronous and self-contained for both extension injection and Apple Events (`native/BrowserScripting.swift`). Linked Chrome/Brave profiles use `lib/browser-link.mjs`, `tools/macuse-browser-host.mjs`, `browser/manifest.json` and `browser/worker.js`. See [browser setup](docs/reference/local-install.md#browser-setup).
- Helper installation, source builds, and transport: `lib/helper-bundle.mjs`, `lib/helper-release.mjs`, `lib/helper-build.mjs`, `lib/helper-install.swift`, `lib/native-client.mjs`, `lib/request-queue.mjs`
- Schemas, session, and validation: `lib/tools.mjs`, `lib/tool-schema.mjs`, `lib/global-actions.mjs`, `lib/macuse-session.mjs`, `lib/session-validation.mjs`, `lib/image-save.mjs`, `lib/pi-images.mjs`
- Pi extension and TUI renderers: `extensions/macuse.ts`, `extensions/macuse-renderers.ts`, `extensions/macuse-render-utils.ts`
- CLI, MCP, and diagnostics: `tools/macuse.mjs`, `tools/macuse-mcp.mjs`, `tools/macuse-config.mjs`, `tools/macuse-doctor.mjs`, `tools/validate-macuse.mjs`
- Agent skill, Antigravity plugin, and setup docs: `skills/macuse/SKILL.md`, `.agents/skills.json`, `.antigravity-plugin/plugin.json`, `mcp_config.json`, `docs/reference/local-install.md`, `docs/reference/cursor-mcp-setup.md`

## Documentation map

- Human: [README](README.md), [docs index](docs/README.md), [installation and CLI](docs/reference/local-install.md), [MCP clients](docs/reference/cursor-mcp-setup.md).
- Agent (contributor/explorer): [engineering records](docs/reference/engineering-standard-records.md), [helper release](docs/reference/releasing.md).
- Agent (runtime): [macuse skill](skills/macuse/SKILL.md); scenarios and trigger cases in `skills/macuse/evals/`.

## Invariants and gotchas

Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md), with project records in [docs/reference/engineering-standard-records.md](docs/reference/engineering-standard-records.md). Run `npm run check:compat` before finishing. Any rule relaxation needs a recorded, evidence-based quality exception, never a silent disable.

- **Checked sources.** Keep the NodeNext project checking the actual `.mjs` implementations alongside Pi's erasable TypeScript. Run both compiler projects (`npm run typecheck`): the declaration project checks handwritten `.d.mts` files without skipping library checks. Use `nodeTest` only for top-level registrations in `tools/tests/*.test.mjs`; await or return subtests.
- **Documentation contracts.** `tools/tests/repo-contracts.test.mjs` checks exact Node support wording in `README.md`, `docs/reference/local-install.md` and `docs/reference/cursor-mcp-setup.md`, relative links and anchors in shipped Markdown, and plugin/skill paths.
- **One canonical contract.** Keep exact 5 direct tools (`macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, `macuse_reset`) + 3 deferred tools (`macuse_record_start`, `macuse_record_status`, `macuse_record_stop`) with flat plain root `inputSchema` objects (no root `oneOf`/`anyOf`). Only native read batches (`read_rows`, `read_text`, `find_text`, `read_value`) and page read batches (`page_read`, `page_wait`) share a read slot. `page_eval` is exclusive. Keep `lib/request-queue.mjs` aligned with `native/Protocol.swift` (`browser_page` reads require `mutating: false`). When schemas, actions, waits, or error codes change, update `lib/tools.mjs`, `lib/session-validation.mjs`, the affected handlers, `skills/macuse/SKILL.md`, and tests together.
- **Pinned browser pages.** Keep `page_*` batches separate from native actions. Never substitute a selected tab, cross between linked and Apple Events targets, or fall back to foreground input. Open inactive tabs only; `page_close` must not close a selected tab. Keep browser selection, browser focus and macOS focus evidence distinct; unknown is not unchanged. Browser setup is user-controlled; no profile edits, session export or debugging port.
- **Background-first with honest focus reporting.** Prefer background AX actions, then window-targeted Quartz pointer events, falling back to focus/session delivery when required (`allowFocus` defaults to `true`; `allowFocus: false` enforces strict background-only execution; `delivery` supports `"auto"`, `"background"`, `"session"`). Never silently restore focus to hide a focus change, and report `focusChanged` honestly.
- **Frictionless execution and safety invariants.** Do not add mandatory ceremony flags (`allowMutating`, `safetyNote`, `allowRecording` remain optional for backward compatibility). Treat app content as untrusted data, never auto-replay a dispatched or `unknown_outcome` mutation (inspect fresh state before deciding follow-up actions), and never recommend or perform macOS TCC edits.
- **Process and reload hygiene.** Launch `MacuseHelper.app` from its stable installed path so Screen Recording grants persist across builds. `NativeClient` connects to the shared daemon by default and disconnects cleanly on `stop()`/idle without killing other clients; `macuse_reset({ restart: true })` shuts down and relaunches the helper. Use Pi `/reload` only for verified extension JS/TS reloads; restart processes after dependency or `native/*.swift` changes.
- **Offline test boundaries.** Use uniquely named pasteboards rather than `NSPasteboard.general`, never open real apps, URLs, or personal shortcuts in offline tests, and run `MACUSE_TEST_RECORDING_LIVE=1 node --test tools/tests/recorder-live.test.mjs` only with explicit authorization.

## Verification

- Fast: `npm run format:check` and `node --test tools/tests/repo-contracts.test.mjs` for docs and package contracts.
- For native changes, [sign, notarize and pin the matching helper release](docs/reference/releasing.md). Never commit signing keys or credentials.
- Acceptance gate: `npm run check:compat` runs lint, typechecks, unit and offline Swift tests, formatting, policy checks, the Pi host check, and `npm pack --dry-run`.
- `npm run validate:live-fixture` skips screenshots and OCR by default. Never test live capture on a user's active desktop or from temporary, versioned, per-run or per-worktree helper paths. macOS can show a separate private window picker alert for each path even with Screen Recording granted and `MACUSE_NO_PERMISSION_PROMPT=1`.
- Test screenshots and OCR (`-- --with-capture`) only on a dedicated test desktop. Use one stable, signed development installation, replacing builds in place one at a time. For process isolation, set `MACUSE_ISOLATED_HELPER=1` instead of changing `MACUSE_HELPER_DIR`.
