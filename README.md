# macuse

Ask a coding agent to inspect a Mac app, read a notification or operate a window behind the one you're using. macuse works without moving your cursor. It prefers background actions, but some apps can bring themselves to the front.

Pi, Google Antigravity, the command line and MCP clients all use the same signed Mac app, so you only grant permissions once per capability.

## Install and start

Requires an Apple Silicon Mac running macOS 14.0+ and arm64 Node.js `24.22.3+` (24.x) or `26.13.1+`. For [Pi](https://github.com/earendil-works/pi) 1.9.0+ or [Fitch Pi](https://github.com/fitchmultz/pi), install from Git:

```bash
pi install git:github.com/fitchmultz/macuse
pi
```

With Finder open, ask Pi:

> Tell me which folder my Finder window is showing. Leave the selection and window position alone.

On first use, macuse downloads and verifies the signed, notarized helper from GitHub Releases. No Xcode or local signing is needed. Approve Accessibility for inspection and control, Screen Recording for screenshots and text recognition, and Automation for each browser whose tabs you want to inspect or navigate.

Run `/macuse-status` in Pi to check the helper. For a permission check without prompts, run `node tools/macuse-doctor.mjs --json` from the root of a [local checkout](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#install-and-reload).

## What you can do

- Inspect windows, sheets, menu bars, the Dock, notifications and displays. Capture a covered window or read text from a screenshot without bringing the window forward.
- Click controls, edit fields, run a series of actions or wait for a window to appear. For ordinary web pages, use a browser tool; macuse is best for native apps and browser dialogs.
- Record a demonstration with explicit permission. Recordings save steps locally, redact passwords and stop after at most 30 minutes.
- Use `/macuse-reset` to discard old observations or `/macuse-stop` to stop the helper. The next request starts it again. Neither command undoes app changes.

## Focus and privacy

Typing and pasting need permission to change focus. A menu command can run without a focus change when the intended window already has focus. If another window would receive the command or the target is ambiguous, macuse refuses the action unless the agent has permission to focus the target first.

Screenshots, clipboard contents and recordings can contain private data. Keep them local unless you intend to share them.

## More docs

- [Local installation, permissions and CLI examples](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md) · [Antigravity, Cursor, Claude Desktop and other MCP clients](https://github.com/fitchmultz/macuse/blob/main/docs/reference/cursor-mcp-setup.md)
- [Documentation index](https://github.com/fitchmultz/macuse/blob/main/docs/README.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/macuse/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands. Use the [macuse skill](skills/macuse/SKILL.md) for operating apps.
