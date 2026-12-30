// Maintainer-only. Xcode uses the signed-in developer account for notarization.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { writeAtomic, writeJsonFile } from "./macuse-utils.mjs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildFromSource, helperInputs } from "../lib/helper-build.mjs";
import { HELPER_ASSET, HELPER_BUNDLE_ID, HELPER_TEAM_ID, verify } from "../lib/helper-release.mjs";

const [, , action, directory] = process.argv;
if ((action !== "submit" && action !== "finish") || directory === undefined || directory === "") {
  throw new Error("Usage: node tools/release-helper.mjs <submit|finish> <staging-directory>");
}
const stageDir = directory;
const root = resolve(stageDir);
const archive = join(root, "MacuseHelper.xcarchive");
const output = join(root, "notarized");
const appName = "MacuseHelper.app";
const stamp = join(root, "source-digest");

/** @param {string} path @param {object} data */
function plist(path, data) {
  execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", path, "--", "-"], {
    input: JSON.stringify(data),
    timeout: 15_000,
  });
}

async function submit() {
  const identities = execFileSync(
    "/usr/bin/security",
    ["find-identity", "-v", "-p", "codesigning"],
    {
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  const matches = identities
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.includes('"Developer ID Application:') && line.includes(`(${HELPER_TEAM_ID})"`),
    )
    .flatMap((line) => {
      const match = /"(.+)"$/u.exec(line);
      return match?.[1] === undefined ? [] : [match[1]];
    });
  if (matches.length === 0) {
    throw new Error(`Developer ID Application identity for ${HELPER_TEAM_ID} not found.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple Developer ID Application identities found for ${HELPER_TEAM_ID}: ${matches.join(", ")}`,
    );
  }
  const [identity] = matches;
  if (identity === undefined) {
    throw new Error(`Developer ID Application identity for ${HELPER_TEAM_ID} not found.`);
  }
  await mkdir(root, { mode: 0o700 });
  const { appPath, digest } = await buildFromSource(join(root, "build"), identity, undefined, {
    timestamp: true,
  });
  const apps = join(archive, "Products", "Applications");
  await mkdir(apps, { recursive: true });
  execFileSync("/usr/bin/ditto", [appPath, join(apps, appName)], { timeout: 60_000 });
  /** @param {string} key */
  const value = (key) =>
    execFileSync(
      "/usr/bin/plutil",
      ["-extract", key, "raw", join(appPath, "Contents", "Info.plist")],
      {
        encoding: "utf8",
        timeout: 15_000,
      },
    ).trim();
  const info = join(archive, "Info.plist");
  plist(info, {
    ApplicationProperties: {
      ApplicationPath: `Applications/${appName}`,
      Architectures: ["arm64"],
      CFBundleIdentifier: HELPER_BUNDLE_ID,
      CFBundleShortVersionString: value("CFBundleShortVersionString"),
      CFBundleVersion: value("CFBundleVersion"),
      SigningIdentity: identity,
      Team: HELPER_TEAM_ID,
    },
    ArchiveVersion: 2,
    Name: "MacuseHelper",
    SchemeName: "MacuseHelper",
  });
  const date = new Date().toISOString().replace(/\.\d+Z$/u, "Z");
  execFileSync("/usr/bin/plutil", ["-insert", "CreationDate", "-date", date, info], {
    timeout: 15_000,
  });
  const options = join(root, "export.plist");
  plist(options, {
    method: "developer-id",
    destination: "upload",
    signingStyle: "manual",
    signingCertificate: "Developer ID Application",
    teamID: HELPER_TEAM_ID,
    uploadSymbols: false,
    manageAppVersionAndBuildNumber: false,
  });
  execFileSync(
    "/usr/bin/xcodebuild",
    [
      "-exportArchive",
      "-archivePath",
      archive,
      "-exportPath",
      join(root, "export"),
      "-exportOptionsPlist",
      options,
      "-allowProvisioningUpdates",
    ],
    { stdio: "inherit", timeout: 600_000 },
  );
  writeAtomic(stamp, digest);
}

async function finish() {
  const { digest } = await helperInputs();
  let submittedDigest;
  try {
    submittedDigest = await readFile(stamp, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `Missing submission digest ${stamp}. Run "node tools/release-helper.mjs submit ${stageDir}" first.`,
        { cause: error },
      );
    }
    throw error;
  }
  if (submittedDigest !== digest) {
    throw new Error("Native inputs changed after submission. Submit a fresh archive.");
  }
  const unpacked = join(root, "unpacked");
  const zip = join(root, HELPER_ASSET);
  for (const path of [output, unpacked, zip]) {
    await rm(path, { recursive: true, force: true });
  }
  // Xcode re-signs during submission. Only distribute the exported, stapled copy.
  execFileSync(
    "/usr/bin/xcodebuild",
    ["-exportNotarizedApp", "-archivePath", archive, "-exportPath", output],
    { stdio: "inherit", timeout: 600_000 },
  );
  // The ticket lives in Contents/CodeResources. Don't ship local extended attributes.
  execFileSync(
    "/usr/bin/ditto",
    ["-c", "-k", "--keepParent", "--norsrc", join(output, appName), zip],
    { timeout: 60_000 },
  );
  await mkdir(unpacked);
  execFileSync("/usr/bin/ditto", ["-x", "-k", zip, unpacked], { timeout: 60_000 });
  const app = join(unpacked, appName);
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", app], {
    stdio: "inherit",
    timeout: 60_000,
  });
  execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", app], { timeout: 60_000 });
  const { stderr } = await promisify(execFile)("/usr/bin/codesign", ["-dv", "--verbose=4", app], {
    timeout: 30_000,
  });
  const cdhash = stderr.match(/^CDHash=([0-9a-f]{40})$/mu)?.[1];
  if (cdhash === undefined) {
    throw new Error("No CDHash on exported app.");
  }
  await verify(app, cdhash);
  const sha256 = createHash("sha256")
    .update(await readFile(zip))
    .digest("hex");
  const release = { tag: `helper-${digest}`, sha256, cdhash };
  writeJsonFile(fileURLToPath(new URL("../lib/helper-release.json", import.meta.url)), release);
  console.log(release.tag, zip);
}

if (action === "submit") {
  await submit();
} else {
  await finish();
}
