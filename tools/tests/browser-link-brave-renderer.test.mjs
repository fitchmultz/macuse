import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { sendBrowserStep } from "../../lib/browser-link.mjs";
import { isObject } from "../../lib/guards.mjs";
import { fixture, frame, tab } from "./browser-link.test-support.mjs";

nodeTest(
  "only failed navigations on the linked Brave with a missing renderer get restart guidance",
  { skip: process.platform !== "darwin", timeout: 60_000 },
  async (t) => {
    const { launch, home } = await fixture(t);
    /** @param {string} suffix */
    const profile = async (suffix) => {
      const contents = join(home, `${suffix}.app/Contents`);
      const name = `Brave Browser Helper (${suffix})`;
      const renderer = join(
        contents,
        "Frameworks/Brave Browser Framework.framework/Versions/159.1.101.66/Helpers",
        `${name}.app/Contents/MacOS/${name}`,
      );
      await mkdir(dirname(renderer), { recursive: true });
      await writeFile(renderer, "", { mode: 0o755 });
      const link = await launch({
        paths: { browser: join(contents, "MacOS/Brave Browser"), renderer },
      });
      return { ...link, renderer };
    };
    const brave = await profile("Aperitif Renderer");
    const other = await profile("Renderer");
    const failure = {
      tabId: tab.tabId,
      dispatched: true,
      browserTabChanged: false,
      browserFocusChanged: true,
      error: { code: "unknown_outcome", message: "Navigation timed out." },
    };
    /** @param {typeof brave} link @param {string} type @param {Record<string,unknown>} reply */
    const send = async ({ child, browserId, next }, type, reply) => {
      const result = sendBrowserStep(
        { browserId, tabId: type === "page_open" ? undefined : tab.tabId },
        { type },
        t.signal,
      );
      child.stdin.write(frame({ id: (await next())["id"], ...reply }));
      return await result;
    };
    // Removing brave's renderer must not leak guidance onto other (whose renderer still exists),
    // nor onto successful navigations or non-navigation actions on brave.
    await rm(brave.renderer);
    assert.deepEqual(await send(other, "page_open", failure), {
      ...failure,
      browserId: other.browserId,
    });
    const success = { tabId: tab.tabId, dispatched: true, verified: true };
    assert.deepEqual(await send(brave, "page_open", success), {
      ...success,
      browserId: brave.browserId,
    });
    const read = { tabId: tab.tabId, text: "Already loaded" };
    assert.deepEqual(await send(brave, "page_read", read), { ...read, browserId: brave.browserId });
    await rm(other.renderer);
    for (const [type, link] of /** @type {const} */ ([
      ["page_open", brave],
      ["page_navigate", other],
    ])) {
      const result = await send(link, type, failure);
      assert.ok(isObject(result["error"]) && typeof result["error"]["message"] === "string");
      assert.match(
        result["error"]["message"],
        /Brave.*renderer helper.*missing.*fully quit and reopen Brave.*list tabs.*inspect/iu,
      );
      assert.ok(!result["error"]["message"].includes(home));
      assert.deepEqual(result, {
        ...failure,
        error: { ...failure.error, message: result["error"]["message"] },
        browserId: link.browserId,
      });
    }
  },
);
