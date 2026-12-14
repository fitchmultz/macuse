import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { isObject } from "./guards.mjs";
import { ensureHelperBundle, launchHelperSession } from "./helper-bundle.mjs";
import { RequestQueue } from "./request-queue.mjs";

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

/** @param {Record<string,unknown>} reply @returns {unknown} */
function response(reply) {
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

/** @param {HelperSession} session @param {(pid: number) => void} onHelloPid */
function connect(session, onHelloPid) {
  const reader = createInterface({ input: session.input, crlfDelay: Infinity });
  const ended = new AbortController();
  /** @type {Map<string, PromiseWithResolvers<Record<string,unknown>> | null>} */
  const pending = new Map();
  const lost = () => {
    const error = new Error("Native helper disconnected.");
    ended.abort(error);
    for (const request of pending.values()) {
      request?.reject(error);
    }
    pending.clear();
  };
  reader.on("line", (line) => {
    try {
      const reply = /** @type {unknown} */ (JSON.parse(line));
      if (isObject(reply) && reply.hello === true && typeof reply.pid === "number") {
        onHelloPid(reply.pid);
        return;
      }
      if (!isObject(reply) || typeof reply.id !== "string") {
        throw new Error("Invalid RPC reply.");
      }
      const request = pending.get(reply.id);
      if (request === undefined) {
        throw new Error("Invalid RPC reply ID.");
      }
      pending.delete(reply.id);
      request?.resolve(reply);
    } catch {
      lost();
    }
  });
  reader.once("close", lost);
  reader.on("error", lost);
  session.input.on("error", lost);
  session.output.on("error", lost);
  const close = async () => {
    session.setReferenced(true);
    reader.close();
    await session.close();
  };
  return { pending, session, ended, close };
}

/** @param {ReturnType<typeof connect>} connection @param {RequestSpec} spec */
async function exchange(connection, { id, line, signal, dispatched }) {
  /** @type {PromiseWithResolvers<Record<string,unknown>>} */
  const request = Promise.withResolvers();
  connection.pending.set(id, request);
  const cancel = () => request.reject(new Error("Native request aborted."));
  signal.addEventListener("abort", cancel, { once: true });
  try {
    try {
      connection.session.output.write(line);
      dispatched();
    } catch (error) {
      request.reject(error);
    }
    return response(await request.promise);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** @typedef {{id:string,method:string,line:string,signal:AbortSignal,dispatched:()=>void}} RequestSpec */

/** @param {AbortSignal} signal @returns {NativeRpcError} */
function beforeDispatch(signal) {
  const reason = /** @type {unknown} */ (signal.reason);
  const text = reason instanceof Error ? reason.message : "Cancelled";
  return new NativeRpcError("action_failed", `${text} (before native dispatch).`, {
    outcome: "not_dispatched",
  });
}

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_RECORDING_MAX_DURATION_SEC = 1_800;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** @param {Record<string,unknown>} reply @returns {number} */
function recordingCheckDelayMs(reply) {
  const maxDurationSec =
    typeof reply.maxDurationSec === "number" &&
    Number.isFinite(reply.maxDurationSec) &&
    reply.maxDurationSec > 0
      ? reply.maxDurationSec
      : DEFAULT_RECORDING_MAX_DURATION_SEC;
  const elapsedMs =
    typeof reply.elapsedMs === "number" && Number.isFinite(reply.elapsedMs) && reply.elapsedMs >= 0
      ? reply.elapsedMs
      : 0;
  const remainingMs = Math.ceil(maxDurationSec * 1_000 - elapsedMs);
  return Math.min(remainingMs > 0 ? remainingMs + 25 : 500, MAX_TIMEOUT_MS);
}

/** @param {number | undefined} option @returns {number} */
function resolveIdleTimeoutMs(option) {
  if (typeof option === "number" && Number.isFinite(option) && option >= 0) {
    return Math.floor(option);
  }
  const envRaw = process.env.MACUSE_IDLE_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_IDLE_TIMEOUT_MS;
}

export class NativeClient {
  /** @type {ReturnType<typeof connect> | undefined} */
  #connection;
  /** @type {Awaited<ReturnType<typeof ensureHelperBundle>> | undefined} */
  #bundle;
  /** @type {number | undefined} */
  #pid;
  #generation = new AbortController();
  /** @readonly */
  #queue = new RequestQueue();
  #activeRequests = 0;
  #recordingActive = false;
  /** @readonly */
  #idleTimeoutMs;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  #idleTimer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  #recordingCheckTimer;
  /** @readonly */
  #promptOnFirstUse;
  /** @param {{stdio?:boolean,promptOnFirstUse?:boolean,idleTimeoutMs?:number}} [options] */
  constructor(options = {}) {
    this.stdio = options.stdio ?? false;
    this.#promptOnFirstUse = options.promptOnFirstUse ?? false;
    this.#idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
  }

  #clearIdleTimer() {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #clearRecordingCheckTimer() {
    if (this.#recordingCheckTimer !== undefined) {
      clearTimeout(this.#recordingCheckTimer);
      this.#recordingCheckTimer = undefined;
    }
  }

  /** @param {Record<string,unknown>} reply */
  #scheduleRecordingExpiryCheck(reply) {
    this.#clearRecordingCheckTimer();
    if (
      !this.#recordingActive ||
      this.#idleTimeoutMs <= 0 ||
      this.#connection === undefined ||
      this.#connection.ended.signal.aborted
    ) {
      return;
    }
    const timer = setTimeout(() => {
      this.#recordingCheckTimer = undefined;
      if (
        !this.#recordingActive ||
        this.#connection === undefined ||
        this.#connection.ended.signal.aborted
      ) {
        return;
      }
      void this.call("record_status", {}, { timeoutMs: 5_000 }).catch(() => undefined);
    }, recordingCheckDelayMs(reply));
    timer.unref();
    this.#recordingCheckTimer = timer;
  }

  #scheduleIdleTimer() {
    this.#clearIdleTimer();
    if (
      this.#idleTimeoutMs <= 0 ||
      this.#activeRequests > 0 ||
      this.#recordingActive ||
      this.#connection === undefined ||
      this.#connection.ended.signal.aborted
    ) {
      return;
    }
    const timer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#activeRequests > 0 || this.#recordingActive || this.#connection === undefined) {
        return;
      }
      void this.#queue
        .enqueue("stop", async () => {
          if (
            this.#activeRequests === 0 &&
            !this.#recordingActive &&
            this.#connection !== undefined
          ) {
            await this.#close();
          }
        })
        .catch(() => undefined);
    }, this.#idleTimeoutMs);
    timer.unref();
    this.#idleTimer = timer;
  }

  /** @param {number} pid @param {HelperSession} session */
  #recordPid(pid, session) {
    this.#pid = pid;
    session.setPid?.(pid);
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
    this.#bundle = await ensureHelperBundle(signal);
    signal.throwIfAborted();
    const session = await launchHelperSession(this.#bundle.appPath, {
      signal,
      stdio: this.stdio,
      promptOnFirstUse: this.#promptOnFirstUse,
    });
    if (session.pid !== undefined) {
      this.#pid = session.pid;
    }
    this.#connection = connect(session, (pid) => this.#recordPid(pid, session));
    return this.#connection;
  }

  /** @returns {Promise<void>} */
  async #close() {
    this.#clearIdleTimer();
    this.#clearRecordingCheckTimer();
    this.#recordingActive = false;
    const connection = this.#connection;
    this.#connection = undefined;
    this.#pid = undefined;
    await connection?.close();
  }

  /** @template T @param {string} method @param {AbortSignal} signal @param {(dispatched:()=>void) => Promise<T>} task @returns {Promise<T>} */
  #enqueueCancellable(method, signal, task) {
    let queued = true;
    const request = this.#queue.enqueue(method, async (dispatched) => {
      queued = false;
      if (signal.aborted) {
        throw beforeDispatch(signal);
      }
      this.#clearIdleTimer();
      this.#activeRequests++;
      try {
        return await task(dispatched);
      } finally {
        this.#activeRequests--;
        if (this.#activeRequests === 0) {
          this.#connection?.session.setReferenced(false);
          this.#scheduleIdleTimer();
        }
      }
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
    return this.#enqueueCancellable(method, signal, (dispatched) =>
      this.#request({ id, method, line, signal, dispatched }),
    );
  }

  /** @param {RequestSpec} spec @returns {Promise<unknown>} */
  async #request(spec) {
    const { signal } = spec;
    const connection = await this.#start(signal).catch((/** @type {unknown} */ error) => {
      if (signal.aborted) {
        throw beforeDispatch(signal);
      }
      throw error;
    });
    const beforeWrite = connection.ended.signal.aborted ? connection.ended.signal : signal;
    if (beforeWrite.aborted) {
      if (this.#connection === connection && connection.pending.size === 0) {
        await this.#close();
      }
      throw beforeDispatch(beforeWrite);
    }
    connection.session.setReferenced(true);
    return this.#send(connection, spec);
  }

  /** @param {ReturnType<typeof connect>} connection @param {RequestSpec} spec */
  async #lostReply(connection, { signal, id, method }) {
    if (this.#connection !== connection) {
      return;
    }
    if (signal.aborted && !connection.ended.signal.aborted) {
      // Consume late replies. Cancelling a wait must not destroy snapshots
      // returned by inspections that completed while it was pending.
      if (connection.pending.has(id)) {
        connection.pending.set(id, null);
      }
      if (
        method === "wait" ||
        [...connection.pending.values()].some((request) => request !== null)
      ) {
        connection.session.output.write(JSON.stringify({ cancel: id }) + "\n");
        return;
      }
    }
    await this.#close();
  }

  /** @param {string} method @param {unknown} reply @param {HelperSession} session */
  #observeReply(method, reply, session) {
    if (!isObject(reply)) {
      return;
    }
    if (method === "ping" && typeof reply.pid === "number") {
      this.#recordPid(reply.pid, session);
    }
    if (
      (method === "record_start" || method === "record_status" || method === "record_stop") &&
      typeof reply.active === "boolean"
    ) {
      this.#recordingActive = reply.active;
      if (reply.active) {
        this.#scheduleRecordingExpiryCheck(reply);
      } else {
        this.#clearRecordingCheckTimer();
      }
    }
  }

  /** @param {ReturnType<typeof connect>} connection @param {RequestSpec} spec @returns {Promise<unknown>} */
  async #send(connection, spec) {
    const { method } = spec;
    try {
      const reply = await exchange(connection, spec);
      this.#observeReply(method, reply, connection.session);
      return reply;
    } catch (error) {
      if (error instanceof NativeRpcError) {
        throw error;
      }
      await this.#lostReply(connection, spec);
      const reason = error instanceof Error ? error.message : "RPC disconnected";
      throw new NativeRpcError(
        "unknown_outcome",
        `Lost ${method} reply after dispatch: ${reason}. Do not replay.`,
        { outcome: "unknown", dispatched: true },
      );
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
    const result = await this.#enqueueCancellable("reset_snapshots", signal, async (dispatched) => {
      if (this.#connection === undefined || this.#connection.ended.signal.aborted) {
        if (this.#connection !== undefined) {
          await this.#close();
        }
        return { cleared: 0 };
      }
      const id = randomUUID();
      const line = JSON.stringify({ id, method: "reset_snapshots", params: {} }) + "\n";
      return this.#request({ id, method: "reset_snapshots", line, signal, dispatched });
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
    this.#clearIdleTimer();
    this.#clearRecordingCheckTimer();
    this.#generation.abort(new Error("Native client stopped."));
    this.#generation = new AbortController();
    return this.#queue.enqueue("stop", () => this.#close());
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
