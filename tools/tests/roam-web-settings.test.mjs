import assert from "node:assert/strict";
import nodeTest from "node:test";
import { Window } from "happy-dom";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { messages } from "../../roam/messages.ts";
import {
  evaluateWebRegistries,
  loadModule,
  loadWebHostPackages,
  roamMatrixEntries,
  withBuiltFacets,
} from "./roam-web-host.test-support.mjs";
import { deMessages, hostFunction, record } from "./roam-web-ui.test-support.mjs";

/** @param {unknown} value */
function textProp(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/**
 * @param {(...args: unknown[]) => unknown} createElement
 * @param {{
 *   onIdleChange?: ((next: string) => void) | undefined;
 *   onIdleSubmit?: (() => void) | undefined;
 *   onPick?: ((mode: string) => void) | undefined;
 * }} capture
 */
function settingsRowStubs(createElement, capture) {
  /** @param {string} tag */
  const box =
    (tag) =>
    /** @param {Record<string, unknown>} props */
    (props) =>
      createElement(tag, { className: props["className"], role: props["role"] }, props["children"]);
  return {
    RowHeading: box("h3"),
    RowNote:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "p",
          { ...(isObject(props["data"]) ? props["data"] : {}) },
          props["children"],
        ),
    RowList:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "ul",
          { ...(isObject(props["data"]) ? props["data"] : {}) },
          props["children"],
        ),
    SwitchRow:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "li",
          {
            ...(isObject(props["data"]) ? props["data"] : {}),
            "data-row": "switch",
            "data-checked": String(Boolean(props["checked"])),
            "data-disabled": String(Boolean(props["disabled"])),
            "data-editable": String(typeof props["onChange"] === "function"),
          },
          props["label"],
          " — ",
          props["description"],
        ),
    CheckRow:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "li",
          {
            ...(isObject(props["data"]) ? props["data"] : {}),
            "data-row": "check",
            "data-checked": String(Boolean(props["checked"])),
            "data-disabled": String(Boolean(props["disabled"])),
          },
          props["label"],
        ),
    InputRow:
      /** @param {Record<string, unknown>} props */
      (props) => {
        if (hostFunction(props["onChange"])) {
          capture.onIdleChange = props["onChange"];
        }
        capture.onIdleSubmit = hostFunction(props["onSubmit"]) ? props["onSubmit"] : undefined;
        return createElement(
          "li",
          {
            ...(isObject(props["data"]) ? props["data"] : {}),
            "data-row": "input",
            "data-value": textProp(props["value"]),
          },
          props["label"],
          props["end"],
        );
      },
    ValueRow:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "li",
          {
            ...(isObject(props["data"]) ? props["data"] : {}),
            "data-row": "value",
            "data-value": textProp(props["value"]),
          },
          props["label"],
          ": ",
          props["value"],
        ),
    PickRow:
      /** @param {Record<string, unknown>} props */
      (props) => {
        capture.onPick = hostFunction(props["onPick"]) ? props["onPick"] : undefined;
        return createElement(
          "li",
          {
            ...(isObject(props["data"]) ? props["data"] : {}),
            "data-row": "pick",
            "data-value": textProp(props["value"]),
            "data-editable": String(typeof props["onPick"] === "function"),
            "data-options": isUnknownArray(props["options"])
              ? props["options"]
                  .map(record)
                  .map((option) => `${textProp(option["value"])}:${textProp(option["label"])}`)
                  .join("|")
              : "",
          },
          props["label"],
          " — ",
          props["description"],
        );
      },
    ErrorLine:
      /** @param {Record<string, unknown>} props */
      (props) =>
        props["text"] === undefined ? null : createElement("p", { role: "alert" }, props["text"]),
  };
}

/**
 * Mount a React 19 client root inside an isolated Happy DOM window and restore globals afterward.
 * @param {Record<string, unknown>} react
 * @param {Record<string, unknown>} reactDomClient
 * @param {(ctx: {
 *   act: (...args: unknown[]) => unknown;
 *   createElement: (...args: unknown[]) => unknown;
 *   useState: (...args: unknown[]) => unknown;
 *   container: import("happy-dom").HTMLDivElement;
 *   renderRoot: (element: unknown) => Promise<void>;
 * }) => Promise<void>} run
 */
