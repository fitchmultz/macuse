import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { runObjcBridgeCheck } from "../check-objc-bridge.mjs";

const appleSilicon = process.platform === "darwin" && process.arch === "arm64";
const headerPath = fileURLToPath(new URL("../../native/ApplicationName.h", import.meta.url));

nodeTest(
  "ApplicationName.h catches vendor exceptions, drains its pool, and passes strict Clang checks",
  { skip: !appleSilicon },
  () => runObjcBridgeCheck(),
);

nodeTest(
  "runObjcBridgeCheck rejects broken exception handling, cleanup, and compiler controls",
  { skip: !appleSilicon },
  async (t) => {
    const validHeader = readFileSync(headerPath, "utf8");

    for (const [name, target, replacement, expected] of /** @type {const} */ ([
      [
        "exception fallback",
        "return nil;",
        'return @"unexpected path";',
        /vendor exception did not become nil/u,
      ],
      ["object release", "@autoreleasepool {", "{", /bridge did not drain its autorelease pool/u],
      [
        "diagnostic scope",
        "#pragma clang diagnostic pop\n",
        "",
        /negative control did not fail with -Wdeprecated-declarations/u,
      ],
      [
        "strict Clang warnings",
        "@autoreleasepool {",
        "@autoreleasepool {\n    int shadowed = 0;\n    { int shadowed = 1; (void)shadowed; }\n    (void)shadowed;",
        /-Wshadow/u,
      ],
    ])) {
      await t.test(name, () => {
        using dir = mkdtempDisposableSync(join(tmpdir(), "macuse-objc-neg-"));
        assert.ok(validHeader.includes(target), `missing bridge mutation target ${target}`);
        writeFileSync(
          join(dir.path, "ApplicationName.h"),
          validHeader.replace(target, replacement),
        );
        assert.throws(() => runObjcBridgeCheck(dir.path), expected);
      });
    }
  },
);
