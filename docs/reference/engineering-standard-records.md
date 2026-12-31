# Engineering standard record

Macuse follows the [Agentic Engineering Baseline v1.9](https://fitchhub.com/standards/agent-baseline/v1.9.md) and the [Strict Oxlint and Oxfmt Engineering Standard v6.5](https://fitchhub.com/standards/oxlint-oxfmt/v6.5.md).

[`.fitchhub/standards-record.json`](../../.fitchhub/standards-record.json) is the machine-checked source for pinned standards, standing waivers, and file-size overrides. `npm run check:waivers` validates the record and runs waiver removal probes. `npm run check:size` enforces source limits, including the approved override for the [self-contained browser page runner](../../browser/page.js).

The size gate applies the same limits to popup HTML and CSS. Only `browser/page.js` needs more room: Chromium injects the function and Apple Events serializes its source. Neither carries module imports into the page. Both the physical limits in the record and the code-line limit in [Oxlint](../../.oxlintrc.json) apply.

## Host declaration checks

The [host project](../../tsconfig.json) checks JavaScript and TypeScript with `exactOptionalPropertyTypes` enabled. Only this integration project uses `skipLibCheck: true`. The [declaration project](../../tsconfig.declarations.json) checks every maintained declaration with real dependencies. The [external consumer](../../tools/tests/packed-consumer.test.mjs) checks the packed `./durable` export without DOM types, first without optional peers and then with the Durable loader and its real peer. Both checks run in CI with `skipLibCheck: false` and `exactOptionalPropertyTypes: true`.

On SDK updates, run `npm run typecheck`, then `npm exec -- tsc --noEmit --skipLibCheck false`. Restore full library checking in the host project when these upstream conflicts clear:

- Chord and Roam 1.12.0 report TS2344 under exact optional properties. Examples include `@earendil-works/chord/dist/contracts/evolve.d.ts:24` (`MembersShape`) and `@earendil-works/pi-roam/dist/src/api/v1/index.d.ts:90` (optional `signIn`).
- Happy DOM 21.0.4 reports TS2694 in `lib/window/BrowserWindow.d.ts:692`: the Node 24 declarations lack `node:stream/web.UnderlyingDefaultSource`. Retest with Node 26 declarations when Pi no longer requires `path.PlatformPath` in `pi-env/dist/remote-env.d.ts` and `pi-coding-agent/dist/core/tools/find.d.ts`. This development dependency does not change the supported runtimes.

## Verification boundaries

[`.oxlintrc.json`](../../.oxlintrc.json) limits the `nodeTest` promise allowance to the alias imported from `node:test` in top-level test files. The [repo policy plugin](../../tools/oxlint-suppressions-plugin.mjs) rejects nested `nodeTest` registrations; use `await t.test(...)` or return the subtest promise. It also checks compiler comments that native Oxlint misses and forbids disabling either check. Other lint suppressions require one rule and an inline reason on the preceding line.

[Pi compatibility](../../.github/workflows/pi-compatibility.yml) calls the shared qualification workflow with explicit read-only permissions and no secrets. The [policy check](../../tools/check-engineering-policy.mjs) requires a full commit SHA for external actions and any privileged reusable workflow. Macuse does not publish to npm.

See [Code quality](../code-quality.md) for the audited Swift and Objective-C boundaries, including the [native observation tests](../../tools/tests/NativeObservationTests.swift).
