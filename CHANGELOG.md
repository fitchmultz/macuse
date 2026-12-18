# Changelog

## Unreleased

- Target a repeated control and verify the result in the same row or group with `within`. Read full table cells with `read_rows` and select rows by name, position or both with `select_rows`, including offscreen rows exposed through Accessibility. Omit `ref` for either action when the window has a single outer table or outline.
- Read a field’s full nonsecure Accessibility value with `read_text` and wait for a condition between `macuse_act` steps with `wait`. A timeout stops the batch without undoing earlier actions. In Pi, one codemode script can transform text and verify it in another app without keystrokes or the clipboard.
- Target a previously seen document window by title or ID after a tab switch. Macuse rechecks that the window is still accessible and matches without switching tabs.
- Target a named window directly in `macuse_act`, `macuse_observe` and `macuse_wait` with `app` or `pid` plus `windowTitle`. No need to list windows first. The selection stays on that window if its title changes.

- Click a visible label even when the app exposes no Accessibility control. Use `ref: { ocr: "Continue" }` on a window pointer action. Macuse waits for a unique match and looks again for each step, so a moving target needs no saved coordinates. This uses Screen Recording.
- Find a control by role or label as each action runs, including controls in sheets and popovers opened by earlier steps. Use `replace_text` to change a unique phrase in place without computing offsets.
- Let automatic clicks and text input use Accessibility on inactive controls where supported. `userFocusChanged` reports whether the foreground app, window or keyboard target changed, separately from background window changes.
- Wait for a launching app to respond and find the requested window by title even when another document is open.
- List visible windows even when an app’s Accessibility inventory fails. The error stays in `unavailable`. For a window marked `axAccessible: false`, pass its exact `windowId`, `includeAx: false`, and `screenshot: true` or `ocr: true` to inspect it without AX refs. Titled off-Space candidates still require `includeOffSpace: true` (MAC-244).
- Capture fresh pixels on every screenshot, even when reusing window metadata. Restore full-size screenshots on later turns in file-backed Pi sessions.
- Skip unnecessary Accessibility reads for nonmatching elements in queries and absence checks. `ui_changed` now detects focus entering or leaving controls included in the observation.
- Find open popup menus attached to a button even when keyboard focus stays on another control.
- Report invalid tool inputs with shorter, field-specific errors.
- Download and verify a signed, notarized Macuse Helper on first use and when a package update changes the helper release. Xcode Command Line Tools and local signing are now only needed for source builds (MAC-243).
- Request Accessibility, Screen Recording, and per-browser Automation on first relevant use across Pi, Antigravity, CLI, and MCP clients. Installation and read-only permission checks stay quiet (MAC-242).
- Keep `tool_search` off when Fitch Pi reloads or restores a session that had it disabled (PIF-362).
- Restore full-resolution screenshots when Pi sends captions beside images, preserving the order in signed Responses history.
- Speed up cold Pi startup on hosts that load TypeScript natively (MAC-241).
- Keep listing and observing windows responsive during a wait. Actions still run in order (MAC-240).
- Require Apple Silicon for the native helper and ship only runtime files in the npm package (PEA-243).

- Document how to use a temporary desktop browser window for authorized extension and browser chrome workflows (MAC-226).
- Report whether an action reached the target, including partial batches, and show post-action observation failures. Lost helper replies have an unknown outcome for all tools.
- Request a screenshot when saving an observation or action result. Relative paths use Pi’s current directory. A wait timeout writes no screenshot.
- Support drag and scroll modifiers and validate post-action image settings before dispatch.
- Attribute recorded pointer events to the app under the pointer when Accessibility can identify it. Include the macOS safety guidance with each Pi tool.

- Remove the legacy Codex/Sky runtime and its Record & Replay (`event_stream_*`) and Computer History (`computer_history_*`) tools (MAC-214).
- Record an authorized demonstration to private local workflow files with `macuse_record_start`, `macuse_record_status`, and `macuse_record_stop`. Recording runs inside the helper session, uses Accessibility without video, redacts detected secure input, and stops after at most 30 minutes (MAC-214).
- Use background Accessibility actions and ref-based waits in out-of-process file picker sheets. Pointer actions return `unsupported_action`. Keyboard input requires verified frontmost key focus (MAC-220).
- Add pure-background rich text and table/outline Accessibility controls: role-gated observation metadata (`characterCount`, `selectedRange`, `selectedText`, `rowCount`, `columnCount`, `index`, `selected`, `disclosing`, `disclosureLevel`), targeted UTF-16 text-slice reads via `macuse_observe` `textRange` (`AXStringForRange`, never reading secure fields), and Rung-1 actions `set_selected_range`, `select_rows`, and `set_disclosing` with readback verification (MAC-215).
- Wait for child sheets, popovers, menu bar extras, Dock items, notifications, and open menus with `macuse_wait`. Known refs are checked directly; incomplete searches report `observation.truncated` on timeout (MAC-219).
- Use global top-left coordinates for display bounds, show Accessibility identifiers, disabled controls, menu shortcuts and Dock URLs in observation text, and restore the clipboard on helper disconnect during a paste if it still owns the temporary contents (MAC-218).
- Launch `MacuseHelper.app` from a stable path so Swift rebuilds no longer change the bundle URL used for ScreenCaptureKit approval. The helper also declares why it captures the screen in `Info.plist`. The two-window fixture skips screenshots and OCR unless you pass `--with-capture` (MAC-217).
- Window and element waits now recheck on supported Accessibility notifications, with polling as a fallback (MAC-209).
- Use `settleMs` to wait for a quiet Accessibility interval before observing a successful action batch (MAC-212).
- Discover and operate on window-backed `AXSheet` and `AXPopover` surfaces (with `parentWindowId`) and unified non-window Accessibility surfaces via `macuse_observe` scopes `"dock"`, `"notifications"`, and `"menus"` alongside `"extras"` (MAC-210).
- Fix Gemini requests failing with macuse enabled. The session still requires an observation target and exactly one of `action` or `actions` before dispatch.
- Select a command by its localized app menu path with `select_menu`, with a focus check for the target window (MAC-204). Menu bar observation includes shortcut metadata when available.
- Observe menu bar status items with `scope: "extras"` and use a fresh ref to act on the identified item's owner without a window target (MAC-205).
- Crop screenshots by target-local rectangle or window Accessibility ref, and label window screenshots with current Accessibility refs (MAC-206).
- Read opt-in browser URL and tab metadata on window observations via `includeBrowserMetadata: true` (`window.browser`, MAC-207).
- Compare fresh window or app menu bar Accessibility observations with a retained snapshot using `diffFromSnapshotId` (MAC-208). The result reports added, removed, and changed elements and retains the complete new snapshot.
- Read one clipboard format or replace the clipboard with structured items. Open a URL or local file without requesting activation, or run a named macOS shortcut (MAC-211). Paste now refuses to clear a clipboard it cannot back up.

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
