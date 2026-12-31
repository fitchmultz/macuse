import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
import { validatedInput, ValidatorRegistry } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import { screenshotData } from "./native-stream-fixture.mjs";
import {
  assertStructured,
  clipboardRead,
  cropRect,
  fixture,
  pressRequest,
  validator,
} from "./macuse-session.test-support.mjs";

nodeTest("text-only OCR returns coordinates without an image", async () => {
  const frame = { x: 5, y: 10, width: 30, height: 20 };
  const ocr = [{ text: "Ready", frame, center: { x: 20, y: 20 }, confidence: 1 }];
  const condition = { kind: "ocr_present", text: "Ready" };
  for (const [tool, input, reply] of /** @type {const} */ ([
    ["macuse_observe", { displayId: 2, cropRect: frame, ocr: "text" }, { ocr }],
    [
      "macuse_wait",
      { windowId: 7, condition, ocr: "text" },
      { matched: true, observation: { ocr, ocrMatchCount: 1 } },
    ],
    [
      "macuse_act",
      { ...pressRequest, observeOptions: { cropRef: "e2" }, ocrAfter: "text" },
      { ocr, observationAfter: { scope: "window" } },
    ],
  ])) {
    const { session, calls } = fixture(reply);
    const result = await session.callTool(tool, input);
    const structured = assertStructured(result);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const params = calls[0]?.params;
    assert.ok(params);
    assert.equal(params[tool === "macuse_act" ? "ocrAfter" : "ocr"], "text");
    assert.equal(params[tool === "macuse_act" ? "screenshotAfter" : "screenshot"], undefined);
    assert.deepEqual(structured["ocr"], ocr);
    assert.equal(structured["screenshot"], undefined);
    assert.equal(structured.savedImage, null);
    assert.ok(result.content.every((part) => part.type === "text"));
    assert.ok(result.content.some((part) => part.text === "OCR:\nReady @ (20, 20)"));
    if (tool === "macuse_wait") {
      assert.deepEqual(structured["observation"], { ocrMatchCount: 1 });
    }
  }
});

nodeTest("text-only OCR respects explicit images and does not turn a crop into one", () => {
  const registry = new ValidatorRegistry();
  const act = { ...pressRequest, ocrAfter: "text", observeOptions: { cropRect } };
  assert.equal(
    validatedInput("macuse_act", act, undefined, registry)["screenshotAfter"],
    undefined,
  );
  for (const options of [
    { screenshotAfter: true },
    { saveImagePath: "after.png" },
    { observeOptions: { annotate: true } },
  ]) {
    const params = validatedInput("macuse_act", { ...act, ...options }, undefined, registry);
    assert.equal(params["ocrAfter"], "text");
    assert.equal(params["screenshotAfter"], true);
  }
  for (const [tool, target] of /** @type {const} */ ([
    ["macuse_observe", { windowId: 7 }],
    ["macuse_wait", { windowId: 7, condition: { kind: "window_present" } }],
  ])) {
    for (const options of [{ screenshot: true }, { saveImagePath: "image.png" }]) {
      const params = validatedInput(
        tool,
        { ...target, ocr: "text", ...options },
        undefined,
        registry,
      );
      assert.equal(params["ocr"], "text");
      assert.equal(params["screenshot"], true);
    }
  }
});

nodeTest("OCR, AX and screenshot data occur only once per output channel", async () => {
  const ocr = [{ text: "unique-ocr" }];
  const elements = [{ ref: "e1", title: "unique-element" }];
  const screenshot = { mimeType: "image/png", base64: screenshotData, ocr };
  const observationAfter = { ocr, elements, screenshot, axText: "unique-ax" };
  const { session } = fixture({ ...observationAfter, observationAfter });
  const result = await session.callTool("macuse_act", {
    ...pressRequest,
    windowId: 7,
    observeAfter: true,
    ocrAfter: true,
  });
  for (const evidence of [result.structuredContent, result.details.macuse]) {
    assert.deepEqual(evidence["elements"], elements);
    assert.deepEqual(evidence["ocr"], ocr);
    assert.deepEqual(evidence["observationAfter"], { screenshot: { mimeType: "image/png" } });
    assert.deepEqual(evidence["screenshot"], { mimeType: "image/png" });
  }
  const payload = JSON.stringify(result);
  assert.equal(payload.split("unique-ocr").length - 1, 3);
  assert.equal(payload.split("unique-element").length - 1, 2);
  assert.equal(payload.split("unique-ax").length - 1, 2);
  assert.equal(payload.split(screenshotData).length - 1, 1);
});

