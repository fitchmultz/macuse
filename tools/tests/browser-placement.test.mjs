import assert from "node:assert/strict";
import nodeTest from "node:test";
import { presentationBounds } from "../../lib/browser-placement.mjs";

/** @param {number} x @param {number} y @param {number} width @param {number} height */
const frame = (x, y, width, height) => ({ x, y, width, height });
/** @param {ReturnType<typeof frame>} bounds */
const shown = (bounds) => ({ visibility: "on_screen", isOnScreen: true, frame: bounds });

/** @param {unknown} listed */
function place(listed) {
  return presentationBounds({ call: async () => listed }, new AbortController().signal);
}

nodeTest(
  "placement asks only for desktop geometry without prompting or taking a screenshot",
  async () => {
    const { signal } = new AbortController();
    /** @type {unknown[]} */
    const calls = [];
    const bounds = await presentationBounds(
      {
        async call(method, params, options) {
          calls.push({ method, params, options });
          return {
            displays: [
              {
                visibleFrame: frame(0, 24, 1440, 760),
                frame: frame(0, 0, 1440, 900),
                scaleFactor: 2,
              },
            ],
            windows: [
              shown(frame(0, 0, 959.5, 900)),
              { visibility: "minimized", frame: frame(0, 0, 1440, 900) },
            ],
          };
        },
      },
      signal,
    );
    assert.deepEqual(calls, [
      {
        method: "list",
        params: {
          includeApps: false,
          includeDisplays: true,
          includeWindows: true,
          includeMinimized: false,
          promptAccessibility: false,
        },
        options: { signal },
      },
    ]);
    assert.ok(bounds);
    assert.equal(bounds.left, 960);
    assert.ok(bounds.top >= 24 && bounds.top + bounds.height <= 784);
    assert.equal(bounds.width, 480);
  },
);

nodeTest(
  "a compact, fully visible interior gap beats partial exposure on another display",
  async () => {
    const bounds = await place({
      displays: [
        { visibleFrame: frame(0, 0, 1440, 900) },
        { visibleFrame: frame(-1200, -200, 1200, 900) },
      ],
      windows: [
        shown(frame(0, 550, 1440, 350)),
        shown(frame(-1200, -200, 1200, 120)),
        shown(frame(-1200, 480, 1200, 220)),
        shown(frame(-1200, -200, 300, 900)),
        shown(frame(-500, -200, 500, 900)),
        { visibility: "off_space", frame: frame(-1200, -200, 1200, 900) },
      ],
    });
    assert.deepEqual(bounds, { left: -900, top: -80, width: 400, height: 560 });
  },
);

nodeTest(
  "full-display overlays do not hide space beside normal windows with or without layer data",
  async () => {
    const primary = frame(0, 0, 1440, 900);
    const secondary = frame(-1440, 0, 1440, 900);
    const bounds = await place({
      displays: [{ frame: primary }, { frame: secondary }],
      windows: [
        { ...shown(primary), layer: 25, alpha: 1 },
        { ...shown(secondary), layer: 25, alpha: 1 },
        { ...shown(primary), layer: 0 },
        { ...shown(frame(-1440, 0, 960, 900)), layer: null },
      ],
    });
    assert.equal(bounds?.left, -480);
  },
);

nodeTest(
  "partial exposure counts overlapping windows once and chooses the wider opening",
  async () => {
    const bounds = await place({
      displays: [{ frame: frame(0, 0, 1200, 700) }],
      windows: [shown(frame(300, 0, 640, 700)), shown(frame(300, 0, 300, 700))],
    });
    assert.ok(bounds);
    assert.equal(bounds.left, 0);
    assert.equal(bounds.width, 480);
  },
);

nodeTest(
  "a partially obscured display smaller than both layouts keeps its full bounds",
  async () => {
    const bounds = await place({
      displays: [{ visibleFrame: frame(-360, 24, 360, 500) }],
      windows: [shown(frame(-330, 100, 320, 375))],
    });
    assert.deepEqual(bounds, { left: -360, top: 24, width: 360, height: 500 });
  },
);

nodeTest(
  "unavailable desktop geometry leaves placement to the browser without swallowing cancellation",
  async () => {
    assert.equal(await place({ windows: [] }), undefined);
    assert.equal(
      await place({
        displays: [{ visibleFrame: null }, { frame: frame(0, 0, 0, 700) }],
        windows: [],
      }),
      undefined,
    );
    const controller = new AbortController();
    const unavailable = {
      async call() {
        throw new Error("unavailable");
      },
    };
    assert.equal(await presentationBounds(unavailable, controller.signal), undefined);
    controller.abort();
    await assert.rejects(presentationBounds(unavailable, controller.signal), {
      name: "AbortError",
    });
  },
);

nodeTest("extreme finite coordinates cannot overflow placement bounds to Infinity", async () => {
  assert.equal(
    await place({
      displays: [
        { frame: frame(1e308, 0, 1e308, 900) },
        { frame: frame(Number.MAX_SAFE_INTEGER, 0, 10, 900) },
        { frame: frame(0, -1e308, 900, 1e308) },
        { frame: frame(10, 10, 0.001, 700) },
      ],
      windows: [shown(frame(Number.MAX_SAFE_INTEGER, 0, 10, 900))],
    }),
    undefined,
  );
});
