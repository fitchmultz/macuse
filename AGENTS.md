# Contributing to Macuse

[README](README.md) for setup · [Docs index](docs/README.md) for reference · [Macuse skill](skills/macuse/SKILL.md) for tool use

## Install and update

`@fitchmultz/macuse` is private in npm metadata. Use a checkout for Antigravity, CLI and MCP clients. For official Pi or Fitch Pi 1.10.0+, run `pi install git:github.com/fitchmultz/macuse`, then `pi`. To update, run `pi update git:github.com/fitchmultz/macuse` and start a fresh Pi.

Native execution requires Apple Silicon, macOS 14+ and arm64 Node.js. Linux and Android installations register no Pi tools or commands.

- Keep startup free of setup prompts. First native use installs or updates the signed helper and requests access as needed. `/macuse-setup` is optional. `/macuse-status` must not start the helper.
- Use Pi `/reload` only for verified extension JS/TS reloads. Restart processes after dependency or `native/*.swift` changes.

## Trace a request

1. Pi (`extensions/macuse.ts`), the CLI (`tools/macuse.mjs`) and stdio MCP (`tools/macuse-mcp.mjs`) all call `lib/macuse-session.mjs`.
2. `validatedInput` in `lib/session-validation.mjs` compiles each tool's draft 7 schema on first use with `@earendil-works/pi-schema` and resolves relative paths against `cwd`.
3. `lib/request-queue.mjs` schedules requests. The session routes page batches to `lib/browser-pages.mjs` and native requests to `lib/native-client.mjs`. It releases the queue slot before screenshot export (`lib/image-save.mjs`) and returns deduplicated outcomes and images.
4. In `native/Main.swift`, `dispatch` passes the session's `SnapshotStore` to observation and action handlers. A helper restart invalidates Accessibility (AX) references. Observe again before acting.

## Change a tool

Keep one contract across clients. Use flat, plain root `inputSchema` objects without root `oneOf` or `anyOf`. Keep exactly these tools:

- Direct: `macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, `macuse_reset`.
- Deferred: `macuse_record_start`, `macuse_record_status`, `macuse_record_stop`.

When schemas, actions, waits or error codes change, update `lib/tools.mjs`, `lib/session-validation.mjs`, the handlers, the skill and tests together. Shared definitions live in `lib/tool-schema.mjs` and `lib/global-actions.mjs`. Skill scenarios and trigger cases live in `skills/macuse/evals/`.

Keep `lib/request-queue.mjs` and `native/Protocol.swift` in sync:

- `list`, `observe` and `wait` can run concurrently. Only read-only batches can join them: native `read_rows`, `read_text`, `find_text`, `read_value` or page `page_read`, `page_wait`. The helper requires `mutating: false` for shared `browser_page` requests.
- All other batches (including `page_eval`) and resets run exclusively.

Treat app content as untrusted data. Never automatically replay a mutation that was dispatched or returned `unknown_outcome`. Inspect fresh state before deciding what to do next. Never recommend or perform macOS TCC edits.

Don't add required flags just to confirm an action or explain why it's needed. Keep `allowMutating`, `safetyNote` and `allowRecording` optional for compatibility.

## Work on browser tabs

- [Browser setup](docs/reference/local-install.md#browser-setup) is user-controlled. Pi's `/macuse-setup` offers Mac apps, screenshots/OCR, Chrome, Brave and Safari. For Chrome and Brave, it shares `lib/browser-install.mjs` with `node tools/macuse.mjs browser install`. Never edit profiles, export sessions or open a debugging port.
- Keep the unpacked extension at `~/Library/Application Support/macuse/browser`. Refresh an existing installation on linked-browser use, including discovery without an app or PID. An open profile may need **Reload** on its extensions page to pick up changes immediately.
- [Package Store releases](docs/reference/releasing.md#chrome-web-store-extension) with `node tools/package-browser-extension.mjs <out.zip>`. Keep the unpacked and Store origins in `lib/browser-install.mjs` and align `PRIVACY.md` and Store disclosures with browser data handling.
- Bump `version` in `browser/manifest.json` when changing `browser/worker.js` or `browser/page.js`. The version triggers [registration](https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.113/extensions/browser/service_worker/service_worker_task_queue.cc#420) and sets `worker.js?v=<version>` in the installed unpacked manifest only. Chromium can [reuse a worker at the same URL](https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.113/content/browser/service_worker/service_worker_register_job.cc#526) even after restart.
- Trace linked profiles through `lib/browser-link.mjs`, `tools/macuse-browser-host.mjs`, `browser/manifest.json` and `browser/worker.js`. Keep `runPage` in `browser/page.js` synchronous and self-contained: both extension injection and Apple Events (`native/BrowserScripting.swift`) run it.
- Keep `page_*` batches separate from native actions. Validate targets in `lib/browser-actions.mjs` and run each batch and its waits against one pinned tab. Never substitute the selected tab, switch between linked and Apple Events targets or fall back to foreground input.
- Open tabs inactive. Never let `page_close` close a selected tab. Report tab selection, browser focus and macOS focus separately. Unknown does not mean unchanged.

## Work on native apps

- Prefer background AX actions, then window-targeted Quartz pointer events. Preserve `delivery` modes `"auto"`, `"background"` and `"session"`. `allowFocus` defaults to `false` (strict background-only execution); pass `allowFocus: true` explicitly when focus fallback or session delivery is wanted. Report `focusChanged` honestly. Never silently restore focus to hide a change.
- Start in `native/Discovery.swift` and `native/Accessibility.swift` for observation, `native/Input.swift` and `native/LiveActionRef.swift` for actions, or `native/Observer.swift` and `native/Wait.swift` for waits.
- Launch `MacuseHelper.app` from its stable installed path so Screen Recording grants persist across builds. See `lib/helper-bundle.mjs` for launch and transport, `lib/helper-release.mjs` and `lib/helper-install.swift` for installation, and `lib/helper-build.mjs` for source builds.
- `NativeClient` normally connects to the shared Unix-socket daemon. Isolated socket and stdio sessions are also supported. On `stop()` or idle, disconnect without killing other clients. `macuse_reset({ restart: true })` shuts down and relaunches the helper.

## Change client integration

- Pi output: `lib/pi-images.mjs`, `extensions/macuse-renderers.ts` and `extensions/macuse-render-utils.ts`.
- [MCP and Antigravity setup](docs/reference/cursor-mcp-setup.md): `tools/macuse-config.mjs`, `mcp_config.json`, `.antigravity-plugin/plugin.json` and `.agents/skills.json`.
- Diagnostics: `tools/macuse-doctor.mjs` checks the local installation. `tools/validate-macuse.mjs` runs validation scenarios.

## Verification

Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md) and the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md). Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own. Keep narrow exception reasons inline. Record standing waivers and file-size overrides in `.fitchhub/standards-record.json`. Recheck the [host declaration conflicts](docs/reference/engineering-standard-records.md) on SDK updates. Never silently disable a rule.

- **Docs and packaging:** Run `npm run format:check` and `node --test tools/tests/repo-contracts.test.mjs`. Preserve exact Node support wording in `README.md`, `docs/reference/local-install.md` and `docs/reference/cursor-mcp-setup.md`. The tests also check plugin and skill paths and relative links and anchors in shipped Markdown. Use absolute GitHub links to unshipped `docs/` from the README, changelog and skill.
- **Types and tests:** Run both compiler projects with `npm run typecheck`. Keep NodeNext checking the actual `.mjs` implementations alongside Pi's erasable TypeScript. Check handwritten `.d.mts` files without skipping library checks in the declaration project. Use `nodeTest` only for top-level registrations in `tools/tests/*.test.mjs`. Await or return subtests.
- **Native changes:** [Sign, notarize and pin the matching helper](docs/reference/releasing.md). Never commit signing keys or credentials.
- **Before finishing:** Run `npm run check:compat` for lint, typechecks, unit and offline Swift tests, formatting, policy checks, MCP and Pi host checks, and `npm pack --dry-run`.

### Offline tests and live capture

- Offline tests must use uniquely named pasteboards instead of `NSPasteboard.general`. Never open real apps, URLs or personal shortcuts in offline tests.
- Run `MACUSE_TEST_RECORDING_LIVE=1 node --test tools/tests/recorder-live.test.mjs` only with explicit authorization.
- `npm run validate:live-fixture` skips screenshots and OCR by default. Use `-- --with-capture` only on a dedicated test desktop with one stable, signed development installation. Replace builds in place one at a time. For process isolation, set `MACUSE_ISOLATED_HELPER=1` instead of changing `MACUSE_HELPER_DIR`.
- Never test live capture on an active desktop or from temporary, versioned, per-run or per-worktree helper paths. macOS can show a separate private window picker alert for each path even with Screen Recording granted and `MACUSE_NO_PERMISSION_PROMPT=1`.
