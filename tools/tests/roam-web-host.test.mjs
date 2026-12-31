import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import { satisfies } from "semver";
import { createMacuseDurableExtensionWithPrimitives } from "../../lib/durable/core.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { tools } from "../../lib/tools.mjs";
import { file } from "../../roam/macuse-card-details.ts";
import { messages } from "../../roam/messages.ts";
import {
  call,
  currentHostId,
  deMessages,
  germanRecordingHandoffMessage,
  hostFunction,
  record,
  recordingHandoffMessage,
  recordingHostId,
  renderMessageWithCatalog,
  repo,
  session,
} from "./roam-web-ui.test-support.mjs";
import {
  settingsRowStubs,
  verifyMakeFormStability,
  verifySettingsInteractiveFixes,
  verifySettingsPageRendering,
  verifySettingsRegistration,
} from "./roam-settings-ui.test-support.mjs";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */
/** @typedef {import("@earendil-works/pi-roam/v1/web/transcript").ItemCall} Call */

const hosts = process.env["MACUSE_MATRIX_HOSTS_DIR"] ?? "/Volumes/Scratch/pi-subagents-6cell-hosts";

/** @param {string} path */
async function load(path) {
  return record(await import(pathToFileURL(path).href));
}

/**
 * @param {Record<string, unknown>} en
 * @param {Record<string, unknown>} actCard
 */
function verifyFailureWords(en, actCard) {
  const description = actCard["description"];
  const cardFailure = actCard["failure"];
  assert.ok(hostFunction(description) && hostFunction(cardFailure));
  for (const [code, failureKey, recoveryKey] of /** @type {const} */ ([
    ["target_not_found", "targetNotFound", "recoverTargetNotFound"],
    ["ambiguous_target", "ambiguousTarget", "recoverAmbiguousTarget"],
    ["target_changed", "targetChanged", "recoverTargetChanged"],
    ["verification_failed", "verificationFailed", "recoverVerificationFailed"],
    ["already_recording", "alreadyRecording", "recoverAlreadyRecording"],
    ["invalid_argument", "invalidArgument", "recoverInvalidArgument"],
    ["session_detached", "sessionDetached", "recoverSessionDetached"],
  ])) {
    const input = {
      ...call("macuse_act", { action: { type: "click" } }, { error: { code } }),
      status: "error",
    };
    assert.equal(record(description(input))["key"], recoveryKey, code);
    assert.equal(record(cardFailure(input))["key"], failureKey, code);
    assert.equal(typeof en[failureKey], "string", failureKey);
    assert.equal(typeof en[recoveryKey], "string", recoveryKey);
  }
  assert.equal(en["recoverSessionDetached"], "Check the Mac again before acting.");
}

/**
 * @param {string} root
 * @param {unknown} evaluate
 * @param {unknown} built
 * @param {unknown} plugin
 */
