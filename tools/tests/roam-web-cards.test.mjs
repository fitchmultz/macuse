import assert from "node:assert/strict";
import nodeTest from "node:test";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import { createMacuseDurableExtensionWithPrimitives } from "../../lib/durable/core.mjs";
import { isUnknownArray } from "../../lib/guards.mjs";
import { tools } from "../../lib/tools.mjs";
import { file } from "../../roam/macuse-card-details.ts";
import { messages } from "../../roam/messages.ts";
import {
  evaluateWebRegistries,
  loadWebHostPackages,
  roamMatrixEntries,
  withBuiltFacets,
} from "./roam-web-host.test-support.mjs";
import {
  call,
  currentHostId,
  deMessages,
  germanRecordingHandoffMessage,
  hostFunction,
  record,
  recordingHandoffMessage,
  recordingHostId,
  session,
} from "./roam-web-ui.test-support.mjs";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */
/** @typedef {import("@earendil-works/pi-roam/v1/web/transcript").ItemCall} Call */

const STANDALONE_CASES = /** @type {const} */ ([
  [{ kind: "cut", text: '{"saveImagePath" : "/tmp/scr' }, true],
  [{ kind: "cut", text: '{"query":"saveImagePath' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"   ",' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"",' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"\\n\\t\\r"}' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"\\n\\t' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"\\u0020\\u000a"}' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"\\' }, false],
  [{ kind: "cut", text: '{"saveImagePath":"\\n\\t/tmp/scr' }, true],
  [{ kind: "cut", text: '{"saveImagePath":"\\\\tmp\\\\a.png"' }, true],
  [{ kind: "object", value: { saveImagePath: "  " } }, false],
  [{ kind: "object", value: { saveImagePath: "Screen.png" } }, true],
]);

/**
 * @param {Map<string, unknown[]>} registries
 */
function verifyCardContracts(registries) {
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

  const english = record(
    registries.get("chord.translations")?.find((row) => record(row)["locale"] === "en"),
  );
  const en = record(english["messages"]);
  const observeCard = record(cardByTool.get("macuse_observe"));
  const actCard = record(cardByTool.get("macuse_act"));
  const { describe, standalone } = observeCard;
  assert.ok(
    hostFunction(standalone) &&
      hostFunction(describe) &&
      hostFunction(en["headline"]) &&
      hostFunction(en["plainHeadline"]),
  );
  for (const [args, expected] of STANDALONE_CASES) {
    assert.equal(standalone(args), expected, JSON.stringify(args));
  }

  // Roam's placedObject marks the first matching parameter, even when a title equals the verb key.
  const observeLabel = record(describe(call("macuse_observe", { windowTitle: "observe" })));
  const observeParams = record(observeLabel["verb"])["params"];
  assert.ok(isUnknownArray(observeParams));
  assert.equal(observeParams.indexOf(observeLabel["object"]), 0);
  assert.equal(en["headline"](...observeParams.with(0, "\uE000")), "Observed \uE000");

  // Refused not_dispatched single-action macuse_act uses plain non-past headline with placedObject.
  assert.ok(
    hostFunction(actCard["describe"]) &&
      hostFunction(actCard["failure"]) &&
      hostFunction(actCard["description"]),
  );
  const refusedCall = {
    ...call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Privacy & Security" } } },
      { outcome: "not_dispatched", dispatched: false, error: { code: "session_detached" } },
    ),
    status: "error",
  };
  const refusedLabel = record(actCard["describe"](refusedCall));
  const refusedVerb = record(refusedLabel["verb"]);
  assert.equal(refusedVerb["key"], "plainHeadline");
  assert.ok(isUnknownArray(refusedVerb["params"]));
  assert.equal(refusedVerb["params"].indexOf(refusedLabel["object"]), 0);
  assert.equal(en["plainHeadline"](...refusedVerb["params"].with(0, "\uE000")), "Click \uE000");
  assert.equal(typeof en[String(record(actCard["failure"](refusedCall))["key"])], "string");
  assert.equal(typeof en[String(record(actCard["description"](refusedCall))["key"])], "string");
}

/**
 * @param {(Component: unknown, input: unknown) => string} renderCard
 * @param {unknown} ArtifactCard
 * @param {unknown} ActDetail
 */
