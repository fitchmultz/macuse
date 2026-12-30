import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { hostFunction, record } from "./roam-web-ui.test-support.mjs";

/**
 * @param {unknown} SettingsComponent
 * @param {unknown} MakeComponent
 * @param {(type: unknown, props: Record<string, unknown>, ...children: unknown[]) => unknown} createElement
 * @param {(element: unknown) => string} renderToStaticMarkup
 */
export function verifySettingsPageRendering(
  SettingsComponent,
  MakeComponent,
  createElement,
  renderToStaticMarkup,
) {
  assert.ok(hostFunction(SettingsComponent) && hostFunction(MakeComponent));
  const editableSettingsHtml = renderToStaticMarkup(
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: "th-1",
      readOnly: false,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: {
        data: { disabled: ["macuse_record_start"], idleTimeoutMs: null, permissionPrompts: null },
        can: {
          edit: {
            switchTool: async () => [],
            configure: async () => null,
          },
        },
      },
    }),
  );
  assert.match(
    editableSettingsHtml,
    /Macuse tools are available only when the session runs on an Apple Silicon Mac\. Settings in a closer workspace take precedence\./u,
  );
  assert.match(editableSettingsHtml, /Mac control/u);
  assert.match(editableSettingsHtml, /Workflow recording/u);
  assert.match(editableSettingsHtml, /Connection &amp; permissions/u);
  assert.match(
    editableSettingsHtml,
    /data-macuse-setting="macuse_list" data-row="switch" data-checked="true"/u,
  );
  assert.match(
    editableSettingsHtml,
    /data-macuse-setting="macuse_record_start" data-row="switch" data-checked="false"/u,
  );
  assert.match(editableSettingsHtml, /data-macuse-setting="idleTimeoutMs" data-row="input"/u);
  assert.match(
    editableSettingsHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="default" data-editable="true" data-options="default:Use Mac default\|on:On\|off:Off"/u,
  );

  // Disabling macuse_record_stop disables macuse_record_start in the UI with a clear explanation.
  const stopDisabledHtml = renderToStaticMarkup(
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: "th-2",
      readOnly: false,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: {
        data: { disabled: ["macuse_record_stop"], idleTimeoutMs: null, permissionPrompts: null },
        can: { edit: { switchTool: async () => [], configure: async () => null } },
      },
    }),
  );
  assert.match(
    stopDisabledHtml,
    /data-macuse-setting="macuse_record_start" data-row="switch" data-checked="false" data-disabled="true" data-editable="false"/u,
  );
  assert.match(
    stopDisabledHtml,
    /Turn on Stop workflow recording first so recordings can always be stopped\./u,
  );

  const readOnlySettingsHtml = renderToStaticMarkup(
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: "th-1",
      readOnly: true,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: {
        data: { disabled: [], idleTimeoutMs: 0, permissionPrompts: false },
        can: { edit: { switchTool: async () => [], configure: async () => null } },
      },
    }),
  );
  assert.match(
    readOnlySettingsHtml,
    /data-macuse-setting="idleTimeoutMs" data-row="value" data-value="Off \(no idle disconnect\)"/u,
  );
  assert.match(
    readOnlySettingsHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="off" data-editable="false"/u,
  );

  const makeHtml = renderToStaticMarkup(
    createElement(MakeComponent, {
      workspace: "ws-1",
      blocked: false,
      onState: () => undefined,
    }),
  );
  assert.match(makeHtml, /data-macuse-setting="macuse_list" data-row="check" data-checked="true"/u);
  assert.match(
    makeHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="default"/u,
  );
}