async function verifyWeb(root, evaluate, built, plugin) {
  const entry = realpathSync(join(root, "src/app.js"));
  const req = createRequire(entry);
  const elanor = findPackageJSON("@earendil-works/elanor-react", entry);
  assert.ok(elanor !== undefined);
  const react = await load(req.resolve("react"));
  const jsxRuntime = await load(req.resolve("react/jsx-runtime"));
  const reactDomServer = await load(req.resolve("react-dom/server"));
  const { renderToStaticMarkup } = reactDomServer;
  const { createElement } = react;
  assert.ok(hostFunction(renderToStaticMarkup) && hostFunction(createElement));
  const piV1 = await load(join(root, "src/api/v1/index.js"));
  const piWeb = await load(join(root, "src/api/v1/web.js"));
  const piHarness = await load(join(root, "plugins/harness/contract.js"));
  const realHostPackages = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "@earendil-works/elanor-react": await load(join(dirname(elanor), "dist/index.js")),
    "@earendil-works/pi-roam/v1": piV1,
    "@earendil-works/pi-roam/v1/harness": piHarness,
    "@earendil-works/pi-roam/v1/web": piWeb,
  };
  assert.ok(hostFunction(evaluate));
  const { setup } = record(evaluate(built, { plugin, hostPackages: realHostPackages }));
  assert.ok(hostFunction(setup));
  /** @type {Map<string, unknown[]>} */
  const registries = new Map();
  /** @param {unknown} registry @param {unknown} values */
  function contribute(registry, values) {
    assert.ok(isUnknownArray(values));
    registries.set(String(record(registry)["name"]), values);
  }
  setup({}, { contribute });
  const { en, de } = verifySettingsRegistration(registries);
  const cards = registries.get("pi.transcript.tool-cards")?.map(record);
  assert.deepEqual(
    cards?.map((row) => row["tool"]),
    tools.map((tool) => tool.name),
  );
  const cardByTool = new Map(cards.map((row) => [String(row["tool"]), record(row["card"])]));
  // macuse_observe and macuse_wait omit detail so Roam's native CallParts renders CallImages + StepFile.
  assert.equal(cardByTool.get("macuse_observe")?.["detail"], undefined);
  assert.equal(cardByTool.get("macuse_wait")?.["detail"], undefined);
  assert.ok(hostFunction(cardByTool.get("macuse_observe")?.["callDetail"]));
  assert.ok(hostFunction(cardByTool.get("macuse_wait")?.["callDetail"]));
  assert.ok(hostFunction(cardByTool.get("macuse_act")?.["detail"]));

  const observeCard = record(cardByTool.get("macuse_observe"));
  const actCard = record(cardByTool.get("macuse_act"));
  const waitCard = record(cardByTool.get("macuse_wait"));
  const { describe, standalone } = observeCard;
  assert.ok(hostFunction(standalone));
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath" : "/tmp/scr' }), true);
  assert.equal(standalone({ kind: "cut", text: '{"query":"saveImagePath' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"   ",' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"",' }), false);
  // Z11-18: Exclude whitespace-only JSON escapes in cut-JSON saveImagePath detection.
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\n\\t\\r"}' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\n\\t' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\u0020\\u000a"}' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\n\\t/tmp/scr' }), true);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\\\tmp\\\\a.png"' }), true);
  assert.equal(standalone({ kind: "object", value: { saveImagePath: "  " } }), false);
  assert.equal(standalone({ kind: "object", value: { saveImagePath: "Screen.png" } }), true);
  assert.ok(
    hostFunction(describe) && hostFunction(en["headline"]) && hostFunction(en["plainHeadline"]),
  );
  assert.ok(hostFunction(en["stepFailed"]) && hostFunction(en["incomplete"]));
  assert.equal(en["stepFailed"]("Clicking Save"), "Failed: Clicking Save");
  assert.equal(en["incomplete"]("Clicking Save"), "Not confirmed: Clicking Save");
  // Roam's placedObject marks the first matching parameter, even when a title equals the verb key.
  const label = record(describe(call("macuse_observe", { windowTitle: "observe" })));
  const { params } = record(label["verb"]);
  assert.ok(isUnknownArray(params));
  const at = params.indexOf(label["object"]);
  assert.equal(at, 0);
  assert.equal(en["headline"](...params.with(at, "\uE000")), "Observed \uE000");

  // Refused not_dispatched single-action macuse_act uses plain non-past headline with placedObject support.
  assert.ok(hostFunction(actCard["describe"]));
  const refusedCall = {
    ...call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Privacy & Security" } } },
      { outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  };
  const refusedLabel = record(actCard["describe"](refusedCall));
  const refusedVerb = record(refusedLabel["verb"]);
  assert.equal(refusedVerb["key"], "plainHeadline");
  assert.ok(isUnknownArray(refusedVerb["params"]));
  assert.equal(refusedVerb["params"].indexOf(refusedLabel["object"]), 0);
  assert.equal(en["plainHeadline"](...refusedVerb["params"].with(0, "\uE000")), "Click \uE000");

  // Action-accurate timeout descriptions and stale_snapshot copy.
  assert.ok(hostFunction(waitCard["description"]) && hostFunction(actCard["description"]));
  assert.equal(
    record(waitCard["description"](call("macuse_wait", {}, { matched: false })))["key"],
    "recoverWaitTimeout",
  );
  assert.equal(
    record(
      actCard["description"](
        call("macuse_act", { action: { type: "click" } }, { error: { code: "timeout" } }),
      ),
    )["key"],
    "recoverTimeout",
  );
  assert.equal(
    record(
      actCard["description"](
        call("macuse_act", { action: { type: "click" } }, { error: { code: "stale_snapshot" } }),
      ),
    )["key"],
    "recoverStaleSnapshot",
  );
  verifyFailureWords(en, actCard);

  const recordCard = record(cardByTool.get("macuse_record_status"));
  assert.ok(hostFunction(recordCard["description"]));
  const summaryCall = call(
    "macuse_record_status",
    {},
    {
      active: false,
      stopReason: "disconnect",
      hostId: currentHostId,
      recordingHostId,
      summary: recordingHandoffMessage,
    },
  );
  assert.equal(
    renderMessageWithCatalog(de, recordCard["description"](summaryCall)),
    germanRecordingHandoffMessage,
  );
  assert.equal(
    record(
      recordCard["description"](
        call("macuse_record_status", {}, { active: false, stopReason: "disconnect" }),
      ),
    )["key"],
    "disconnected",
  );
  assert.equal(en["disconnected"], "Recording ended.");

  // Render components via react-dom/server with lightweight web stubs to verify DOM structure and icons.
  /** @param {string} name */
  const iconStub = (name) => () => createElement("svg", { "data-icon": name });
  /** @param {string} tag */
  const boxStub =
    (tag) =>
    /** @param {Record<string, unknown>} props */
    (props) =>
      createElement(tag, { className: props["className"], role: props["role"] }, props["children"]);
  /** @param {Record<string, unknown>} props */
  const stackStub = (props) =>
    createElement(
      "div",
      { className: props["className"], role: props["role"], "data-gap": props["gap"] },
      props["children"],
    );
  /** @type {Record<string, unknown> | undefined} */
  let renderedSettingsParts;
  /** @type {{ onIdleChange?: ((next: string) => void) | undefined; onIdleSubmit?: (() => void) | undefined; onPick?: ((mode: string) => void) | undefined }} */
  const rowCapture = {};
  const overriddenStarts = new Map([
    ["th-a", { disabled: ["macuse_act"], idleTimeoutMs: 1000, permissionPrompts: true }],
    ["th-b", { disabled: [], idleTimeoutMs: 9000, permissionPrompts: false }],
  ]);
  let activeMessages = { t: messages.in(undefined), locale: "en" };
  const renderPackages = {
    ...realHostPackages,
    "@earendil-works/elanor-react": {
      Button: boxStub("button"),
      FileCard: {
        Root: boxStub("article"),
        Icon: boxStub("span"),
        Title: boxStub("span"),
        Description: boxStub("span"),
      },
      Stack: stackStub,
      Text: boxStub("span"),
    },
    "@earendil-works/pi-roam/v1/web": {
      ...piWeb,
      /** @param {unknown} _self @param {unknown} _kind @param {unknown} parts */
      thingPage: (_self, _kind, parts) => {
        renderedSettingsParts = record(parts);
      },
      useMessages: () => activeMessages,
      useAction: () => ({
        pending: false,
        error: undefined,
        run: async (/** @type {unknown} */ fn) => {
          if (hostFunction(fn)) {
            await fn({});
          }
          return { kind: "done" };
        },
      }),
      useOverriddenStart: (
        /** @type {unknown} */ _kind,
        /** @type {unknown} */ _workspace,
        /** @type {unknown} */ thing,
      ) => ({ start: overriddenStarts.get(String(thing)) }),
      ...settingsRowStubs(createElement, rowCapture),
      CheckIcon: iconStub("check"),
      ComputerIcon: iconStub("computer"),
      ErrorIcon: iconStub("error"),
      ImageIcon: iconStub("image"),
      WarningIcon: iconStub("warning"),
      /** @param {string} name */
      plugin: (name) => {
        const base = hostFunction(piWeb["plugin"]) ? record(piWeb["plugin"](name)) : {};
        return {
          ...base,
          /** @param {string} short */
          component:
            (short) =>
            /** @param {{ path?: string; label?: string }} props */
            ({ path = "", label: chipLabel }) =>
              createElement(
                "button",
                { "data-component": `${name}.${short}`, "data-path-chip": path },
                chipLabel ?? path,
              ),
        };
      },
    },
  };
  const renderedSetup = record(evaluate(built, { plugin, hostPackages: renderPackages }))["setup"];
  assert.ok(hostFunction(renderedSetup));
  /** @type {unknown[]} */
  let renderedList = [];
  renderedSetup(
    {},
    {
      /** @param {unknown} registry @param {unknown} values */
      contribute(registry, values) {
        if (
          String(record(registry)["name"]) === "pi.transcript.tool-cards" &&
          isUnknownArray(values)
        ) {
          renderedList = values;
        }
      },
    },
  );
  assert.ok(renderedSettingsParts !== undefined);
  verifySettingsPageRendering(
    record(renderedSettingsParts["settings"])["component"],
    record(renderedSettingsParts["make"])["component"],
    createElement,
    (element) => String(renderToStaticMarkup(element)),
  );
  const reactDomClient = await load(req.resolve("react-dom/client"));
  await verifyMakeFormStability(
    react,
    reactDomClient,
    record(renderedSettingsParts["make"])["component"],
    rowCapture,
  );
  await verifySettingsInteractiveFixes(
    react,
    reactDomClient,
    record(renderedSettingsParts["settings"])["component"],
    record(renderedSettingsParts["make"])["component"],
    rowCapture,
  );
  const renderedCards = new Map(
    renderedList.map(record).map((row) => [String(row["tool"]), record(row["card"])]),
  );
  const ArtifactCard = renderedCards.get("macuse_wait")?.["item"];
  const ActDetail = renderedCards.get("macuse_act")?.["detail"];
  assert.ok(hostFunction(ArtifactCard) && hostFunction(ActDetail));
  /** @param {unknown} input */
  const artifactHtml = (input) =>
    String(renderToStaticMarkup(createElement(ArtifactCard, { call: input })));

  // MacuseArtifactCard never returns null on wait timeout / window_absent / window_closed / stripped script.
  const timeoutHtml = String(
    renderToStaticMarkup(
      createElement(ArtifactCard, {
        call: call(
          "macuse_wait",
          {
            saveImagePath: "/tmp/out.png",
            app: "Notes",
            condition: { kind: "ocr_present", text: "Done" },
          },
          { matched: false },
        ),
      }),
    ),
  );
  assert.match(timeoutHtml, /data-icon="computer"/u);
  assert.match(timeoutHtml, /Timed out · Notes/u);
  assert.match(timeoutHtml, /Wait for “Done” to appear/u);
  assert.doesNotMatch(timeoutHtml, /Waited for/u);
  assert.match(timeoutHtml, /The wait ended before the condition was met\./u);
  assert.match(timeoutHtml, /data-gap="small"/u);

  const closedHtml = String(
    renderToStaticMarkup(
      createElement(ArtifactCard, {
        call: call(
          "macuse_wait",
          { saveImagePath: "/tmp/out.png", app: "Notes" },
          { matched: true, matchedCondition: { kind: "window_absent" } },
        ),
      }),
    ),
  );
  assert.match(closedHtml, /data-icon="computer"/u);
  assert.match(closedHtml, /Window closed/u);

  const nonImageFocusHtml = artifactHtml(
    call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Save" } }, saveImagePath: "/tmp/out.png" },
      { userFocusChanged: true },
    ),
  );
  assert.match(nonImageFocusHtml, /data-icon="computer"/u);
  assert.match(nonImageFocusHtml, /Focus moved on the Mac\./u);
  assert.match(nonImageFocusHtml, /data-gap="small"/u);

  const failedObserveHtml = artifactHtml({
    ...call(
      "macuse_observe",
      { app: "Notes", saveImagePath: "/tmp/out.png" },
      {
        error: { code: "target_not_found", message: "No matching running application." },
        outcome: "not_dispatched",
        dispatched: false,
      },
    ),
    status: "error",
  });
  assert.match(failedObserveHtml, /Observe Notes/u);
  assert.doesNotMatch(failedObserveHtml, /Observed Notes/u);
  assert.match(failedObserveHtml, /Find the target again before continuing\./u);
  assert.doesNotMatch(failedObserveHtml, /Macuse didn’t send the action\./u);

  const unmappedObserveHtml = artifactHtml({
    ...call(
      "macuse_observe",
      { scope: "menubar", saveImagePath: "/tmp/out.png" },
      { outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  });
  assert.doesNotMatch(unmappedObserveHtml, /Macuse didn’t send the action\./u);

  const nonImageRefusedHtml = artifactHtml({
    ...call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Save" } }, saveImagePath: "/tmp/out.png" },
      { error: { code: "focus_required" }, outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  });
  assert.match(nonImageRefusedHtml, /This action needs the app in the foreground\./u);
  assert.match(nonImageRefusedHtml, /Macuse didn’t send the action\./u);

  const extension = createMacuseDurableExtensionWithPrimitives(roamWorker, {
    host: "roam",
    platform: "darwin",
    arch: "arm64",
    hostId: "web-fixture",
  });
  const tool = extension.tools?.find(({ name }) => name === "macuse_observe");
  assert.ok(typeof tool?.subject === "function");
  const args = { saveImagePath: "/tmp/req.png", app: "Safari" };
  const savedImage = { path: "/tmp/settled-shot.png" };
  /** @type {Call} */
  const settled = {
    name: tool.name,
    session,
    status: "done",
    args: { kind: "object", value: args },
    subject: tool.subject(args, { structuredOutput: { savedImage }, details: undefined }),
  };
  assert.equal(file(settled), savedImage.path);
  const settledHtml = String(renderToStaticMarkup(createElement(ArtifactCard, { call: settled })));
  assert.match(settledHtml, /data-icon="image"/u);
  assert.match(settledHtml, /data-path-chip="\/tmp\/settled-shot\.png"/u);
  assert.doesNotMatch(settledHtml, /data-icon="(?:warning|error)"/u);

  /** @param {Args} result @param {Call["status"]} status */
  const screenshotHtml = (result, status) => {
    const input = call("macuse_act", args, { savedImage, ...result });
    const html = String(
      renderToStaticMarkup(createElement(ArtifactCard, { call: { ...input, status } })),
    );
    assert.match(html, /data-path-chip="\/tmp\/settled-shot\.png"/u);
    return html;
  };
  assert.match(screenshotHtml({ userFocusChanged: true }, "done"), /Focus moved on the Mac\./u);
  assert.match(screenshotHtml({}, "interrupted"), /The request was interrupted\./u);
  const refusedHtml = screenshotHtml(
    { error: { code: "focus_required" }, outcome: "not_dispatched" },
    "error",
  );
  assert.match(refusedHtml, /This action needs the app in the foreground\./u);
  assert.match(refusedHtml, /Macuse didn’t send the action\./u);

  // Z11-18: recordingNotice renders beside both savedImage and reason, and is not duplicated otherwise.
  const shotWithRecording = screenshotHtml({ stopReason: "disconnect" }, "done");
  assert.match(shotWithRecording, /Recording ended\./u);
  const errorWithRecording = artifactHtml({
    ...call(
      "macuse_record_status",
      {},
      { stopReason: "disconnect", error: { code: "session_detached" } },
    ),
    status: "error",
  });
  assert.match(errorWithRecording, /Session disconnected/u);
  assert.match(errorWithRecording, /Recording ended\./u);
  const plainRecording = artifactHtml(
    call("macuse_record_status", {}, { active: false, stopReason: "disconnect" }),
  );
  assert.equal(plainRecording.match(/Recording ended\./gu)?.length, 1);

  const strippedHtml = String(
    renderToStaticMarkup(
      createElement(ArtifactCard, {
        call: {
          name: "macuse_observe",
          session,
          status: "done",
          args: { kind: "cut", text: '{"saveImagePath":"/tmp/s.png"' },
          subject: null,
        },
      }),
    ),
  );
  assert.notEqual(strippedHtml, "");
  assert.match(strippedHtml, /data-icon="computer"/u);

  // MacuseDetail omits duplicate PathChip/Screenshot, puts image metadata in context, and uses WarningIcon + muted classes.
  const detailHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            {
              app: "Notes",
              actions: [{ type: "click" }, { type: "type" }, { type: "press" }, { type: "scroll" }],
            },
            {
              completedCount: 1,
              totalCount: 4,
              savedImage: { path: "/tmp/act.png", width: 1440, height: 900, mimeType: "image/png" },
              steps: [
                { status: "ok" },
                { status: "failed", error: { code: "focus_required" } },
                { status: "unknown_outcome" },
              ],
            },
          ),
          toolCall: "tc-1",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.doesNotMatch(detailHtml, /data-path-chip/u);
  assert.match(detailHtml, /1440 × 900 · PNG/u);
  assert.match(detailHtml, /data-icon="check"/u);
  assert.match(detailHtml, /data-icon="error"/u);
  assert.match(detailHtml, /data-icon="warning"/u);
  assert.match(detailHtml, /Failed: Type text/u);
  assert.doesNotMatch(detailHtml, /Failed: Typing text|Failed: Typed text/u);
  assert.match(detailHtml, /Not confirmed: Press a control/u);
  assert.doesNotMatch(detailHtml, /Not confirmed: Pressing|Not confirmed: Pressed/u);
  assert.doesNotMatch(detailHtml, /data-gap="xSmall"/u);
  assert.match(detailHtml, /data-gap="small"/u);

  // Muted step check for notRun step (refused before dispatch).
  const notRunHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            { action: { type: "click", ref: { text: "Save" } } },
            { outcome: "not_dispatched", dispatched: false, steps: [] },
          ),
          status: "error",
          toolCall: "tc-2",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.match(notRunHtml, /Not run: Click Save/u);
  assert.doesNotMatch(notRunHtml, /Clicking Save|Clicked Save/u);
  assert.match(notRunHtml, /muted/u);

  const running = {
    ...call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "press" }, { type: "type" }] },
      { steps: [{ status: "ok" }] },
    ),
    status: "running",
    toolCall: "tc-3",
    output: "",
    diagnostics: [],
  };
  const runningHtml = String(renderToStaticMarkup(createElement(ActDetail, { call: running })));
  assert.match(runningHtml, /2\. Pressing a control/u);
  assert.doesNotMatch(runningHtml, /2\. Pressed a control/u);
  assert.match(runningHtml, /3\. Type text · Queued/u);

  // A running call that already hit a terminal step failure must label later muted steps "Not run", not "Queued".
  const runningFailedHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            { actions: [{ type: "click" }, { type: "type" }] },
            { steps: [{ status: "failed", error: { code: "focus_required" } }] },
          ),
          status: "running",
          toolCall: "tc-3b",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.match(runningFailedHtml, /1\. Failed: Click a control/u);
  assert.match(runningFailedHtml, /2\. Not run: Type text/u);
  assert.doesNotMatch(runningFailedHtml, /Queued/u);

  // Switch active locale to German and verify settings + tool cards render localized German copy.
  activeMessages = { t: deMessages, locale: "de" };
  const renderedRecording = renderedCards.get("macuse_record_status");
  assert.ok(renderedRecording !== undefined);
  assert.ok(hostFunction(renderedRecording["item"]));
  assert.ok(hostFunction(renderedRecording["detail"]));
  for (const RecordingCard of [renderedRecording["item"], renderedRecording["detail"]]) {
    /** @type {string} */
    const html = String(renderToStaticMarkup(createElement(RecordingCard, { call: summaryCall })));
    assert.ok(html.includes(germanRecordingHandoffMessage));
  }

  const SettingsComponent = record(renderedSettingsParts["settings"])["component"];
  assert.ok(hostFunction(SettingsComponent));
  const deSettingsHtml = String(
    renderToStaticMarkup(
      createElement(SettingsComponent, {
        workspace: "ws-1",
        thing: "th-de",
        readOnly: true,
        kept: null,
        route: { value: undefined, set: () => undefined },
        held: {
          data: { disabled: ["macuse_record_stop"], idleTimeoutMs: null, permissionPrompts: null },
          can: { edit: { switchTool: async () => [], configure: async () => null } },
        },
      }),
    ),
  );
  assert.match(deSettingsHtml, /Mac-Steuerung/u);
  assert.match(deSettingsHtml, /Ablaufaufzeichnung/u);
  assert.match(deSettingsHtml, /Verbindung &amp; Berechtigungen/u);
  assert.match(deSettingsHtml, /Zeitlimit bei Inaktivität/u);
  assert.match(deSettingsHtml, /data-value="Mac-Standard"/u);
  assert.match(deSettingsHtml, /Standard des Macs/u);
  assert.match(
    deSettingsHtml,
    /Aktiviere zuerst „Ablaufaufzeichnung stoppen“, damit laufende Aufzeichnungen jederzeit beendet werden können\./u,
  );

  const deArtifactHtml = artifactHtml(
    call(
      "macuse_wait",
      {
        saveImagePath: "/tmp/out.png",
        scope: "menubar",
        condition: { kind: "ocr_present", text: "Fertig" },
      },
      { matched: false },
    ),
  );
  assert.match(deArtifactHtml, /Auf das Erscheinen von „Fertig“ warten/u);
  assert.match(deArtifactHtml, /Zeit abgelaufen · Menüleiste/u);
  assert.match(deArtifactHtml, /Das Warten endete, bevor die Bedingung erfüllt war\./u);

  const deDetailHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            {
              displayId: 2,
              actions: [{ type: "click", ref: { text: "Speichern" } }, { type: "type" }],
            },
            {
              completedCount: 1,
              totalCount: 2,
              steps: [{ status: "ok" }, { status: "failed", error: { code: "focus_required" } }],
            },
          ),
          toolCall: "tc-de",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.match(deDetailHtml, /Bildschirm 2 · 1 von 2 abgeschlossen/u);
  assert.match(deDetailHtml, /1\. Speichern angeklickt/u);
  assert.match(deDetailHtml, /2\. Fehlgeschlagen: Text eingeben/u);
  assert.match(deDetailHtml, /Für diese Aktion muss die App im Vordergrund sein\./u);
}

