# Engineering standard record

Macuse follows the [Agentic Engineering Baseline v1.8](https://fitchhub.com/standards/agent-baseline/v1.8.md) and the [Strict Oxlint and Oxfmt Engineering Standard v6.4](https://fitchhub.com/standards/oxlint-oxfmt/v6.4.md).

[`.fitchhub/standards-record.json`](../../.fitchhub/standards-record.json) is the machine-checked source for pinned standards, standing waivers, and file-size overrides. `npm run check:waivers` validates the record and runs waiver removal probes. `npm run check:size` enforces source limits, including the approved override for the [self-contained browser page runner](../../browser/page.js).

The root compiler keeps `exactOptionalPropertyTypes` enabled and temporarily inherits `skipLibCheck: true` because of upstream Roam, Chord, and Happy DOM declarations. The [declaration project](../../tsconfig.declarations.json) and [packed consumer test](../../tools/tests/packed-consumer.test.mjs) keep full library checking on for the owned declaration and consumer surfaces. The waiver probe signals when the root project can restore full library checking.

The repository pins Node 24 types while Pi's declarations still refer to `path.PlatformPath`, which Node 26 types no longer export. This type dependency does not change the supported Node runtimes.

[`.oxlintrc.json`](../../.oxlintrc.json) limits the `nodeTest` promise allowance to the alias imported from `node:test` in top-level test files. The [repo policy plugin](../../tools/oxlint-suppressions-plugin.mjs) rejects nested `nodeTest` registrations; use `await t.test(...)` or return the subtest promise. Other lint suppressions require one rule and an inline reason on the preceding line.

See [Code quality](../code-quality.md) for the audited Swift and Objective-C boundaries, including the [native observation tests](../../tools/tests/NativeObservationTests.swift).
