import assert from "node:assert/strict";
import nodeTest from "node:test";
import { runObjcBridgeCheck } from "../check-objc-bridge.mjs";

const appleSilicon = process.platform === "darwin" && process.arch === "arm64";

nodeTest(
  "ApplicationName.h passes strict ARC, Clang Static Analyzer, ASan/UBSan/function, TSan, and negative control",
  { skip: !appleSilicon },
  () => {
    assert.doesNotThrow(() => runObjcBridgeCheck());
  },
);
