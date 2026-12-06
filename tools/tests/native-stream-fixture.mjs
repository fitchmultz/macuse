import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { isObject } from "../../lib/guards.mjs";
/** @type {{ opened: number, closed: number, bundleGate?: Promise<void> }} */
export const sessions = { opened: 0, closed: 0 };
export const ensureHelperBundle = async () => {
  await sessions.bundleGate;
  return {
    appPath: "/fixture.app",
    bundleId: "fixture",
    signingMode: "fixture",
  };
};
/** @returns {Promise<import('../../lib/helper-bundle.mjs').HelperSession>} */
export async function launchHelperSession() {
  const input = new PassThrough(),
    output = new PassThrough();
  const requests = createInterface({ input: output });
  sessions.opened++;
  requests.on("line", (line) => {
    const req = /** @type {unknown} */ (JSON.parse(line));
    if (!isObject(req)) {
      throw new Error("Expected a request");
    }
    if (req.method === "act") {
      return;
    }
    if (req.method === "record_stop") {
      input.end();
      return;
    }
    let result = req.params;
    if (req.method === "ping") {
      result = { pid: 123 };
    }
    if (req.method === "reset_snapshots") {
      result = { cleared: 1 };
    }
    const reply =
      req.method === "refuse"
        ? {
            id: req.id,
            ok: false,
            error: {
              code: "stale_snapshot",
              message: "Expired",
              details: { snapshotId: "expired" },
            },
          }
        : { id: req.id, ok: true, result };
    const frame = JSON.stringify(reply);
    input.write(frame.slice(0, 5));
    input.write(frame.slice(5) + "\n");
  });
  return {
    input,
    output,
    transport: "stdio",
    setReferenced() {
      /* PassThrough has no process handle. */
    },
    close: async () => {
      requests.close();
      input.end();
      output.end();
      sessions.closed++;
    },
  };
}
