#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { NativeClient } from "../lib/native-client.mjs";
import { runCommand, withCleanup, withSignals } from "../lib/process-signals.mjs";
import { firstText, markdownTable } from "../lib/text-format.mjs";
import { VERSION, writeAtomic, writeJsonFile } from "./macuse-utils.mjs";

/** @typedef {{ name: string, status: "pass" | "fail" | "skip", summary: string }} Check */

const sourceIdentity = process.env["MACUSE_HELPER_SIGN_IDENTITY"]?.trim() ?? "";

/** @param {unknown} error */
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/** @param {unknown} pid @returns {pid is number} */
function validPid(pid) {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

/** @param {string} name @param {boolean} ok @param {string} summary @returns {Check} */
function check(name, ok, summary) {
  return { name, status: ok ? "pass" : "fail", summary };
}

/** @param {string} name @param {string} executable @param {string[]} args */
function commandCheck(name, executable, args) {
  const result = runCommand(name, executable, args);
  const summary = firstText([result.error, result.stderr.trim(), result.stdout.trim()]);
  return check(name, result.ok, summary ?? `Exit status ${String(result.status)}.`);
}

/** @param {NativeClient} native @param {AbortSignal} signal */
async function pingHelper(native, signal) {
  try {
    const reply = await native.call("ping", {}, { signal });
    if (
      !isObject(reply) ||
      reply["pong"] !== true ||
      !validPid(reply["pid"]) ||
      typeof reply["version"] !== "string" ||
      reply["version"].length === 0
    ) {
      throw new Error("Macuse Helper returned an invalid ping reply.");
    }
    return check(
      "Helper launch and ping",
      true,
      `Macuse Helper ${reply["version"]}, PID ${reply["pid"]} (${native.status().transport ?? "unknown transport"}).`,
    );
  } catch (error) {
    return check("Helper launch and ping", false, errorMessage(error));
  }
}

/** @param {ReturnType<NativeClient["status"]>} status @returns {Check[]} */
function bundleChecks({ bundlePath, signingMode }) {
  if (bundlePath === undefined) {
    return [
      check(
        "MacuseHelper.app installation",
        false,
        "The helper bundle was not available. See the ping error.",
      ),
    ];
  }
  const signing = commandCheck("Helper code signing", "/usr/bin/codesign", [
    "--verify",
    "--strict",
    bundlePath,
  ]);
  if (signing.status === "pass") {
    const identity = sourceIdentity === "-" ? "ad-hoc" : "configured identity";
    signing.summary =
      signingMode === "release"
        ? "Valid Developer ID release signature."
        : `Valid signature (${identity}).`;
  }
  return [check("MacuseHelper.app installation", true, bundlePath), signing];
}

/** @returns {Check[]} */
function unverifiedBundleChecks() {
  const summary = "Unverified because the helper ping failed. See the ping error.";
  return [
    { name: "MacuseHelper.app installation", status: "skip", summary },
    { name: "Helper code signing", status: "skip", summary },
  ];
}

/** @param {string} status @param {boolean} prompt @returns {Check["status"]} */
function automationStatus(status, prompt) {
  if (status === "granted") {
    return "pass";
  }
  if (status === "denied" || status === "unavailable") {
    return "fail";
  }
  if (status === "not_determined") {
    return prompt ? "fail" : "skip";
  }
  return "fail";
}

/** @param {Record<string, unknown>} reply @param {boolean} prompt @returns {Check[]} */
function automationChecks({ automation, automationError }, prompt) {
  if (isObject(automationError) && typeof automationError["message"] === "string") {
    return [check("Browser Automation", false, automationError["message"])];
  }
  if (!isUnknownArray(automation)) {
    return [check("Browser Automation", false, "Macuse Helper did not report Automation status.")];
  }
  if (automation.length === 0) {
    return [
      {
        name: "Browser Automation",
        status: "skip",
        summary: "No running scriptable browsers.",
      },
    ];
  }
  return automation.map((entry) => {
    // A browser detected through its scripting dictionary can lack a bundle ID.
    if (
      !isObject(entry) ||
      (entry["bundleId"] !== null && typeof entry["bundleId"] !== "string") ||
      !validPid(entry["pid"]) ||
      typeof entry["status"] !== "string"
    ) {
      return check(
        "Browser Automation",
        false,
        "Macuse Helper returned an invalid Automation entry.",
      );
    }
    const { bundleId, pid, status, hint } = entry;
    return {
      name: `Browser Automation (${String(bundleId)}, PID ${pid})`,
      status: automationStatus(status, prompt),
      summary: typeof hint === "string" ? `${status}. ${hint}` : status,
    };
  });
}

/** @param {NativeClient} native @param {boolean} prompt @param {Check[]} checks @param {AbortSignal} signal */
async function checkPermissions(native, prompt, checks, signal) {
  try {
    const reply = await native.call(
      "permissions",
      {
        promptAccessibility: prompt,
        promptScreenCapture: prompt,
        promptAutomation: prompt,
      },
      { signal },
    );
    if (
      !isObject(reply) ||
      typeof reply["accessibility"] !== "boolean" ||
      typeof reply["screenCapture"] !== "boolean"
    ) {
      throw new Error("Macuse Helper returned an invalid permissions reply.");
    }
    const granted = "Granted to Macuse Helper.";
    const accessibilityHelp = prompt
      ? "Not granted. Approve Macuse Helper in System Settings > Privacy & Security > Accessibility."
      : "Not granted. Enable Macuse Helper in System Settings > Privacy & Security > Accessibility, or run macuse-doctor --prompt.";
    const screenHelp = prompt
      ? "Not granted. Approve Macuse Helper in System Settings > Privacy & Security > Screen & System Audio Recording."
      : "Not granted. Enable Macuse Helper in System Settings > Privacy & Security > Screen & System Audio Recording, or run macuse-doctor --prompt.";
    checks.push(
      check(
        "Accessibility permission",
        reply["accessibility"],
        reply["accessibility"] ? granted : accessibilityHelp,
      ),
      check(
        "Screen Recording permission",
        reply["screenCapture"],
        reply["screenCapture"] ? granted : screenHelp,
      ),
      ...automationChecks(reply, prompt),
    );
    return reply["accessibility"];
  } catch (error) {
    checks.push(check("Helper permissions", false, errorMessage(error)));
    return false;
  }
}

/** @param {NativeClient} native @param {boolean} includeWindows @param {AbortSignal} signal @returns {Promise<Check[]>} */
async function checkDiscovery(native, includeWindows, signal) {
  try {
    const reply = await native.call(
      "list",
      {
        includeApps: false,
        includeDisplays: true,
        includeWindows,
      },
      { signal },
    );
    if (!isObject(reply)) {
      throw new Error("Macuse Helper returned an invalid discovery reply.");
    }
    if (!Array.isArray(reply["displays"])) {
      throw new Error(
        'Invalid "displays" in the Macuse Helper discovery reply: expected an array.',
      );
    }
    const displays = reply["displays"].length;
    return [
      check("Display discovery", displays > 0, `${countLabel(displays, "display")}.`),
      windowDiscoveryCheck(reply, includeWindows),
    ];
  } catch (error) {
    return [check("Display and window discovery", false, errorMessage(error))];
  }
}

/** @param {number} count @param {string} noun */
function countLabel(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** @param {Record<string, unknown>} reply @param {boolean} includeWindows @returns {Check} */
function windowDiscoveryCheck(reply, includeWindows) {
  if (Object.hasOwn(reply, "unavailable") && !Array.isArray(reply["unavailable"])) {
    return check(
      "Window discovery",
      false,
      'Invalid "unavailable" in the Macuse Helper discovery reply: expected an array.',
    );
  }
  if (!includeWindows) {
    return {
      name: "Window discovery",
      status: "skip",
      summary: "Accessibility permission not confirmed.",
    };
  }
  if (!Array.isArray(reply["windows"])) {
    return check(
      "Window discovery",
      false,
      'Invalid "windows" in the Macuse Helper discovery reply: expected an array.',
    );
  }
  const count = reply["windows"].length;
  const unavailable = Array.isArray(reply["unavailable"]) ? reply["unavailable"].length : 0;
  const windows = countLabel(count, "window");
  const apps = countLabel(unavailable, "app");
  if (count === 0 && unavailable > 0) {
    return check(
      "Window discovery",
      false,
      `No accessible windows found; ${apps} could not be inspected.`,
    );
  }
  if (count === 0) {
    return check("Window discovery", true, "Desktop has no open windows.");
  }
  return check(
    "Window discovery",
    true,
    unavailable === 0 ? `${windows} found.` : `${windows} found; ${apps} could not be inspected.`,
  );
}

/** @param {boolean} prompt @returns {Promise<Check[] | undefined>} */
async function nativeChecks(prompt) {
  const isMac = process.platform === "darwin";
  const checks = [
    check(
      "macOS platform",
      isMac,
      isMac ? "macOS" : `macOS is required (found ${process.platform}).`,
    ),
  ];
  if (!isMac) {
    return checks;
  }
  const appleSilicon = check(
    "Apple silicon",
    process.arch === "arm64",
    `Node architecture: ${process.arch}.`,
  );
  checks.push(appleSilicon);
  if (appleSilicon.status === "fail") {
    return checks;
  }
  return withSignals(async ({ signal }) => {
    const native = new NativeClient();
    await withCleanup(
      async () => {
        const ping = await pingHelper(native, signal);
        const status = native.status();
        checks.push(
          ...(ping.status === "pass" || status.bundlePath !== undefined
            ? bundleChecks(status)
            : unverifiedBundleChecks()),
          ping,
        );
        if (ping.status === "pass") {
          const trusted = await checkPermissions(native, prompt, checks, signal);
          signal.throwIfAborted();
          checks.push(...(await checkDiscovery(native, trusted, signal)));
        }
      },
      () => native.stop(),
    );
    signal.throwIfAborted();
    return checks;
  });
}

/** @param {Check[]} checks @param {{ out?: string | undefined, json?: boolean | undefined }} options */
function reportDoctor(checks, options) {
  const report = {
    ok: checks.every(({ status }) => status !== "fail"),
    version: VERSION,
    generatedAt: new Date().toISOString(),
    checks,
  };
  const table = markdownTable(
    ["Status", "Check", "Result"],
    checks.map(({ status, name, summary }) => [status, name, summary]),
  );
  const markdown = `# macuse doctor\n\n${report.ok ? "Checks passed." : "Attention required."}\n\n${table}\n`;
  if (options.out !== undefined) {
    writeJsonFile(resolve(options.out, "doctor.json"), report);
    writeAtomic(resolve(options.out, "doctor.md"), markdown);
  }
  process.stdout.write(options.json === true ? `${JSON.stringify(report, null, 2)}\n` : markdown);
  if (!report.ok) {
    process.exitCode ??= 1;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      json: { type: "boolean" },
      prompt: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    process.stdout.write(
      `Macuse diagnostics ${VERSION}

Usage:
  node tools/macuse-doctor.mjs [--out <dir>] [--json] [--prompt]

If macuse-doctor is on your PATH, use it in place of node tools/macuse-doctor.mjs.

Macuse installs or updates the helper if needed, then checks its signature
and permissions. By default, it won’t ask for access. You only need the
permissions for the features you use.

Options:
  --out <dir>   Save doctor.md and doctor.json in this directory.
  --json        Print JSON instead of Markdown.
  --prompt      Request both Accessibility and Screen Recording, plus
                Automation for each running browser Macuse can script.
  -h, --help    Show this help.
`,
    );
    return;
  }
  const checks = await nativeChecks(values.prompt === true);
  if (checks !== undefined) {
    reportDoctor(checks, values);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`macuse-doctor: ${errorMessage(error)}\n`);
    process.exitCode ??= 1;
  }
}
