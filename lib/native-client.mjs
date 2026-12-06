import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { isObject } from "./guards.mjs";
import { ensureHelperBundle, launchHelperSession } from "./helper-bundle.mjs";

/** @typedef {import('./helper-bundle.mjs').HelperSession} HelperSession */
/** @typedef {import('./native-client.mjs').NativeStatus} NativeStatus */
/** @typedef {import('./native-client.mjs').NativeCallOptions} NativeCallOptions */

export class NativeRpcError extends Error {
  /** @param {string} code @param {string} message @param {unknown} [details] */
  constructor(code, message, details) {
    super(message);
    this.name = "NativeRpcError";
    this.code = code;
    this.details = details;
  }
}

/** @param {string} line @param {string} id @returns {unknown} */
function response(line, id) {
  const reply = /** @type {unknown} */ (JSON.parse(line));
  if (!isObject(reply) || reply.id !== id) {
    throw new Error("Invalid RPC reply ID.");
  }
  if (reply.ok === true && "result" in reply) {
    return reply.result;
  }
  const { error } = reply;
  if (
    reply.ok === false &&
    isObject(error) &&
    typeof error.code === "string" &&
    typeof error.message === "string"
  ) {
    throw new NativeRpcError(error.code, error.message, error.details);
  }
  throw new Error("Invalid RPC reply body.");
}

/** @param {HelperSession} session */
function connect(session) {
  const reader = createInterface({ input: session.input, crlfDelay: Infinity });
  const ended = new AbortController();
  const lost = () => ended.abort(new Error("Native helper disconnected."));
  reader.once("close", lost);
  reader.on("error", lost);
  session.input.on("error", lost);
  session.output.on("error", lost);
  const close = async () => {
    session.setReferenced(true);
    reader.close();
    await session.close();
  };
  return { reader, session, ended, close };
}

/** @param {ReturnType<typeof connect>} connection @param {string} line @param {AbortSignal} signal @returns {Promise<string>} */
async function exchange(connection, line, signal) {
  const cancel = new AbortController();
  const reading = once(connection.reader, "line", {
    signal: AbortSignal.any([signal, connection.ended.signal, cancel.signal]),
  });
  try {
    connection.session.output.write(line);
    const [answer] = /** @type {unknown[]} */ (await reading);
    if (typeof answer !== "string") {
      throw new Error("Invalid RPC response line.");
    }
    return answer;
  } finally {
    cancel.abort();
    await reading.catch(() => null);
  }
}

/** @param {AbortSignal} signal @returns {NativeRpcError} */
function beforeDispatch(signal) {
  const reason = /** @type {unknown} */ (signal.reason);
  const text = reason instanceof Error ? reason.message : "Cancelled";
  return new NativeRpcError("action_failed", `${text} (before native dispatch).`, {
    outcome: "not_dispatched",
  });
}

export class NativeClient {
  /** @type {ReturnType<typeof connect> | undefined} */
  #connection;
  /** @type {Awaited<ReturnType<typeof ensureHelperBundle>> | undefined} */
  #bundle;
  /** @type {number | undefined} */
  #pid;
  #generation = new AbortController();
  /** @type {Promise<unknown>} */
  #tail = Promise.resolve();
  #activeRequests = 0;
  /** @param {{stdio?:boolean}} [options] */
  constructor(options = {}) {
    this.stdio = options.stdio ?? false;
  }

  /** @param {AbortSignal} signal @returns {Promise<ReturnType<typeof connect>>} */
  async #start(signal) {
    if (this.#connection?.ended.signal.aborted === true) {
      await this.#close();
    }
    if (this.#connection !== undefined) {
      return this.#connection;
    }
    // Another installation can replace the stable bundle between helper starts.
    this.#bundle = await ensureHelperBundle();
    signal.throwIfAborted();
    const session = await launchHelperSession(this.#bundle.appPath, { signal, stdio: this.stdio });
    this.#connection = connect(session);
    return this.#connection;
  }