nodeTest("output schemas distinguish window IDs and element refs across observations", async () => {
  const target = { windowId: 7 };
  const window = { ...target, title: null, browser: {} };
  const element = { role: "AXButton", enabled: null, title: null, identifier: null, frame: {} };
  const observation = { window, elements: [{ ...element, ref: "e2" }], snapshotId: "s" };
  const act = { ...target, ...pressRequest, observeAfter: true };
  const wait = { ...target, condition: { kind: "element_present", role: "AXButton" } };
  const match = { matched: true, observation: { ...observation, element } };
  const miss = { matched: false, observation: { window: null, element: null } };
  const badWindow = { windowId: "7" };
  const badElement = { ref: 1 };
  const badTree = { elements: [badElement] };
  for (const [name, input, reply, malformed] of /** @type {const} */ ([
    ["macuse_list", {}, { windows: [{ windowId: null }] }, { windows: [badWindow] }],
    ["macuse_observe", target, observation, badTree],
    ["macuse_act", act, observation, { window: badWindow }],
    ["macuse_wait", wait, match, { observation: { ...match.observation, ...badTree } }],
    ["macuse_wait", wait, miss, { observation: { ...miss.observation, element: badElement } }],
  ])) {
    const spec = toolByName.get(name);
    assert.ok(spec);
    const validate = validator.getValidator(spec.outputSchema);
    const { session } = fixture(reply);
    const result = assertStructured(await session.callTool(name, input));
    assert.equal(result.isError, false);
    assert.equal(validate({ ...result, ...malformed }).valid, false, name);
  }
});

nodeTest(
  "observe requires a valid target and rejects conflicting display or empty snapshot/app refs",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      {},
      { scope: "window" },
      { scope: "menubar" },
      { annotate: true },
      { cropRef: "e2", snapshotId: "s" },
      { scope: "menubar", displayId: 1 },
      { windowId: 7, displayId: 1 },
      { pid: 42, displayId: 1 },
      { app: "Fixture", displayId: 1 },
      { scope: "display", windowId: 7 },
      { scope: "display", pid: 42 },
      { scope: "display", app: "Finder" },
      { app: "" },
      { scope: "menubar", app: "" },
      { scope: "menus", app: "" },
      { windowId: 7, app: "" },
      { windowId: 7, diffFromSnapshotId: "" },
      { windowId: 7, snapshotId: "" },
      { windowId: 7, rootRef: "e2" },
      { windowId: 7, rootRef: "e2", snapshotId: "" },
      { windowId: 7, rootRef: "", snapshotId: "s" },
    ]) {
      const result = await session.callTool("macuse_observe", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(invalid));
      assert.equal(result.structuredContent.dispatched, false);
    }
    assert.equal(calls.length, 0);
    const result = await session.callTool("macuse_observe", { scope: "display" });
    assert.equal(result.isError, false);
    assert.deepEqual(calls, [{ method: "observe", params: { scope: "display" } }]);
  },
);

nodeTest("observe forwards valid image geometry and rejects invalid geometry upfront", async () => {
  const { session, calls } = fixture({});
  const inputs = [
    { windowId: 7, cropRef: "e2", snapshotId: "s", includeAx: false, screenshot: false },
    { windowId: 7, cropRect, annotate: true },
    { windowId: 7, annotate: true, screenshot: false },
    { scope: "display", cropRect },
    { displayId: 2, cropRect, screenshot: false },
  ];
  for (const input of inputs) {
    assert.equal((await session.callTool("macuse_observe", input)).isError, false);
  }
  assert.deepEqual(
    calls,
    inputs.map((params) => ({ method: "observe", params })),
  );

  const rejected = fixture({});
  for (const input of [
    { cropRef: "e2" },
    { cropRef: "e2", snapshotId: "" },
    { cropRef: "", snapshotId: "s" },
    { cropRef: "e2", snapshotId: "s", cropRect },
    { cropRect: { x: 0, y: 0, width: 10 } },
    { cropRect: { ...cropRect, x: false } },
    { cropRect: { ...cropRect, y: Infinity } },
    { cropRect: { ...cropRect, width: 0 } },
    { cropRect: { ...cropRect, height: -1 } },
    { annotate: "true" },
    { annotate: true, includeAx: false },
    { scope: "display", cropRef: "e2", snapshotId: "s" },
    { displayId: 2, annotate: true },
    { scope: "menubar", cropRect },
    { scope: "menubar", annotate: true },
  ]) {
    const res = await rejected.session.callTool("macuse_observe", { windowId: 7, ...input });
    assert.equal(res.isError, true, JSON.stringify(input));
    assert.equal(res.details.macuse["outcome"], "not_dispatched");
  }
  for (const geometry of [{ cropRect }, { cropRef: "e2" }, { annotate: true }]) {
    assert.equal(
      (await rejected.session.callTool("macuse_act", { ...pressRequest, ...geometry })).details
        .macuse["outcome"],
      "not_dispatched",
    );
    assert.equal(
      (
        await rejected.session.callTool("macuse_wait", {
          condition: { kind: "window_present" },
          ...geometry,
        })
      ).details.macuse["outcome"],
      "not_dispatched",
    );
  }
  assert.deepEqual(rejected.calls, []);
});

