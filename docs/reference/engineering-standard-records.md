# Engineering standard records

Macuse follows the [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) and the [Strict Oxlint and Oxfmt Engineering Standard v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md). Follow the [contributor instructions](../../AGENTS.md) for the latest canonical links. The checks below describe the maintained codebase; the [adoption evidence](#adoption-evidence) records the verified audit state.

## Ownership and acceptance

Node runs the CLI, MCP server and shared JavaScript directly. Pi loads the erasable TypeScript extension. Keep the [manifest](../../package.json) and lockfile together. Node types track the oldest supported major. Native execution requires Apple Silicon macOS 14 or later. Linux and Android installations register no Macuse tools or commands. There are no standalone starter templates.

### What the checks cover

- [Oxlint](../../.oxlintrc.json) checks the full JavaScript and TypeScript tree with tsrs (`typeAware: true`, `denyWarnings: true`). Production code enforces `complexity <= 15`, `max-depth <= 4`, `max-params <= 7`, `max-lines <= 1000`, `no-param-reassign` (`props: false`), `import/no-cycle` (`ignoreTypes: true`), `no-empty-function`, and `unicorn/require-post-message-target-origin: "off"` (Macuse uses `chrome.runtime.Port.postMessage`, not cross-window `Window.postMessage`). Test and type-test profiles use `complexity <= 20`, `max-depth <= 5`, `max-params <= 8`, `max-lines: "off"`, and `no-empty-function: "off"`. Only `tools/tests/*.test.mjs` gets the [Node registration exception](#qx-008-node-test-registration-promises).
- The [integration probes](#qx-013-runtime-equality-assertions-in-integration-probes) retain runtime equality checks (`checkTypePredicates: false`) and production size limits.
- [Oxfmt](../../.oxfmtrc.json) formats supported maintained files. npm generates the lockfile, and `tools/check-lock-freshness.mjs` verifies clean lockfile sync without drift.
- Both TypeScript projects use NodeNext and check library declarations (`skipLibCheck: false`). The [main project](../../tsconfig.json) checks implementations and consumers, including hidden CI scripts. The [declaration project](../../tsconfig.declarations.json) checks handwritten declarations independently of the JavaScript implementations.
- The helper, installer, and all five offline Swift test suites compile with Swift 6 (`-swift-version 6 -warnings-as-errors`) targeting `arm64-apple-macosx14.0`, retiring `QX-014`.
- All five offline Swift test suites (`native-observation`, `observer-wake`, `recorder`, `clipboard-workspace`, `screenshot-raster`) execute across three independent modes: optimized release (`-O`), Address Sanitizer (`-sanitize=address` with `halt_on_error=1:abort_on_error=1`), and Thread Sanitizer (`-sanitize=thread` with `halt_on_error=1`), keeping `-O` separate from `-sanitize=address`.
- [Objective-C bridge verification](../../tools/check-objc-bridge.mjs) compiles `native/ApplicationName.h` with Clang `-Wall -Wextra -Werror -Wshadow -fobjc-arc` under fatal ASan and UBSan (`-fsanitize=address,undefined -fno-sanitize-recover=all`).
- The [macOS bundle test](../../tools/tests/helper-bundle.test.mjs) builds the optimized `-O -wmo` Swift 6 helper from all native sources, including `Main.swift`, then checks its symbols, release pin digest, and stdio behavior. The [helper release](releasing.md) tracks native inputs and the build recipe, independent of TypeScript output.
- Workflow and shell gates run `shellcheck` and `actionlint` alongside `tools/check-engineering-policy.mjs` (which enforces waiver expiry and directive coverage).

### Run the checks

Run `npm ci --ignore-scripts`, then `npm run check:compat` for all [acceptance phases](../../tools/compat-gates.mjs). [CI](../../.github/workflows/ci.yml) runs portable checks (including `shellcheck` and `actionlint`) on Linux and offline Swift 6, sanitizer, and Clang bridge gates on macOS. [Pi compatibility](../../.github/workflows/pi-compatibility.yml) covers official Pi and Fitch Pi.

## Adoption evidence

Verified on the Baseline v1.5 / Oxlint v6.2 audit pass (`npm 12.2.3`, Node `v26.15.1`, Apple Swift `6.4.4` targeting `arm64-apple-macosx14.0`). Lockfile-resolved tools: `oxlint 1.99.0`, `@oxlint/plugins 1.99.0`, `oxfmt 0.84.0`, `tsrs 7.1.0`, and `typescript 7.1.2`.

- **Coverage:** `oxlint --debug=files .` checked all 102 maintained JS/TS files (`84 .mjs`, `6 .ts`, `5 .js`, `7 .d.mts`). `tsc --listFilesOnly` covered 104 project files (the exact same 102 JS/TS files plus imported `package.json` and `browser/manifest.json`), with zero unlinted JS/TS paths. `tsc -p tsconfig.declarations.json --listFilesOnly` verified all `7 .d.mts` declarations with `skipLibCheck: false`.
- **Static, policy, and packaging checks:** `npm run check:static` passed (`format:check`, `lint`, `typecheck`, `check-engineering-policy`, `check-lock-freshness`, `repo-contracts`, `npm pack --dry-run`, `shellcheck`, `actionlint`, and all portable unit suites).
- **Native Swift 6 and sanitizer verification:** All five offline Swift test suites passed across `release (-O)`, `ASan`, and `TSan`; `tools/check-objc-bridge.mjs` passed Clang strict warnings + ASan/UBSan; `tools/tests/helper-bundle.test.mjs` verified the Swift 6 `-O -wmo` helper build and release digest parity.
- **Signed helper pin:** Built, Developer ID signed, Apple notarized, stapled, `spctl`-validated, and pinned in [`lib/helper-release.json`](../../lib/helper-release.json) as `helper-0e0ab46c5534939af8a8c25ea5c90d64baffa90ff628b4f22f65dfbcc54e2d27` (`cdhash: f387ceb0894e52258b3f93d7d47a21bca70858df`).

## Quality-exception record

All active entries (`QX-008`, `QX-011`, `QX-012`, and `QX-013`) are narrow tool-level exceptions under Baseline v1.5 Section 1 rather than standing baseline waivers, tracked in [`configs/engineering-waivers.json`](../../configs/engineering-waivers.json) with machine-enforced active/expiry checks. The [directive manifest](../../configs/engineering-directive-sites.json) lists authorized inline Oxlint directives (currently empty). The [plugin](../../tools/oxlint-suppressions-plugin.mjs) and [policy check](../../tools/check-engineering-policy.mjs) require matching `### QX-NNN:` headings below.

Retired IDs remain reserved: `QX-001`–`QX-007`, `QX-009`, `QX-010` and `QX-014`. The [MCP server](../../tools/macuse-mcp.mjs) retired QX-002 and QX-003 with the SDK's [stdio factory](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio). `McpServer` exposes request handlers for the shared schemas and closes the session on disconnect. The lifecycle tests replaced the partial-context casts covered by QX-007 with Pi's command-context factory. The helper build, installer, and all offline Swift test targets retired QX-014 by enabling Swift 6 (`-swift-version 6`).

### QX-008: Node test registration promises

- **Scope:** The [runner override](../../.oxlintrc.json) for `typescript/no-floating-promises` lists `nodeTest` from `node:test` in `allowForKnownSafeCalls`.
- **Reason:** Node schedules top-level registrations. Awaiting each call would serialize module evaluation. tsrs exempts this alias regardless of lexical position, so `repo-policy/no-nested-node-test` rejects calls inside helpers and test callbacks.
- **Verification:** At adoption, a module-level `nodeTest` passed while both `t.test()` and an unrelated floating Promise in the same test failed. Recheck this distinction on runner or backend changes.
- **Expiry:** Remove the allowance when `npm run lint` passes without it and still rejects an unawaited `t.test()` and an unrelated floating Promise in a test callback. Recheck on Node types or lint backend upgrades.

### QX-011: Resolve registered application names

- **Scope:** [ApplicationName.h](../../native/ApplicationName.h) disables Clang's `-Wdeprecated-declarations` only around `[workspace fullPathForApplication:name]`.
- **Reason:** The macOS SDK documents name lookup with or without `.app` in `AppKit/NSWorkspace.h`. Its [recommended replacement](<https://developer.apple.com/documentation/appkit/nsworkspace/urlforapplication(withbundleidentifier:)>) takes a bundle identifier, which Macuse already tries first.
- **Evidence:** A comparison against `NSWorkspace` used 68 selectors without launching apps. Spotlight missed seven (including Archive Utility and the System Preferences alias) and selected a different bundle for Siri. The [offline test](../../tools/tests/native-observation.swift) checks names, IDs and paths. A second deprecated call outside the pragma still fails with warnings as errors.
- **Migration:** At adoption, [macOS CI](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md) defaulted to [Xcode 26.6 with Swift 6.3](https://developer.apple.com/documentation/xcode-release-notes/xcode-26_6-release-notes). Once all supported source builds and CI use [Swift 6.4 or later](https://www.swift.org/blog/swift-6.4-released/), replace the bridge with `@diagnose(DeprecatedDeclaration, as: warning)` on the single Swift lookup.
- **Expiry:** Remove the Clang suppression in the first signed release where the replacement builds with warnings as errors, `node --test tools/tests/native-observation.test.mjs` passes and the selector comparison reports zero missing or different bundles. If the Swift 6.4 migration still needs a diagnostic override, record it separately.

### QX-012: Self-contained browser page runner size

- **Scope:** Scoped override in [`.oxlintrc.json`](../../.oxlintrc.json) for `["browser/page.js"]` raising `max-lines` from `1000` to `1200` (still bounded, with `skipBlankLines: true` and `skipComments: true`).
- **Reason:** Both Chrome (`chrome.scripting.executeScript({ func: runPage })` in [`browser/worker.js`](../../browser/worker.js)) and Safari Apple Events (`runPage.toString()` in [`lib/browser-pages.mjs`](../../lib/browser-pages.mjs)) serialize `runPage` verbatim into isolated page contexts. Helpers cannot live in imported modules without replacing single-function injection with custom script concatenation across both transports. Adding `page_press`, `page_scroll`, `page_upload`, `display: contents` visibility, shadow-DOM CSS fallback, pointer/mouse click sequences, auto-format/unmount handling, and richer target diagnostics pushed the file from 794 to ~1,196 code lines.
- **Verification:** `browser/page.js` keeps all function-level limits (`complexity <= 15`, `max-depth <= 4`, `max-params <= 7`) and zero inline suppressions. [`tools/tests/browser-ext-upgrades.test.mjs`](../../tools/tests/browser-ext-upgrades.test.mjs) executes the exact serialized `runPage.toString()` inside a VM context.
- **Expiry:** Remove the override as soon as `oxlint --deny-warnings browser/page.js` passes with the root 1000-line rule and `node --test tools/tests/browser-ext-upgrades.test.mjs` passes. Recheck when either injection path changes.

### QX-013: Runtime equality assertions in integration probes

- **Scope:** Only the seven files in the [integration-probe override](../../.oxlintrc.json) set `checkTypePredicates: false` for `typescript/no-unnecessary-condition`. Other condition checks and production limits remain enabled.
- **Evidence:** Removing that override with Oxlint 1.99.0 produced 43 diagnostics, all on Node `assert.equal` or `assert.deepEqual` calls. For example, the [desktop probe](../../tools/validate-desktop-surfaces.mjs) compares the focused window ID to the pinned window ID. Both can be numbers and still differ.
- **Decision:** Keep the assertions. Removing them would stop detecting incorrect runtime values. Widening the operands to `unknown` would discard useful type information to satisfy the [predicate check](https://typescript-eslint.io/rules/no-unnecessary-condition/#checktypepredicates).
- **Expiry:** On Node declaration or lint backend changes, remove each path that passes `npm run lint` outside the override with its assertions intact. Delete the override when no paths remain.
