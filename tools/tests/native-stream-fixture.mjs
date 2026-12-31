import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { connectDaemon as connectSocket, daemonSocketPath } from "../../lib/helper-bundle.mjs";
import { registerHooks } from "node:module";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { isObject } from "../../lib/guards.mjs";

// Pi reloads can give each NativeClient a distinct module URL. Intercept the
// helper import itself so all generations use the same in-memory transport.
export const mockHelperBundle = () =>
  registerHooks({
    resolve(specifier, context, next) {
      return specifier === "./helper-bundle.mjs" &&
        context.parentURL !== undefined &&
        new URL(context.parentURL).pathname.endsWith("/native-client.mjs")
        ? { url: import.meta.url, shortCircuit: true }
        : next(specifier, context);
    },
  });

export const screenshotData =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/R1sAAAAASUVORK5CYII=";

/** @param {string} method @param {unknown} params */
function resultFor(method, params) {
  if (method === "ping") {
    return { pid: 123 };
  }
  if (method === "reset_snapshots") {
    return { cleared: 1 };
  }
  if (method === "observe" && isObject(params) && params["screenshot"] === true) {
    return {
      snapshotId: "fixture-snapshot",
      screenshot: { base64: screenshotData, mimeType: "image/png", width: 1, height: 1 },
    };
  }
  if (method === "record_status" && sessions.recordStatusReply !== undefined) {
    return sessions.recordStatusReply();
  }
  return params;
}

/** @type {{ opened: number, closed: number, bundleGate?: Promise<void>, promptOnFirstUse?: boolean, helloPid?: number, recordedPid?: number, recordStatusReply?: () => Record<string, unknown> }} */
export const sessions = { opened: 0, closed: 0 };
/** @type {Map<string, Promise<void>>} */
export const gates = new Map();
/** @type {string[]} */
export const methods = [];
export function resetFixture() {
  sessions.opened = 0;
  sessions.closed = 0;
  delete sessions.bundleGate;
  delete sessions.promptOnFirstUse;
  delete sessions.helloPid;
  delete sessions.recordedPid;
  delete sessions.recordStatusReply;
  gates.clear();
  methods.length = 0;
}
export { daemonSocketPath };

const fixtureBundle = async () => {
  await sessions.bundleGate;
  return {
    appPath: "/fixture.app",
    bundleId: "fixture",
    signingMode: /** @type {const} */ ("configured"),
    buildTag: "fixture",
  };
};
/** @param {string} _appPath @param {{promptOnFirstUse: boolean}} options  */
export async function fixtureLaunch(_appPath, options) {
  const input = new PassThrough(),
    output = new PassThrough();
  const requests = createInterface({ input: output });
  sessions.opened++;
  sessions.promptOnFirstUse = options.promptOnFirstUse;
  if (sessions.helloPid !== undefined) {
    input.write(
      JSON.stringify({ hello: true, pid: sessions.helloPid, buildTag: "fixture" }) + "\n",
    );
  }
  requests.on("line", (line) => {
    const req = /** @type {unknown} */ (JSON.parse(line));
    if (!isObject(req)) {
      throw new Error("Expected a request");
    }
    if (typeof req["cancel"] === "string") {
      methods.push("cancel");
      return;
    }
    if (typeof req["method"] !== "string") {
      throw new Error("Expected a method");
    }
    methods.push(req["method"]);
    if (req["method"] === "act") {
      return;
    }
    if (req["method"] === "record_stop") {
      input.end();
      return;
    }
    /** @type {Record<string, unknown>} */
    let reply;
    if (req["method"] === "refuse") {
      reply = {
        id: req["id"],
        ok: false,
        error: {
          code: "stale_snapshot",
          message: "Expired",
          details: { snapshotId: "expired" },
        },
      };
    } else if (
      req["method"] === "frame_error" ||
      (isObject(req["params"]) && req["params"]["frameError"] === true)
    ) {
      reply = {
        id: "",
        ok: false,
        error: {
          code: "invalid_argument",
          message: "RPC frame exceeds maximum size of 536870912 bytes.",
        },
      };
    } else {
      reply = { id: req["id"], ok: true, result: resultFor(req["method"], req["params"]) };
    }
    const frame = JSON.stringify(reply);
    const write = () => {
      if (!input.writableEnded) {
        input.write(frame.slice(0, 5));
        input.write(frame.slice(5) + "\n");
      }
    };
    const gate = gates.get(req["method"]);
    if (gate === undefined) {
      write();
    } else {
      void gate.then(write, () => input.end());
    }
  });
  const close = async () => {
    requests.close();
    input.end();
    output.end();
    sessions.closed++;
  };
  return {
    input,
    output,
    transport: /** @type {const} */ ("stdio"),
    setPid(/** @type {number} */ pid) {
      sessions.recordedPid = pid;
    },
    setReferenced() {
      /* PassThrough has no process handle. */
    },
    [Symbol.asyncDispose]: close,
    close,
  };
}

