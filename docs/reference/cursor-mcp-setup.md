# MCP setup

`tools/macuse-mcp.mjs` exposes all 13 `macuse` tools over standard stdio MCP, backed by the same signed native Swift helper (`MacuseHelper.app`), identity pinning, focus guards, Vision OCR, and optional lazy auxiliary runtime used by Pi and the CLI.

See [local installation and permissions](local-install.md) first (macOS 14+, `xcrun swiftc`, Node 24.22.3+/26.13.1+, and Accessibility/Screen Recording grants for `Macuse Helper`; no ChatGPT app is required for native GUI control).

## Generate client configuration

From your cloned and installed `macuse` checkout (`npm ci --ignore-scripts`):

```bash
node tools/macuse-config.mjs cursor --pretty
node tools/macuse-config.mjs generic --pretty
node tools/macuse-config.mjs claude-desktop --pretty
```

All three emit the standard `mcpServers` JSON shape using the active `node` executable (`process.execPath`). Options:

- `--out <path>` — write JSON to a file instead of stdout.
- `--server <name>` — server key name (default: `macuse`).
- `--cwd <path>` — working directory passed via `MACUSE_CWD` (default: repo root; used to resolve relative `saveImagePath` values).
- `--pretty` — pretty-print JSON.

Example configuration:

```json
{
  "mcpServers": {
    "macuse": {
      "command": "/path/to/node",
      "args": ["/Users/yourname/Projects/macuse/tools/macuse-mcp.mjs"],
      "env": {
        "MACUSE_CWD": "/Users/yourname/Projects/macuse"
      }
    }
  }
}
```

Optional environment variables you can add to `env`:

- `MACUSE_HELPER_DIR` — custom base directory for the helper build cache and installed `MacuseHelper.app`.
- `MACUSE_HELPER_SIGN_IDENTITY` — explicit code-signing identity for `MacuseHelper.app`.

Keep the checkout in place because the config references its absolute paths, and ensure `node` resolves to Node 24.22.3+ (24.x) or 26.13.1+ in your MCP client's environment. Restart the MCP server after updating code, dependencies, or `native/*.swift`.

## Exposed MCP tools (13)

Starting the MCP server registers all 13 tools immediately without launching `MacuseHelper.app` or `AuxiliaryRuntime` until a tool is actually called:

- **Primary native tools (5):** `macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, `macuse_reset`
- **Optional auxiliary tools (8):** `event_stream_start`, `event_stream_status`, `event_stream_stop`, `computer_history_pause`, `computer_history_resume`, `computer_history_status`, `computer_history_get_settings`, `computer_history_update_settings`

## First MCP workflow

1. **Check permissions and list windows** (`macuse_list`):
   ```json
   { "includeApps": true, "includeWindows": true }
   ```
   If `permissions.accessibility` is `false`, call `macuse_list` once with `{"promptAccessibility": true}` and approve **Macuse Helper** in **System Settings → Privacy & Security → Accessibility**.
2. **Observe a pinned window** (`macuse_observe`):
   ```json
   { "windowId": 412, "interactiveOnly": true, "screenshot": true, "ocr": true }
   ```
3. **Act in the background** (`macuse_act`):
   ```json
   {
     "windowId": 412,
     "snapshotId": "uuid-from-observe",
     "allowMutating": true,
     "safetyNote": "Activity Monitor window 412 only: press the Memory tab; do not modify processes.",
     "action": { "type": "press", "ref": "e14" },
     "observeAfter": true
   }
   ```
4. **Wait for async state** (`macuse_wait`) or **clear snapshots / restart helper** (`macuse_reset`).

## Safety reminders

- Every `macuse_act` call requires `allowMutating: true` and a concrete non-empty `safetyNote`.
- `window_focus` and focus-promoting overrides require `allowFocus: true`.
- Never automatically replay a dispatched or `unknown_outcome` mutation after an error, timeout, or cancellation; re-observe fresh state first.
- Screenshots and AX snapshots may contain private content from open windows; keep captures local unless sharing is authorized. See the [safety policy](safety-policy.md) and [tool reference](usage.md) for complete rules.
