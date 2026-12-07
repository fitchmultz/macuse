# MCP setup

`tools/macuse-mcp.mjs` exposes all eight `macuse` tools directly over stdio MCP, sharing `MacuseHelper.app` (launched lazily on first tool call; active workflow recordings stop if the client disconnects). Complete [local installation and permissions](local-install.md) first.

## Generate client configuration

From an installed checkout (`npm ci --ignore-scripts`):

```bash
node tools/macuse-config.mjs cursor --pretty
node tools/macuse-config.mjs claude-desktop --pretty
node tools/macuse-config.mjs generic --pretty
```

Flags: `--out <path>`, `--server <name>` (default `macuse`), `--cwd <path>` (sets `MACUSE_CWD` for relative `saveImagePath`, default repo root), `--pretty`.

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

See the [tool reference](usage.md) (including [workflow recording](usage.md#6-workflow-recording)) and [safety policy](safety-policy.md) for usage and authorization rules.
