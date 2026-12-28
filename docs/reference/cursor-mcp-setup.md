# MCP and Antigravity setup

You can use Macuse without Pi. Your client runs a local MCP server on your Mac and gets all eight Macuse tools over stdio. The same command supports [MCP 2026-07-28 and earlier clients](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio). No protocol setting is needed.

## Get Macuse

On an Apple Silicon Mac running macOS 14 or later, use the arm64 build of Node.js `24.22.3+` (24.x) or `26.13.1+`. CI qualifies Node 26; Node 24 remains within the declared range but is not CI-qualified. In Terminal, go to the folder where you want to keep Macuse and run:

```bash
git clone https://github.com/fitchmultz/macuse.git
cd macuse
npm ci --omit=dev --ignore-scripts
```

If you already have a checkout, go to that `macuse` folder and run just the `npm ci` command. It installs the server's dependencies there. Run the remaining commands from that same folder.

## Connect your client

Choose your client below. The `--out` commands create the JSON file if needed or update just the `macuse` server, leaving other servers in place. They save absolute paths to the current Node executable and `tools/macuse-mcp.mjs`, so keep the checkout where it is.

### Cursor

For all projects:

```bash
node tools/macuse-config.mjs cursor --pretty --out ~/.cursor/mcp.json
```

For [one project](https://cursor.com/docs/mcp) instead, set `--out` to `/absolute/path/to/your-project/.cursor/mcp.json`. Reopen Cursor and check that `macuse` is enabled in MCP settings.

### Claude Desktop

Quit Claude with **⌘Q**, run this command, then reopen Claude:

```bash
node tools/macuse-config.mjs claude-desktop --pretty --out "$HOME/Library/Application Support/Claude/claude_desktop_config.json"
```

You can open this file from [Claude → Settings → Developer → Edit Config](https://modelcontextprotocol.io/docs/develop/connect-local-servers).

### Claude Code

For one project (`.mcp.json` at the project root) or all projects (`~/.claude.json`):

```bash
node tools/macuse-config.mjs claude-code --pretty --out /absolute/path/to/your-project/.mcp.json
```

Alternatively, register the stdio server through the [Claude Code CLI](https://code.claude.com/docs/en/mcp):

```bash
claude mcp add --transport stdio --scope user macuse --env "MACUSE_CWD=$PWD" -- "$(node -p 'process.execPath')" "$PWD/tools/macuse-mcp.mjs"
```

Start a new Claude Code session and run `/mcp` to confirm `macuse` is connected.

### Codex

Print the TOML `[mcp_servers.macuse]` snippet and paste it into `~/.codex/config.toml` (or `.codex/config.toml` for a trusted project):

```bash
node tools/macuse-config.mjs codex
```

Alternatively, register the stdio server through the [Codex CLI](https://learn.chatgpt.com/docs/extend/mcp):

```bash
codex mcp add macuse --env "MACUSE_CWD=$PWD" -- "$(node -p 'process.execPath')" "$PWD/tools/macuse-mcp.mjs"
```

Start a new Codex session so it picks up the server.

### Google Antigravity

To run the server straight from your checkout in all workspaces:

```bash
node tools/macuse-config.mjs antigravity --pretty --out ~/.gemini/config/mcp_config.json
```

For one workspace, use `/absolute/path/to/your-workspace/.agents/mcp_config.json` instead. Start a new session or open [`/mcp`](https://antigravity.google/docs/mcp/) in the CLI and restart `macuse`.

Alternatively, let the Antigravity CLI register the server for all workspaces:

```bash
agy mcp add --env "MACUSE_CWD=$PWD" macuse "$(node -p 'process.execPath')" "$PWD/tools/macuse-mcp.mjs"
```

Antigravity also discovers the `/macuse` skill when you open the Macuse checkout as a workspace. To use it everywhere, add `{ "path": "/absolute/path/to/macuse/skills" }` to `entries` in [`~/.gemini/config/skills.json`](https://antigravity.google/docs/skills/).

**Prefer the server and skill together?** Install the [local plugin](https://antigravity.google/docs/build-plugins/) instead of registering either separately:

```bash
agy plugin install "$PWD"
```

Start a new Antigravity session. The plugin runs `node` by name, so Antigravity needs to be able to find it on `PATH`. If it can't, use the checkout configuration above to specify Node's full path.

### Other MCP clients

If your client uses a JSON file with an `mcpServers` object, supply its path:

```bash
node tools/macuse-config.mjs generic --pretty --out /absolute/path/to/config.json
```

For clients with a setup form or a different file format, print the settings and enter the `command`, `args` and `env` values for a local stdio server:

```bash
node tools/macuse-config.mjs generic --pretty
```

Restart the server in your client after saving.

## Try it

Ask your agent:

> Call `macuse_list` with `{"includeWindows":false}` and tell me which apps are running.

You should get a list of apps without a permission prompt. This first native call downloads and verifies the signed Macuse Helper. When you ask for windows, screenshots or OCR, macOS requests [access for Macuse Helper](local-install.md) as needed.

For signed-in tabs, follow [browser setup](local-install.md#browser-setup) on the same Mac, then ask the agent to call `macuse_list` with `includeBrowserTabs: true`. The same server handles [page actions](../../skills/macuse/SKILL.md#signed-in-browser-tabs) through `macuse_act`. If [sign-in](local-install.md#sign-in-on-a-linked-tab) needs a code, enter it directly on the verified site, never in chat. The private `page_enter_code` prompt requires interactive Pi and isn’t available over MCP.

When using `macuse_observe` with `textRange`, read `structuredContent.textSlice.text`. Macuse can omit a duplicate `axText` preview to fit the MCP SDK’s 10 MiB stdio buffer. If the result still doesn’t fit, request a smaller range.

## Update Macuse

From the Macuse checkout:

```bash
git pull --ff-only
npm ci --omit=dev --ignore-scripts
```

- **Server running from the checkout:** No configuration change is needed unless you moved the checkout or Node changed paths. In that case, rerun your registration command with the same options to refresh the paths.
- **Antigravity plugin:** Run `agy plugin install "$PWD"` again to replace Antigravity’s copy with the updated checkout.

Restart the MCP server or quit and reopen the client so it uses the new code and dependencies. Disconnecting stops any workflow recording in that session. The next native call updates the shared helper if needed.

If you linked Chrome or Brave, the installed files refresh the next time Macuse uses the link. To apply an extension change to an open profile right away, click **Reload** for Macuse on `chrome://extensions` or `brave://extensions`.

## Customize the server

Omit `--out` on any `macuse-config.mjs` command to preview the generated settings. Use `--pretty` for readable JSON, `--server <name>` to choose a name other than `macuse`, and `--cwd <path>` to change where relative paths such as `saveImagePath` resolve. The default is the Macuse checkout.

Refreshing an existing entry replaces the launch command, arguments and `MACUSE_CWD` but keeps other environment variables. To change the helper's installation folder, set `MACUSE_HELPER_DIR` in the server's `env`. Leave `MACUSE_HELPER_SIGN_IDENTITY` unset unless you're [building from source](local-install.md#building-from-source-developers-only).
