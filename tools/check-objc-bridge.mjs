#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultNativeDir = fileURLToPath(new URL("../native", import.meta.url));
const baseFlags = [
  "-x",
  "objective-c",
  "-target",
  "arm64-apple-macosx14.0",
  "-fobjc-arc",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wshadow",
];

const probeSource = `#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <dispatch/dispatch.h>
#import "ApplicationName.h"

int main(void) {
  @autoreleasepool {
    NSWorkspace *workspace = [NSWorkspace sharedWorkspace];
    NSString *finder = MacuseApplicationPath(workspace, @"Finder");
    NSString *missing = MacuseApplicationPath(workspace, @"com.fitchmultz.macuse.nonexistent.probe");
    if (finder == nil || finder.length == 0 || missing != nil) {
      return 2;
    }
    dispatch_group_t group = dispatch_group_create();
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    __block int failed = 0;
    for (int i = 0; i < 4; i++) {
      dispatch_group_async(group, queue, ^{
        @autoreleasepool {
          NSString *resolved = MacuseApplicationPath(workspace, @"Finder");
          NSString *absent = MacuseApplicationPath(workspace, @"com.fitchmultz.macuse.nonexistent.probe");
          if (resolved == nil || absent != nil) {
            __atomic_store_n(&failed, 1, __ATOMIC_RELEASE);
          }
        }
      });
    }
    dispatch_group_wait(group, DISPATCH_TIME_FOREVER);
    if (__atomic_load_n(&failed, __ATOMIC_ACQUIRE) != 0) {
      return 3;
    }
  }
  return 0;
}
`;

const negativeSource = `#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import "ApplicationName.h"

int main(void) {
  @autoreleasepool {
    NSWorkspace *workspace = [NSWorkspace sharedWorkspace];
    NSString *first = MacuseApplicationPath(workspace, @"Finder");
    NSString *second = [workspace fullPathForApplication:@"Finder"];
    return (first == nil || second == nil) ? 1 : 0;
  }
}
`;

/**
 * @param {string} label
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 */
function runClang(label, args, cwd, env) {
  const result = spawnSync("/usr/bin/xcrun", ["clang", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    ...(env === undefined ? {} : { env }),
  });
  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? `${result.stdout}${result.stderr}`.trim();
    throw new Error(`ObjC bridge ${label} failed: ${detail}`);
  }
}

/**
 * @param {string} label
 * @param {string} binary
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
function runBinary(label, binary, cwd, env) {
  const result = spawnSync(binary, [], { cwd, encoding: "utf8", timeout: 30_000, env });
  if (result.error !== undefined || result.status !== 0) {
    const detail =
      result.error?.message ?? result.signal ?? `${result.stdout}${result.stderr}`.trim();
    throw new Error(`ObjC bridge ${label} execution failed: ${detail}`);
  }
}

/** @param {string} nativeDir @param {string} dir */
function checkNegativeControl(nativeDir, dir) {
  const source = join(dir, "negative.m");
  const output = join(dir, "negative");
  writeFileSync(source, negativeSource);
  const result = spawnSync(
    "/usr/bin/xcrun",
    [
      "clang",
      ...baseFlags,
      `-I${nativeDir}`,
      "-framework",
      "AppKit",
      "-framework",
      "Foundation",
      source,
      "-o",
      output,
    ],
    { cwd: dir, encoding: "utf8", timeout: 60_000 },
  );
  if (result.error !== undefined) {
    throw new Error(`ObjC bridge negative control failed to run: ${result.error.message}`);
  }
  const combined = `${result.stdout}${result.stderr}`;
  if (result.status === 0 || !combined.includes("-Wdeprecated-declarations")) {
    throw new Error(
      "ObjC bridge negative control did not fail with -Wdeprecated-declarations outside ApplicationName.h.",
    );
  }
}

/** @param {string} [nativeDir] */
export function runObjcBridgeCheck(nativeDir = defaultNativeDir) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("check-objc-bridge requires Apple Silicon macOS (darwin/arm64).");
  }
  const includeDir = resolve(nativeDir);
  const dir = mkdtempSync(join(tmpdir(), "macuse-objc-bridge-"));
  try {
    const probe = join(dir, "probe.m");
    writeFileSync(probe, probeSource);
    const frameworks = ["-framework", "AppKit", "-framework", "Foundation"];

    const releaseBin = join(dir, "probe-release");
    runClang(
      "release compile",
      [...baseFlags, "-O2", `-I${includeDir}`, ...frameworks, probe, "-o", releaseBin],
      dir,
    );
    runBinary("release", releaseBin, dir, process.env);

    runClang(
      "static analyzer",
      [
        "--analyze",
        "-Xclang",
        "-analyzer-output=text",
        "-Xclang",
        "-analyzer-werror",
        ...baseFlags,
        `-I${includeDir}`,
        probe,
        "-o",
        "/dev/null",
      ],
      dir,
    );

    const asanBin = join(dir, "probe-asan");
    runClang(
      "ASan+UBSan+function compile",
      [
        ...baseFlags,
        "-O1",
        "-g",
        "-fsanitize=address,undefined,function",
        "-fno-sanitize-recover=all",
        `-I${includeDir}`,
        ...frameworks,
        probe,
        "-o",
        asanBin,
      ],
      dir,
    );
    runBinary("ASan+UBSan+function", asanBin, dir, {
      ...process.env,
      ASAN_OPTIONS: "halt_on_error=1:detect_leaks=0",
      UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
    });

    const tsanBin = join(dir, "probe-tsan");
    runClang(
      "TSan compile",
      [
        ...baseFlags,
        "-O1",
        "-g",
        "-fsanitize=thread",
        "-fno-sanitize-recover=all",
        `-I${includeDir}`,
        ...frameworks,
        probe,
        "-o",
        tsanBin,
      ],
      dir,
    );
    runBinary("TSan", tsanBin, dir, {
      ...process.env,
      TSAN_OPTIONS: "halt_on_error=1",
    });

    checkNegativeControl(includeDir, dir);
    // Keep clang version visible for failure triage.
    execFileSync("/usr/bin/xcrun", ["clang", "--version"], { stdio: "ignore" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  runObjcBridgeCheck();
  console.log("Objective-C bridge checks passed (ARC, analyzer, ASan/UBSan/function, TSan).");
}