nodeTest("observe forwards AX diffs and rejects unsupported diff scopes", async () => {
  const diff = {
    fromSnapshotId: "baseline",
    baselineTruncated: false,
    added: [{ ref: "e1", role: "AXButton" }],
    removed: [{ ref: "e3", role: "AXTextField" }],
    changed: [
      {
        beforeRef: "e1",
        element: { ref: "e2", title: "New" },
        changes: { title: { before: null, after: "New" } },
      },
    ],
  };
  const { session, calls } = fixture({
    window: { windowId: 7 },
    snapshotId: "fresh",
    focusedRef: "e2",
    truncated: true,
    diff,
    axText: "AX diff: 1 added, 1 removed, 1 changed\nChanged refs: e2",
  });
  const params = { windowId: 7, scope: "menubar", diffFromSnapshotId: "baseline" };
  const result = await session.callTool("macuse_observe", params);
  assert.equal(result.isError, false);
  assert.deepEqual(calls, [{ method: "observe", params }]);
  assert.equal(result.details.macuse["snapshotId"], "fresh");
  assert.equal(result.details.macuse["focusedRef"], "e2");
  assert.equal(result.details.macuse["truncated"], true);
  assert.deepEqual(result.details.macuse["diff"], diff);
  assert.ok(!("elements" in result.details.macuse));
  const footer = result.content.at(-1);
  assert.ok(footer?.type === "text");
  assert.deepEqual(JSON.parse(footer.text), result.details.macuse);

  const rejected = fixture({});
  for (const input of [
    { scope: "extras" },
    { scope: "display" },
    { displayId: 1 },
    { scope: "window", displayId: 1, windowId: 7 },
    { includeAx: false, windowId: 7 },
  ]) {
    const res = await rejected.session.callTool("macuse_observe", {
      ...input,
      diffFromSnapshotId: "baseline",
    });
    assert.equal(res.isError, true, JSON.stringify(input));
    assert.equal(res.details.macuse["dispatched"], false);
  }
  assert.deepEqual(rejected.calls, []);
});

nodeTest(
  "browser metadata forwards on window observations and refuses non-window scopes",
  async () => {
    const browser = {
      url: "https://example.com/",
      urlSource: "AXDocument",
      webAreaUrls: ["https://example.com/"],
      tabs: [
        { title: "Example", selected: true, url: null },
        { title: "Another tab", selected: false, url: null },
      ],
      truncated: false,
    };
    const { session, calls } = fixture({ window: { windowId: 7, browser } });
    const params = { windowId: 7, includeAx: false, includeBrowserMetadata: true };
    const result = await session.callTool("macuse_observe", params);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(calls, [{ method: "observe", params }]);
    assert.deepEqual(result.details.macuse["window"], { windowId: 7, browser });
    assert.equal(result.details.macuse["snapshotId"], undefined);
    const footer = result.content.at(-1);
    assert.equal(footer?.type, "text");
    assert.deepEqual(JSON.parse(footer.text), result.details.macuse);

    const rejected = fixture({});
    for (const target of [
      { scope: "menubar", pid: 7 },
      { scope: "display" },
      { scope: "extras" },
      { scope: "window", windowId: 7, displayId: 1 },
    ]) {
      const res = await rejected.session.callTool("macuse_observe", {
        ...target,
        includeBrowserMetadata: true,
      });
      assert.equal(res.isError, true);
      assert.equal(res.details.macuse["dispatched"], false);
    }
    assert.deepEqual(rejected.calls, []);
  },
);

