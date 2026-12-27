import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { isObject } from "./guards.mjs";
import * as helper from "./helper-bundle.mjs";
import { MAX_TIMEOUT_MS, requestBudget } from "./request-budget.mjs";
import { requestAccess, RequestQueue } from "./request-queue.mjs";

/** @typedef {import('./helper-bundle.mjs').HelperSession} HelperSession */
/** @typedef {import('./native-client.mjs').NativeStatus} NativeStatus */
/** @typedef {import('./native-client.mjs').NativeCallOptions} NativeCallOptions */
/** @typedef {{ pid: number, buildTag?: string, appPath?: string }} HelloInfo */

export class NativeRpcError extends Error {
  /** @param {string} code @param {string} message @param {unknown} [details] @param {ErrorOptions} [options] */
  constructor(code, message, details, options) {
    super(message, options);
    this.name = "NativeRpcError";
    this.code = code;
    this.details = details;
  }
}

export const MAX_RPC_FRAME_BYTES = 512 * 1024 * 1024;

/** @param {Record<string,unknown>} reply @returns {NativeRpcError | undefined} */
function parseRpcError(reply) {
  const { error } = reply;
  if (
    reply.ok === false &&
    isObject(error) &&
    typeof error.code === "string" &&
    typeof error.message === "string"
  ) {
    return new NativeRpcError(error.code, error.message, error.details);
  }
  return;
}

/** @param {Record<string,unknown>} reply @param {number} pendingCount @returns {Error | undefined} */
function unassociatedError(reply, pendingCount) {
  const error = parseRpcError(reply);
  if (error === undefined) {
    return;
  }
  return pendingCount === 1 ? error : new Error(error.message);
}

/** @param {Record<string,unknown>} reply @returns {unknown} */
function response(reply) {
  if (reply.ok === true && "result" in reply) {
    return reply.result;
  }
  const error = parseRpcError(reply);
  if (error !== undefined) {
    throw error;
  }
  throw new Error("Invalid RPC reply body.");
}

/** @param {Record<string, unknown>} reply @returns {HelloInfo | undefined} */
function parseHello(reply) {
  if (reply.hello !== true || typeof reply.pid !== "number") {
    return;
  }
  return {
    pid: reply.pid,
    ...(typeof reply.buildTag === "string" ? { buildTag: reply.buildTag } : {}),
    ...(typeof reply.appPath === "string" ? { appPath: reply.appPath } : {}),
  };
}

