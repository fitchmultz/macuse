# Engineering standard records

Active quality-exception decision records for `fitchmultz/macuse` under the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md).

Authorized inline sites are inventoried in `configs/engineering-directive-sites.json` and enforced by `tools/oxlint-suppressions-plugin.mjs` (`npm run lint`) and `tools/check-engineering-policy.mjs` (`npm run check:compat`). Production modules also keep stricter local `max-params: 4`. Retired IDs (`QX-001`, `QX-004`, `QX-005`, `QX-006`, `QX-009`, `QX-010`) are reserved and not reused.

## Quality-exception record

### QX-002: Low-level MCP server

- **Scope:** `typescript/no-deprecated` on `new Server(...)` in `tools/macuse-mcp.mjs`.
- **Rationale:** `lib/tools.mjs` owns canonical JSON Schemas; `@modelcontextprotocol/sdk` `McpServer.registerTool` requires Zod schemas (`server/mcp.d.ts`), which would duplicate schema definitions and risk validation drift. Covered by MCP transport tests; revisit if the SDK adds high-level raw JSON Schema registration.

### QX-003: MCP protocol close callback

- **Scope:** `unicorn/prefer-add-event-listener` on `server.onclose = ...` in `tools/macuse-mcp.mjs`.
- **Rationale:** `@modelcontextprotocol/sdk` `Protocol.onclose` (`shared/protocol.d.ts`) is a callback property rather than an `EventTarget`. Covered by typecheck and MCP transport tests.

### QX-007: Partial Pi command contexts in tests

- **Scope:** `typescript/no-unsafe-type-assertion` on two `ExtensionCommandContext` status-handler test fixtures in `tools/tests/pi-lifecycle.test.mjs`.
- **Rationale:** Direct unit tests of `/macuse-status` pass only `hasUI` and `ui.notify` (the sole fields read by the handler), while full SDK session lifecycle boundaries are exercised separately in the same suite and `tools/validate-pi-host.mjs`.

### QX-008: Node test registration promises

- **Scope:** Test-override `allowForKnownSafeCalls` on `typescript/no-floating-promises` for `nodeTest` from `node:test` (`.oxlintrc.json`).
- **Rationale:** Top-level `node:test` registrations are scheduled by Node without top-level `await`; `repo-policy/no-nested-node-test` rejects nested `nodeTest` calls so subtests must use awaited `t.test()`.
