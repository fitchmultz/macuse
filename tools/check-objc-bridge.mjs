#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { helperSwiftArgs, objcBridgeFlags } from "../lib/helper-build.mjs";

const defaultNativeDir = fileURLToPath(new URL("../native", import.meta.url));
const targetFlagIndex = helperSwiftArgs.indexOf("-target");
const deploymentTarget = targetFlagIndex === -1 ? undefined : helperSwiftArgs[targetFlagIndex + 1];
if (deploymentTarget === undefined || deploymentTarget === "") {
  throw new Error("helperSwiftArgs is missing a -target deployment triple.");
}
const targetFlags = ["-target", deploymentTarget];
const warningFlags = objcBridgeFlags.filter((flag) => flag !== "-Xcc");
if (warningFlags.length === 0) {
  throw new Error("objcBridgeFlags must declare clang warning flags.");
}
// This translation unit catches AppKit exceptions before they can reach Swift.
const baseFlags = [...targetFlags, "-fobjc-arc", "-fobjc-exceptions", ...warningFlags];
const sanitizers = "address,undefined,float-divide-by-zero";

const probeSource = `#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <dispatch/dispatch.h>
#include <stdio.h>
#import "ApplicationName.h"

@interface ThrowingWorkspace : NSWorkspace
@property(nonatomic) BOOL didThrow;
@property(nonatomic, weak, nullable) NSObject *pendingRelease;
@end

@implementation ThrowingWorkspace
- (NSString * _Nullable)fullPathForApplication:(NSString * _Nonnull)name {
  // Leave a release in the bridge's autorelease pool before the vendor call throws.
  NSObject * __autoreleasing token = [NSObject new];
  self.pendingRelease = token;
  self.didThrow = YES;
  @throw [NSException exceptionWithName:NSGenericException reason:name userInfo:nil];
}
@end

int main(void) {
  @autoreleasepool {
    ThrowingWorkspace *throwingWorkspace = [ThrowingWorkspace new];
    NSString *thrown = MacuseApplicationPath(throwingWorkspace, @"Throw from workspace");
    if (!throwingWorkspace.didThrow || thrown != nil) {
      fputs("vendor exception did not become nil\\n", stderr);
      return 1;
    }
    // The caller's pool is still active, so it cannot mask a missing bridge pool.
    if (throwingWorkspace.pendingRelease != nil) {
      fputs("bridge did not drain its autorelease pool after the vendor exception\\n", stderr);
      return 4;
    }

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
 * @param {{
 *   error?: Error | undefined,
 *   status: number | null,
 *   signal: NodeJS.Signals | null,
 *   stdout?: string | null | undefined,
 *   stderr?: string | null | undefined,
 * }} result
 * @returns {string}
 */
function formatProcessFailure(result) {
  /** @type {string[]} */
  const parts = [];
  if (result.error !== undefined) {
    parts.push(result.error.message);
  }
  parts.push(
    result.signal !== null
      ? `signal ${result.signal}`
      : `exit code ${result.status === null ? "unknown" : String(result.status)}`,
  );
  const stdout = (result.stdout ?? "").trim();
  if (stdout !== "") {
    parts.push(`stdout:\n${stdout}`);
  }
  const stderr = (result.stderr ?? "").trim();
  if (stderr !== "") {
    parts.push(`stderr:\n${stderr}`);
  }
  return parts.join("\n");
}

/**
 * @param {string} label
 * @param {string[]} args
 * @param {string} cwd
 */
function runClang(label, args, cwd) {
  const result = spawnSync("/usr/bin/xcrun", ["clang", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`ObjC bridge ${label} failed:\n${formatProcessFailure(result)}`);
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
    throw new Error(`ObjC bridge ${label} execution failed:\n${formatProcessFailure(result)}`);
  }
}

/** @param {string} nativeDir @param {string} dir */
function checkNegativeControl(nativeDir, dir) {
  const source = join(dir, "negative.m");
  writeFileSync(source, negativeSource);
  const result = spawnSync(
    "/usr/bin/xcrun",
    ["clang", ...baseFlags, `-I${nativeDir}`, "-c", source, "-o", join(dir, "negative.o")],
    { cwd: dir, encoding: "utf8", timeout: 60_000 },
  );
  if (
    result.error !== undefined ||
    result.signal !== null ||
    result.status === null ||
    result.status === 0 ||
    !`${result.stdout}${result.stderr}`.includes("-Wdeprecated-declarations")
  ) {
    throw new Error(
      `ObjC bridge negative control ${result.error === undefined ? "did not fail with -Wdeprecated-declarations outside ApplicationName.h" : "failed to run"}:\n${formatProcessFailure(result)}`,
    );
  }
}

/** @param {string} [nativeDir] */
export function runObjcBridgeCheck(nativeDir = defaultNativeDir) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("check-objc-bridge requires Apple Silicon macOS (darwin/arm64).");
  }
  const includeDir = resolve(nativeDir);
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-objc-bridge-"));
  const dir = temp.path;
  const probe = join(dir, "probe.m");
  writeFileSync(probe, probeSource);
  const frameworks = ["-framework", "AppKit", "-framework", "Foundation"];
  const compileFlags = [...baseFlags, `-I${includeDir}`];

  const releaseObject = join(dir, "probe-release.o");
  const releaseBin = join(dir, "probe-release");
  runClang("release compile", [...compileFlags, "-O2", "-c", probe, "-o", releaseObject], dir);
  runClang("release link", [...targetFlags, releaseObject, ...frameworks, "-o", releaseBin], dir);
  runBinary("release", releaseBin, dir, process.env);

  runClang(
    "static analyzer",
    [
      "--analyze",
      "-Xanalyzer",
      "-analyzer-output=text",
      "-Xanalyzer",
      "-analyzer-werror",
      ...compileFlags,
      probe,
      "-o",
      "/dev/null",
    ],
    dir,
  );

  const asanBin = join(dir, "probe-asan");
  runClang(
    `${sanitizers} sanitizer compile`,
    [
      ...compileFlags,
      "-O1",
      "-g",
      `-fsanitize=${sanitizers}`,
      "-fno-sanitize-recover=all",
      ...frameworks,
      probe,
      "-o",
      asanBin,
    ],
    dir,
  );
  runBinary(`${sanitizers} sanitizer`, asanBin, dir, {
    ...process.env,
    ASAN_OPTIONS: "halt_on_error=1",
    UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
  });

  const tsanBin = join(dir, "probe-tsan");
  runClang(
    "TSan compile",
    [
      ...compileFlags,
      "-O1",
      "-g",
      "-fsanitize=thread",
      "-fno-sanitize-recover=all",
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
}

if (import.meta.main) {
  runObjcBridgeCheck();
  console.log(`Objective-C bridge checks passed (ARC, analyzer, ${sanitizers}, thread).`);
}
