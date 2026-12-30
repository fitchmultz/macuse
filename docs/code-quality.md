# Code quality

The [engineering standard record](reference/engineering-standard-records.md) links to Macuse's pinned standards and machine-checked waivers. These native interoperability boundaries are audited under [Baseline v1.8 §7](https://fitchhub.com/standards/agent-baseline/v1.8.md#7-swift-6-and-c23-bridges).

## Swift interop boundaries

- [`native/Discovery.swift`](../native/Discovery.swift) resolves `_AXUIElementGetWindow` with `dlsym`. The public Accessibility SDK has no equivalent for mapping an AX window to its WindowServer ID. Only a non-null symbol is cast, using the C calling convention and the signature `AXError(AXUIElementRef, CGWindowID *)`. The lookup accepts only a successful, nonzero ID; callers otherwise get no ID from this path.
- [`native/InputPointer.swift`](../native/InputPointer.swift) resolves `CGEventSetWindowLocation` with `dlsym`. The public Core Graphics SDK has no equivalent setter for window-local coordinates. Only a non-null symbol is cast to `void(CGEventRef, CGPoint)`. Background pointer delivery requires the setter and a pinned window's bounds, ID, and PID. Macuse converts coordinates to that window's local space and posts to the same PID. Without the setter or window details, this path is unavailable.
- [`native/Protocol.swift`](../native/Protocol.swift) marks `AXReference` as `@unchecked Sendable`. The wrapper carries only an immutable, opaque Core Foundation handle, which ARC keeps alive across workers. Initial messaging timeouts are set before publication; writes to timeouts on shared handles go through `setAXMessagingTimeout` under `OSAllocatedUnfairLock`. Attributes, observers, and mutable caches are outside this boundary.

## Objective-C application name lookup

[`native/ApplicationName.h`](../native/ApplicationName.h) uses `NSWorkspace.fullPathForApplication:` to resolve registered names and aliases after bundle-ID lookup. The replacement API takes a bundle ID. The `-Wdeprecated-declarations` pragma covers only that call, and the `@try/@catch` boundary returns `nil` if AppKit raises an Objective-C exception before returning to Swift. The [bridge check](../tools/check-objc-bridge.mjs) checks the isolated boundary with strict Clang warnings and sanitizers; the [native observation tests](../tools/tests/NativeObservationTests.swift) cover names, bundle IDs, and paths.

The [repo guard](../tools/check-engineering-policy.mjs) rejects additional native diagnostic suppressions and fails on macOS CI once Swift reaches 6.4. At that point, migrate the isolated lookup to Swift's scoped `@diagnose` and verify that supported application names and aliases still resolve.
