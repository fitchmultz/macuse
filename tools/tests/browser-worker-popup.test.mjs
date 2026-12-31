import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createEvent } from "./browser-worker.test-support.mjs";

nodeTest(
  "popup handles connection status and failed or out-of-order storage and tab requests",
  async (t) => {
    const onMessage = createEvent();
    const onDisconnect = createEvent();
    /** @type {((tabs: unknown[]) => void)[]} */
    const queryResolvers = [];
    const makeEl = () => ({
      textContent: "",
      hidden: false,
      checked: true,
      disabled: true,
      classList: {
        /** @param {string} name @param {boolean} on */
        toggle(name, on) {
          if (on) {
            this._set.add(name);
          } else {
            this._set.delete(name);
          }
        },
        /** @type {Set<string>} */
        _set: new Set(),
      },
      addEventListener: () => undefined,
    });
    class FakeInput extends Object {}
    class FakeButton extends Object {}
    class FakeHTMLElement extends Object {}
    const toggle = Object.assign(new FakeInput(), makeEl(), {
      /** @type {(() => void) | undefined} */
      onChange: undefined,
      addEventListener(/** @type {string} */ name, /** @type {() => void} */ handler) {
        if (name === "change") {
          this.onChange = handler;
        }
      },
    });
    const retry = Object.assign(new FakeButton(), makeEl(), {
      hidden: true,
      disabled: false,
      /** @type {(() => void) | undefined} */
      onClick: undefined,
      addEventListener(/** @type {string} */ name, /** @type {() => void} */ handler) {
        if (name === "click") {
          this.onClick = handler;
        }
      },
    });
    const sharing = makeEl();
    const connection = makeEl();
    const setup = Object.assign(new FakeHTMLElement(), makeEl());
    const tabs = makeEl();
    /** @type {Map<string, unknown>} */
    const elements = new Map([
      ["#enabled", toggle],
      ["#retry", retry],
      ["#sharing", sharing],
      ["#connection", connection],
      ["#setup", setup],
      ["#tabs", tabs],
    ]);
    let storageReads = 0;
    let resolveStorage = false;
    const onCreated = createEvent();
    const onReplaced = createEvent();
    const onChanged = createEvent();
    const setEnabled = t.mock.fn(async (/** @type {{enabled: boolean}} */ _stored) => {});
    const query = t.mock.fn(
      () =>
        new Promise((resolve) => {
          queryResolvers.push(resolve);
        }),
    );
    Object.defineProperty(globalThis, "HTMLInputElement", { configurable: true, value: FakeInput });
    Object.defineProperty(globalThis, "HTMLButtonElement", {
      configurable: true,
      value: FakeButton,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: FakeHTMLElement,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { querySelector: (/** @type {string} */ sel) => elements.get(sel) ?? null },
    });
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime: { connect: () => ({ onMessage, onDisconnect }) },
        storage: {
          local: {
            get: () => {
              storageReads += 1;
              if (storageReads === 1) {
                throw new Error("Extension context invalidated");
              }
              if (!resolveStorage) {
                return Promise.reject(new Error("storage unavailable"));
              }
              return Promise.resolve({ enabled: false });
            },
            set: setEnabled,
            onChanged,
          },
        },
        tabs: {
          query,
          onCreated,
          onRemoved: createEvent(),
          onReplaced,
          onUpdated: createEvent(),
        },
      },
    });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
      Reflect.deleteProperty(globalThis, "document");
      Reflect.deleteProperty(globalThis, "HTMLInputElement");
      Reflect.deleteProperty(globalThis, "HTMLButtonElement");
      Reflect.deleteProperty(globalThis, "HTMLElement");
    });
    await import("../../browser/popup.js");
    await nextTurn();
    assert.equal(connection.textContent, "Connecting…");
    assert.equal(setup.hidden, true);
    assert.equal(storageReads, 1);
    assert.equal(sharing.textContent, "Sharing status unavailable");
    assert.equal(toggle.disabled, true);
    assert.equal(retry.hidden, true);
    await t.waitFor(() => {
      assert.equal(storageReads, 2);
      assert.equal(retry.hidden, false);
    });
    assert.equal(retry.disabled, false);
    assert.equal(toggle.disabled, true);
    resolveStorage = true;
    retry.onClick?.();
    await t.waitFor(() => {
      assert.equal(storageReads, 3);
      assert.equal(toggle.disabled, false);
    });
    assert.equal(toggle.checked, false);
    assert.equal(sharing.textContent, "Sharing paused");
    assert.equal(retry.hidden, true);
    onMessage.fire({ status: "connecting" });
    assert.equal(connection.textContent, "Connecting…");
    assert.equal(setup.hidden, true);
    onMessage.fire({ status: "connected" });
    assert.equal(connection.textContent, "Connected");
    assert.equal(setup.hidden, true);
    onMessage.fire({ status: "unavailable" });
    assert.equal(connection.textContent, "Not connected");
    assert.equal(setup.hidden, false);
    onMessage.fire({ status: "connected" });
    onDisconnect.fire();
    assert.equal(connection.textContent, "Not connected");
    assert.equal(setup.hidden, false);

    onCreated.fire();
    assert.equal(queryResolvers.length, 2);
    queryResolvers[1]?.([{}, {}, {}]);
    await nextTurn();
    assert.equal(tabs.textContent, "3 open web tabs");
    queryResolvers[0]?.([{}]);
    await nextTurn();
    assert.equal(tabs.textContent, "3 open web tabs");

    query.mock.mockImplementationOnce(() => {
      throw new Error("Extension context invalidated");
    });
    onCreated.fire();
    await nextTurn();
    assert.equal(tabs.textContent, "Tab count unavailable");

    onReplaced.fire(12, 10);
    assert.equal(queryResolvers.length, 3);
    queryResolvers[2]?.([{}]);
    await nextTurn();
    assert.equal(tabs.textContent, "1 open web tab");

    assert.ok(toggle.onChange);
    toggle.checked = true;
    toggle.onChange();
    assert.equal(toggle.disabled, true);
    await nextTurn();
    assert.deepEqual(setEnabled.mock.calls.at(-1)?.arguments, [{ enabled: true }]);
    assert.equal(toggle.disabled, false);
    assert.equal(sharing.textContent, "Sharing allowed");

    onChanged.fire({ enabled: { newValue: true } });
    setEnabled.mock.mockImplementationOnce(() => {
      throw new Error("Extension context invalidated");
    });
    toggle.checked = false;
    toggle.onChange();
    await nextTurn();
    assert.equal(toggle.checked, true);
    assert.equal(toggle.disabled, false);
    assert.equal(sharing.textContent, "Couldn’t save change");

    for (const succeed of [false, true]) {
      onChanged.fire({ enabled: { newValue: true } });
      const write = Promise.withResolvers();
      setEnabled.mock.mockImplementationOnce(() => write.promise);
      toggle.checked = false;
      toggle.onChange();
      onChanged.fire({ enabled: { newValue: true } });
      if (succeed) {
        write.resolve(undefined);
      } else {
        write.reject(new Error("Write failed"));
      }
      await nextTurn();
      assert.equal(toggle.checked, true);
      assert.equal(toggle.disabled, false);
      assert.equal(sharing.textContent, "Sharing allowed");
    }
  },
);