async function withHappyDomRoot(react, reactDomClient, run) {
  const { act, createElement, useState } = react;
  const { createRoot } = reactDomClient;
  assert.ok(
    hostFunction(act) &&
      hostFunction(createElement) &&
      hostFunction(useState) &&
      hostFunction(createRoot),
  );
  const happyWindow = new Window();
  /** @type {Array<[string, unknown]>} */
  const prevGlobals = [
    ["window", Reflect.get(globalThis, "window")],
    ["document", Reflect.get(globalThis, "document")],
    ["Node", Reflect.get(globalThis, "Node")],
    ["HTMLElement", Reflect.get(globalThis, "HTMLElement")],
    ["IS_REACT_ACT_ENVIRONMENT", Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT")],
  ];
  Reflect.set(globalThis, "window", happyWindow);
  Reflect.set(globalThis, "document", happyWindow.document);
  Reflect.set(globalThis, "Node", happyWindow.Node);
  Reflect.set(globalThis, "HTMLElement", happyWindow.HTMLElement);
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.append(container);
  const root = record(createRoot(container));
  const { render, unmount } = root;
  assert.ok(hostFunction(render) && hostFunction(unmount));
  try {
    await run({
      act,
      createElement,
      useState,
      container,
      renderRoot: async (element) => {
        await act(async () => {
          render.call(root, element);
        });
      },
    });
  } finally {
    await act(async () => {
      unmount.call(root);
    });
    await happyWindow.happyDOM.close();
    for (const [key, value] of prevGlobals) {
      if (value === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Reflect.set(globalThis, key, value);
      }
    }
  }
}

/**
 * @param {string} root
 * @param {(...args: unknown[]) => unknown} evaluateFacet
 * @param {Record<string, unknown>} built
 * @param {Record<string, unknown>} plugin
 */
async function verifyWebSettings(root, evaluateFacet, built, plugin) {
  const { req, react, createElement, renderToStaticMarkup, piWeb, hostPackages } =
    await loadWebHostPackages(root);
  const registries = evaluateWebRegistries(evaluateFacet, built, plugin, hostPackages);

  // Verify pi.things.pages registration and translation registration.
  const pages = registries.get("pi.things.pages")?.map(record);
  assert.equal(pages?.length, 1);
  const settingsPage = record(pages[0]);
  assert.equal(settingsPage["kind"], "fitchmultz.macuse.settings");
  assert.equal(settingsPage["configuration"], true);
  assert.deepEqual(settingsPage["views"], []);
  assert.ok(hostFunction(settingsPage["settings"]) && hostFunction(settingsPage["make"]));
  assert.equal(record(settingsPage["title"])["key"], "kindTitle");
  assert.equal(record(settingsPage["hiddenLine"])["key"], "hiddenLine");
  const en = record(
    record(registries.get("chord.translations")?.find((row) => record(row)["locale"] === "en"))[
      "messages"
    ],
  );
  const de = record(
    record(registries.get("chord.translations")?.find((row) => record(row)["locale"] === "de"))[
      "messages"
    ],
  );
  assert.deepEqual(
    Object.keys(de).sort((a, b) => a.localeCompare(b)),
    Object.keys(en).sort((a, b) => a.localeCompare(b)),
  );

  // Evaluate built web facet with settings row stubs and controllable hooks.
  /** @param {string} tag */
  const boxStub =
    (tag) =>
    /** @param {Record<string, unknown>} props */
    (props) =>
      createElement(tag, { className: props["className"], role: props["role"] }, props["children"]);
  /** @type {Record<string, unknown> | undefined} */
  let settingsParts;
  /** @type {{ onIdleChange?: ((next: string) => void) | undefined; onIdleSubmit?: (() => void) | undefined; onPick?: ((mode: string) => void) | undefined }} */
  const capture = {};
  const overriddenStarts = new Map([
    ["th-a", { disabled: ["macuse_act"], idleTimeoutMs: 1000, permissionPrompts: true }],
    ["th-b", { disabled: [], idleTimeoutMs: 9000, permissionPrompts: false }],
  ]);
  let activeMessages = { t: messages.in(undefined), locale: "en" };
  evaluateWebRegistries(evaluateFacet, built, plugin, {
    ...hostPackages,
    "@earendil-works/elanor-react": { Button: boxStub("button"), Stack: boxStub("div") },
    "@earendil-works/pi-roam/v1/web": {
      ...piWeb,
      /** @param {unknown} _self @param {unknown} _kind @param {unknown} parts */
      thingPage: (_self, _kind, parts) => {
        settingsParts = record(parts);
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
      ...settingsRowStubs(createElement, capture),
    },
  });
  assert.ok(settingsParts !== undefined);
  const SettingsComponent = record(settingsParts["settings"])["component"];
  const MakeComponent = record(settingsParts["make"])["component"];
  assert.ok(hostFunction(SettingsComponent) && hostFunction(MakeComponent));
  const noopEdit = { switchTool: async () => [], configure: async () => null };
  /**
   * @param {Record<string, unknown>} data
   * @param {{ thing?: string; readOnly?: boolean; edit?: Record<string, unknown> }} [opts]
   */
  const settingsElement = (data, opts = {}) =>
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: opts.thing ?? "th-1",
      readOnly: opts.readOnly ?? false,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: { data, can: { edit: opts.edit ?? noopEdit } },
    });

  // SSR checks: editable, stop-disabled dependency, read-only, Make, and German localization.
  const editableHtml = String(
    renderToStaticMarkup(
      settingsElement({
        disabled: ["macuse_record_start"],
        idleTimeoutMs: null,
        permissionPrompts: null,
      }),
    ),
  );
  assert.match(editableHtml, /Apple Silicon Mac/u);
  assert.match(
    editableHtml,
    /data-macuse-setting="macuse_list" data-row="switch" data-checked="true"/u,
  );
  assert.match(
    editableHtml,
    /data-macuse-setting="macuse_record_start" data-row="switch" data-checked="false"/u,
  );
  assert.match(editableHtml, /data-macuse-setting="idleTimeoutMs" data-row="input"/u);
  assert.match(
    editableHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="default" data-editable="true" data-options="default:Use Mac default\|on:On\|off:Off"/u,
  );

  const stopDisabledHtml = String(
    renderToStaticMarkup(
      settingsElement(
        { disabled: ["macuse_record_stop"], idleTimeoutMs: null, permissionPrompts: null },
        { thing: "th-2" },
      ),
    ),
  );
  assert.match(
    stopDisabledHtml,
    /data-macuse-setting="macuse_record_start" data-row="switch" data-checked="false" data-disabled="true" data-editable="false"/u,
  );
  assert.match(
    stopDisabledHtml,
    /Turn on Stop workflow recording first so recordings can always be stopped\./u,
  );

  const readOnlyHtml = String(
    renderToStaticMarkup(
      settingsElement(
        { disabled: [], idleTimeoutMs: 0, permissionPrompts: false },
        { readOnly: true },
      ),
    ),
  );
  assert.match(
    readOnlyHtml,
    /data-macuse-setting="idleTimeoutMs" data-row="value" data-value="Off \(no idle disconnect\)"/u,
  );
  assert.match(
    readOnlyHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="off" data-editable="false"/u,
  );

  const makeHtml = String(
    renderToStaticMarkup(
      createElement(MakeComponent, { workspace: "ws-1", blocked: false, onState: () => undefined }),
    ),
  );
  assert.match(makeHtml, /data-macuse-setting="macuse_list" data-row="check" data-checked="true"/u);
  assert.match(
    makeHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="default"/u,
  );

  activeMessages = { t: deMessages, locale: "de" };
  const deSettingsHtml = String(
    renderToStaticMarkup(
      settingsElement(
        { disabled: ["macuse_record_stop"], idleTimeoutMs: null, permissionPrompts: null },
        { thing: "th-de", readOnly: true },
      ),
    ),
  );
  assert.match(deSettingsHtml, /Mac-Steuerung/u);
  assert.match(deSettingsHtml, /data-value="Mac-Standard"/u);
  assert.match(
    deSettingsHtml,
    /Aktiviere zuerst „Ablaufaufzeichnung stoppen“, damit laufende Aufzeichnungen jederzeit beendet werden können\./u,
  );
  activeMessages = { t: messages.in(undefined), locale: "en" };

  // Interactive Happy DOM React 19 checks: MakeForm render stability, override switching, and in-flight draft guard.
  const reactDomClient = await loadModule(req.resolve("react-dom/client"));
  await withHappyDomRoot(
    react,
    reactDomClient,
    async ({ act, useState, container, renderRoot }) => {
      // 1. MakeForm never enters an infinite render loop and surfaces validation alerts.
      let parentRenders = 0;
      /** @type {unknown} */
      let reportedState;
      const Parent = () => {
        parentRenders += 1;
        const statePair = useState(null);
        assert.ok(isUnknownArray(statePair) && hostFunction(statePair[1]));
        reportedState = statePair[0];
        return createElement(MakeComponent, {
          workspace: "ws-1",
          blocked: false,
          onState: statePair[1],
        });
      };
      await renderRoot(createElement(Parent, {}));
      assert.ok(parentRenders <= 4, `MakeForm render count exploded on mount: ${parentRenders}`);
      assert.deepEqual(reportedState, {
        kind: "ready",
        input: { disabled: [], idleTimeoutMs: null, permissionPrompts: null },
      });
      const beforeInvalid = parentRenders;
      await act(async () => {
        capture.onIdleChange?.("not-a-number");
      });
      assert.ok(parentRenders - beforeInvalid <= 4);
      assert.equal(record(reportedState)["kind"], "missing");
      assert.match(container.innerHTML, /role="alert"/u);
      const beforeValid = parentRenders;
      await act(async () => {
        capture.onIdleChange?.("5000");
      });
      assert.ok(parentRenders - beforeValid <= 4);
      assert.deepEqual(reportedState, {
        kind: "ready",
        input: { disabled: [], idleTimeoutMs: 5000, permissionPrompts: null },
      });

      // 2. Switching overrides resets MakeForm state via key={overrides}.
      /** @type {unknown} */
      let makeState;
      const MakeHost = (/** @type {{ overrides: string }} */ props) => {
        const statePair = useState(null);
        assert.ok(isUnknownArray(statePair) && hostFunction(statePair[1]));
        makeState = statePair[0];
        return createElement(MakeComponent, {
          workspace: "ws-1",
          overrides: props.overrides,
          blocked: false,
          onState: statePair[1],
        });
      };
      await renderRoot(createElement(MakeHost, { overrides: "th-a" }));
      assert.deepEqual(makeState, {
        kind: "ready",
        input: { disabled: ["macuse_act"], idleTimeoutMs: 1000, permissionPrompts: true },
      });
      await renderRoot(createElement(MakeHost, { overrides: "th-b" }));
      assert.deepEqual(makeState, {
        kind: "ready",
        input: { disabled: [], idleTimeoutMs: 9000, permissionPrompts: false },
      });

      // 3. Typing committedText back while an idleTimeoutMs save is in flight preserves the draft.
      /** @type {PromiseWithResolvers<void>} */
      const saveGate = Promise.withResolvers();
      /** @type {Array<Record<string, unknown>>} */
      const configured = [];
      const edit = {
        switchTool: async () => [],
        configure: async (/** @type {Record<string, unknown>} */ change) => {
          configured.push(change);
          await saveGate.promise;
          return null;
        },
      };
      await renderRoot(
        settingsElement(
          { disabled: [], idleTimeoutMs: 60_000, permissionPrompts: null },
          { thing: "th-live", edit },
        ),
      );
      await act(async () => {
        capture.onIdleChange?.("90000");
      });
      await act(async () => {
        capture.onIdleSubmit?.();
        capture.onIdleChange?.("60000");
      });
      assert.deepEqual(configured, [{ idleTimeoutMs: 90_000 }]);
      await act(async () => {
        saveGate.resolve();
        await saveGate.promise;
      });
      await renderRoot(
        settingsElement(
          { disabled: [], idleTimeoutMs: 90_000, permissionPrompts: null },
          { thing: "th-live", edit },
        ),
      );
      assert.equal(
        container
          .querySelector('[data-macuse-setting="idleTimeoutMs"]')
          ?.getAttribute("data-value"),
        "60000",
      );
    },
  );
}

for (const { host, modules, skip } of roamMatrixEntries()) {
  nodeTest(
    `Roam ${host}: evaluate built web facet settings page and React 19 interactivity`,
    { skip },
    async () => {
      await withBuiltFacets(modules, ["web"], async ({ root, plugin, facets, evaluateFacet }) => {
        assert.ok(facets.web !== undefined);
        await verifyWebSettings(root, evaluateFacet, facets.web, plugin);
      });
    },
  );
}
