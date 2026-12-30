import assert from "node:assert/strict";
import { once } from "node:events";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { toolByName } from "../../lib/tools.mjs";

export const validator = new AjvJsonSchemaValidator();

/** @param {Awaited<ReturnType<MacuseSession["callTool"]>>} result */
export function assertStructured(result) {
  const structured = result.structuredContent;
  const spec = toolByName.get(structured.tool);
  assert.ok(spec);
  const { valid, errorMessage } = validator.getValidator(spec.outputSchema)(structured);
  assert.ok(valid, errorMessage);
  assert.equal(structured.isError, result.isError);
  return structured;
}

/** @param {unknown} reply @param {string} [cwd] */
export function fixture(reply, cwd) {
  /** @type {{method:string,params:Record<string,unknown>}[]} */ const calls = [];
  /** @type {import('../../lib/macuse-session.mjs').SessionNativeClient} */
  const nativeClient = {
    async call(method, params) {
      calls.push({ method, params });
      if (reply instanceof Error) {
        throw reply;
      }
      return reply;
    },
    async reset(params = {}) {
      calls.push({ method: "reset", params });
      return { cleared: 2 };
    },
    async stop() {
      calls.push({ method: "stop", params: {} });
    },
    status: () => ({ running: false, activeRequests: 0 }),
  };
  return { session: new MacuseSession({ nativeClient, cwd }), calls, nativeClient };
}

export const actionDefaults = { allowFocus: false, cwd: process.cwd() };

export const press = { type: "press", ref: "e2" };

export const pressRequest = { snapshotId: "s", action: press };

/** @param {string} type */
export function actionBranch(type) {
  const action = toolByName.get("macuse_act")?.inputSchema.properties["action"];
  assert.ok(isObject(action) && Array.isArray(action.oneOf));
  const branch = action.oneOf.find((entry) => {
    const props = isObject(entry) ? entry.properties : undefined;
    const typeProp = isObject(props) ? props["type"] : undefined;
    return isObject(typeProp) && typeProp.const === type;
  });
  assert.ok(isObject(branch) && isObject(branch.properties));
  return { required: branch.required, properties: branch.properties };
}

export const clipboardRead = {
  scope: "clipboard",
  clipboard: { format: "text" },
};

export const cropRect = { x: -0.5, y: 8, width: 20.5, height: 10 };

/** @param {import("node:net").Server} server */
export function trackServerSockets(server) {
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    if (!server.listening) {
      return;
    }
    const closed = once(server, "close");
    server.close();
    await closed;
  };
}
