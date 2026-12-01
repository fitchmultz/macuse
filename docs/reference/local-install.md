# Local installation and permissions

`macuse` v1.0 runs natively on macOS using its own Swift helper (`MacuseHelper.app`). **ChatGPT and Codex Computer Use are not required for GUI observation or control** — they are only needed if you invoke the optional deferred Record & Replay or Computer History tools.

## Requirements

- **macOS 14.0+** (Apple Silicon or Intel; compiled for `<arch>-apple-macosx14.0`).
- **Xcode Command Line Tools** providing `/usr/bin/xcrun swiftc` (`xcode-select --install`).
- **Node.js** `24.22.3+` (24.x) or `26.13.1+`.
- **Pi** `1.7.0+` (latest stable official Pi or `fitchmultz/pi`) when using the Pi extension.
- **macOS permissions for `Macuse Helper`** (`com.fitchmultz.macuse.helper`):
  - **Accessibility** — required for `macuse_list` (windows), `macuse_observe` (AX), `macuse_act`, and `macuse_wait`.
  - **Screen Recording** — required only for `screenshot: true`, `ocr: true`, or `scope: "display"`.

## How `MacuseHelper.app` builds and signs

On the first native tool call, `lib/helper-bundle.mjs` compiles `native/*.swift` lazily into a content-addressed cache:

```text
~/Library/Application Support/macuse/bundles/<sha256>/MacuseHelper.app
```

After building or reusing the cached bundle, macuse installs it as a signed bundle at a stable path:

```text
~/Library/Application Support/macuse/MacuseHelper.app
```

- Set `MACUSE_HELPER_DIR` to override the base directory for both paths. The volume must support extended attributes and atomic directory swaps, as APFS does.
- `MacuseHelper.app` declares bundle ID `com.fitchmultz.macuse.helper`, `LSUIElement: true`, and `.prohibited` activation policy (no Dock icon, no menu bar, never activates itself).
- **Code signing order:**
  1. `MACUSE_HELPER_SIGN_IDENTITY` environment variable (if set)
  2. First valid local `Developer ID Application` certificate in your keychain (with `--options runtime`)
  3. First valid local `Apple Development` certificate in your keychain (with `--options runtime`)
  4. Ad-hoc signature (`-`) if no local Apple certificate is installed

macuse launches the installed bundle through LaunchServices so Pi, CLI, and MCP share the helper's macOS permissions. Use a persistent signing identity and keep the installed path unchanged to preserve permissions across rebuilds. macOS may ask once for ScreenCaptureKit approval at the new path if you previously approved a cached build.

## Granting macOS permissions

1. **Trigger Accessibility setup:**
   - From Pi/MCP/CLI, call `macuse_list` with `{"promptAccessibility": true}`, or run:
     ```bash
     node tools/macuse-doctor.mjs --prompt
     ```
   - Approve **Macuse Helper** in **System Settings → Privacy & Security → Accessibility**.
2. **Grant Screen Recording (when screenshots or OCR are needed):**
   - From Pi/MCP/CLI, call `macuse_list` with `{"promptScreenCapture": true}`, or run `node tools/macuse-doctor.mjs --prompt`.
   - Enable **Macuse Helper** in **System Settings → Privacy & Security → Screen & System Audio Recording**.
   - If a helper was already running when Screen Recording was toggled, call `macuse_reset` with `{"restart": true}` so a fresh helper process picks up the grant.
3. **Verify permissions:** Call `macuse_list` with `{"includeApps": false, "includeWindows": false}` and check `permissions.accessibility` and `permissions.screenCapture`.

Never edit TCC databases or bypass macOS privacy controls.

## Install in Pi

```bash
pi install git:github.com/fitchmultz/macuse
```

The package supplies `extensions/macuse.ts` and `skills/macuse/SKILL.md`. To load a local checkout after installing its dependencies (`npm ci --ignore-scripts`), run:

```bash
pi install /absolute/path/to/macuse
```

### Reloading and restarts

- Extension-only TypeScript edits can use Pi's `/reload` on qualified hosts (disposes the session and reloads the extension).
- After dependency updates or changes to `native/*.swift`, quit and start a fresh Pi process (the source-hash cache automatically compiles the updated `MacuseHelper.app`). Restart affected CLI and MCP server processes as well.

### Pi SDK tool selection

When replacing a saved tool selection through the Pi SDK, apply the final selection after extension binding:

```ts
const selected = ["macuse_list", "macuse_observe", "macuse_act", "macuse_wait", "macuse_reset"];
const { session } = await createAgentSession({ ...options, tools: selected });
await session.bindExtensions(bindings);
session.setActiveToolsByName(selected);
```

`macuse` never selects its own tools beyond activating a registered `tool_search` (unless removed on the branch). Host allowlists, exclusions, `defaultTools`, and `toolExposure` remain binding.

## Install for CLI and MCP

```bash
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --ignore-scripts
cd macuse
node tools/macuse.mjs tools --pretty
```

See [MCP setup](cursor-mcp-setup.md) to configure Cursor, Claude Desktop, or another MCP client.

## Optional auxiliary runtime (Record & Replay / Computer History)

The 8 deferred `event_stream_*` and `computer_history_*` tools are completely optional and lazy. They require an existing local Codex/ChatGPT auxiliary installation only when invoked. Environment overrides:

- `CODEX_HOME` — preserved as configured (normally `~/.codex`).
- `MACUSE_CHATGPT_RESOURCES` — optional override for auxiliary plugin resources.
- `CODEX_BIN` — optional override for the auxiliary app-server executable.

Leaving these unconfigured has zero effect on the 5 primary native tools.

## Troubleshooting

| Symptom / Error                                          | Cause & fix                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xcrun: error: unable to find utility "swiftc"`          | Install Xcode Command Line Tools (`xcode-select --install`).                                                                                                                                      |
| `permission_denied`: Accessibility access is required    | Approve **Macuse Helper** in **System Settings → Privacy & Security → Accessibility** (`macuse_list` with `promptAccessibility: true` or `node tools/macuse-doctor.mjs --prompt`).                |
| `permission_denied`: Screen Recording access is required | Approve **Macuse Helper** in **System Settings → Privacy & Security → Screen & System Audio Recording**, then call `macuse_reset` with `{"restart": true}`.                                       |
| Permission re-prompts after helper rebuilds              | Keep `MACUSE_HELPER_DIR` unchanged between runs. If the helper is ad-hoc signed, install a local `Apple Development` or `Developer ID Application` identity or set `MACUSE_HELPER_SIGN_IDENTITY`. |
| `capture_unavailable` on a background window             | Window is minimized, off-display, or represented as a scaled thumbnail. Unminimize or move it onto an active display.                                                                             |
| Diagnostics check                                        | Run `node tools/macuse-doctor.mjs --out .scratch/doctor` (`[--out <dir>] [--json] [--prompt]`; read-only, checks helper build/signing, permissions, discovery, and optional Codex availability).  |
