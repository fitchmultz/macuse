# Engineering standard records

Macuse follows the [Strict Oxlint and Oxfmt Engineering Standard v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md). [Contributor instructions](../../AGENTS.md) track the latest edition.

## Ownership and acceptance

Node loads the CLI, MCP server and shared JavaScript directly. Pi loads the erasable TypeScript extension. Keep the [manifest](../../package.json) and lockfile together; Node types follow the oldest supported major. Native execution requires Apple Silicon macOS. Linux and Android installations register no Macuse tools.

- [Oxlint](../../.oxlintrc.json) checks the whole tree with tsrs. Production keeps a four-parameter limit. Test support under `tools/tests` uses test limits. The named integration probes also allow redundant assertion narrowing, but retain production size limits. The Node registration exception applies only to runner files. [Oxfmt](../../.oxfmtrc.json) owns supported maintained files; npm generates the lockfile.
- [NodeNext](../../tsconfig.json) checks implementations and consumers, including hidden CI scripts. The Pi provider declarations import JSON without Node import attributes (TS1543). The [declaration project](../../tsconfig.declarations.json) checks handwritten declarations and their real dependencies with bundler resolution and `skipLibCheck: false`; it never controls runtime imports.
- Swift warnings fail the [helper and installer builds](../../lib/helper-build.mjs) and fixture compilations. The [macOS bundle test](../../tools/tests/helper-bundle.test.mjs) builds the optimized helper from all native sources, including `Main.swift`, before checking its symbols and stdio behavior.
- `npm ci --ignore-scripts` then `npm run check:compat` runs the [acceptance phases](../../tools/compat-gates.mjs). [CI](../../.github/workflows/ci.yml) splits portable contracts and offline Swift tests; [Pi compatibility](../../.github/workflows/pi-compatibility.yml) exercises official Pi and Fitch Pi. The [helper release](releasing.md) is pinned to native inputs, not generated TypeScript. There are no standalone starter templates.

## Adoption evidence

At [daa5616](https://github.com/fitchmultz/macuse/commit/daa561674f2dfe109ffaff0da5e9724da1ed35ec), npm 12.2.3 installed Oxlint and `@oxlint/plugins` 1.98.0, Oxfmt 0.83.0, tsrs 7.1.0-rc.5 and TypeScript 7.1.2 from the lockfile. The following results are specific to that revision:

- `git ls-files`, `oxlint --debug=files .` and `tsc --listFilesOnly` (excluding dependencies) agreed on all 63 paths: 52 `.mjs`, four `.ts` and seven `.d.mts`. `tsc --showConfig` confirmed `checkJs`; the second project's file list matched all seven declarations, including the repository-only CLI utility declaration. Oxfmt passed on the root and the explicit source list.
- `npm run lint`, `npm run typecheck`, policy and lock freshness checks passed. A temporary call to `MacuseSession.callTool(42)` in `lib/native-client.mjs` produced TS2345 and a floating-Promise finding despite the adjacent declaration. The actual lint command rejected a discarded `forEach` result, mixed-case file suppressions, self-targeting directives and an unawaited subtest. Probes were removed.
- The MCP stdio check listed all eight tools. Targeted command lifecycle, image restoration, helper verification and policy tests passed. The helper input digest matched its release pin; no Swift input changed.

Authorized Oxlint inline sites are inventoried in [the directive manifest](../../configs/engineering-directive-sites.json) and enforced by [the plugin](../../tools/oxlint-suppressions-plugin.mjs) and [policy check](../../tools/check-engineering-policy.mjs). Retired IDs (`QX-001`, `QX-004`–`QX-007`, `QX-009`, `QX-010`) are reserved. The lifecycle tests now use Pi's command-context factory instead of the partial-context casts formerly covered by QX-007.

## Quality-exception record

### QX-002: Low-level MCP server

- **Scope:** `typescript/no-deprecated` on `new Server(...)` in `tools/macuse-mcp.mjs`.
- **Rationale:** In `@modelcontextprotocol/sdk` 1.32.3 the low-level server is deprecated except for advanced use. `McpServer.registerTool` requires Zod shapes (`server/mcp.d.ts`), which would duplicate the action unions owned by `lib/tools.mjs`. Only the constructor loses the deprecation diagnostic. MCP transport tests check published schemas and calls. Revisit when the SDK accepts raw JSON Schema registration.

### QX-003: MCP protocol close callback

- **Scope:** `unicorn/prefer-add-event-listener` on `server.onclose = ...` in `tools/macuse-mcp.mjs`.
- **Rationale:** SDK 1.32.3 exposes `Protocol.onclose` as a replaceable callback (`shared/protocol.d.ts`), not an `EventTarget`. The listener preference is suppressed only there. Type checking and stdio shutdown tests cover the shared shutdown path. Revisit if the SDK introduces close listeners.

### QX-008: Node test registration promises

- **Scope:** Test-override `allowForKnownSafeCalls` on `typescript/no-floating-promises` for `nodeTest` from `node:test` (`.oxlintrc.json`).
- **Rationale:** Node schedules top-level registration; awaiting each call would serialize module evaluation. tsrs exempts this package alias regardless of lexical position, so `repo-policy/no-nested-node-test` rejects calls inside helpers and test callbacks. On the adoption revision, `nodeTest` at module scope passed while both `t.test()` and an unrelated floating Promise in the same test failed. Recheck this distinction on runner or backend changes.

### QX-011: Resolve registered application names

- **Scope:** [ApplicationName.h](../../native/ApplicationName.h) disables Clang's `-Wdeprecated-declarations` only around `[workspace fullPathForApplication:name]`. The macOS SDK documents name lookup with or without `.app` in `AppKit/NSWorkspace.h`. Its [recommended replacement](<https://developer.apple.com/documentation/appkit/nsworkspace/urlforapplication(withbundleidentifier:)>) takes a bundle identifier, which Macuse already tries first.
- **Evidence:** Comparing 68 selectors against `NSWorkspace` without launching apps, Spotlight missed seven (including Archive Utility and the System Preferences alias) and selected a different bundle for Siri. The [offline test](../../tools/tests/native-observation.swift) checks names, IDs and paths. A second deprecated call outside the pragma still fails with warnings as errors.
- **Removal:** At adoption, [macOS CI](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md) defaulted to [Xcode 26.6 with Swift 6.3](https://developer.apple.com/documentation/xcode-release-notes/xcode-26_6-release-notes). Once all supported source builds and CI use [Swift 6.4 or later](https://www.swift.org/blog/swift-6.4-released/), replace the bridge with `@diagnose(DeprecatedDeclaration, as: warning)` on the single Swift lookup. Remove the exception entirely when a supported public API preserves registered names, aliases and bundle selection.
