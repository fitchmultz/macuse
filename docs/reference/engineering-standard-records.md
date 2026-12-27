# Engineering standard records

Macuse follows the [Agentic Engineering Baseline v1.0](https://fitchhub.com/standards/agent-baseline/v1.0.md) and the [Strict Oxlint and Oxfmt Engineering Standard v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md). Follow the [contributor instructions](../../AGENTS.md) for the current standards. The checks below describe the maintained codebase; the [adoption evidence](#adoption-evidence) describes one revision.

## Ownership and acceptance

Node runs the CLI, MCP server and shared JavaScript directly. Pi loads the erasable TypeScript extension. Keep the [manifest](../../package.json) and lockfile together. Node types track the oldest supported major. Native execution requires Apple Silicon macOS. Linux and Android installations register no Macuse tools or commands. There are no standalone starter templates.

### What the checks cover

- [Oxlint](../../.oxlintrc.json) checks the tree with tsrs. Production functions take at most four parameters. Test support under `tools/tests` uses the test limits. Only `tools/tests/*.test.mjs` gets the [Node registration exception](#qx-008-node-test-registration-promises).
- The [integration probes](#qx-013-runtime-equality-assertions-in-integration-probes) retain runtime equality checks and production size limits.
- [Oxfmt](../../.oxfmtrc.json) formats supported maintained files. npm generates the lockfile.
- Both TypeScript projects use NodeNext and check library declarations (`skipLibCheck: false`). The [main project](../../tsconfig.json) checks implementations and consumers, including hidden CI scripts. The [declaration project](../../tsconfig.declarations.json) checks handwritten declarations independently of the JavaScript implementations.
- The installer uses Swift 6. The [helper and offline tests](#qx-014-signed-helper-concurrency-migration) use Swift 5 with [actor isolation for default values](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0411-isolated-default-values.md).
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

Retired IDs remain reserved: `QX-001`–`QX-007`, `QX-009` and `QX-010`. The [MCP server](../../tools/macuse-mcp.mjs) retired QX-002 and QX-003 with the SDK's [stdio factory](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio). `McpServer` exposes request handlers for the shared schemas and closes the session on disconnect. The lifecycle tests replaced the partial-context casts covered by QX-007 with Pi's command-context factory.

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

- **Scope:** Scoped override in [`.oxlintrc.json`](../../.oxlintrc.json) for `["browser/page.js"]` raising `max-lines` from `800` to `1200` (still bounded, with `skipBlankLines: true` and `skipComments: true`).
- **Reason:** Both Chrome (`chrome.scripting.executeScript({ func: runPage })` in [`browser/worker.js`](../../browser/worker.js)) and Safari Apple Events (`runPage.toString()` in [`lib/browser-pages.mjs`](../../lib/browser-pages.mjs)) serialize `runPage` verbatim into isolated page contexts. Helpers cannot live in imported modules without replacing single-function injection with custom script concatenation across both transports. Adding `page_press`, `page_scroll`, `page_upload`, `display: contents` visibility, shadow-DOM CSS fallback, pointer/mouse click sequences, auto-format/unmount handling, and richer target diagnostics pushed the file from 794 to ~1,196 code lines.
- **Verification:** `browser/page.js` keeps all function-level limits (`complexity <= 10`, `max-depth <= 3`, `max-params <= 4`) and zero inline suppressions. [`tools/tests/browser-ext-upgrades.test.mjs`](../../tools/tests/browser-ext-upgrades.test.mjs) executes the exact serialized `runPage.toString()` inside a VM context.
- **Expiry:** Remove the override as soon as `oxlint --deny-warnings browser/page.js` passes with the root 800-line rule and `node --test tools/tests/browser-ext-upgrades.test.mjs` passes. Recheck when either injection path changes.

### QX-013: Runtime equality assertions in integration probes

- **Scope:** Only the seven files in the [integration-probe override](../../.oxlintrc.json) set `checkTypePredicates: false` for `typescript/no-unnecessary-condition`. Other condition checks and production limits remain enabled.
- **Evidence:** Removing that override with Oxlint 1.99.0 produced 43 diagnostics, all on Node `assert.equal` or `assert.deepEqual` calls. For example, the [desktop probe](../../tools/validate-desktop-surfaces.mjs) compares the focused window ID to the pinned window ID. Both can be numbers and still differ.
- **Decision:** Keep the assertions. Removing them would stop detecting incorrect runtime values. Widening the operands to `unknown` would discard useful type information to satisfy the [predicate check](https://typescript-eslint.io/rules/no-unnecessary-condition/#checktypepredicates).
- **Expiry:** On Node declaration or lint backend changes, remove each path that passes `npm run lint` outside the override with its assertions intact. Delete the override when no paths remain.

### QX-014: Signed helper concurrency migration

- **Scope:** [The helper build and its offline Swift tests](../../lib/helper-build.mjs) use `-swift-version 5` without `-strict-concurrency=complete`. The installer already uses Swift 6. Both builds treat warnings as errors.
- **Evidence:** On Apple Swift 6.4.4, `xcrun swiftc -warnings-as-errors -target arm64-apple-macosx14.0 -parse-as-library -swift-version 5 -enable-upcoming-feature IsolatedDefaultValues -strict-concurrency=complete -typecheck -import-objc-header native/ApplicationName.h native/*.swift` reported 29 errors, including non-`Sendable` window inventory and `Discovery` captures in [Wait.swift](../../native/Wait.swift).
- **Decision:** Migrate actor boundaries with the next [signed helper release](releasing.md). Changing the compiler recipe or native sources changes the release digest. The [bundle test](../../tools/tests/helper-bundle.test.mjs) checks the pin and optimized helper; `npm run check:native` also exercises offline observation, waits and observer teardown.
- **Expiry:** This deferral expires when the [release tag](../../lib/helper-release.json) changes from `helper-e75c7307ca834eaa4d17da80425d0bd08e3cada865c61af2b338dfd3a9493ff7`. Enable complete checking or Swift 6 in the shared compiler flags, sign and notarize the matching build, and retire this record when `npm run check:native` passes against the new pin.
