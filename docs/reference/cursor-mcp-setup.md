# MCP & Antigravity setup

`tools/macuse-mcp.mjs` exposes all eight `macuse` tools directly over stdio MCP, sharing `MacuseHelper.app` (launched lazily on first tool call; active workflow recordings stop if the client disconnects). Complete [local installation and permissions](local-install.md) first.

## Google Antigravity (`agy`)

From a checkout with runtime dependencies installed (`npm ci --omit=dev --ignore-scripts`):

```bash
# Option 1: install as a native Antigravity plugin (bundles MCP server + /macuse skill)
agy plugin install /absolute/path/to/macuse

# Option 2: merge into ~/.gemini/config/mcp_config.json (preserves existing MCP servers)
node /absolute/path/to/macuse/tools/macuse-config.mjs antigravity --pretty --out ~/.gemini/config/mcp_config.json

# Option 3: register directly via agy CLI
agy mcp add macuse "$(command -v node)" /absolute/path/to/macuse/tools/macuse-mcp.mjs
```

Opening the `macuse` repository in Antigravity also loads `skills/macuse/SKILL.md` automatically via `.agents/skills.json`. To load the skill globally across workspaces without installing the plugin, add `{ "path": "/absolute/path/to/macuse/skills" }` to `entries` in `~/.gemini/config/skills.json`.

## Cursor, Claude Desktop, and generic MCP clients

From an installed checkout (`npm ci --ignore-scripts`):

```bash
node tools/macuse-config.mjs antigravity --pretty
node tools/macuse-config.mjs cursor --pretty
node tools/macuse-config.mjs claude-desktop --pretty
node tools/macuse-config.mjs generic --pretty
```

Flags: `--out <path>` (creates or merges `mcpServers.<name>` into an existing JSON config file without clobbering other servers), `--server <name>` (default `macuse`), `--cwd <path>` (sets `MACUSE_CWD` for relative `saveImagePath`, default repo root), `--pretty`.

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

Optional `env` overrides: `MACUSE_HELPER_DIR` (helper cache + installed bundle directory) and `MACUSE_HELPER_SIGN_IDENTITY` (code-signing identity). Ensure `command` points to Node `24.22.3+` (24.x) or `26.13.1+`, keep the checkout at its configured path, and restart the MCP server after updating code, dependencies, or `native/*.swift`.

See the [agent usage skill](../../skills/macuse/SKILL.md) for background-first workflow and authorization rules.