export const controls = {
  /** @type {typeof import("../../lib/helper-bundle.mjs").ensureHelperBundle} */
  bundle: fixtureBundle,
  /** @type {typeof import("../../lib/helper-bundle.mjs").launchHelperSession} */
  launch: (appPath, options) =>
    fixtureLaunch(appPath, { promptOnFirstUse: options?.promptOnFirstUse ?? false }),
  /** @type {typeof connectSocket} */
  connect: async () => undefined,
  /** @type {typeof import("../../lib/helper-bundle.mjs").terminateHelperPid} */
  terminate: async (/** @type {number | undefined} */ pid) => {
    methods.push(`terminate:${String(pid)}`);
  },
};
/** @type {typeof controls.bundle} */
export const ensureHelperBundle = (signal) => controls.bundle(signal);
/** @type {typeof controls.launch} */
export const launchHelperSession = (appPath, options) => controls.launch(appPath, options);
/** @type {typeof controls.connect} */
export const connectDaemon = (path, signal) => controls.connect(path, signal);
/** @type {typeof controls.terminate} */
export const terminateHelperPid = (pid, signal) => controls.terminate(pid, signal);

/** @param {import("node:test").TestContext} t */
export async function nativeFixture(t) {
  // NativeClient and MacuseSession's lazy import share only this test's fixture.
  const query = `?case=${randomUUID()}`;
  const fixtureURL = new URL(query, import.meta.url).href;
  const nativeURL = new URL(`../../lib/native-client.mjs${query}`, import.meta.url).href;
  const sessionURL = new URL(`../../lib/macuse-session.mjs${query}`, import.meta.url).href;
  const pagesURL = new URL(`../../lib/browser-pages.mjs${query}`, import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === nativeURL && specifier === "./helper-bundle.mjs") {
        return { url: fixtureURL, shortCircuit: true };
      }
      if (
        (context.parentURL === sessionURL || context.parentURL === pagesURL) &&
        specifier === "./native-client.mjs"
      ) {
        return { url: nativeURL, shortCircuit: true };
      }
      if (context.parentURL === sessionURL && specifier === "./browser-pages.mjs") {
        return { url: pagesURL, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  /** @returns {Promise<typeof import("./native-stream-fixture.mjs")>} */
  const loadFixture = () => import(fixtureURL);
  /** @returns {Promise<typeof import("../../lib/native-client.mjs")>} */
  const loadNative = () => import(nativeURL);
  /** @returns {Promise<typeof import("../../lib/macuse-session.mjs")>} */
  const loadSession = () => import(sessionURL);
  return { ...(await loadFixture()), ...(await loadNative()), loadSession };
}

/** @param {import("node:test").TestContext} t @param {Map<string, Promise<void>>} barriers @param {string} method */
export function hold(t, barriers, method) {
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  barriers.set(method, gate.promise);
  t.after(() => {
    barriers.delete(method);
    gate.resolve();
  });
  return gate.resolve;
}
/** @param {import("node:test").TestContext} t @param {{ensureHelperBundle: typeof ensureHelperBundle, controls: typeof controls, methods: string[]}} f @param {(socket:import("node:net").Socket) => void} [handle] */
export async function listeningDaemon(t, f, handle) {
  const dir = await mkdtempDisposable(join(tmpdir(), "mu-rpc-"));
  const bundle = { ...(await f.ensureHelperBundle()), appPath: join(dir.path, "MacuseHelper.app") };
  f.controls.bundle = async () => bundle;
  f.controls.connect = connectSocket;
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.write(JSON.stringify({ hello: true, pid: 4242, buildTag: bundle.buildTag }) + "\n");
    if (handle !== undefined) {
      handle(socket);
      return;
    }
    createInterface({ input: socket }).on("line", (line) => {
      const request = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(request) && typeof request["method"] === "string");
      f.methods.push(request["method"]);
      socket.write(
        JSON.stringify({ id: request["id"], ok: true, result: request["params"] }) + "\n",
      );
    });
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
    await dir.remove();
  });
  const path = daemonSocketPath(bundle.appPath);
  assert.ok(path !== undefined);
  server.listen(path);
  await once(server, "listening");
}

/** @param {string} appPath */
export async function openDaemon(appPath) {
  const path = daemonSocketPath(appPath);
  assert.ok(path !== undefined);
  const socket = await connectSocket(path, new AbortController().signal);
  assert.ok(socket);
  return socket;
}

/** @param {import("node:test").TestContext} t */
export async function sharedFixture(t) {
  const f = await nativeFixture(t);
  const socket = async (/** @type {Record<string, unknown> | null} */ hello = {}) => {
    const session = await f.fixtureLaunch("/fixture.app", { promptOnFirstUse: false });
    if (hello !== null) {
      session.input.push(
        JSON.stringify({ hello: true, pid: 123, buildTag: "fixture", ...hello }) + "\n",
      );
    }
    return { ...session, transport: /** @type {const} */ ("socket"), sharedDaemon: true };
  };
  f.controls.launch = async () => socket();
  return { ...f, socket };
}
