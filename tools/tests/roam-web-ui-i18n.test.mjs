import assert from "node:assert/strict";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
import { cardDescription, detailOf } from "../../roam/macuse-card-details.ts";
import { cardLabel } from "../../roam/macuse-card-format.ts";
import {
  MACUSE_CONDITION_KEYS,
  MACUSE_DE_CONDITION_KEYS,
  MACUSE_DE_SURFACE_KEYS,
  MACUSE_DE_VERB_KEYS,
  MACUSE_VERB_KEYS,
  messages,
  SURFACE_SCOPES,
} from "../../roam/messages.ts";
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
} from "./roam-web-ui.test-support.mjs";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */

/** @returns {{ enCatalog: Record<string, unknown>; deCatalog: Record<string, unknown> }} */
function loadCatalogs() {
  const enRow = messages.translations.find((row) => row.locale === "en");
  const deRow = messages.translations.find((row) => row.locale === "de");
  assert.ok(enRow !== undefined && deRow !== undefined);
  return { enCatalog: record(enRow.messages), deCatalog: record(deRow.messages) };
}

nodeTest(
  "Roam EN and DE catalogs maintain 1:1 parity, key coverage, and plain-language copy",
  () => {
    const { enCatalog, deCatalog } = loadCatalogs();
    const enKeys = Object.keys(enCatalog).sort((a, b) => a.localeCompare(b));
    const deKeys = Object.keys(deCatalog).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(deKeys, enKeys);

    for (const key of enKeys) {
      assert.equal(typeof deCatalog[key], typeof enCatalog[key], key);
      if (typeof enCatalog[key] === "string") {
        assert.ok(enCatalog[key].trim() !== "", `Empty en.${key}`);
        assert.ok(
          typeof deCatalog[key] === "string" && deCatalog[key].trim() !== "",
          `Empty de.${key}`,
        );
        for (const text of [enCatalog[key], deCatalog[key]]) {
          assert.doesNotMatch(
            text,
            /MACUSE_IDLE_TIMEOUT_MS|MACUSE_NO_PERMISSION_PROMPT|Helper idle timeout|held snapshots|\(env\)/u,
            `Developer jargon leaked in ${key}: ${text}`,
          );
        }
      }
    }

    assert.deepEqual(
      [...MACUSE_DE_VERB_KEYS].sort((a, b) => a.localeCompare(b)),
      [...MACUSE_VERB_KEYS].sort((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(
      [...MACUSE_DE_CONDITION_KEYS].sort((a, b) => a.localeCompare(b)),
      [...MACUSE_CONDITION_KEYS].sort((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(
      [...MACUSE_DE_SURFACE_KEYS].sort((a, b) => a.localeCompare(b)),
      [...SURFACE_SCOPES].sort((a, b) => a.localeCompare(b)),
    );

    const { headline: enHeadline, plainHeadline: enPlain } = enCatalog;
    const { headline: deHeadline, plainHeadline: dePlain, runSummary: deRunSummary } = deCatalog;
    assert.ok(
      hostFunction(enHeadline) &&
        hostFunction(enPlain) &&
        hostFunction(deHeadline) &&
        hostFunction(dePlain) &&
        hostFunction(deRunSummary),
    );
    for (const verb of MACUSE_VERB_KEYS) {
      for (const object of ["", "Save"]) {
        for (const running of [true, false]) {
          const enText = String(enHeadline(object, verb, running, 1));
          const deText = String(deHeadline(object, verb, running, 1));
          assert.ok(enText.trim() !== "" && deText.trim() !== "", verb);
          assert.doesNotMatch(deText, /undefined/u, verb);
        }
        assert.ok(String(dePlain(object, verb, 1)).trim() !== "", verb);
      }
    }

    assert.equal(deRunSummary("macuse_list", 1, "first"), "Mac-Ziele geprüft");
    assert.equal(deRunSummary("macuse_observe", 2, "later"), "Mac 2-mal beobachtet");
    assert.equal(deRunSummary("macuse_wait", 1, "first"), "Auf eine Änderung gewartet");
    assert.equal(deRunSummary("macuse_wait", 2, "later"), "auf eine Änderung 2-mal gewartet");
  },
);

nodeTest("Roam localizes disconnected recordings from structured evidence in EN and DE", () => {
  for (const [host, en, de] of /** @type {const} */ ([
    [undefined, "Recording ended.", "Aufzeichnung beendet."],
    [
      currentHostId,
      "Previous workflow recording ended when the host process restarted or disconnected.",
      "Die vorherige Ablaufaufzeichnung endete durch einen Neustart oder eine unterbrochene Verbindung zum Mac.",
    ],
    [`\x1b[1m${recordingHostId}\x07`, recordingHandoffMessage, germanRecordingHandoffMessage],
  ])) {
    const input = call(
      "macuse_record_status",
      {},
      {
        active: false,
        stopReason: "disconnect",
        hostId: currentHostId,
        ...(host === undefined ? {} : { recordingHostId: host }),
        summary: recordingHandoffMessage,
      },
    );
    const description = cardDescription(input);
    assert.ok(isObject(description));
    assert.equal(messages.render(description), en);
    assert.equal(deMessages.render(description), de);
    assert.equal(detailOf(input).recordingNotice, en);
    assert.equal(detailOf(input, deMessages).recordingNotice, de);
  }
});

nodeTest("Roam localizes structured targets, surfaces, and German grammar in card labels", () => {
  const { enCatalog, deCatalog } = loadCatalogs();
  /** @type {Array<[string, Args, boolean, string | undefined, string, string]>} */
  const labelCases = [
    [
      "macuse_observe",
      { scope: "menubar" },
      false,
      undefined,
      "Observed Menu bar",
      "Menüleiste beobachtet",
    ],
    [
      "macuse_wait",
      { condition: { kind: "ocr_present", text: "Done" } },
      false,
      "Done",
      "Waited for “Done” to appear",
      "Auf das Erscheinen von „Done“ gewartet",
    ],
    [
      "macuse_act",
      { tabId: "tab-1", action: { type: "page_fill", value: "secret" } },
      false,
      undefined,
      "Typed in Browser tab",
      "Text im Browser-Tab eingegeben",
    ],
    // Literal app-supplied control name "Browser-Tab" stays distinct from structured browserTab target.
    [
      "macuse_act",
      { action: { type: "page_fill", target: { name: "Browser-Tab" }, value: "secret" } },
      false,
      "Browser-Tab",
      "Typed in Browser-Tab",
      "Text in Browser-Tab eingegeben",
    ],
    [
      "macuse_act",
      { windowId: 7, action: { type: "paste" } },
      true,
      undefined,
      "Pasting in Window 7",
      "Text wird in das Fenster 7 eingefügt",
    ],
    [
      "macuse_act",
      { windowId: 7, action: { type: "action", name: "AXIncrement" } },
      false,
      undefined,
      "Performed AXIncrement on Window 7",
      "AXIncrement im Fenster 7 ausgeführt",
    ],
    [
      "macuse_act",
      { tabId: "tab-1", action: { type: "action", name: "AXPress" } },
      false,
      undefined,
      "Performed AXPress on Browser tab",
      "AXPress im Browser-Tab ausgeführt",
    ],
    [
      "macuse_act",
      { action: { type: "action", name: "AXIncrement", ref: { text: "Stepper" } } },
      false,
      undefined,
      "Performed AXIncrement on Stepper",
      "AXIncrement auf Stepper ausgeführt",
    ],
    [
      "macuse_act",
      { scope: "menubar", action: { type: "paste" } },
      false,
      undefined,
      "Pasted in Menu bar",
      "Text in der Menüleiste eingefügt",
    ],
    [
      "macuse_act",
      { scope: "dock", action: { type: "action", name: "AXPress" } },
      false,
      undefined,
      "Performed AXPress on Dock",
      "AXPress im Dock ausgeführt",
    ],
    [
      "macuse_act",
      { scope: "clipboard", action: { type: "action", name: "AXPress" } },
      false,
      undefined,
      "Performed AXPress on Clipboard",
      "AXPress in der Zwischenablage ausgeführt",
    ],
    [
      "macuse_act",
      { action: { type: "hover", ref: { text: "Save" } } },
      true,
      "Save",
      "Hovering over Save",
      "Mauszeiger wird über Save bewegt",
    ],
    [
      "macuse_act",
      { action: { type: "hover" } },
      true,
      undefined,
      "Hovering over a control",
      "Mauszeiger wird über Steuerelement bewegt",
    ],
  ];
  for (const [tool, args, running, expectedObject, expectedEn, expectedDe] of labelCases) {
    const label = cardLabel(call(tool, args), running);
    assert.equal(label.object, expectedObject, expectedEn);
    assert.equal(renderMessageWithCatalog(enCatalog, label.verb), expectedEn);
    assert.equal(renderMessageWithCatalog(deCatalog, label.verb), expectedDe);
  }

  // Plural vs singular German surface nouns use werden / wird while running.
  for (const [scope, expectedDe] of /** @type {const} */ ([
    ["extras", "Menüleistenobjekte werden beobachtet"],
    ["menus", "Menüs werden beobachtet"],
    ["notifications", "Mitteilungen werden beobachtet"],
    ["menubar", "Menüleiste wird beobachtet"],
    ["dock", "Dock wird beobachtet"],
    ["clipboard", "Zwischenablage wird beobachtet"],
  ])) {
    const runningLabel = cardLabel(call("macuse_observe", { scope }), true);
    assert.equal(renderMessageWithCatalog(deCatalog, runningLabel.verb), expectedDe, scope);
  }
});

nodeTest(
  "Roam emits translatable MessageData descriptions for combined and running contexts",
  () => {
    const { enCatalog, deCatalog } = loadCatalogs();
    const recordingWithCounts = call(
      "macuse_record_status",
      {},
      { active: true, windows: [{}], stepCount: 0 },
    );
    const recordingDesc = cardDescription(recordingWithCounts);
    assert.ok(isObject(recordingDesc));
    assert.equal(messages.render(recordingDesc), "Recording · 1 window · 0 steps");
    assert.equal(deMessages.render(recordingDesc), "Aufzeichnung läuft · 1 Fenster · 0 Schritte");
    assert.equal(
      detailOf(recordingWithCounts, deMessages).facts,
      "Aufzeichnung läuft · 1 Fenster · 0 Schritte",
    );

    const truncatedPartial = {
      ...call(
        "macuse_act",
        {},
        {
          completedCount: 1,
          totalCount: 3,
          observationSkipped: "window_closed",
          savedImage: { path: "/tmp/a.png", width: 800, height: 600, mimeType: "image/png" },
        },
      ),
      args: { kind: /** @type {const} */ ("cut"), text: '{"actions":[' },
    };
    /** @type {Array<[import("@earendil-works/pi-roam/v1/web/transcript").ItemCall, string, string]>} */
    const descriptionCases = [
      [
        truncatedPartial,
        "1 of 3 completed · Window closed · Action details truncated · 800 × 600 · PNG",
        "1 von 3 abgeschlossen · Fenster geschlossen · Aktionsdetails gekürzt · 800 × 600 · PNG",
      ],
      [
        call(
          "macuse_observe",
          { displayId: 2 },
          {
            elements: [{}, {}],
            savedImage: { path: "/tmp/d.png", width: 1200, height: 800, mimeType: "image/png" },
          },
        ),
        "Display 2 · 2 elements · 1200 × 800 · PNG",
        "Bildschirm 2 · 2 Elemente · 1200 × 800 · PNG",
      ],
      [
        call(
          "macuse_list",
          { app: "Brave" },
          {
            apps: [{}],
            windows: [{}, {}],
            observationSkipped: "window_closed",
            savedImage: { path: "/tmp/l.png", width: 640, height: 480, mimeType: "image/png" },
          },
        ),
        "Brave · 1 app · 2 windows · Window closed · 640 × 480 · PNG",
        "Brave · 1 App · 2 Fenster · Fenster geschlossen · 640 × 480 · PNG",
      ],
      .../** @type {const} */ ([
        [{ pid: 42 }, "PID 42 · Apps, windows", "PID 42 · Apps, Fenster"],
        [{ windowId: 5 }, "Window 5 · Apps, windows", "Fenster 5 · Apps, Fenster"],
        [{ displayId: 2 }, "Display 2 · Apps, windows", "Bildschirm 2 · Apps, Fenster"],
        [{ scope: "menubar" }, "Menu bar · Apps, windows", "Menüleiste · Apps, Fenster"],
        [{ tabId: "tab-1" }, "Browser tab · Apps, windows", "Browser-Tab · Apps, Fenster"],
      ]).map(
        ([args, enExpected, deExpected]) =>
          /** @type {[import("@earendil-works/pi-roam/v1/web/transcript").ItemCall, string, string]} */ ([
            { ...call("macuse_list", args), status: "running" },
            enExpected,
            deExpected,
          ]),
      ),
    ];
    for (const [input, enExpected, deExpected] of descriptionCases) {
      const desc = cardDescription(input);
      assert.ok(isObject(desc), enExpected);
      assert.equal(renderMessageWithCatalog(enCatalog, desc), enExpected);
      assert.equal(renderMessageWithCatalog(deCatalog, desc), deExpected);
    }
  },
);
