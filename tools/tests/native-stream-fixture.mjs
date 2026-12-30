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
export const ensureHelperBundle = async () => {
  await sessions.bundleGate;
  return {
    appPath: "/fixture.app",
    bundleId: "fixture",
    signingMode: "configured",
    buildTag: "fixture",
  };
};
/** @param {string} _appPath @param {{promptOnFirstUse: boolean}} options @returns {Promise<import('../../lib/helper-bundle.mjs').HelperSession>} */
export async function launchHelperSession(_appPath, options) {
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
    transport: "stdio",
    setPid(pid) {
      sessions.recordedPid = pid;
    },
    setReferenced() {
      /* PassThrough has no process handle. */
    },
    [Symbol.asyncDispose]: close,
    close,
  };
}
