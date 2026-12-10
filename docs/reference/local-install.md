# Local installation and permissions

## Requirements

- Apple Silicon Mac on macOS 14.0+ with Xcode Command Line Tools (`xcode-select --install` for `/usr/bin/xcrun swiftc`).
- Node.js `24.22.3+` (24.x) or `26.13.1+`, and Pi `1.9.0+` from official Pi or `fitchmultz/pi` for the Pi package.
- Permissions for `Macuse Helper` (`com.fitchmultz.macuse.helper`): Accessibility for listing, AX observation, actions, and workflow recording; Screen Recording for `screenshot`, `ocr`, and `scope: "display"`; and per-browser Automation for pinned browser navigation and scripted tab URLs.

## Helper build, signing, and stable path

On the first native call, `lib/helper-bundle.mjs` compiles `native/*.swift` into `~/Library/Application Support/macuse/bundles/<sha256>/MacuseHelper.app` and atomically installs it at `~/Library/Application Support/macuse/MacuseHelper.app` with `LSUIElement: true` and `.prohibited` activation policy. Override the base directory with `MACUSE_HELPER_DIR` on an APFS or xattr-capable volume.

Signing order checks `MACUSE_HELPER_SIGN_IDENTITY`, then the first keychain `Developer ID Application` certificate with `--options runtime`, then the first `Apple Development` certificate with `--options runtime`, and falls back to ad-hoc signing (`-`). Launching the stable path through LaunchServices shares TCC permissions across Pi, Antigravity, the CLI, and MCP clients. Use a persistent signing certificate to avoid re-prompts across rebuilds.

## Granting macOS permissions

1. **Accessibility.** Call `macuse_list({ promptAccessibility: true })` or `node tools/macuse-doctor.mjs --prompt`, then enable Macuse Helper in System Settings under Privacy & Security > Accessibility.
2. **Screen Recording.** Call `macuse_list({ promptScreenCapture: true })` or `macuse-doctor --prompt`, enable Macuse Helper under Screen & System Audio Recording, then call `macuse_reset({ restart: true })` if a helper was already running.
3. **Browser Automation.** With the target browser running, call `macuse_list({ promptAutomation: true, app: "com.apple.Safari", includeWindows: false })` and approve under Automation > Macuse Helper. Without it, tab reads fall back to AX and pinned navigation refuses.
4. **Verify.** Call `macuse_list({ includeApps: false, includeWindows: false })` and inspect `permissions`. Never edit TCC databases.

## Install and reload

```bash
# Pi package (remote or local checkout after npm ci --ignore-scripts):
pi install git:github.com/fitchmultz/macuse
pi install /absolute/path/to/macuse

# Standalone CLI, Antigravity, or MCP:
git clone https://github.com/fitchmultz/macuse.git
npm ci --prefix ./macuse --ignore-scripts
```

See [MCP and Antigravity setup](cursor-mcp-setup.md) for client configuration. Extension-only TypeScript edits can use Pi `/reload`; start a fresh Pi, CLI, or MCP process after dependency or `native/*.swift` updates.

When overriding saved tool selections through the Pi SDK, apply `setActiveToolsByName` after `bindExtensions`. Host allowlists, exclusions, `defaultTools`, and `toolExposure` remain binding, and deferred recording tools are reached via `tool_search`, `codemode`, or explicit selection:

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
| `permission_denied` (Accessibility / Screen Recording) | Enable Macuse Helper in System Settings (`macuse-doctor --prompt`), then run `macuse_reset({ restart: true })` for Screen Recording. |
| Permission re-prompts after rebuilds                   | Keep `MACUSE_HELPER_DIR` fixed and sign with `Apple Development`, `Developer ID Application`, or `MACUSE_HELPER_SIGN_IDENTITY`.      |
| `capture_unavailable`                                  | Unminimize the window or move it onto an active display; scaled thumbnails are rejected.                                             |
| Read-only diagnostics                                  | `node tools/macuse-doctor.mjs [--out .scratch/doctor] [--json] [--prompt]`.                                                          |