nodeTest(
  "saveImagePath replaces by default and preserves existing files with overwrite: false",
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "macuse-export-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const data = screenshotData;
    const metadata = {
      mimeType: "image/png",
      width: 1,
      height: 1,
      cropRect: { x: 4, y: 2, width: 1, height: 1 },
      marksDrawn: 0,
      marksOmitted: 1,
    };
    const { session, calls } = fixture({ screenshot: { base64: data, ...metadata } }, cwd);
    const observe = (options = {}) =>
      session.callTool("macuse_observe", {
        windowId: 7,
        cropRect: { x: 4, y: 2, width: 3, height: 1 },
        annotate: true,
        saveImagePath: "image.png",
        ...options,
      });
    const result = await observe();
    assert.equal(result.isError, false);
    assert.ok(result.content.some((p) => p.type === "image" && p.data === data));
    assert.deepEqual(result.details.macuse["screenshot"], metadata);
    const path = join(cwd, "image.png");
    const structured = assertStructured(result);
    assert.deepEqual(structured["screenshot"], metadata);
    assert.equal(structured.image, undefined);
    assert.equal(structured.savedImage?.["path"], path);
    assert.equal(structured.savedImage["sha256"], hash("sha256", Buffer.from(data, "base64")));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(path), Buffer.from(data, "base64"));
    assert.equal(calls[0]?.params["saveImagePath"], undefined);
    assert.equal(calls[0]?.params["screenshot"], true);

    const acted = await session.callTool("macuse_act", {
      windowId: 7,
      ...pressRequest,
      showsCursor: true,
      saveImagePath: "after.png",
    });
    assert.equal(acted.isError, false);
    assert.equal(calls[1]?.params["screenshotAfter"], true);
    assert.equal(calls[1].params["showsCursor"], true);
    assert.deepEqual(await readFile(join(cwd, "after.png")), Buffer.from(data, "base64"));

    await writeFile(path, "previous");
    const refused = assertStructured(await observe({ overwrite: false }));
    assert.equal(refused.isError, true);
    assert.match(refused.error?.message ?? "", /Screenshot export failed/u);
    assert.equal(refused.savedImage, null);
    assert.deepEqual(refused["screenshot"], metadata);
    assert.equal(await readFile(path, "utf8"), "previous");
    assert.equal((await observe()).isError, false);
    assert.deepEqual(await readFile(path), Buffer.from(data, "base64"));

    const waitFixture = fixture(
      { matched: true, screenshot: { base64: data, mimeType: "image/png", width: 1, height: 1 } },
      cwd,
    );
    const waited = await waitFixture.session.callTool("macuse_wait", {
      snapshotId: "win-snap-1",
      condition: { kind: "window_present" },
      screenshotFormat: "png",
      screenshotQuality: 0.9,
      maxImageDimension: 1024,
      showsCursor: true,
      saveImagePath: "waited.png",
    });
    assert.equal(waited.isError, false, JSON.stringify(waited.content));
    const [firstWaitCall] = waitFixture.calls;
    assert.ok(firstWaitCall !== undefined);
    assert.equal(firstWaitCall.params["screenshot"], true);
    assert.equal(firstWaitCall.params["showsCursor"], true);
    assert.equal(firstWaitCall.params["snapshotId"], "win-snap-1");
    assert.equal(firstWaitCall.params["screenshotFormat"], "png");
    assert.equal(firstWaitCall.params["screenshotQuality"], 0.9);
    assert.equal(firstWaitCall.params["maxImageDimension"], 1024);
    assert.equal(firstWaitCall.params["saveImagePath"], "waited.png");
    assert.deepEqual(await readFile(join(cwd, "waited.png")), Buffer.from(data, "base64"));

    const waitedOverrideFalse = await waitFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: { kind: "window_present" },
      screenshot: false,
      screenshotFormat: "png",
      saveImagePath: "waited-override.png",
    });
    assert.equal(waitedOverrideFalse.isError, false, JSON.stringify(waitedOverrideFalse.content));
    assert.equal(waitFixture.calls[1]?.params["screenshot"], true);
    assert.deepEqual(await readFile(join(cwd, "waited-override.png")), Buffer.from(data, "base64"));
  },
);

