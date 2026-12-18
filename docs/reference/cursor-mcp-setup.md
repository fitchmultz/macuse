# MCP and Antigravity setup

`tools/macuse-mcp.mjs` exposes all eight `macuse` tools directly over stdio MCP and shares `MacuseHelper.app`, which launches on the first native call and stops active workflow recordings if the client disconnects. Complete [local installation and permissions](local-install.md) first.

To work in signed-in tabs, follow [browser setup](local-install.md#browser-setup) on the Mac running the server. Use `macuse_list` with `includeBrowserTabs: true` and `macuse_act` with [page actions](../../skills/macuse/SKILL.md#signed-in-browser-tabs). No extra MCP server is needed.

## Google Antigravity

From a checkout with runtime dependencies installed (`npm ci --omit=dev --ignore-scripts`):

```bash
# Install as an Antigravity plugin (bundles the MCP server and /macuse skill)
agy plugin install /absolute/path/to/macuse

# Or merge into ~/.gemini/config/mcp_config.json while preserving existing servers
node /absolute/path/to/macuse/tools/macuse-config.mjs antigravity --pretty --out ~/.gemini/config/mcp_config.json

# Or register directly through the agy CLI
agy mcp add macuse "$(command -v node)" /absolute/path/to/macuse/tools/macuse-mcp.mjs
```

Opening the `macuse` repository in Antigravity also loads `skills/macuse/SKILL.md` through `.agents/skills.json`. To load the skill across all workspaces without installing the plugin, add `{ "path": "/absolute/path/to/macuse/skills" }` to `entries` in `~/.gemini/config/skills.json`.

## Cursor, Claude Desktop, and generic MCP clients

From an installed checkout (`npm ci --ignore-scripts`):

```bash
node tools/macuse-config.mjs antigravity --pretty
node tools/macuse-config.mjs cursor --pretty
node tools/macuse-config.mjs claude-desktop --pretty
node tools/macuse-config.mjs generic --pretty
```

Flags include `--out <path>` to create or merge `mcpServers.<name>` into an existing JSON config file without clobbering other servers, `--server <name>` (default `macuse`), `--cwd <path>` to set `MACUSE_CWD` for relative `saveImagePath` values (default repo root), and `--pretty`.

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

The server downloads and verifies the signed helper on first use. Set `MACUSE_HELPER_DIR` in `env` to change its installation directory. Leave `MACUSE_HELPER_SIGN_IDENTITY` unset unless you are [building from source](local-install.md#building-from-source-developers-only).

Ensure `command` points to Node `24.22.3+` (24.x) or `26.13.1+`, keep the checkout at its configured path, and restart the MCP server after updating code, dependencies, or `native/*.swift`.

See the [agent usage skill](../../skills/macuse/SKILL.md) for action ordering and authorization rules.