function verifyEnglishCards(renderCard, ArtifactCard, ActDetail) {
  // Settled durable extension subject flows cleanly into MacuseArtifactCard PathChip.
  const extension = createMacuseDurableExtensionWithPrimitives(roamWorker, {
    host: "roam",
    platform: "darwin",
    arch: "arm64",
    hostId: "web-fixture",
  });
  const observeTool = extension.tools?.find(({ name }) => name === "macuse_observe");
  assert.ok(typeof observeTool?.subject === "function");
  const args = { saveImagePath: "/tmp/req.png", app: "Safari" };
  const savedImage = { path: "/tmp/settled-shot.png" };
  /** @type {Call} */
  const settled = {
    name: observeTool.name,
    session,
    status: "done",
    args: { kind: "object", value: args },
    subject: observeTool.subject(args, { structuredOutput: { savedImage }, details: undefined }),
  };
  assert.equal(file(settled), savedImage.path);
  const settledHtml = renderCard(ArtifactCard, settled);
  assert.match(settledHtml, /data-icon="image"/u);
  assert.match(settledHtml, /data-path-chip="\/tmp\/settled-shot\.png"/u);
  assert.doesNotMatch(settledHtml, /data-icon="(?:warning|error)"/u);

  // Screenshot card renders notices alongside PathChip (focus, interrupted, refused, recording).
  /** @param {Args} result @param {Call["status"]} status */
  const screenshotHtml = (result, status) => {
    const html = renderCard(ArtifactCard, {
      ...call("macuse_act", args, { savedImage, ...result }),
      status,
    });
    assert.match(html, /data-path-chip="\/tmp\/settled-shot\.png"/u);
    return html;
  };
  assert.match(screenshotHtml({ userFocusChanged: true }, "done"), /Focus moved on the Mac\./u);
  assert.match(screenshotHtml({}, "interrupted"), /The request was interrupted\./u);
  assert.match(screenshotHtml({ stopReason: "disconnect" }, "done"), /Recording ended\./u);
  const refusedShotHtml = screenshotHtml(
    { error: { code: "focus_required" }, outcome: "not_dispatched" },
    "error",
  );
  assert.match(refusedShotHtml, /This action needs the app in the foreground\./u);
  assert.match(refusedShotHtml, /Macuse didn’t send the action\./u);

  // Non-image fallback never returns empty: wait timeout, window_absent, failed observe, recording notice, cut args.
  const timeoutHtml = renderCard(
    ArtifactCard,
    call(
      "macuse_wait",
      {
        saveImagePath: "/tmp/out.png",
        app: "Notes",
        condition: { kind: "ocr_present", text: "Done" },
      },
      { matched: false },
    ),
  );
  assert.match(timeoutHtml, /data-icon="computer"/u);
  assert.match(timeoutHtml, /Timed out · Notes/u);
  assert.match(timeoutHtml, /Wait for “Done” to appear/u);
  assert.match(timeoutHtml, /The wait ended before the condition was met\./u);

  assert.match(
    renderCard(
      ArtifactCard,
      call(
        "macuse_wait",
        { saveImagePath: "/tmp/out.png", app: "Notes" },
        { matched: true, matchedCondition: { kind: "window_absent" } },
      ),
    ),
    /Window closed/u,
  );

  const failedObserveHtml = renderCard(ArtifactCard, {
    ...call(
      "macuse_observe",
      { app: "Notes", saveImagePath: "/tmp/out.png" },
      { error: { code: "target_not_found" }, outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  });
  assert.match(failedObserveHtml, /Observe Notes/u);
  assert.match(failedObserveHtml, /Find the target again before continuing\./u);
  assert.doesNotMatch(failedObserveHtml, /Macuse didn’t send the action\./u);

  const errorWithRecording = renderCard(ArtifactCard, {
    ...call(
      "macuse_record_status",
      {},
      { stopReason: "disconnect", error: { code: "session_detached" } },
    ),
    status: "error",
  });
  assert.match(errorWithRecording, /Session disconnected/u);
  assert.match(errorWithRecording, /Recording ended\./u);
  const plainRecording = renderCard(
    ArtifactCard,
    call("macuse_record_status", {}, { active: false, stopReason: "disconnect" }),
  );
  assert.equal(plainRecording.match(/Recording ended\./gu)?.length, 1);

  assert.match(
    renderCard(ArtifactCard, {
      name: "macuse_observe",
      session,
      status: "done",
      args: { kind: "cut", text: '{"saveImagePath":"/tmp/s.png"' },
      subject: null,
    }),
    /data-icon="computer"/u,
  );

  // MacuseDetail omits duplicate PathChip, puts image metadata in context, and labels step states accurately.
  const detailHtml = renderCard(ActDetail, {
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
  });
  assert.doesNotMatch(detailHtml, /data-path-chip/u);
  assert.match(detailHtml, /1440 × 900 · PNG/u);
  assert.match(detailHtml, /data-icon="check"/u);
  assert.match(detailHtml, /data-icon="error"/u);
  assert.match(detailHtml, /data-icon="warning"/u);
  assert.match(detailHtml, /Failed: Type text/u);
  assert.match(detailHtml, /3\. Not confirmed: Press a control/u);
  assert.match(detailHtml, /4\. Not confirmed: Scroll/u);

  const runningHtml = renderCard(ActDetail, {
    ...call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "press" }, { type: "type" }] },
      { steps: [{ status: "ok" }] },
    ),
    status: "running",
    toolCall: "tc-2",
    output: "",
    diagnostics: [],
  });
  assert.match(runningHtml, /2\. Pressing a control/u);
  assert.match(runningHtml, /3\. Type text · Queued/u);

  const runningFailedHtml = renderCard(ActDetail, {
    ...call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "type" }] },
      { steps: [{ status: "failed", error: { code: "focus_required" } }] },
    ),
    status: "running",
    toolCall: "tc-3",
    output: "",
    diagnostics: [],
  });
  assert.match(runningFailedHtml, /1\. Failed: Click a control/u);
  assert.match(runningFailedHtml, /2\. Not run: Type text/u);
  assert.match(runningFailedHtml, /muted/u);
  assert.doesNotMatch(runningFailedHtml, /Queued/u);
}