/**
 * Verify hot-reload, plugin disable, and host close invoke controller.stopAll() on a real Chord host.
 * @param {string} modules
 * @param {string} root
 * @param {unknown} evaluate
 * @param {unknown} built
 * @param {unknown} plugin
 */
async function verifyWorkerTeardown(modules, root, evaluate, built, plugin) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    return;
  }
  const chord = await load(join(modules, "chord/dist/index.js"));
  const { BACKGROUND_CONTEXT: context } = await load(join(modules, "chord/dist/context/index.js"));
  const piV1 = await load(join(root, "src/api/v1/index.js"));
  const piHarnessCommon = await load(join(root, "plugins/harness/contract.js"));
  const piWorker = await load(join(root, "src/api/v1/worker.js"));
  const piEnvironments = await load(join(root, "plugins/environments/contract.worker.js"));
  const piHarness = await load(join(root, "plugins/harness/contract.worker.js"));
  const { PluginSkills } = await load(join(root, "plugins/prompt/contract.js"));
  const { createHost } = chord;
  const { defineFacet, contribute } = piV1;
  const { HarnessPlugins, SessionHarness, ThingHarnessParts } = piHarness;
  assert.ok(
    hostFunction(createHost) &&
      hostFunction(defineFacet) &&
      hostFunction(contribute) &&
      hostFunction(evaluate),
  );

  const spyKey = Symbol.for(`macuse.roam.teardown.${process.pid}.${Date.now()}.${Math.random()}`);
  /** @type {(() => void)[]} */
  const stopWaiters = [];
  const spy = {
    created: 0,
    called: 0,
    stopped: 0,
    requestCode: false,
    onStop() {
      spy.stopped += 1;
      for (const resolve of stopWaiters.splice(0)) {
        resolve();
      }
    },
  };
  /** @param {number} expected */
  const waitForStops = async (expected) => {
    const deadline = Date.now() + 5_000;
    while (spy.stopped < expected) {
      const remaining = deadline - Date.now();
      assert.ok(remaining > 0, `Timed out waiting for stop #${expected} (got ${spy.stopped})`);
      await new Promise((resolve, reject) => {
        const onStop = () => {
          clearTimeout(timer);
          resolve(undefined);
        };
        const timer = setTimeout(() => {
          const index = stopWaiters.indexOf(onStop);
          if (index !== -1) {
            stopWaiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for stop #${expected} (got ${spy.stopped})`));
        }, remaining);
        stopWaiters.push(onStop);
      });
    }
  };
  Reflect.set(globalThis, spyKey, spy);
  const tempDir = mkdtempSync(join(tmpdir(), "macuse-roam-teardown-"));
  const baselineSigint = process.listenerCount("SIGINT");
  /** @type {Record<string, unknown> | undefined} */
  let host;
  try {
    mkdirSync(join(tempDir, "roam"), { recursive: true });
    mkdirSync(join(tempDir, "lib"), { recursive: true });
    cpSync(join(repo, "skills"), join(tempDir, "skills"), { recursive: true });
    writeFileSync(join(tempDir, "roam/plugin.json"), "{}\n");
    writeFileSync(
      join(tempDir, "lib/macuse-session.mjs"),
      `const spy = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(spyKey))})];
export class MacuseSession {
  constructor() { spy.created += 1; }
  async callTool(tool, _args, options) {
    spy.called += 1;
    spy.requestCode = "requestCode" in options;
    return {
      content: [{ type: "text", text: "ok" }],
      details: { macuse: { tool, apps: [], windows: [] } },
      structuredContent: {
        tool, isError: false, dispatched: true, outcome: null, error: null,
        steps: [], completedCount: null, totalCount: null, savedImage: null,
      },
      isError: false,
    };
  }
  async reset() {}
  async status() { return { ok: true }; }
  async stop() { spy.onStop(); }
}
`,
    );

    const stagedPlugin = { ...record(plugin), dir: join(tempDir, "roam") };
    const hostPackages = {
      "@earendil-works/pi-roam/v1": piV1,
      "@earendil-works/pi-roam/v1/harness": piHarnessCommon,
      "@earendil-works/pi-roam/v1/worker": piWorker,
      "@earendil-works/pi-roam/v1/worker/environments": piEnvironments,
      "@earendil-works/pi-roam/v1/worker/harness": piHarness,
    };
    const evaluateWorker = () => record(evaluate(built, { plugin: stagedPlugin, hostPackages }));

    /** @type {unknown[]} */
    const hostErrors = [];
    host = record(
      createHost({
        /** @param {unknown} error */
        onError(error) {
          hostErrors.push(error);
        },
      }),
    );
    const harnessFacet = {
      name: "pi.harness",
      facet: defineFacet(
        /** @param {Record<string, unknown>} h */
        (h) => {
          assert.ok(hostFunction(h["serve"]));
          if (PluginSkills !== undefined) {
            h["serve"](PluginSkills, { compose: () => new Map() });
          }
          h["serve"](ThingHarnessParts, {
            /** @param {unknown[]} table */
            compose: (table) => {
              const map = new Map();
              for (const entry of table) {
                const row = record(entry);
                const list = isUnknownArray(row["value"]) ? row["value"].map(record) : [];
                for (const item of list) {
                  map.set(String(item["kind"]), { ...row, value: item });
                }
              }
              return map;
            },
          });
          h["serve"](SessionHarness, {
            /** @param {unknown[]} table */
            compose: (table) => (table.length === 0 ? undefined : record(table[0])["value"]),
          });
          h["serve"](piEnvironments["MachineProcesses"], {
            compose: () => ({ start: () => assert.fail("local Macuse must not start a bridge") }),
          });
          contribute(
            h,
            "test.session",
            /** @param {Record<string, unknown>} self */
            (self) => {
              assert.ok(
                hostFunction(self["writable"]) &&
                  hostFunction(self["contribute"]) &&
                  hostFunction(self["registry"]) &&
                  hostFunction(self["on"]),
              );
              const locations = self["writable"]({});
              self["contribute"](SessionHarness, {
                locations,
                location: async () => undefined,
                env: async () => undefined,
              });
              const defaultRef = {
                granted: new Set(["read"]),
                disabled: self["writable"]([]),
                idleTimeoutMs: self["writable"](null),
                permissionPrompts: self["writable"](null),
              };
              const parts = self["registry"](ThingHarnessParts);
              /** @type {unknown} */
              let appliedPart;
              self["on"](
                parts,
                /** @param {{ value: unknown }} change */
                ({ value }) => {
                  if (!(value instanceof Map)) {
                    return;
                  }
                  /** @type {unknown} */
                  const entry = value.get("fitchmultz.macuse.settings");
                  const part =
                    isObject(entry) && isObject(entry["value"])
                      ? entry["value"]["part"]
                      : undefined;
                  if (hostFunction(part) && part !== appliedPart) {
                    appliedPart = part;
                    part([{ granted: defaultRef.granted, ref: defaultRef }]);
                  }
                },
              );
            },
          );
          h["serve"](HarnessPlugins, {
            /** @param {unknown[]} table */
            compose: (table) =>
              new Map(
                table.flatMap((entry) => {
                  const row = record(entry);
                  const list = isUnknownArray(row["value"]) ? row["value"].map(record) : [];
                  return list.map((value) => [String(value["name"]), { ...row, value }]);
                }),
              ),
          });
        },
      ),
    };

    /** @param {Record<string, unknown>} extension @param {string} name */
    const findScriptTool = (extension, name) => {
      const { namespace, tools: registered } = extension;
      assert.equal(record(namespace)["name"], "fitchmultz__macuse");
      assert.ok(isUnknownArray(registered));
      assert.equal(registered.length, tools.length);
      const registrations = registered.map(record);
      for (const tool of registrations) {
        assert.notEqual(tool["direct"], true);
        assert.deepEqual(tool["callers"], ["tools"]);
      }
      return record(registrations.find((tool) => tool["name"] === name));
    };

    const getTool = async (name = "macuse_list") => {
      assert.ok(host !== undefined && hostFunction(host["registry"]));
      const reg = record(await host["registry"](HarnessPlugins, context));
      assert.ok(reg["value"] instanceof Map);
      /** @type {unknown} */
      let entry = reg["value"].get("fitchmultz.macuse.agent");
      if (entry === undefined) {
        return;
      }
      // Wait briefly for the initial host-compatibility probe to publish the extension tools.
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        entry = reg["value"].get("fitchmultz.macuse.agent");
        if (entry === undefined) {
          return;
        }
        const current = record(record(entry)["value"]);
        if (isUnknownArray(current["tools"]) && current["tools"].length === tools.length) {
          return findScriptTool(current, name);
        }
        await nextTick();
      }
      return findScriptTool(record(record(entry)["value"]), name);
    };

    /** @type {Map<string, Record<string, unknown>>} */
    const docs = new Map();
    /** @param {unknown} id */
    const docState = (id) => {
      const key = String(id);
      let state = docs.get(key);
      if (state === undefined) {
        state = {};
        docs.set(key, state);
      }
      return state;
    };

    const runTool = async (/** @type {string} */ conversationId, name = "macuse_list") => {
      const tool = await getTool(name);
      assert.ok(tool !== undefined && hostFunction(tool["execute"]));
      const result = record(
        await tool["execute"](
          {},
          {
            conversationId,
            env: { id: "node:local", cwd: tempDir },
            memo: async (/** @type {unknown} */ _key, /** @type {unknown} */ value) => value,
            snapshot: async (/** @type {unknown} */ _doc, /** @type {unknown} */ id) => ({
              ...docState(id),
            }),
            commit: async (
              /** @type {(tx: { doc: (doc: unknown, id: unknown) => Promise<Record<string, unknown>> }) => Promise<void>} */ fn,
            ) => {
              await fn({ doc: async (_doc, id) => docState(id) });
            },
          },
          context,
        ),
      );
      assert.equal(result["isError"], false);
    };

    assert.ok(
      hostFunction(host["load"]) && hostFunction(host["reload"]) && hostFunction(host["close"]),
    );
    await host["load"](
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await runTool("conv-1", "macuse_act");
    assert.equal(spy.requestCode, typeof piWorker["promptSecretAsAgents"] === "function");
    assert.equal(spy.created, 1);
    assert.equal(spy.stopped, 0);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);

    // Hot-reload restarts the local object and runs controller.stopAll() on the old attempt.
    await host["reload"](
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await waitForStops(1);
    assert.equal(spy.stopped, 1);
    // Allow stopAll().finally() to detach the shared process signal listener.
    await nextTick();
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Reloaded extension is live and creates a fresh session.
    await runTool("conv-2");
    assert.equal(spy.created, 2);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);

    // Disabling the plugin withdraws HarnessPlugins and stops all active sessions + signal listeners.
    await host["reload"]([harnessFacet], context);
    await waitForStops(2);
    assert.equal(spy.stopped, 2);
    assert.equal(await getTool(), undefined);
    await nextTick();
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Re-enabling and closing the host also invokes controller.stopAll().
    await host["reload"](
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await runTool("conv-3");
    assert.equal(spy.created, 3);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);
    await host["close"](context);
    host = undefined;
    assert.equal(spy.stopped, 3);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);
    assert.deepEqual(hostErrors, []);
  } finally {
    if (host !== undefined && hostFunction(host["close"])) {
      await host["close"](context);
    }
    Reflect.deleteProperty(globalThis, spyKey);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** @param {string} modules */
function supportsRoamCli(modules) {
  const pkg = record(JSON.parse(readFileSync(join(modules, "pi-roam/package.json"), "utf8")));
  const range =
    isObject(pkg["engines"]) && typeof pkg["engines"]["node"] === "string"
      ? pkg["engines"]["node"]
      : "";
  return range.trim() === "" || satisfies(process.versions.node, range);
}

/** @param {string} modules */
async function verifyRoam(modules) {
  // Keep the host's node_modules outside Chord's plugin source region.
  using stage = mkdtempDisposableSync(join(tmpdir(), "macuse-roam-plugin-"));
  for (const part of ["package.json", "roam", "lib", "skills"]) {
    cpSync(join(repo, part), join(stage.path, part), { recursive: true });
  }
  const root = join(modules, "pi-roam/dist");
  if (supportsRoamCli(modules)) {
    const cli = join(root, "pi-roam.js");
    const findings = /** @type {unknown} */ (
      JSON.parse(
        execFileSync(process.execPath, [cli, "plugin", "check", repo, "--json"], {
          cwd: repo,
          encoding: "utf8",
        }),
      )
    );
    assert.deepEqual(findings, []);
  }
  const { KINDS } = await load(join(root, "src/app.js"));
  const { PLUGIN_API } = await load(join(root, "src/install.js"));
  const { HOST_EXPORTS } = await load(join(root, "src/api/v1/testing/host-exports.js"));
  const { discoverOneRepository } = await load(join(root, "src/repository-discovery.js"));
  const { buildFacet, evaluateFacet } = await load(
    join(modules, "chord/dist/node/plugins/index.js"),
  );
  const { BACKGROUND_CONTEXT: context } = await load(join(modules, "chord/dist/context/index.js"));
  assert.ok(hostFunction(discoverOneRepository) && hostFunction(buildFacet));
  const kinds = record(KINDS);
  const { plugins, problems } = record(
    await discoverOneRepository(stage.path, Object.keys(kinds), context),
  );
  assert.deepEqual(problems, []);
  assert.ok(isUnknownArray(plugins) && plugins.length === 1);
  const plugin = record(plugins[0]);
  for (const [kind, filename] of Object.entries({
    server: "server.ts",
    worker: "worker.ts",
    web: "web.tsx",
  })) {
    assert.equal(record(plugin["facets"])[kind], join(realpathSync(stage.path), "roam", filename));
    const options = { ...record(kinds[kind]), api: PLUGIN_API, hostExports: HOST_EXPORTS, plugins };
    const built = record(await buildFacet(plugin, kind, options, context));
    assert.equal(built["kind"], "script", JSON.stringify(built["errors"]));
    if (kind === "worker") {
      await verifyWorkerTeardown(modules, root, evaluateFacet, built, plugin);
    }
    if (kind === "web") {
      const { text } = record(built["css"]);
      assert.ok(typeof text === "string");
      assert.match(text, /--semantic-color-background-fill-secondary-warning/u);
      assert.match(text, /--semantic-color-text-warning/u);
      assert.match(text, /max-inline-size:100%/u);
      assert.doesNotMatch(text, /padding-inline:var\(--semantic-dimension-space-gap-x-small\)/u);
      assert.match(text, /overflow-wrap:anywhere/u);
      assert.match(text, /padding:var\(--semantic-dimension-space-padding-(?:small|medium)\)/u);
      assert.doesNotMatch(text, /padding:var\(--semantic-dimension-space-gap-small\)/u);
      assert.match(text, /@media\s*\(forced-colors:\s*active\)/u);
      assert.match(
        text,
        /border:var\(--semantic-dimension-border-width-default\)\s+solid\s+CanvasText/u,
      );
      assert.doesNotMatch(text, /width\s*<\s*48rem/u);
      await verifyWeb(root, evaluateFacet, built, plugin);
    }
  }
}

for (const host of ["official", "fitch-fork"]) {
  const modules =
    host === "official" && process.env["MACUSE_MATRIX_HOSTS_DIR"] === undefined
      ? join(repo, "node_modules/@earendil-works")
      : join(hosts, host, "node_modules/@earendil-works");
  // A sibling checkout may have workspace links before its packages are built.
  // Explicit matrix runs must still fail on an incomplete installation.
  const skip =
    host === "fitch-fork" &&
    process.env["MACUSE_MATRIX_HOSTS_DIR"] === undefined &&
    (!existsSync(join(modules, "pi-roam/dist/pi-roam.js")) ||
      !existsSync(join(modules, "pi-roam/dist/src/api/v1/worker.js")) ||
      [
        "chord",
        "pi-ai",
        "pi-codemode",
        "pi-durable",
        "pi-env",
        "pi-mcp",
        "pi-schema",
        "pi-telemetry",
      ].some((name) => !existsSync(join(modules, name, "dist/index.js"))));
  nodeTest(
    `Roam ${host}: validate the plugin and build all facets with Chord`,
    { skip },
    async () => {
      await verifyRoam(modules);
    },
  );
}
