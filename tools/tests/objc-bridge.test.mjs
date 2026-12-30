import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), "macuse-objc-neg-"));
  try {
    writeFileSync(join(dir, "ApplicationName.h"), headerContent);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

nodeTest(
  "ApplicationName.h passes strict ARC, Clang Static Analyzer, ASan/UBSan/function, TSan, and negative control",
  { skip: !appleSilicon },
  () => {
    assert.doesNotThrow(() => runObjcBridgeCheck());
  },
);

nodeTest(
  "runObjcBridgeCheck rejects leaking pragmas, -Wshadow violations, and broken headers",
  { skip: !appleSilicon },
  async (t) => {
    const validHeader = readFileSync(headerPath, "utf8");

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