nodeTest("image limits allow thumbnails and native sizes across capture tools", () => {
  const registry = new ValidatorRegistry();
  for (const maxImageDimension of [1, 8193, Number.MAX_SAFE_INTEGER]) {
    for (const [tool, params] of /** @type {const} */ ([
      ["macuse_observe", { windowId: 7, screenshot: true }],
      ["macuse_act", { ...pressRequest, screenshotAfter: true }],
      ["macuse_wait", { windowId: 7, condition: { kind: "window_present" }, screenshot: true }],
    ])) {
      assert.equal(
        validatedInput(tool, { ...params, maxImageDimension }, undefined, registry)[
          "maxImageDimension"
        ],
        maxImageDimension,
      );
    }
  }
});

nodeTest(
  "an invalid helper screenshot returns a structured error without image bytes",
  async () => {
    const { session } = fixture({ screenshot: { base64: "invalid", mimeType: "image/webp" } });
    const result = await session.callTool("macuse_observe", {
      windowId: 7,
      saveImagePath: "unused.png",
    });
    const structured = assertStructured(result);
    assert.equal(structured.isError, true);
    assert.deepEqual(structured.error, {
      message: "Macuse Helper returned an invalid screenshot.",
    });
    assert.deepEqual(structured["screenshot"], { mimeType: "image/webp" });
    assert.equal(structured.savedImage, null);
    assert.equal(structured.image, undefined);
    assert.equal(
      result.content.some((part) => part.type === "text" && part.text.includes("export failed")),
      false,
    );
    assert.equal(
      result.content.some((part) => part.type === "image"),
      false,
    );
  },
);

nodeTest(
  "observe forwards textRange slices and rejects invalid textRange targets and bounds",
  async () => {
    const textSlice = {
      text: "🦊 Beta",
      range: { location: 6, length: 7 },
      characterCount: 28,
      selectedRange: { location: 6, length: 2 },
    };
    const { session, calls } = fixture({
      window: { windowId: 7 },
      textSlice,
      axText: "[e4] AXTextArea slice=6..13 chars=28 sel=6..8\n🦊 Beta",
    });
    const params = {
      windowId: 7,
      snapshotId: "snap-1",
      rootRef: "e4",
      textRange: { location: 6, length: 7 },
    };
    const result = await session.callTool("macuse_observe", params);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(calls, [{ method: "observe", params }]);
    assert.deepEqual(result.details.macuse["textSlice"], textSlice);
    assert.deepEqual(assertStructured(result)["textSlice"], textSlice);
    assert.equal(JSON.stringify(result.content).split(textSlice.text).length - 1, 1);
    const footer = result.content.at(-1);
    assert.equal(footer?.type, "text");
    const { text: _text, ...metadata } = textSlice;
    const data = /** @type {unknown} */ (JSON.parse(footer.text));
    assert.ok(isObject(data));
    assert.deepEqual(data["textSlice"], metadata);

    const rejected = fixture({});
    const validSlice = { location: 0, length: 10 };
    for (const invalid of [
      { windowId: 7, snapshotId: "s", textRange: validSlice },
      { windowId: 7, snapshotId: "s", rootRef: "", textRange: validSlice },
      { windowId: 7, rootRef: "e4", textRange: validSlice },
      { windowId: 7, snapshotId: "", rootRef: "e4", textRange: validSlice },
      { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: -1, length: 5 } },
      { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: 0, length: -1 } },
      { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: 1.5, length: 5 } },
      { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: 0 } },
      {
        windowId: 7,
        snapshotId: "s",
        rootRef: "e4",
        textRange: { location: 0, length: 5, extra: 1 },
      },
      { scope: "menubar", pid: 7, snapshotId: "s", rootRef: "e4", textRange: validSlice },
      { scope: "display", snapshotId: "s", rootRef: "e4", textRange: validSlice },
      { windowId: 7, displayId: 1, snapshotId: "s", rootRef: "e4", textRange: validSlice },
      { scope: "extras", snapshotId: "s", rootRef: "e4", textRange: validSlice },
      { ...clipboardRead, snapshotId: "s", rootRef: "e4", textRange: validSlice },
    ]) {
      const res = await rejected.session.callTool("macuse_observe", invalid);
      assert.equal(res.isError, true, JSON.stringify(invalid));
      assert.equal(res.details.macuse["outcome"], "not_dispatched");
    }
    assert.deepEqual(rejected.calls, []);
  },
);

