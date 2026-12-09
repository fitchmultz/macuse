# Local installation and permissions

## Requirements

- **Apple Silicon Mac with macOS 14.0+** with Xcode Command Line Tools (`xcode-select --install` for `/usr/bin/xcrun swiftc`).
- **Node.js** `24.22.3+` (24.x) or `26.13.1+`, and **Pi** `1.9.0+` (Official Pi or `fitchmultz/pi`) for the Pi package.
- **Permissions for `Macuse Helper`** (`com.fitchmultz.macuse.helper`): **Accessibility** (listing, AX observation, actions, workflow recording), **Screen Recording** (`screenshot`, `ocr`, `scope: "display"`), and per-browser **Automation** (pinned browser navigation and scripted tab URLs).

## Helper build, signing, and stable path

On first native call, `lib/helper-bundle.mjs` compiles `native/*.swift` into `~/Library/Application Support/macuse/bundles/<sha256>/MacuseHelper.app` and atomically installs it at `~/Library/Application Support/macuse/MacuseHelper.app` (`LSUIElement: true`, `.prohibited` activation policy). Override the base directory with `MACUSE_HELPER_DIR` (requires an APFS/xattr-capable volume).

Signing order: `MACUSE_HELPER_SIGN_IDENTITY` → first keychain `Developer ID Application` (`--options runtime`) → first `Apple Development` (`--options runtime`) → ad-hoc (`-`). Launching the stable path via LaunchServices shares TCC permissions across Pi, CLI, and MCP; use a persistent signing certificate to avoid re-prompts across rebuilds.

## Granting macOS permissions

1. **Accessibility:** Call `macuse_list({ promptAccessibility: true })` or `node tools/macuse-doctor.mjs --prompt`, then enable **Macuse Helper** in **System Settings → Privacy & Security → Accessibility**.
2. **Screen Recording:** Call `macuse_list({ promptScreenCapture: true })` or `macuse-doctor --prompt`, enable **Macuse Helper** under **Screen & System Audio Recording**, then call `macuse_reset({ restart: true })` if a helper was already running.
3. **Browser Automation:** With the target browser running, call `macuse_list({ promptAutomation: true, app: "com.apple.Safari", includeWindows: false })` and approve under **Automation → Macuse Helper** (without it, tab reads fall back to AX and pinned navigation refuses).
4. **Verify:** Call `macuse_list({ includeApps: false, includeWindows: false })` and inspect `permissions`. Never edit TCC databases.

## Install & reload

```bash
# Pi package (remote or local checkout after npm ci --ignore-scripts):
pi install git:github.com/fitchmultz/macuse
pi install /absolute/path/to/macuse

# Standalone CLI / MCP:
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --ignore-scripts
```

See [MCP setup](cursor-mcp-setup.md) for client configuration. Extension-only TS edits can use Pi `/reload`; start a fresh Pi/CLI/MCP process after dependency or `native/*.swift` updates.

When overriding saved tool selections via the Pi SDK, apply `setActiveToolsByName` after `bindExtensions` (host allowlists, exclusions, `defaultTools`, and `toolExposure` remain binding; reach deferred recording tools via `tool_search`/`codemode` or explicit selection):

```ts
const selected = ["macuse_list", "macuse_observe", "macuse_act", "macuse_wait", "macuse_reset"];
const { session } = await createAgentSession({ ...options, tools: selected });
await session.bindExtensions(bindings);
session.setActiveToolsByName(selected);
```

## Troubleshooting

| Symptom / Error                                        | Fix                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `unable to find utility "swiftc"`                      | Run `xcode-select --install`.                                                                                                        |
| `permission_denied` (Accessibility / Screen Recording) | Enable **Macuse Helper** in System Settings (`macuse-doctor --prompt`), then `macuse_reset({ restart: true })` for Screen Recording. |
| Permission re-prompts after rebuilds                   | Keep `MACUSE_HELPER_DIR` fixed and sign with `Apple Development`, `Developer ID Application`, or `MACUSE_HELPER_SIGN_IDENTITY`.      |
| `capture_unavailable`                                  | Unminimize the window or move it onto an active display (scaled thumbnails are rejected).                                            |
| Read-only diagnostics                                  | `node tools/macuse-doctor.mjs [--out .scratch/doctor] [--json] [--prompt]`.                                                          |
