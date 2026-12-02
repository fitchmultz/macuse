# Engineering standard records

Records for the adoption of the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md) (canonical agent pointer: `https://fitchhub.com/standards/oxlint-oxfmt.md`). Quality exceptions follow the standard's Section 2 and Appendix B.

## Adoption record

| Field                   | Value                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository              | `fitchmultz/macuse`                                                                                                                                                                                                                                                                                                                                                   |
| Adopted standard        | v5.8 (`https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md`)                                                                                                                                                                                                                                                                                                          |
| Supported runtimes      | Node.js `^24.22.3 \|\| >=26.13.1`; macOS 14+ hosts for native desktop checks                                                                                                                                                                                                                                                                                          |
| Package manager         | npm (`npm@12.2.1`), committed lockfile (`package-lock.json`)                                                                                                                                                                                                                                                                                                          |
| Toolchain               | `oxlint@1.96.0`, `tsrs@7.1.0-beta.tsrs8`, `oxfmt@0.81.0`, `typescript@7.0.2` (`devDependencies`, exact)                                                                                                                                                                                                                                                               |
| Lint configuration      | `.oxlintrc.json` (v5.8 Appendix A baseline with Section 6.4 Option 2 `nodeTest` allowance in test overrides, stricter local `max-params: 4` preserved under Section 9.5; `ignorePatterns`: `node_modules`, `.scratch`, `subagent-output`)                                                                                                                             |
| Suppression enforcement | `tools/oxlint-suppressions-plugin.mjs` registered via `jsPlugins` with `repo-policy/no-disables` and `repo-policy/no-nested-node-test` at `"error"` in root `rules`                                                                                                                                                                                                   |
| Formatter configuration | `.oxfmtrc.json` (v5.8 Section 7.1 baseline with `sortPackageJson: true`)                                                                                                                                                                                                                                                                                              |
| Formatter ownership     | `oxfmt` owns maintained `.mjs`, `.d.mts`, `.ts`, `.json`, `.md`, and `.yml` files. `package-lock.json` is generated output owned by npm. Swift sources (`.swift`) and vendored bytes have no `oxfmt` owner.                                                                                                                                                           |
| Compiler projects       | Root `tsconfig.json` compiles `extensions/**/*.ts`, `.github/scripts/**`, and all maintained JavaScript (`lib/**/*.mjs`, `tools/**/*.mjs`) with `allowJs`/`checkJs` and Section 4.2 strict options; `.d.mts` declarations are checked by `tsconfig.declarations.json` with `skipLibCheck: false`. Both projects run in `npm run typecheck` and pass with zero errors. |
| Source profiles         | Production: `lib/`, `extensions/`, `tools/*.mjs`, `.github/scripts/`. Tests: `tools/tests/*.test.mjs` and `tools/tests/native-stream-fixture.mjs`. Handwritten declarations: `lib/*.d.mts`, `tools/*.d.mts`. Test runner: `node:test`.                                                                                                                                |
| Acceptance commands     | `npm run check` / `npm run check:compat` (canonical aggregate), `npm run ci`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run pack:check`                                                                                                                                                                                           |
| Hosted CI               | `.github/workflows/ci.yml` (Linux offline contracts + macOS native & Pi hosts) and `.github/workflows/pi-compatibility.yml`                                                                                                                                                                                                                                           |
| Verification evidence   | Upgraded on branch `chore/oxlint-oxfmt-v5-8` (`npm run check:compat` passing all gates locally; hosted CI tracked on the linked upgrade PR).                                                                                                                                                                                                                          |

### Stricter local rules preserved under Section 9.5

- **`max-params: 4` (production root rule):** Kept stricter than the v5.8 baseline of `5`. All maintained production modules pass cleanly with zero disable directives or parameter-bag workarounds.

### Repo-owned policy and coverage verification

`npm run check` / `npm run check:compat` runs each independent gate and reports all failures (`lint`, `compiler:source`, `compiler:declarations`, `test`, `format`, `lock-freshness`, `policy`, `extension`, `pi-host` on macOS, `package`).

`tools/check-engineering-policy.mjs` verifies repo-owned safeguards without treating Appendix A as a ceiling or re-testing stock tool rules:

- `tools/engineering-policy-config.mjs`: verifies required Oxlint options/categories, `jsPlugins` registration and root `"error"` enforcement (without override relaxation) for the native policy plugin, test-scoped `nodeTest` allowance, retirement of `max-lines-per-function`/`max-statements`, Oxfmt baseline ownership, `package.json`/`compatGates` wiring, and CI `contracts` non-skipping failure propagation.
- `tools/engineering-policy-coverage.mjs`: verifies no unreviewed nested config files, strict compiler options on both `tsconfig.json` and `tsconfig.declarations.json`, and 100% membership of maintained files in both TypeScript and `oxlint --debug=files`.
- `tools/oxlint-suppressions-plugin.mjs` (tested by `tools/tests/oxlint-suppressions-plugin.test.mjs`): native Oxlint JS plugin using `context.sourceCode.getDisableDirectives()` and `context.sourceCode.getAllComments()`. It forbids `@ts-ignore`, `@ts-nocheck`, and `@ts-expect-error` (by prefix, while allowing `@ts-check` and non-directive prose) in checked JS files, throws on `getDisableDirectives().problems` and blanket/self-targeted directives, validates every inline `oxlint-disable-next-line` against `configs/engineering-directive-sites.json` and these records with exact per-file counts, and rejects nested `nodeTest` registrations (`repo-policy/no-nested-node-test`).
- `tools/engineering-policy-directives.mjs` (tested by `tools/tests/engineering-policy.test.mjs`): verifies `configs/engineering-directive-sites.json` uniqueness, decision records, and that every inventoried site's path belongs to the maintained/linted source inventory.

## Quality-exception record

The exact authorized sites are listed in `configs/engineering-directive-sites.json`. During `npm run lint`, the native Oxlint plugin (`tools/oxlint-suppressions-plugin.mjs`) parses inline directives via `context.sourceCode.getDisableDirectives()` and verifies the rule, operation, enclosing test or method, branch, and exact per-file site count against that inventory, while Oxlint reports unused directives. `node tools/check-engineering-policy.mjs` (the `policy` gate in `npm run check`) verifies manifest uniqueness, maintained/linted site paths, and matching decision records. The identifiers below are stable; retired identifiers (`QX-001`, `QX-004`, `QX-005`, `QX-009`, `QX-010`) are not reused.

### QX-002: Low-level MCP server

- **Finding and scope:** `oxlint 1.96.0` and `tsrs 7.1.0-beta.tsrs8` report `typescript/no-deprecated` on `new Server` in `tools/macuse-mcp.mjs`.
- **Contract and comparison:** the server exposes the JSON Schemas already owned by `lib/tools.mjs`. SDK 1.32.1 reserves `Server` for advanced use (`server/index.d.ts:71`). Its `McpServer.registerTool` accepts Zod schemas (`server/mcp.d.ts:161-168`) and `server/mcp.js:905-915` rejects an unrecognized object. Replacing these calls with `registerTool` therefore requires a second schema representation and can change validation or the published schema.
- **Adjustment and evidence:** one operation-bound directive preserves the single schema owner. MCP transport tests exercise tool discovery, results, and evidence; the normal lint gate retains deprecation checks elsewhere. Detection of deprecation at this constructor is lost. Revisit on an SDK upgrade or a native high-level JSON Schema registration API.

### QX-003: MCP protocol close callback

- **Finding and scope:** `unicorn/prefer-add-event-listener` reports the `server.onclose` assignment in the MCP entrypoint (`tools/macuse-mcp.mjs`). SDK 1.32.1 declares `Protocol.onclose` as a callback property (`shared/protocol.d.ts:251`), not an `EventTarget`.
- **Comparison and adjustment:** `server.addEventListener("close", ...)` is not supported by the installed API. The inventoried assignment retains SDK-managed shutdown. The rule remains active elsewhere; detection at this assignment is lost. MCP transport tests and the typecheck exercise the actual API. Revisit if the SDK adds an event-listener API.

### QX-006: Retired

The test sites that required this exception were removed. The identifier is reserved.

### QX-007: Partial Pi command contexts in tests

- **Finding and scope:** `typescript/no-unsafe-type-assertion` reports the two inventoried `ExtensionCommandContext` test fixtures in `tools/tests/pi-lifecycle.test.mjs`.
- **Contract and comparison:** these direct status-command tests supply `hasUI` and `ui.notify`, the fields read by the status handler in `extensions/macuse.ts`. A complete context contains the Pi session, UI, and command lifecycle (`@earendil-works/pi-coding-agent` extension types), which cannot be represented by this small fake. Building a second simulated Pi host would add behavior unrelated to these status assertions; the same suite separately exercises actual SDK session boundaries.
- **Adjustment and evidence:** the two direct handler calls alone use operation-bound casts. The handler's field use and the real-host tests are the soundness boundary, not the assertion itself. Other unsafe assertions remain errors. Revisit if the handler reads more context fields or the tests switch to a real command context.

### QX-008: Node test registration promises

- **Finding and scope:** `typescript/no-floating-promises` reports an unawaited `node:test` registration. Node owns registration scheduling; awaiting every top-level call changes module evaluation. All actual registrations use the imported local name `nodeTest`; the allowance applies only to the test profile and the installed `node:test` declaration origin (v5.8 Section 6.4 Option 2).
- **Comparison and adjustment:** awaiting registrations serializes module evaluation. Per-call suppressions would require a directive on every registration and obscure the tests. The test-profile `allowForKnownSafeCalls` entry retains `checkThenables: true`, `ignoreVoid: false`, and all other options.
- **Verification and limit:** `repo-policy/no-nested-node-test` (`tools/oxlint-suppressions-plugin.mjs`) rejects any `nodeTest` registration syntactically nested inside another registration so nested subtests must use `t.test()`. Revisit when Node declarations, Oxlint origin matching, or registration forms change.

### Retired exceptions (historical)

- **QX-009 (retired in v5.8):** Substitution of `tsrs` for `oxlint-tsgolint`. Superseded by v5.8 Section 5.1, which mandates `tsrs` natively.
- **QX-010 (retired in v5.8):** `max-lines: 750` exception over v5.1.2's 500-line cap. Superseded by v5.8 Section 5.3, which raises the baseline `max-lines` to `800`.
