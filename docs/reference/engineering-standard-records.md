# Engineering standard records

Macuse adopted the [Strict Oxlint and Oxfmt Engineering Standard v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md). Follow the [contributor instructions](../../AGENTS.md) for the current standard. The checks below describe the maintained codebase; the [adoption evidence](#adoption-evidence) describes one revision.

## Ownership and acceptance

Node runs the CLI, MCP server and shared JavaScript directly. Pi loads the erasable TypeScript extension. Keep the [manifest](../../package.json) and lockfile together. Node types track the oldest supported major. Native execution requires Apple Silicon macOS. Linux and Android installations register no Macuse tools or commands. There are no standalone starter templates.

### What the checks cover

- [Oxlint](../../.oxlintrc.json) checks the tree with tsrs. Production functions take at most four parameters. Test support under `tools/tests` uses the test limits. Only `tools/tests/*.test.mjs` gets the [Node registration exception](#qx-008-node-test-registration-promises).
- The integration probes listed in the Oxlint override keep production size limits. They set `checkTypePredicates: false` for `typescript/no-unnecessary-condition` so assertions can narrow values even when the declared types already do.
- [Oxfmt](../../.oxfmtrc.json) formats supported maintained files. npm generates the lockfile.
- [NodeNext](../../tsconfig.json) checks implementations and consumers, including hidden CI scripts. Pi provider declarations import JSON without the import attributes NodeNext requires (TS1543). The [declaration project](../../tsconfig.declarations.json) uses bundler resolution and `skipLibCheck: false` to check handwritten declarations and their dependencies without changing runtime imports.
- Swift warnings fail the [helper and installer builds](../../lib/helper-build.mjs) and fixture compilations. The [macOS bundle test](../../tools/tests/helper-bundle.test.mjs) builds the optimized helper from all native sources, including `Main.swift`, then checks its symbols and stdio behavior. The [helper release](releasing.md) tracks native inputs and the build recipe, independent of TypeScript output.

### Run the checks

Run `npm ci --ignore-scripts`, then `npm run check:compat` for all [acceptance phases](../../tools/compat-gates.mjs). [CI](../../.github/workflows/ci.yml) runs portable checks on Linux and offline Swift tests on macOS. [Pi compatibility](../../.github/workflows/pi-compatibility.yml) covers official Pi and Fitch Pi.

## Adoption evidence

At [daa5616](https://github.com/fitchmultz/macuse/commit/daa561674f2dfe109ffaff0da5e9724da1ed35ec), npm 12.2.3 installed Oxlint and `@oxlint/plugins` 1.98.0, Oxfmt 0.83.0, tsrs 7.1.0-rc.5 and TypeScript 7.1.2 from the lockfile.

- **Coverage:** `git ls-files`, `oxlint --debug=files .` and `tsc --listFilesOnly` agreed on all 63 paths outside dependencies: 52 `.mjs`, four `.ts` and seven `.d.mts`. `tsc --showConfig` confirmed `checkJs`. The declaration project's file list matched all seven declarations, including the repository-only CLI utility declaration.
- **Checks:** Oxfmt passed on the root and the explicit source list. `npm run lint`, `npm run typecheck`, policy and lock freshness checks passed.
- **Failure probes:** A temporary `MacuseSession.callTool(42)` in `lib/native-client.mjs` produced TS2345 and a floating-Promise finding despite the adjacent declaration. The lint command rejected a discarded `forEach` result, mixed-case file suppressions, self-targeting directives and an unawaited subtest. All probes were removed.
- **Behavior:** The MCP stdio check listed all eight tools. Targeted command lifecycle, image restoration, helper verification and policy tests passed. No Swift input changed and the helper digest matched the release pin.

## Quality-exception record

The [directive manifest](../../configs/engineering-directive-sites.json) lists authorized inline Oxlint directives. The [plugin](../../tools/oxlint-suppressions-plugin.mjs) and [policy check](../../tools/check-engineering-policy.mjs) look for the corresponding `### QX-NNN:` headings below.

Retired IDs remain reserved: `QX-001`, `QX-004`–`QX-007`, `QX-009` and `QX-010`. The lifecycle tests replaced the partial-context casts covered by QX-007 with Pi's command-context factory.

### QX-002: Low-level MCP server

- **Scope:** `typescript/no-deprecated` only on `new Server(...)` in [the MCP server](../../tools/macuse-mcp.mjs).
- **Reason:** `@modelcontextprotocol/sdk` 1.32.3 reserves the deprecated low-level server for advanced use. `McpServer.registerTool` requires Zod schemas (`server/mcp.d.ts`). Recreating the action unions in Zod would duplicate [the tool definitions](../../lib/tools.mjs).
- **Verification:** MCP transport tests check the published schemas and calls. Revisit when the SDK accepts raw JSON Schema registration.

### QX-003: MCP protocol close callback

- **Scope:** `unicorn/prefer-add-event-listener` only on `server.onclose = ...` in [the MCP server](../../tools/macuse-mcp.mjs).
- **Reason:** SDK 1.32.3 exposes `Protocol.onclose` as a replaceable callback (`shared/protocol.d.ts`). The protocol is not an `EventTarget`.
- **Verification:** Type checking and stdio shutdown tests cover the shared shutdown path. Revisit if the SDK introduces close listeners.

### QX-008: Node test registration promises

- **Scope:** The [runner override](../../.oxlintrc.json) for `typescript/no-floating-promises` lists `nodeTest` from `node:test` in `allowForKnownSafeCalls`.
- **Reason:** Node schedules top-level registrations. Awaiting each call would serialize module evaluation. tsrs exempts this alias regardless of lexical position, so `repo-policy/no-nested-node-test` rejects calls inside helpers and test callbacks.
- **Verification:** At adoption, a module-level `nodeTest` passed while both `t.test()` and an unrelated floating Promise in the same test failed. Recheck this distinction on runner or backend changes.

### QX-011: Resolve registered application names

- **Scope:** [ApplicationName.h](../../native/ApplicationName.h) disables Clang's `-Wdeprecated-declarations` only around `[workspace fullPathForApplication:name]`.
- **Reason:** The macOS SDK documents name lookup with or without `.app` in `AppKit/NSWorkspace.h`. Its [recommended replacement](<https://developer.apple.com/documentation/appkit/nsworkspace/urlforapplication(withbundleidentifier:)>) takes a bundle identifier, which Macuse already tries first.
- **Evidence:** A comparison against `NSWorkspace` used 68 selectors without launching apps. Spotlight missed seven (including Archive Utility and the System Preferences alias) and selected a different bundle for Siri. The [offline test](../../tools/tests/native-observation.swift) checks names, IDs and paths. A second deprecated call outside the pragma still fails with warnings as errors.
- **Migration:** At adoption, [macOS CI](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md) defaulted to [Xcode 26.6 with Swift 6.3](https://developer.apple.com/documentation/xcode-release-notes/xcode-26_6-release-notes). Once all supported source builds and CI use [Swift 6.4 or later](https://www.swift.org/blog/swift-6.4-released/), replace the bridge with `@diagnose(DeprecatedDeclaration, as: warning)` on the single Swift lookup.
- **Removal:** Retire the exception when a supported public API preserves registered names, aliases and bundle selection.

### QX-012: Self-contained browser page runner size

- **Scope:** Scoped override in [`.oxlintrc.json`](../../.oxlintrc.json) for `["browser/page.js"]` raising `max-lines` from `800` to `1200` (still bounded, with `skipBlankLines: true` and `skipComments: true`).
- **Reason:** Both Chrome (`chrome.scripting.executeScript({ func: runPage })` in [`browser/worker.js`](../../browser/worker.js)) and Safari Apple Events (`runPage.toString()` in [`lib/browser-pages.mjs`](../../lib/browser-pages.mjs)) serialize `runPage` verbatim into isolated page contexts. Helpers cannot live in imported modules without replacing single-function injection with custom script concatenation across both transports. Adding `page_press`, `page_scroll`, `page_upload`, `display: contents` visibility, shadow-DOM CSS fallback, pointer/mouse click sequences, auto-format/unmount handling, and richer target diagnostics pushed the file from 794 to ~1,196 code lines.
- **Verification:** `browser/page.js` keeps all function-level limits (`complexity <= 10`, `max-depth <= 3`, `max-params <= 4`) and zero inline suppressions. [`tools/tests/browser-ext-upgrades.test.mjs`](../../tools/tests/browser-ext-upgrades.test.mjs) executes the exact serialized `runPage.toString()` inside a VM context.
- **Removal:** Lower back to `800` or split helpers if both injection paths move to bundled scripts.