nodeTest(
  "observe forwards role and matchMode across AX scopes and rejects invalid values",
  async () => {
    const observe = toolByName.get("macuse_observe");
    assert.ok(observe);
    const observeMatchMode = observe.inputSchema.properties["matchMode"];
    assert.ok(isObject(observeMatchMode));
    assert.equal(observeMatchMode.default, "contains");

    const { session, calls } = fixture({ snapshotId: "s", elements: [] });
    const validInputs = [
      { windowId: 7, role: "AXButton", query: "Save", matchMode: "exact" },
      { windowId: 7, scope: "menubar", role: "AXMenuItem", query: "Export", matchMode: "prefix" },
      { scope: "extras", role: "AXMenuBarItem", query: "Wi-Fi", matchMode: "contains" },
      { scope: "dock", role: "AXDockItem", query: "Finder", matchMode: "exact" },
      { scope: "notifications", role: "AXButton", query: "Reply", matchMode: "prefix" },
      { scope: "menus", role: "AXMenuItem", query: "Copy", matchMode: "exact" },
      { windowId: 7, query: "" },
    ];
    for (const input of validInputs) {
      assert.equal((await session.callTool("macuse_observe", input)).isError, false);
    }
    assert.deepEqual(
      calls,
      validInputs.map((params) => ({ method: "observe", params })),
    );

    const rejected = fixture({});
    for (const invalid of [
      { windowId: 7, role: "" },
      { windowId: 7, role: 42 },
      { windowId: 7, matchMode: "regex" },
      { windowId: 7, matchMode: "" },
      { windowId: 7, matchMode: true },
      { ...clipboardRead, role: "AXButton" },
      { ...clipboardRead, matchMode: "exact" },
    ]) {
      const res = await rejected.session.callTool("macuse_observe", invalid);
      assert.equal(res.isError, true, JSON.stringify(invalid));
      assert.equal(res.details.macuse["outcome"], "not_dispatched");
    }
    assert.deepEqual(rejected.calls, []);
  },
);

nodeTest(
  "observe preserves conditional maxDepth omission and forwards truncatedReasons and visitedCount",
  async () => {
    const observe = toolByName.get("macuse_observe");
    assert.ok(observe);
    const maxDepth = observe.inputSchema.properties["maxDepth"];
    assert.ok(isObject(maxDepth));
    assert.equal(maxDepth.minimum, 1);
    assert.equal(maxDepth.maximum, 120);
    assert.equal("default" in maxDepth, false);

    const { session, calls } = fixture({
      window: { windowId: 7 },
      snapshotId: "s1",
      elements: [{ ref: "e1", role: "AXButton", title: "Authorize" }],
      truncated: true,
      truncatedReasons: ["visit_limit", "max_depth"],
      visitedCount: 50_000,
      axText: '[e1] AXButton "Authorize"',
    });
    const result = await session.callTool("macuse_observe", {
      windowId: 7,
      query: "Authorize",
      maxElements: 30,
    });
    assert.equal(result.isError, false);
    assert.deepEqual(calls, [
      { method: "observe", params: { windowId: 7, query: "Authorize", maxElements: 30 } },
    ]);
    assert.equal(result.details.macuse["truncated"], true);
    assert.deepEqual(result.details.macuse["truncatedReasons"], ["visit_limit", "max_depth"]);
    assert.equal(result.details.macuse["visitedCount"], 50_000);
    const footer = result.content.at(-1);
    assert.ok(footer?.type === "text");
    const metadata = /** @type {unknown} */ (JSON.parse(footer.text));
    assert.ok(isObject(metadata));
    assert.deepEqual(metadata["truncatedReasons"], ["visit_limit", "max_depth"]);
    assert.equal(metadata["visitedCount"], 50_000);

    const waitFixture = fixture({
      matched: false,
      elapsedMs: 1000,
      observation: {
        window: { windowId: 7 },
        element: null,
        truncated: true,
        truncatedReasons: ["timeout"],
        visitedCount: 12_345,
      },
    });
    const waitResult = await waitFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: { kind: "element_present", role: "AXButton", title: "Authorize" },
      timeoutMs: 1000,
    });
    assert.equal(waitResult.isError, false);
    assert.deepEqual(waitResult.details.macuse["observation"], {
      window: { windowId: 7 },
      element: null,
      truncated: true,
      truncatedReasons: ["timeout"],
      visitedCount: 12_345,
    });
  },
);