/** @param {unknown} value */
export function textProp(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/**
 * @param {(type: unknown, props: Record<string, unknown>, ...children: unknown[]) => unknown} createElement
 * @param {{
 *   onIdleChange?: ((next: string) => void) | undefined;
 *   onIdleSubmit?: (() => void) | undefined;
 *   onPick?: ((mode: string) => void) | undefined;
 * }} [capture]
 */
export function settingsRowStubs(createElement, capture) {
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
        if (capture !== undefined) {
          if (hostFunction(props["onChange"])) {
            capture.onIdleChange = props["onChange"];
          }
          capture.onIdleSubmit = hostFunction(props["onSubmit"]) ? props["onSubmit"] : undefined;
        }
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
        if (capture !== undefined) {
          capture.onPick = hostFunction(props["onPick"]) ? props["onPick"] : undefined;
        }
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
 * Mount MacuseSettingsMake with a real React 19 client root, real useMakeState, and parent useState
 * onState to prove MakeForm never enters an infinite render loop across mount or draft updates.
 * @param {Record<string, unknown>} react
 * @param {Record<string, unknown>} reactDomClient
 * @param {unknown} MakeComponent
 * @param {{ onIdleChange?: ((next: string) => void) | undefined }} capture
 */
export async function verifyMakeFormStability(react, reactDomClient, MakeComponent, capture) {
  const { act, createElement, useState } = react;
  const { createRoot } = reactDomClient;
  assert.ok(
    hostFunction(act) &&
      hostFunction(createElement) &&
      hostFunction(useState) &&
      hostFunction(createRoot) &&
      hostFunction(MakeComponent),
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

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.append(container);
  const root = record(createRoot(container));
  const { render, unmount } = root;
  assert.ok(hostFunction(render) && hostFunction(unmount));
  try {
    await act(async () => {
      render.call(root, createElement(Parent, {}));
    });
    assert.ok(parentRenders <= 4, `MakeForm render count exploded on mount: ${parentRenders}`);
    assert.deepEqual(reportedState, {
      kind: "ready",
      input: { disabled: [], idleTimeoutMs: null, permissionPrompts: null },
    });
    assert.ok(typeof capture.onIdleChange === "function");

    const beforeInvalid = parentRenders;
    await act(async () => {
      capture.onIdleChange?.("not-a-number");
    });
    assert.ok(parentRenders - beforeInvalid <= 4);
    assert.equal(record(reportedState)["kind"], "missing");
    // Z11-19: IdleTimeoutRow renders validation error via RowError.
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
 * Exercise Happy DOM interactive behaviors for Z11-13 (override switching) and Z11-14 (same-tick draft guard).
 * @param {Record<string, unknown>} react
 * @param {Record<string, unknown>} reactDomClient
 * @param {unknown} SettingsComponent
 * @param {unknown} MakeComponent
 * @param {{
 *   onIdleChange?: ((next: string) => void) | undefined;
 *   onIdleSubmit?: (() => void) | undefined;
 * }} capture
 */
export async function verifySettingsInteractiveFixes(
  react,
  reactDomClient,
  SettingsComponent,
  MakeComponent,
  capture,
) {
  const { act, createElement, useState } = react;
  const { createRoot } = reactDomClient;
  assert.ok(
    hostFunction(act) &&
      hostFunction(createElement) &&
      hostFunction(useState) &&
      hostFunction(createRoot) &&
      hostFunction(SettingsComponent) &&
      hostFunction(MakeComponent),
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
    // Z11-13: Switching overrides resets useOverriddenStart and MakeForm state via key={overrides}.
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
    await act(async () => {
      render.call(root, createElement(MakeHost, { overrides: "th-a" }));
    });
    assert.deepEqual(makeState, {
      kind: "ready",
      input: { disabled: ["macuse_act"], idleTimeoutMs: 1000, permissionPrompts: true },
    });
    await act(async () => {
      render.call(root, createElement(MakeHost, { overrides: "th-b" }));
    });
    assert.deepEqual(makeState, {
      kind: "ready",
      input: { disabled: [], idleTimeoutMs: 9000, permissionPrompts: false },
    });

    // Z11-14: Typing committedText back while an idleTimeoutMs save is in flight (before pending flips) preserves the draft.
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
    const renderLive = (/** @type {number | null} */ idleTimeoutMs) =>
      createElement(SettingsComponent, {
        workspace: "ws-1",
        thing: "th-live",
        readOnly: false,
        kept: null,
        route: { value: undefined, set: () => undefined },
        held: {
          data: { disabled: [], idleTimeoutMs, permissionPrompts: null },
          can: { edit },
        },
      });
    await act(async () => {
      render.call(root, renderLive(60_000));
    });
    await act(async () => {
      capture.onIdleChange?.("90000");
    });
    await act(async () => {
      // Submit and type the prior committed value back in the same tick while pending is still false.
      capture.onIdleSubmit?.();
      capture.onIdleChange?.("60000");
    });
    assert.deepEqual(configured, [{ idleTimeoutMs: 90_000 }]);
    await act(async () => {
      saveGate.resolve();
      await saveGate.promise;
    });
    await act(async () => {
      render.call(root, renderLive(90_000));
    });
    const idleInput = container.querySelector('[data-macuse-setting="idleTimeoutMs"]');
    assert.equal(idleInput?.getAttribute("data-value"), "60000");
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

/** @param {Map<string, unknown[]>} registries */
export function verifySettingsRegistration(registries) {
  const pages = registries.get("pi.things.pages")?.map(record);
  assert.equal(pages?.length, 1);
  const settingsPage = record(pages[0]);
  assert.equal(settingsPage["kind"], "fitchmultz.macuse.settings");
  assert.equal(settingsPage["configuration"], true);
  assert.deepEqual(settingsPage["views"], []);
  assert.ok(hostFunction(settingsPage["settings"]));
  assert.ok(hostFunction(settingsPage["make"]));
  assert.equal(record(settingsPage["title"])["key"], "kindTitle");
  assert.equal(record(settingsPage["hiddenLine"])["key"], "hiddenLine");

  const english = record(
    registries.get("chord.translations")?.find((row) => record(row)["locale"] === "en"),
  );
  const german = record(
    registries.get("chord.translations")?.find((row) => record(row)["locale"] === "de"),
  );
  const en = record(english["messages"]);
  const de = record(german["messages"]);
  assert.deepEqual(
    Object.keys(de).sort((a, b) => a.localeCompare(b)),
    Object.keys(en).sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(en["kindTitle"], "Macuse");
  assert.equal(de["kindTitle"], "Macuse");
  assert.equal(en["permissionPromptsDefault"], "Use Mac default");
  assert.equal(de["permissionPromptsDefault"], "Standard des Macs");
  return { en, de };
}