/**
 * @param {string} root
 * @param {(...args: unknown[]) => unknown} evaluateFacet
 * @param {Record<string, unknown>} built
 * @param {Record<string, unknown>} plugin
 */
async function verifyWebCards(root, evaluateFacet, built, plugin) {
  const { createElement, renderToStaticMarkup, piWeb, hostPackages } =
    await loadWebHostPackages(root);
  verifyCardContracts(evaluateWebRegistries(evaluateFacet, built, plugin, hostPackages));

  /** @param {string} name */
  const iconStub = (name) => () => createElement("svg", { "data-icon": name });
  /** @param {string} tag */
  const boxStub =
    (tag) =>
    /** @param {Record<string, unknown>} props */
    (props) =>
      createElement(tag, { className: props["className"], role: props["role"] }, props["children"]);
  let activeMessages = { t: messages.in(undefined), locale: "en" };
  const renderRegistries = evaluateWebRegistries(evaluateFacet, built, plugin, {
    ...hostPackages,
    "@earendil-works/elanor-react": {
      Button: boxStub("button"),
      FileCard: {
        Root: boxStub("article"),
        Icon: boxStub("span"),
        Title: boxStub("span"),
        Description: boxStub("span"),
      },
      Stack: boxStub("div"),
      Text: boxStub("span"),
    },
    "@earendil-works/pi-roam/v1/web": {
      ...piWeb,
      thingPage: () => undefined,
      useMessages: () => activeMessages,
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
  });
  const renderedCards = new Map(
    (renderRegistries.get("pi.transcript.tool-cards") ?? [])
      .map(record)
      .map((row) => [String(row["tool"]), record(row["card"])]),
  );
  const ArtifactCard = renderedCards.get("macuse_wait")?.["item"];
  const ActDetail = renderedCards.get("macuse_act")?.["detail"];
  assert.ok(hostFunction(ArtifactCard) && hostFunction(ActDetail));
  /** @param {unknown} Component @param {unknown} input */
  const renderCard = (Component, input) =>
    String(renderToStaticMarkup(createElement(Component, { call: input })));

  verifyEnglishCards(renderCard, ArtifactCard, ActDetail);

  // Switch active locale to German and verify built cards render localized copy through useMessages.
  activeMessages = { t: deMessages, locale: "de" };
  const renderedRecording = renderedCards.get("macuse_record_status");
  assert.ok(
    renderedRecording !== undefined &&
      hostFunction(renderedRecording["item"]) &&
      hostFunction(renderedRecording["detail"]),
  );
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
  for (const RecordingCard of [renderedRecording["item"], renderedRecording["detail"]]) {
    assert.ok(renderCard(RecordingCard, summaryCall).includes(germanRecordingHandoffMessage));
  }
  assert.match(
    renderCard(
      ArtifactCard,
      call(
        "macuse_wait",
        {
          saveImagePath: "/tmp/out.png",
          scope: "menubar",
          condition: { kind: "ocr_present", text: "Fertig" },
        },
        { matched: false },
      ),
    ),
    /Zeit abgelaufen · Menüleiste/u,
  );
  assert.match(
    renderCard(ActDetail, {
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
    }),
    /Bildschirm 2 · 1 von 2 abgeschlossen.*1\. Speichern angeklickt.*2\. Fehlgeschlagen: Text eingeben/u,
  );
}

for (const { host, modules, skip } of roamMatrixEntries()) {
  nodeTest(
    `Roam ${host}: evaluate built web facet tool cards and React rendering`,
    { skip },
    async () => {
      await withBuiltFacets(modules, ["web"], async ({ root, plugin, facets, evaluateFacet }) => {
        assert.ok(facets.web !== undefined);
        await verifyWebCards(root, evaluateFacet, facets.web, plugin);
      });
    },
  );
}