  /** @returns {Promise<void>} */
  async #close() {
    const connection = this.#connection;
    this.#connection = undefined;
    this.#pid = undefined;
    await connection?.close();
  }

  /** @template T @param {() => Promise<T>} task @returns {Promise<T>} */
  #enqueue(task) {
    const request = this.#tail.then(task);
    this.#tail = request.catch(() => null);
    return request;
  }

  /** @template T @param {AbortSignal} signal @param {() => Promise<T>} task @returns {Promise<T>} */
  #enqueueCancellable(signal, task) {
    let queued = true;
    const request = this.#enqueue(async () => {
      queued = false;
      if (signal.aborted) {
        throw beforeDispatch(signal);
      }
      return await task();
    });
    // A cancelled queued call does not have to wait for another caller's active RPC.
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (queued) {
          reject(beforeDispatch(signal));
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
      }
      void request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  /** @param {string} method @param {Record<string,unknown>} [params] @param {NativeCallOptions} [options] @returns {Promise<unknown>} */
  call(method, params = {}, options = {}) {
    const signals = [this.#generation.signal];
    if (options.signal !== undefined) {
      signals.push(options.signal);
    }
    if (options.timeoutMs !== undefined) {
      signals.push(AbortSignal.timeout(options.timeoutMs));
    }
    const signal = AbortSignal.any(signals),
      id = randomUUID();
    const line = JSON.stringify({ id, method, params }) + "\n";
    return this.#enqueueCancellable(signal, async () => {
      this.#activeRequests++;
      try {
        return await this.#request({ id, method, line, signal });
      } finally {
        this.#activeRequests--;
      }
    });
  }

  /** @param {{id:string,method:string,line:string,signal:AbortSignal}} spec @returns {Promise<unknown>} */
  async #request({ id, method, line, signal }) {
    const connection = await this.#start(signal).catch((/** @type {unknown} */ error) => {
      if (signal.aborted) {
        throw beforeDispatch(signal);
      }
      throw error;
    });
    const beforeWrite = connection.ended.signal.aborted ? connection.ended.signal : signal;
    if (beforeWrite.aborted) {
      await this.#close();
      throw beforeDispatch(beforeWrite);
    }
    connection.session.setReferenced(true);
    try {
      const reply = response(await exchange(connection, line, signal), id);
      if (method === "ping" && isObject(reply) && typeof reply.pid === "number") {
        this.#pid = reply.pid;
      }
      return reply;
    } catch (error) {
      if (error instanceof NativeRpcError) {
        throw error;
      }
      await this.#close();
      const reason = error instanceof Error ? error.message : "RPC disconnected";
      throw new NativeRpcError(
        "unknown_outcome",
        `Lost ${method} reply after dispatch: ${reason}. Do not replay.`,
        { outcome: "unknown", dispatched: true },
      );
    } finally {
      if (this.#connection === connection) {
        connection.session.setReferenced(false);
      }
    }
  }

  /** @param {{restart?:boolean}} [options] @returns {Promise<{restarted:boolean,cleared?:number}>} */
  async reset(options = {}) {
    if (options.restart === true) {
      await this.stop();
      await this.call("ping");
      return { restarted: true };
    }
    const signal = this.#generation.signal;
    const result = await this.#enqueueCancellable(signal, async () => {
      if (this.#connection === undefined || this.#connection.ended.signal.aborted) {
        if (this.#connection !== undefined) {
          await this.#close();
        }
        return { cleared: 0 };
      }
      this.#activeRequests++;
      try {
        const id = randomUUID();
        const line = JSON.stringify({ id, method: "reset_snapshots", params: {} }) + "\n";
        return await this.#request({ id, method: "reset_snapshots", line, signal });
      } finally {
        this.#activeRequests--;
      }
    });
    return {
      restarted: false,
      ...(isObject(result) && typeof result.cleared === "number"
        ? { cleared: result.cleared }
        : {}),
    };
  }
  /** @returns {Promise<void>} */
  stop() {
    this.#generation.abort(new Error("Native client stopped."));
    this.#generation = new AbortController();
    return this.#enqueue(() => this.#close());
  }
  /** @returns {NativeStatus} */
  status() {
    return {
      running: this.#connection?.ended.signal.aborted === false,
      activeRequests: this.#activeRequests,
      ...(this.#bundle === undefined
        ? {}
        : { bundlePath: this.#bundle.appPath, signingMode: this.#bundle.signingMode }),
      ...(this.#connection === undefined ? {} : { transport: this.#connection.session.transport }),
      ...(this.#pid === undefined ? {} : { pid: this.#pid }),
    };
  }
}
