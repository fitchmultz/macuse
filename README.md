# macuse

Ask a coding agent to inspect a Mac app, read a notification, capture a display with OCR, or operate macOS windows and apps. macuse tries background Accessibility and window-targeted Quartz events first without moving your cursor, and automatically focuses or uses session input when a target requires it (or stays strictly in the background with `allowFocus: false`).

Pi, Google Antigravity, the command line and MCP clients all connect to the same signed Mac helper daemon, so you only grant permissions once per capability and repeat calls stay fast.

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

- Ask “In the Staging row, drag Card from Queue to Ready and check it landed there. Leave my typing alone.” Even when a native app draws the board without Accessibility controls, macuse can [locate repeated labels by row and column, drag and verify in one call](skills/macuse/SKILL.md#drag-and-verify).
- Ask “Press Run beside Staging and check that the same row says Running.” Use [`within` to distinguish repeated buttons](skills/macuse/SKILL.md#repeated-controls-and-tables) by row or group. Read rows or select them by name without scrolling, even offscreen if Accessibility exposes them. Macuse finds a single outer table or outline automatically.
- Edit a phrase in place with `replace_text`, without calculating offsets or rewriting a document. Address controls by role or label, even when an earlier step opens the sheet or popover that contains them. See the [live control example](skills/macuse/SKILL.md#core-loop).
- Inspect windows, sheets, popovers, menu bars, the Dock, notifications, displays and the clipboard (text, HTML, RTF, inline or saved PNG, file URLs, available types, or custom UTIs). Capture covered windows or surfaces and run Vision OCR with clickable coordinates without bringing windows forward.
- Click, hover, drag (including multi-step and cross-window drags), scroll, type Unicode, press global shortcuts or media keys, manage windows and apps, control browser tabs, run AppleScript/JXA or Shortcuts, and wait for UI conditions. For ordinary web page DOM work, prefer a browser/CDP tool; macuse excels at native apps, browser chrome, and desktop-wide control.
- Record Accessibility workflows locally with password auto-redaction (up to 24 hours; default 30 minutes).
- Use `/macuse-reset` to discard old observations or `/macuse-stop` to disconnect from the helper. Neither command undoes app changes.

## Focus and privacy

Macuse tries to work in the background first. Where supported, it can edit a text selection or press a button without moving your cursor or redirecting your typing. By default it can bring the target forward when necessary. Set `allowFocus: false` to disable automatic focus changes and foreground input. An explicit `focus_element` action still requests keyboard focus.

Apps can still move focus themselves, for example when [opening a modal sheet](<https://developer.apple.com/documentation/appkit/nswindow/beginsheet(_:completionhandler:)>). Check `userFocusChanged` for a change to the frontmost app, window, or keyboard recipient. `focusChanged` also includes changes local to the background app. For an app that responds asynchronously, use `settleMs` or `observeAfter` to sample focus again before the call returns.

Screenshots, clipboard contents and recordings can contain private data. Keep them local unless you intend to share them.

## More docs

- [Local installation, permissions and CLI examples](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md) · [Antigravity, Cursor, Claude Desktop and other MCP clients](https://github.com/fitchmultz/macuse/blob/main/docs/reference/cursor-mcp-setup.md)
- [Documentation index](https://github.com/fitchmultz/macuse/blob/main/docs/README.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/macuse/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands. Use the [macuse skill](skills/macuse/SKILL.md) for operating apps.
