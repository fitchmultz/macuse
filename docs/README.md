# macuse documentation

`macuse` v1.0 provides background-first native macOS desktop automation for Pi, CLI, and MCP clients through its own lazily compiled, signed Swift helper (`MacuseHelper.app`). Optional Record & Replay and Computer History tools run through a separate lazy auxiliary transport only when invoked.

## Start here

- [Install & quickstart](../README.md) — overview, 5 native tools, quick examples, and CLI/MCP install.
- [Agent usage skill](../skills/macuse/SKILL.md) — concise operating playbook and background-first action ladder for agents.

## Core reference

- [Tool & session reference](reference/usage.md) — complete schemas and examples for `macuse_list`, `macuse_observe`, `macuse_act` (24 actions), `macuse_wait` (8 conditions), `macuse_reset`, Vision OCR, `saveImagePath`, error codes, Pi tool selection, and CLI/session mode.
- [Architecture](reference/architecture.md) — `MacuseHelper.app` Swift compilation and signing, LaunchServices Unix socket transport, window/process-birth identity pinning, background dispatch and focus guards, occlusion-proof ScreenCaptureKit capture, Vision OCR, and optional `AuxiliaryRuntime`.
- [Safety policy](reference/safety-policy.md) — user authorization boundaries, mutation gates, focus guards, secure-field exclusions, unknown-outcome recovery, and recording/privacy rules.
- [Local installation & permissions](reference/local-install.md) — macOS 14+ requirements, `xcrun swiftc`, code signing, Accessibility and Screen Recording grants, Pi/SDK tool selection, and troubleshooting.
- [MCP setup](reference/cursor-mcp-setup.md) — Cursor, Claude Desktop, and standard stdio MCP client setup.

## Engineering standard & history

- [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) — canonical strict Oxlint, Oxfmt, TypeScript, and verification standard.
- [Engineering standard records](reference/engineering-standard-records.md) — repository adoption record, quality exceptions, and compliance inventory.
- [Changelog](../CHANGELOG.md) — release history and breaking changes.
