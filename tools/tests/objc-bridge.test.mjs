import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { runObjcBridgeCheck } from "../check-objc-bridge.mjs";

const appleSilicon = process.platform === "darwin" && process.arch === "arm64";
const headerPath = fileURLToPath(new URL("../../native/ApplicationName.h", import.meta.url));

/**
 * @param {string} headerContent
 * @param {(dir: string) => void} fn
 */
function withTempHeader(headerContent, fn) {
  using dir = mkdtempDisposableSync(join(tmpdir(), "macuse-objc-neg-"));
  writeFileSync(join(dir.path, "ApplicationName.h"), headerContent);
  fn(dir.path);
}

nodeTest(
  "ApplicationName.h catches vendor exceptions, drains its pool, and passes strict Clang checks",
  { skip: !appleSilicon },
  () => {
    assert.doesNotThrow(() => runObjcBridgeCheck());
  },
);

nodeTest(
  "runObjcBridgeCheck rejects broken exception handling, cleanup, and compiler controls",
  { skip: !appleSilicon },
  async (t) => {
    const validHeader = readFileSync(headerPath, "utf8");

    await t.test("rejects returning a path after catching the vendor exception", () => {
      const invalid = validHeader.replace("return nil;", 'return @"unexpected path";');
      assert.notEqual(invalid, validHeader);
      withTempHeader(invalid, (dir) => {
        assert.throws(() => runObjcBridgeCheck(dir), /vendor exception did not become nil/);
      });
    });

    await t.test("rejects leaving autoreleased objects for the caller to drain", () => {
      const invalid = validHeader.replace("@autoreleasepool {", "{");
      assert.notEqual(invalid, validHeader);
      withTempHeader(invalid, (dir) => {
        assert.throws(
          () => runObjcBridgeCheck(dir),
          /bridge did not drain its autorelease pool after the vendor exception/,
        );
      });
    });

    await t.test("rejects leaking pragma without diagnostic pop", () => {
      const leaking = validHeader.replace("#pragma clang diagnostic pop\n", "");
      assert.notEqual(leaking, validHeader);
      withTempHeader(leaking, (dir) => {
        assert.throws(
          () => runObjcBridgeCheck(dir),
          /negative control did not fail with -Wdeprecated-declarations/,
        );
      });
    });

    await t.test("rejects -Wshadow in bridged header", () => {
      const shadowed = validHeader.replace(
        "  @autoreleasepool {\n",
        "  @autoreleasepool {\n    int shadowed = 0;\n    { int shadowed = 1; (void)shadowed; }\n    (void)shadowed;\n",
      );
      assert.notEqual(shadowed, validHeader);
      withTempHeader(shadowed, (dir) => {
        assert.throws(() => runObjcBridgeCheck(dir), /-Wshadow/);
      });
    });

    await t.test("rejects broken Objective-C header syntax", () => {
      withTempHeader("this is not valid objective-c syntax @@@;\n", (dir) => {
        assert.throws(() => runObjcBridgeCheck(dir), /ObjC bridge release compile failed/);
      });
    });
  },
);