/** @param {HelperSession} session @param {(info: HelloInfo) => void} [onHello] */
function connect(session, onHello) {
  const reader = createInterface({ input: session.input, crlfDelay: Infinity });
  const ended = new AbortController();
  /** @type {PromiseWithResolvers<HelloInfo | undefined>} */
  const hello = Promise.withResolvers();
  let helloSettled = false;
  /** @type {Map<string, PromiseWithResolvers<Record<string,unknown>> | null>} */
  const pending = new Map();
  const settleHello = (/** @type {HelloInfo | undefined} */ info) => {
    if (!helloSettled) {
      helloSettled = true;
      hello.resolve(info);
    }
  };
  const lost = (/** @type {Error} */ cause = new Error("Native helper disconnected.")) => {
    if (ended.signal.aborted) {
      return;
    }
    ended.abort(cause);
    settleHello(undefined);
    for (const request of pending.values()) {
      request?.reject(cause);
    }
    pending.clear();
  };
  reader.on("line", (line) => {
    try {
      const reply = /** @type {unknown} */ (JSON.parse(line));
      if (!isObject(reply)) {
        throw new Error("Invalid RPC reply.");
      }
      const info = parseHello(reply);
      if (info !== undefined) {
        onHello?.(info);
        settleHello(info);
        return;
      }
      if (typeof reply.id !== "string") {
        throw new Error("Invalid RPC reply.");
      }
      if (reply.id === "") {
        const error = unassociatedError(reply, pending.size);
        if (error !== undefined) {
          lost(error);
          return;
        }
        throw new Error("Invalid RPC reply ID.");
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
  reader.once("close", () => lost());
  reader.on("error", () => lost());
  session.input.on("error", () => lost());
  session.output.on("error", () => lost());
  const close = async () => {
    session.setReferenced(true);
    reader.close();
    await session.close();
  };
  return { pending, session, ended, hello: hello.promise, close };
}

/** @param {string} method @param {AbortSignal} signal @param {Record<string, unknown>} [params] */
function requestSpec(method, signal, params = {}) {
  const id = randomUUID();
  try {
    const line = JSON.stringify({ id, method, params }) + "\n";
    if (
      line.length > Math.floor(MAX_RPC_FRAME_BYTES / 3) &&
      Buffer.byteLength(line) - 1 > MAX_RPC_FRAME_BYTES
    ) {
      throw new Error(`RPC request exceeds maximum size of ${String(MAX_RPC_FRAME_BYTES)} bytes.`);
    }
    // Classify the exact actions sent, even when a caller supplies getters or toJSON.
    const wire =
      method === "act" || method === "browser_page"
        ? /** @type {unknown} */ (JSON.parse(line))
        : undefined;
    const access = requestAccess(method, isObject(wire) ? wire.params : undefined);
    return { id, method, signal, line, access };
  } catch (error) {
    throw beforeDispatch(error);
  }
}

/** @typedef {ReturnType<typeof requestSpec>} RequestSpec */

/** @param {ReturnType<typeof connect>} connection @param {RequestSpec} spec */
async function exchange(connection, { id, line, signal }) {
  /** @type {PromiseWithResolvers<Record<string,unknown>>} */
  const request = Promise.withResolvers();
  connection.pending.set(id, request);
  const cancel = () => request.reject(new Error("Native request aborted."));
  signal.addEventListener("abort", cancel, { once: true });
  try {
    try {
      connection.session.output.write(line);
    } catch (error) {
      connection.pending.delete(id);
      request.reject(error);
    }
    return response(await request.promise);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** @param {AbortSignal} signal */
const isAborted = (signal) => signal.aborted;

/** @param {unknown} reason @returns {NativeRpcError} */
function beforeDispatch(reason) {
  const text = reason instanceof Error ? reason.message : "Cancelled";
  return new NativeRpcError("action_failed", `${text} (before native dispatch).`, {
    outcome: "not_dispatched",
  });
}

/**
 * Wait for a shared promise while letting an individual caller cancel early.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function awaitWithSignal(promise, signal) {
  if (signal.aborted) {
    return Promise.reject(beforeDispatch(signal.reason));
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(beforeDispatch(signal.reason));
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const HELLO_PROBE_MS = 2_000;
const SHUTDOWN_TIMEOUT_MS = 1_500;
const TERMINATION_TIMEOUT_MS = 4_000;
const promptMethods = new Set(["wait", "list", "observe", "act", "browser_page", "record_start"]);

/** @param {Record<string,unknown>} reply @returns {number | undefined} */
function recordingCheckDelayMs(reply) {
  if (
    typeof reply.maxDurationSec !== "number" ||
    !Number.isFinite(reply.maxDurationSec) ||
    reply.maxDurationSec <= 0
  ) {
    return;
  }
  const elapsedMs =
    typeof reply.elapsedMs === "number" && Number.isFinite(reply.elapsedMs) && reply.elapsedMs >= 0
      ? reply.elapsedMs
      : 0;
  const remainingMs = Math.ceil(reply.maxDurationSec * 1_000 - elapsedMs);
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

/**
 * @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle
 * @returns {string | undefined}
 */
function expectedBuildTag(bundle) {
  return "buildTag" in bundle && typeof bundle.buildTag === "string" ? bundle.buildTag : undefined;
}

/** @param {string} path */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") {
      return path;
    }
    throw error;
  }
}

/**
 * @param {HelloInfo} info
 * @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle
 */
function isStaleDaemon(info, bundle) {
  const expected = expectedBuildTag(bundle);
  if (expected !== undefined && info.buildTag !== expected) {
    return true;
  }
  return (
    info.appPath !== undefined && canonicalPath(info.appPath) !== canonicalPath(bundle.appPath)
  );
}

/**
 * @param {ReturnType<typeof connect>} connection
 * @param {AbortSignal} signal
 * @returns {Promise<HelloInfo | undefined>}
 */
async function probeHello(connection, signal) {
  signal.throwIfAborted();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {(() => void) | undefined} */
  let onAbort;
  /** @type {Promise<undefined>} */
  const timeout = new Promise((resolve, reject) => {
    onAbort = () => {
      const reason = /** @type {unknown} */ (signal.reason);
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => resolve(undefined), HELLO_PROBE_MS);
    timer.unref();
  });
  try {
    return await Promise.race([connection.hello, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * @param {ReturnType<typeof connect>} connection
 * @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle
 * @param {AbortSignal} signal
 * @returns {Promise<{ info: HelloInfo, stale: boolean }>}
 */
async function inspectDaemonIdentity(connection, bundle, signal) {
  /** @type {HelloInfo | undefined} */
  let info;
  try {
    info = await probeHello(connection, signal);
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
  if (info === undefined) {
    await connection.close().catch(() => undefined);
    throw new Error("Shared Macuse Helper did not identify itself before dispatch.");
  }
  return { info, stale: isStaleDaemon(info, bundle) };
}

/** @param {ReturnType<typeof connect>} connection @param {number} [knownPid] */
async function shutdownDaemonConnection(connection, knownPid) {
  connection.session.setReferenced(true);
  if (!connection.ended.signal.aborted) {
    const signal = AbortSignal.timeout(SHUTDOWN_TIMEOUT_MS);
    await exchange(connection, requestSpec("shutdown", signal)).catch(() => undefined);
  }
  await connection.close().catch(() => undefined);
  // A newly connected daemon can deliver its hello while shutdown is in flight.
  const pid = knownPid ?? (await connection.hello)?.pid;
  if (pid === undefined) {
    throw new Error("Could not verify Macuse Helper shutdown: the daemon did not report its PID.");
  }
  await helper.terminateHelperPid(pid, AbortSignal.timeout(TERMINATION_TIMEOUT_MS));
}

export class NativeClient {
  /** @type {ReturnType<typeof connect> | undefined} */
  #connection;
  /** @type {Promise<ReturnType<typeof connect>> | undefined} */
  #starting;
  /** @type {Awaited<ReturnType<typeof helper.ensureHelperBundle>> | undefined} */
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
    this.#promptOnFirstUse = options.promptOnFirstUse;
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
    const delayMs = recordingCheckDelayMs(reply);
    if (delayMs === undefined) {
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
    }, delayMs);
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
        .enqueue("exclusive", async () => {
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

  /** @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle @param {AbortSignal} signal @param {boolean} [restart] */
  async #connectSession(bundle, signal, restart = false) {
    if (restart && !this.stdio && process.env.MACUSE_ISOLATED_HELPER !== "1") {
      const running = await helper.connectDaemon(helper.daemonSocketPath(bundle.appPath), signal);
      if (running !== undefined) {
        await shutdownDaemonConnection(connect(running));
      }
    }
    const session = await helper.launchHelperSession(bundle.appPath, {
      signal,
      stdio: this.stdio,
      promptOnFirstUse: this.#promptOnFirstUse ?? false,
    });
    if (session.pid !== undefined) {
      this.#pid = session.pid;
    }
    return connect(session, ({ pid }) => this.#recordPid(pid, session));
  }

  /** @param {AbortSignal} lifecycleSignal @param {boolean} [restart] @returns {Promise<ReturnType<typeof connect>>} */
  async #openConnection(lifecycleSignal, restart = false) {
    if (this.#connection?.ended.signal.aborted === true) {
      await this.#close();
    }
    if (this.#connection !== undefined) {
      return this.#connection;
    }
    // Another installation can replace the stable bundle between helper starts.
    const bundle = await helper.ensureHelperBundle(lifecycleSignal);
    lifecycleSignal.throwIfAborted();
    this.#bundle = bundle;
    let connection = await this.#connectSession(bundle, lifecycleSignal, restart);
    if (connection.session.sharedDaemon === true) {
      connection = await this.#verifySharedConnection(connection, bundle, lifecycleSignal);
    }
    if (lifecycleSignal.aborted) {
      await connection.close().catch(() => undefined);
      lifecycleSignal.throwIfAborted();
    }
    this.#connection = connection;
    if (this.#activeRequests === 0) {
      connection.session.setReferenced(false);
      this.#scheduleIdleTimer();
    }
    return connection;
  }

  /**
   * @param {ReturnType<typeof connect>} connection
   * @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle
   * @param {AbortSignal} lifecycleSignal
   * @returns {Promise<ReturnType<typeof connect>>}
   */
  async #verifySharedConnection(connection, bundle, lifecycleSignal) {
    const initial = await inspectDaemonIdentity(connection, bundle, lifecycleSignal);
    if (!initial.stale) {
      return connection;
    }
    await shutdownDaemonConnection(connection, initial.info.pid);
    lifecycleSignal.throwIfAborted();
    const replacement = await this.#connectSession(bundle, lifecycleSignal);
    if (replacement.session.sharedDaemon === true) {
      const verified = await inspectDaemonIdentity(replacement, bundle, lifecycleSignal);
      if (verified.stale) {
        await replacement.close().catch(() => undefined);
        throw new Error("Replacement Macuse Helper did not match the expected bundle identity.");
      }
    }
    return replacement;
  }

  /** @param {AbortSignal} signal @returns {Promise<ReturnType<typeof connect>>} */
  #start(signal) {
    if (this.#connection !== undefined && !this.#connection.ended.signal.aborted) {
      return Promise.resolve(this.#connection);
    }
    if (this.#starting === undefined) {
      const lifecycleSignal = this.#generation.signal;
      const pending = this.#openConnection(lifecycleSignal).finally(() => {
        if (this.#starting === pending) {
          this.#starting = undefined;
        }
      });
      this.#starting = pending;
    }
    return awaitWithSignal(this.#starting, signal);
  }

  /** @param {ReturnType<typeof connect>} [expected] @returns {Promise<void>} */
  async #close(expected) {
    if (expected !== undefined && this.#connection !== expected) {
      return;
    }
    this.#clearIdleTimer();
    this.#clearRecordingCheckTimer();
    this.#recordingActive = false;
    const connection = this.#connection;
    this.#connection = undefined;
    this.#pid = undefined;
    await connection?.close();
  }

  /** @template T @param {RequestSpec} spec @param {() => Promise<T>} task @returns {Promise<T>} */
  async #enqueueCancellable({ access, signal }, task) {
    if (signal.aborted) {
      throw beforeDispatch(signal.reason);
    }
    const state = { started: false };
    try {
      return await this.#queue.enqueue(
        access,
        async () => {
          state.started = true;
          if (signal.aborted) {
            throw beforeDispatch(signal.reason);
          }
          this.#clearIdleTimer();
          this.#activeRequests++;
          try {
            return await task();
          } finally {
            this.#activeRequests--;
            if (this.#activeRequests === 0) {
              this.#connection?.session.setReferenced(false);
              this.#scheduleIdleTimer();
            }
          }
        },
        signal,
      );
    } catch (error) {
      if (!state.started && isAborted(signal)) {
        throw beforeDispatch(signal.reason);
      }
      throw error;
    }
  }

  /** @param {string} method @param {Record<string,unknown>} [params] @param {NativeCallOptions} [options] @returns {Promise<unknown>} */
  async call(method, params = {}, options = {}) {
    const signals = [this.#generation.signal];
    if (options.signal !== undefined) {
      signals.push(options.signal);
    }
    using budget = requestBudget(AbortSignal.any(signals), options.timeoutMs);
    const rpcParams =
      this.#promptOnFirstUse !== undefined && promptMethods.has(method)
        ? { ...params, promptOnFirstUse: this.#promptOnFirstUse }
        : params;
    const spec = requestSpec(method, budget.signal, rpcParams);
    return await this.#enqueueCancellable(spec, () => this.#request(spec));
  }

  /** @param {RequestSpec} spec @returns {Promise<unknown>} */
  async #request(spec) {
    const { signal } = spec;
    const connection = await this.#start(signal).catch((/** @type {unknown} */ error) => {
      if (signal.aborted) {
        throw beforeDispatch(signal.reason);
      }
      // Installation, launch and the daemon handshake all precede the request write.
      throw new NativeRpcError(
        isObject(error) && typeof error.code === "string" ? error.code : "action_failed",
        error instanceof Error ? error.message : String(error),
        { outcome: "not_dispatched", dispatched: false },
        { cause: error },
      );
    });
    if (connection.ended.signal.aborted) {
      await this.#close(connection);
      throw beforeDispatch(connection.ended.signal.reason);
    }
    if (signal.aborted) {
      throw beforeDispatch(signal.reason);
    }
    connection.session.setReferenced(true);
    return this.#send(connection, spec);
  }

  /** @param {ReturnType<typeof connect>} connection @param {RequestSpec} spec */
  async #lostReply(connection, { signal, id, access }) {
    if (this.#connection !== connection) {
      return;
    }
    if (signal.aborted && !connection.ended.signal.aborted) {
      // Consume late replies. Cancelling a wait or read must not destroy snapshots
      // returned by inspections that completed while it was pending.
      if (connection.pending.has(id)) {
        connection.pending.set(id, null);
      }
      if (access === "shared") {
        connection.session.output.write(JSON.stringify({ cancel: id }) + "\n");
        return;
      }
    }
    await this.#close(connection);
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
    let reply;
    try {
      reply = await exchange(connection, spec);
    } catch (error) {
      if (error instanceof NativeRpcError) {
        if (connection.ended.signal.aborted) {
          await this.#close(connection);
        }
        throw error;
      }
      await this.#lostReply(connection, spec);
      const reason = error instanceof Error ? error.message : "RPC disconnected.";
      throw new NativeRpcError(
        "unknown_outcome",
        `Lost ${method} reply after dispatch: ${reason}`,
        { outcome: "unknown", dispatched: true },
      );
    }
    this.#observeReply(method, reply, connection.session);
    return reply;
  }

  /** @returns {Promise<void>} */
  async #prepareRestart() {
    const connection = this.#connection;
    if (connection === undefined || connection.ended.signal.aborted) {
      await this.#openConnection(this.#generation.signal, true);
      return;
    }
    if (connection.session.sharedDaemon === true) {
      const pid = this.#pid;
      this.#clearIdleTimer();
      this.#clearRecordingCheckTimer();
      this.#recordingActive = false;
      this.#connection = undefined;
      this.#pid = undefined;
      await shutdownDaemonConnection(connection, pid);
      return;
    }
    await this.#close();
  }

  /** @param {{restart?:boolean}} [options] @returns {Promise<{restarted:boolean,cleared?:number}>} */
  async reset(options = {}) {
    if (options.restart === true) {
      this.#clearIdleTimer();
      this.#clearRecordingCheckTimer();
      this.#generation.abort(new Error("Native client restarted."));
      this.#generation = new AbortController();
      this.#starting = undefined;
      await this.#queue.enqueue("exclusive", () => this.#prepareRestart());
      await this.call("ping");
      return { restarted: true };
    }
    const spec = requestSpec("reset_snapshots", this.#generation.signal);
    const result = await this.#enqueueCancellable(spec, async () => {
      if (this.#connection === undefined || this.#connection.ended.signal.aborted) {
        if (this.#connection !== undefined) {
          await this.#close();
        }
        return { cleared: 0 };
      }
      return this.#request(spec);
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
    this.#starting = undefined;
    return this.#queue.enqueue("exclusive", () => this.#close());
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
      ...(this.#connection?.session.sharedDaemon === true ? { sharedDaemon: true } : {}),
      ...(this.#pid === undefined ? {} : { pid: this.#pid }),
    };
  }
}
