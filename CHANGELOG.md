# Changelog

## Unreleased

- Connect with MCP 2026-07-28 or an earlier client using the same command. Pi Git installs also work when Bun runs the build (MAC-271).
- Keep working in linked tabs when Macuse can’t list native windows. If the helper fails to start, Macuse reports that no action ran and tells you why (MAC-271).
- Find fields by labels assigned across web components. `page_press` without a target now sends keys to the focused control inside open shadow roots (MAC-271).
- Macuse now recognizes a helper update even when the compiler produces identical machine code. Existing clients can keep using the helper after the update (MAC-271).
- [Drag between windows](skills/macuse/SKILL.md#drag-and-verify) or beyond a window’s edge without moving the pointer when Macuse can target the source window. Verify the drop: some apps ignore background drags (MAC-268).
- [Wait for a same-origin frame](skills/macuse/SKILL.md#read-act-and-upload), then scroll, press keys and attach files inside it. Searches check full names and include open shadow roots. Increasing a navigation timeout no longer gives the page less time to load.
- Linked profiles can handle [larger fills and uploads](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#check-browser-tabs-from-the-cli) by splitting requests across messages. Requests that fit in one message stay intact for older extensions.
- Find visible windows missing from Accessibility, click clipped buttons that support a press, read controls after they become disabled and reuse wait matches beyond the snapshot preview. [Table filters](skills/macuse/SKILL.md#repeated-controls-and-tables) match explicitly empty cells, and sparse cells keep their column positions.
- Native URL actions accept Unicode. `launch_app` with `newInstance: true` accepts a bundle ID even when several instances of the same app are running. Numeric key codes preserve right-side modifiers. Recordings recognize right and middle drags and separate scrolls by window.
- Request longer batches, more wait alternatives, longer waits, sleeps, settle times and recordings, or smaller and larger screenshots. Defaults are unchanged. Act and wait screenshots support `showsCursor`. Wait for an error or window closure and capture only the error. MCP can return larger text slices by omitting duplicate text (MAC-270).
- [Diagnose focus changes](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#diagnose-focus-changes) with `macuse focus` for live keyboard and pointer targets or `macuse focus --last 10m` for recent WindowServer events. Both print local JSON Lines without recording input.
- When [a hidden page stalls](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#check-a-stalled-page), linked Chrome and Brave profiles can move a tab opened by Macuse to an unfocused window (`page_show`) and back inactive (`page_return`). `page_read` reports `visibilityState` and `documentHasFocus` separately. For [authorized sign-in](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#sign-in-on-a-linked-tab), interactive Pi can fill a numeric one-time code via `page_enter_code` without asking for it in chat. Check the running profile’s `supportedActions` before use.
- Clarified when agents may briefly bring an app forward. Background access remains the default (MAC-263).
- Linked Chrome and Brave tabs now check the live document for readiness when navigation finishes late or reloads the same URL. [Troubleshooting](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#troubleshooting) distinguishes a missing Brave renderer after an update from an outdated extension worker (MAC-262).
- `macuse_list` shows which actions each linked Chrome or Brave profile supports and its running extension version when known. If an action is unsupported, `macuse_act` stops before running any step. [Update the extension](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#helper-installation-and-updates) and list again. Sites can upload files as soon as `page_upload` attaches them.
- `macuse_act` now stays in the background by default (`allowFocus` defaults to `false`), returning `focus_required` instead of falling back to focus changes or session input unless you pass `allowFocus: true` (MAC-260).

- Pi skips Macuse outside macOS. On Mac, image restoration can share Pi’s read-only conversation history.

- Pause or resume browser access per profile from the Macuse toolbar popup, which also shows local host connection status and open web tab count. Added extension icons, the [browser extension privacy policy](PRIVACY.md) and Chrome Web Store release packaging (MAC-258).
- Keep linked Chrome and Brave profiles visible in `macuse_list` when filtered by `app`, explain background recovery when an unlinked Chromium window is minimized and guide agents to default to `allowFocus: false` and `launch_app` without stealing focus (MAC-258).
- Start using Macuse in Pi without a setup step. To grant access in advance or connect a browser, run `/macuse-setup` and choose Mac apps, screenshots and OCR, Chrome, Brave or Safari (MAC-256).
- Load the Macuse extension once per Chrome or Brave profile. After `pi update git:github.com/fitchmultz/macuse`, restart Pi. Macuse refreshes the unpacked extension files the next time it looks for or uses a linked browser. The installed worker URL now includes the extension version to prevent reuse of old code after restart. For immediate updates, click **Reload** on the Macuse card and list tabs again (MAC-256, MAC-262).
- Macuse installs and verifies the signed, notarized Macuse Helper on first native use and updates it when the package includes a new helper release. Native automation requires Apple Silicon. Only source builds need Xcode Command Line Tools and local signing (MAC-243, PEA-243).
- Pi, Antigravity, CLI and MCP clients request Accessibility, Screen Recording and per-browser Automation access only as needed. Installation and permission checks don’t prompt you. The helper keeps the same location across builds so macOS can remember Screen Recording approval (MAC-242, MAC-217).
- Read pages, fill forms and click controls in a signed-in tab without selecting it. Sites can still move focus. Linked Chrome and Brave profiles also let you open inactive tabs, navigate and close inactive tabs. For Safari, grant Macuse Helper Automation access to Safari and enable **Allow JavaScript from Apple Events** in Safari’s Developer settings (MAC-254).
- Macuse can read a window’s URL and tab details on request. For browser controls outside the page, the guide explains how to use a temporary browser window (MAC-207, MAC-226).
- Target an open document by name without listing windows first, for example `app: "TextEdit", windowTitle: "Report.txt"`. Macuse waits for the app and window, then follows that window even if its title changes. After a tab switch, you can still target a previously seen document by title or ID if it remains accessible (MAC-249, MAC-250).
- Click or edit inactive controls through Accessibility when the app supports it. `userFocusChanged` reports changes to the foreground app, window or keyboard target separately from changes inside the background app.
- Tile a window on a chosen display, center it or fill the usable area. Macuse reports the resulting size and position so you can check whether the app honored the request (MAC-253).
- Find controls by role or label as each step runs, even in a sheet or popover opened by the previous step. Use `within` to pick a repeated control and verify the result in the same row or group (MAC-251).
- Filter table rows, read full cells in selected columns and select rows by name, position or both. Offscreen rows work when the app exposes them through Accessibility. Omit `ref` when the window has a single outer table or outline (MAC-251, MAC-253).
- Inspect text selections, row counts and outline levels. Macuse checks the result after changing a selection or expanding or collapsing an outline row (MAC-215).
- Read a nonsecure field’s full text, selection or a range. Find a phrase, select one occurrence or replace one or all matches without calculating offsets. In Pi, a single codemode script can transform text and verify it in another app without keystrokes or the clipboard (MAC-215, MAC-250, MAC-253).
- Click a visible label such as `ref: { ocr: "Continue" }` even if the app exposes no Accessibility control. Macuse looks for a unique match at each step, so the label can move. This requires Screen Recording (MAC-248).
- Drag between labels and check the result by row or column. For example, move a card from Queue to Ready and wait for its title under Ready. Drags and scrolls also support modifier keys (MAC-252).
- List visible windows even when Accessibility fails for an app. The error appears in `unavailable`. To capture a window marked `axAccessible: false`, pass its exact `windowId`, `includeAx: false` and `screenshot: true` or `ocr: true`. Include titled windows on other Spaces with `includeOffSpace: true` (MAC-244).
- Crop a screenshot to a rectangle or an Accessibility element, or label controls with their current references. Each screenshot captures fresh pixels, even when Macuse reuses window details (MAC-206).
- Saving an observation or action result to an image path requests a screenshot automatically. Relative paths start in Pi’s current directory. Macuse checks image settings before acting and saves no screenshot if a wait times out.
- Pi restores full-resolution screenshots on later turns in file-backed sessions, including images sent with captions, without reordering signed Responses history.
- Compare a window or app menu bar with an earlier snapshot using `diffFromSnapshotId`. Macuse reports added, removed and changed controls and keeps the complete new snapshot (MAC-208).
- Inspect sheets, popovers, Dock items, notifications, app menus and menu bar extras. Macuse identifies the parent window of a sheet or popover and can act on a menu bar extra without a window ID (MAC-210, MAC-205).
- Choose an app command by its localized menu path with `select_menu`. Macuse checks the target window’s focus and finds open button menus even when another control has keyboard focus (MAC-204).
- Display coordinates now share a top-left origin across screens. Observations show Accessibility identifiers, disabled controls, menu shortcuts and Dock URLs when available (MAC-218).
- Work in system file pickers through Accessibility and wait on specific controls in the background. Pointer actions return `unsupported_action`, and typing requires verified keyboard focus in the foreground (MAC-220).
- Wait for sheets, popovers, menu bar extras, Dock items, notifications and open menus. Macuse checks known references directly and flags incomplete searches with `observation.truncated` on timeout (MAC-219).
- Window and control waits respond to Accessibility notifications when available and poll otherwise. `ui_changed` also detects focus entering or leaving an observed control (MAC-209).
- Wait for a condition between actions in one batch. A timeout stops the remaining steps without undoing completed work. Use `settleMs` to wait for Accessibility changes to stop before inspecting the result (MAC-250, MAC-212).
- List and inspect windows while a wait runs. Independent reads of text, values and table rows can run together; actions that change the app still run in order (MAC-240, MAC-253).
- Results distinguish actions sent to the app from steps that never ran, even in partial batches. A failed follow-up observation is reported separately. If the helper’s reply is lost, the outcome is unknown.
- Read one clipboard format or write several items. Paste leaves the clipboard alone if Macuse can’t back it up. If the helper disconnects, Macuse restores the original contents only if it still owns the temporary clipboard (MAC-211, MAC-218).
- Open a URL or local file without asking the app to come forward, or run a macOS shortcut by name (MAC-211).
- Record a demonstration to private local files with `macuse_record_start`, `macuse_record_status` and `macuse_record_stop`. Recordings stop after 30 minutes by default. Set `maxDurationSec` for a different limit. Macuse uses Accessibility without recording video, redacts detected secure input and identifies the app under the pointer when possible (MAC-214).
- The legacy Codex/Sky runtime and its Record & Replay (`event_stream_*`) and Computer History (`computer_history_*`) tools are no longer available (MAC-214).
- Invalid tool inputs now produce shorter errors that identify the field to fix. Gemini requests work with Macuse enabled.
- Pi starts faster on hosts that load TypeScript directly. Fitch Pi keeps `tool_search` off when you reload or restore a session that had it disabled (MAC-241, PIF-362).

## 1.0.0

- Replaced the Sky JavaScript runtime with a signed Swift helper and five structured tools: list, observe, act, wait, and reset.
- Target a specific window in the background, even when another window of the same app is key (MAC-203). Window IDs, process birth tokens, and Accessibility element identity prevent acting on a replacement target (MAC-201).
- Load native and auxiliary transports only on first use. Text-only turns take a synchronous image-hook fast path (MAC-202).
- The helper exits on socket or stdin EOF, including when a CLI or MCP client disconnects.

## Pre-1.0 development (unreleased)

- Require Pi 1.7.0 or later (PEA-240).

- Restore original macuse screenshot bytes on GPT-6.2 Astra (`gpt-6.2-astra`) as on GPT-6 Astra, on the native OpenAI Responses and Codex Responses APIs. Its `auto` image detail also means original resolution.
- Bundle and sign the native Accessibility helper as content-addressed `~/Library/Application Support/macuse/bundles/<hash>/MacuseHelper.app` (`com.fitchmultz.macuse.helper`, `LSUIElement`), launched via LaunchServices over a private `0700`/`0600` local UNIX socket so one Accessibility approval covers all Pi, CLI, and MCP hosts across rebuilds. Interactive `macuse` sessions trigger the macOS Accessibility prompt at most once when access is missing, `macuse-doctor.mjs --prompt` and `macuse-repair.mjs --apply --prompt-permissions` surface the native prompt directly, and direct `TCC.db` editing (`macuse-repair-tcc.mjs`) is removed.
- Send the `macos` prompt section only in runs that start with `macuse` declared to the model. The same text is now the `macuse` tool's prompt guideline, so Pi delivers it with the tool: `codemode` returns it when a script lists or looks up the tool, and Pi adds it to the prompt's rules when `tool_search` loads `macuse` during a run. `tool_search` loads `macuse` only in a session whose settings give it `deferred` or `codemode` exposure (the `toolExposure` setting of the fitchmultz/pi fork); a `macuse` that is turned off keeps its `direct` exposure and cannot be loaded that way. A session that never declares `macuse` no longer carries the text, which was 1,343 bytes of every request. Requests of a session that declares `macuse` are unchanged. In `codemode` `only` mode the text moves from the `macos` section to the `macuse` entry of the codemode tool listing.
- Say why an indexed action was refused. The single "Target identity or value changed" error is now one message per cause: an index that is not in the last observation; look-alike elements, with their count; a target that is gone, or whose descendants or surroundings changed; a disabled target; a changed name, value, or containing cell value. A changed name or value is shown, cut to 80 characters. Every message starts with `Target identity`. The guard refuses the same cases as before.
- Register the Pi tools, commands, hooks, and `macos` prompt section only on macOS. macuse requires macOS, so on Linux or Android the tools could never run. macOS behavior is unchanged. The Linux CI job now asserts the empty Pi surface through the native SDK, and the macOS job keeps the registration, lifecycle, and host probes.
- Warn once when neither `tool_search` nor `codemode` is active as a run starts, because deferred Record & Replay and Computer History tools that are not selected directly cannot be called then.
- Remove `macuse_insert_text` and its native selected-text helper. Pi starts with `macuse` and `macuse_reset`; MCP and CLI expose ten tools. For Unicode at the selection, use `app.paste(text)`; for an intended whole-field replacement, use `app.setValue`.
- Register the eight Record & Replay and Computer History tools with Pi's native `deferred` exposure, loaded through `tool_search`, `codemode`, or `defaultTools`. Remove the `macuse_tools` loader, the `macuse_enable` recovery tool, `/macuse-enable`, the initialization marker, macuse-owned tool selection, and the `pi:instruction-groups` collector; Pi now receives one short `macos` prompt section. MCP and CLI keep exposing the recording/history tools directly.
- Allow title changes when CUA's window and top-level document URLs remain unchanged.
- Accept native execution deadlines below one second and above five minutes, within Node's request-timer range.
- Allow a following keypress when an indexed click on a non-settable control or AX Press returns focus to an identified containing element.
- Carry the intended field from an indexed click, `select_text`, or exact `setValue` readback into the next keyboard action when fresh state confirms focus.
- Verify `setValue` against a uniquely identified field after the surrounding UI changes, while retaining exact-value, document and pre-dispatch target checks.
- Allow authorized actions in untitled native windows and sheets that expose no document ID, while retaining available document metadata and target checks.
- Return native Computer Use text and all action summaries without macuse-owned output caps, so first-use instructions, app state and action evidence reach the host.
- Distinguish controls with matching roles and names using their observed context and descendants.
- Add a separate owned-fixture session proof joining the independent executor and native actuator with pre-read process identity pinning, trusted-only authority, visible native outcome evidence, bounded parent-owned screenshots, and honest reset/stop settlement. Production backends and tool defaults remain unchanged.
- Allow native macOS click modifiers and click/key hold durations through the ordinary action guard.
- Add a separate opt-in independent JavaScriptCore executor proof with deny-default OS sandbox probes, trusted capability RPC, persistent bindings, interruption evidence, and process/resource checks. Production Pi/CLI/MCP and the vendor backend are unchanged; this is not a full independence or hard memory-isolation claim.
- Add `macuse runtime`, a read-only selected-launch-file version/path/SHA-256 inventory for diagnosing vendor updates without starting services.

- Add explicit opt-in disposable-fixture proof transports for Pi, CLI, and MCP. Normal installation and production tools remain vendor-backed; native outcome/image evidence is not inferred from RPC completion.

- Resolve ChatGPT's packaged Codex executable from its versioned layout descriptor for both the sandboxed primary runtime and lazy auxiliary app-server. Keep older descriptor-free installations, explicit auxiliary overrides, authentication, and the normal sandbox; reject malformed or unavailable selected packages rather than running a stale fallback.

- Record native tool-state deltas in the branch/compaction fixture, including the initial recovery-tool declaration and its explicit deselection. Pi 1.4 correctly activates default-active extension tools a branch never mentioned; the exact deselection assertions and production activation/safety policy are unchanged.

- Correct the offline recovery fixture to install the new default-active tool on reload. Resuming an already registered tool from an older saved loadout is not new registration, and reload does not explicitly reselect it. Clarify command recovery when a saved loadout omits the model recovery tool; production selection and safety gates are unchanged.
- Run the existing shared latest-official/fork macOS qualification on package PRs, including the full lifecycle contracts and fresh Git/CLI consumer, while retaining the existing pinned-floor/native checks.

## 0.6.1 — Experimental prerelease — 2026-10-02

- Treat `agent_browser` as optional and separately supplied by `pi-agent-browser-native`; use it only when available and state the limitation otherwise. macuse itself remains independently usable.
- Initialize permitted entry tools when macuse first loads on resume or fork into an existing session. Unrelated saved tool declarations no longer hide the `macos` discovery group; previously initialized selections and host restrictions remain binding.
- Add ungrouped, default-active `macuse_enable({})` and `/macuse-enable` sharing explicit recovery of already-initialized empty selections. It adds only the four permitted entry tools, preserves other active and temporarily suppressed groups, reports unavailable names, and starts no app control or recording. The eight auxiliary tools and all safety/privacy gates remain unchanged.

## 0.6.0 — Experimental prerelease — 2026-10-01

- Set the supported Pi floor and development cohort to 1.0.0. Keep native persistent JavaScript, guards, focus, selected-text insertion, recording/history, and enable-first auxiliary tools; the minimal 1.0 fork requires its own qualification before activation.
- Eliminate history/projection reads for non-Astra requests. Restore Astra images from an event-fed retained-window index selected through actual request messages, reconciling appended entries and post-handler compaction drafts. Redactions and changed payload metadata fail closed.
- Store only resized original image bytes once, without copying images into capped full-output details. Verify public native resize bytes/notes and unchanged original text so later-hook redaction cannot be undone; match the full result identity. Revalidate saved originals using their producing resize profile.

- Qualify official Pi 1.0.0 with native inactive tool registration; maintained-fork qualification requires a supported 1.0+ candidate. Respect explicit startup defaults and newly added defaults during reload; preserve live deselections even before a model request, host exclusions, saved resume/fork declarations, and owned-runtime cleanup. Initialize the entry tools on first installation into a running session; document the pre-marker source-upgrade restart boundary.

- Recognize named native windows/sheets and a sole full HTML-content/web-area URL label in otherwise anonymous browser popups. Labels supply document-title identity, never URL/origin proof; exact app, document/target drift, ambiguity, and field-readback guards remain enforced. Page labels and nonstandard roots cannot supply native close, insertion, or focus-joining identity; zero native windows still prove closure.

## 0.5.1 — Experimental prerelease

- Let capable Pi hosts discover macuse from extension-owned metadata without a settings inventory; official Pi keeps its ordinary tool surface.
- Preserve declared tool selections across reload, resume, fork and compaction while retaining tool restrictions and native runtime cleanup.
- Enable native Unicode paste with plain-text, Markdown, and HTML formats, plus paste shortcuts.
- Remove the separate pointer flag and minimum safety-note length; scoped mutation authorization and nonempty notes remain required.
- Let app-wide Command shortcuts such as Save operate after focused text changes, while preserving text-input, target, and document checks.
- Recognize app-access approval from structured metadata independently of its displayed wording.
- Require Node 24.21 or later and update the MCP SDK, TypeBox, TypeScript, and Node type definitions to their current stable releases.

## 0.5.0 — Experimental prerelease

- Replace the app-server GUI bridge and JSON sequence language with persistent JavaScript through installed `@oai/cua-repl`, computer-only and Sky-only in the normal vendor sandbox. Primary GUI control has no app-server dependency.
- Share `macuse`, `macuse_insert_text`, and `macuse_reset` across Pi, CLI, and MCP. Pi's fourth default tool, `macuse_tools`, enables only the eight preserved recording/history tools; MCP exposes all eleven tools directly.
- Keep full-snapshot per-action guards, exact app scope, stale-target checks, and exact field verification. Native selected-text insertion preserves unselected content without keyboard/clipboard fallback; raw typing is ASCII-only and paste is disabled.
- Interrupt timed-out/aborted JavaScript with vendor reset and await settlement, preserving partial action evidence. Reset does not undo UI effects or authorize replay.
- Preserve native focus observations and exact-path screenshot artifacts without cursor warping or universal isolation claims. Restore original macuse screenshot bytes for matching retained Astra outputs only when Pi resized them, respecting filtering/compaction and other models.
- Support latest stable official Pi and `fitchmultz/pi` 0.87.0 through shared public APIs. No host patches or current settings edits are required.
- Keep recording/history in a separate lazy app-server with existing authentication, scoped plugin launchers, and explicit recording/privacy gates.
- **Breaking migration:** use `extensions/macuse.ts`, `tools/macuse.mjs`, and `tools/macuse-mcp.mjs`; regenerate MCP config for server `macuse` and `MACUSE_CWD`. Removed GUI tools, `macuse_sequence`, `macuse_restart`, selector aliases, and old entrypoints have no compatibility shims. Restart the full Pi/CLI/MCP process after updating.
- Distribute as an experimental Git-installed Pi package via GitHub prerelease, with `private: true` preventing npm publication. Install with `pi install git:github.com/fitchmultz/macuse@v0.5.0`.

## 0.4.1 - 2026-09-17

- Remove cursor warping; observe application activation and focused-window events without claiming input isolation.
- Guard document identity before mutation and verify edits against the resolved field, with native selected-text insertion for Unicode-capable controls.
- Preserve full internal state regardless of output limits; reject ambiguous and stale targets and keep minimal output bounded.
- Report partial failures as Pi tool errors, distinguish dispatched actions from safe retries, and recognize independently verified last-window closes.
- Make wait cancellation prompt, retain ownership of outstanding app-server calls after timeout, and isolate startup to the three configured Computer Use families.
- Validate complete sequences before dispatch and restore the original Activity Monitor tab in live checks.
- Match the current upstream Computer History schema by removing its unsupported menu-bar-icon argument.
- Recognize browser display URLs and native search-field values, including empty fields; report native dependency failures accurately and omit unrelated window details from focus observations.

## 0.4.0 - 2026-08-17

- Follow ChatGPT's three current plugin launcher manifests, app-server `initialized` handshake, and asynchronous MCP startup behavior.
- Route mixed Computer Use, Record & Replay, and Computer History sequences to the correct server.
- Require mutation authorization, safety notes, and immediate fresh app state across the pi extension, CLI bridge, and standard MCP wrapper; keep pointer, recording, and privacy gates fail-closed.
- Refresh doctor version/manifest diagnostics, live compatibility checks, current feature/safety guidance, and exclusion rationale for Messages and unrestricted `node_repl`.
- Verify all 18 live schemas against ChatGPT `26.810.52044`, Codex CLI `0.148.0-alpha.9`, plugins `1.0.1000717`, and Computer Use client `26.727.1000550`.

## 0.3.0 - 2026-08-06

- Add lazy activation for mutating, recording, history, and recovery tools, with activation reset across startup, reload, resume, fork, and new-session boundaries.
- Harden the persistent app-server session, strict upstream argument filtering, stable target resolution, and fail-closed safety guards across all 18 Computer Use, Record & Replay, and Computer History tools.
- Require Pi 0.84.0 or later and align extension dependencies with the released 0.84 API and TypeBox package boundary.
- Verify the package manifest, lazy tool activation, session lifecycle, all 18 live tool schemas, and read-only, mutating, focus, and MCP flows against Pi 0.84.0 and ChatGPT `26.730.61639`.

## 0.2.0 - 2026-08-03

- Mark the Computer Use integration experimental and unsupported.
