import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { addAbortListener } from "node:events";
import { resolve as resolvePath } from "node:path";
import { finished } from "node:stream/promises";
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
    reply["ok"] === false &&
    isObject(error) &&
    typeof error["code"] === "string" &&
    typeof error["message"] === "string"
  ) {
    return new NativeRpcError(error["code"], error["message"], error["details"]);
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
  if (reply["ok"] === true && "result" in reply) {
    return reply["result"];
  }
  const error = parseRpcError(reply);
  if (error !== undefined) {
    throw error;
  }
  throw new Error("Invalid RPC reply body.");
}

/** @param {unknown} pid @returns {pid is number} */
function validPid(pid) {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

/** @param {Record<string, unknown>} reply @returns {HelloInfo | undefined} */
function parseHello(reply) {
  if (reply["hello"] !== true) {
    return;
  }
  const { pid, appPath, buildTag } = reply;
  if (
    !validPid(pid) ||
    (appPath !== undefined && (typeof appPath !== "string" || appPath.includes("\0")))
  ) {
    throw new Error("Invalid native helper identity.");
  }
  return {
    pid,
    ...(typeof buildTag === "string" ? { buildTag } : {}),
    ...(appPath === undefined ? {} : { appPath }),
  };
}

/** @param {(line: string) => void} receive */
function frameReader(receive) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  const clear = () => {
    chunks.length = 0;
    size = 0;
  };
  const push = (/** @type {Buffer} */ chunk) => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      size += end - start;
      if (size > MAX_RPC_FRAME_BYTES) {
        clear();
        throw new Error(`RPC reply exceeds maximum size of ${String(MAX_RPC_FRAME_BYTES)} bytes.`);
      }
      const part = chunk.subarray(start, end);
      if (newline === -1) {
        chunks.push(part);
        return;
      }
      const frame = chunks.length === 0 ? part : Buffer.concat([...chunks, part], size);
      clear();
      receive(frame.toString("utf8"));
      start = newline + 1;
    }
  };
  return { push, clear };
}

/** @typedef {Map<string, PromiseWithResolvers<Record<string,unknown>> | null>} PendingRequests */

/** @param {PendingRequests} pending @param {Record<string,unknown>} reply */
function deliver(pending, reply) {
  if (reply["id"] === "") {
    throw unassociatedError(reply, pending.size) ?? new Error("Invalid RPC reply ID.");
  }
  if (typeof reply["id"] !== "string" || !pending.has(reply["id"])) {
    throw new Error("Invalid RPC reply ID.");
  }
  const request = pending.get(reply["id"]);
  pending.delete(reply["id"]);
  request?.resolve(reply);
}

/** @param {HelperSession} session */
function connect(session) {
  const ended = new AbortController();
  /** @type {PromiseWithResolvers<HelloInfo | undefined>} */
  const hello = Promise.withResolvers();
  let pid = session.pid;
  const recordPid = (/** @type {number} */ value) => {
    pid = value;
    session.setPid?.(value);
  };
  /** @type {PendingRequests} */
  const pending = new Map();
  /** @type {Promise<void> | undefined} */
  let closing;
  let helloReceived = false;
  const read = frameReader((line) => {
    const reply = /** @type {unknown} */ (JSON.parse(line));
    if (!isObject(reply)) {
      throw new Error("Invalid RPC reply.");
    }
    const info = parseHello(reply);
    if (info === undefined) {
      deliver(pending, reply);
    } else if (helloReceived) {
      throw new Error("Duplicate native helper identity.");
    } else {
      helloReceived = true;
      recordPid(info.pid);
      hello.resolve(info);
    }
  });
  const close = (/** @type {Error} */ cause = new Error("Native helper disconnected.")) => {
    if (closing === undefined) {
      closing = Promise.resolve().then(() => session.close());
      session.setReferenced(true);
      session.input.off("data", data);
      session.input.off("end", lost);
      session.input.off("close", lost);
      read.clear();
      ended.abort(cause);
      hello.resolve(undefined);
      for (const request of pending.values()) {
        request?.reject(cause);
      }
      pending.clear();
    }
    return closing;
  };
  const lost = (/** @type {unknown} */ cause) => {
    void close(cause instanceof Error ? cause : undefined).catch(() => undefined);
  };
  const data = (/** @type {Buffer} */ chunk) => {
    try {
      read.push(chunk);
    } catch (error) {
      lost(error);
      session.input.destroy();
    }
  };
  session.input.once("end", lost);
  session.input.once("close", lost);
  session.input.on("error", lost);
  session.output.on("error", lost);
  session.input.on("data", data);
  return {
    pending,
    session,
    ended,
    hello: hello.promise,
    close,
    recordPid,
    get pid() {
      return pid;
    },
  };
}

/** @param {string} method @param {AbortSignal} signal @param {Record<string, unknown>} [input] @param {boolean} [promptOnFirstUse] */
function requestSpec(method, signal, input = {}, promptOnFirstUse) {
  try {
    const id = randomUUID();
    const params =
      promptOnFirstUse !== undefined && promptMethods.has(method)
        ? { ...input, promptOnFirstUse }
        : input;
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
    const access = requestAccess(method, isObject(wire) ? wire["params"] : undefined);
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

/** @param {AbortSignal} generation @param {NativeCallOptions} options */
function callBudget(generation, options) {
  try {
    const { signal, timeoutMs } = options;
    return requestBudget(
      signal === undefined ? generation : AbortSignal.any([generation, signal]),
      timeoutMs,
    );
  } catch (error) {
    throw beforeDispatch(error);
  }
}

/** @param {AbortSignal} signal */
const isAborted = (signal) => signal.aborted;

/** @param {unknown} reason @returns {NativeRpcError} */
function beforeDispatch(reason) {
  const text = reason instanceof Error ? reason.message : "Cancelled";
  return new NativeRpcError(
    "action_failed",
    `${text} (before native dispatch).`,
    {
      outcome: "not_dispatched",
      dispatched: false,
    },
    { cause: reason },
  );
}

/**
 * Wait for a shared promise while letting an individual caller cancel early.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
async function awaitWithSignal(promise, signal) {
  if (signal.aborted) {
    throw beforeDispatch(signal.reason);
  }
  /** @type {PromiseWithResolvers<never>} */
  const cancelled = Promise.withResolvers();
  using _listener = addAbortListener(signal, () => cancelled.reject(beforeDispatch(signal.reason)));
  return await Promise.race([promise, cancelled.promise]);
}

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const HELLO_PROBE_MS = 2_000;
const SHUTDOWN_TIMEOUT_MS = 1_500;
const TERMINATION_TIMEOUT_MS = 4_000;
const RECORDING_POLL_MS = 500;
const promptMethods = new Set(["wait", "list", "observe", "act", "browser_page", "record_start"]);

/** @param {Record<string,unknown>} reply @returns {number | undefined} */
function recordingCheckDelayMs(reply) {
  if (
    typeof reply["maxDurationSec"] !== "number" ||
    !Number.isFinite(reply["maxDurationSec"]) ||
    reply["maxDurationSec"] <= 0
  ) {
    return;
  }
  const elapsedMs =
    typeof reply["elapsedMs"] === "number" &&
    Number.isFinite(reply["elapsedMs"]) &&
    reply["elapsedMs"] >= 0
      ? reply["elapsedMs"]
      : 0;
  const remainingMs = Math.ceil(reply["maxDurationSec"] * 1_000 - elapsedMs);
  return Math.min(remainingMs > 0 ? remainingMs + 25 : RECORDING_POLL_MS, MAX_TIMEOUT_MS);
}

/** @param {number | undefined} option @returns {number} */
function resolveIdleTimeoutMs(option) {
  if (typeof option === "number" && Number.isFinite(option) && option >= 0) {
    return Math.min(MAX_TIMEOUT_MS, Math.floor(option));
  }
  const envRaw = process.env["MACUSE_IDLE_TIMEOUT_MS"];
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(MAX_TIMEOUT_MS, Math.floor(parsed));
    }
  }
  return DEFAULT_IDLE_TIMEOUT_MS;
}

/** @param {string} path */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isObject(error) && error["code"] === "ENOENT") {
      return resolvePath(path);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not resolve helper path ${path}: ${detail}`, { cause: error });
  }
}

/**
 * @param {HelloInfo} info
 * @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle
 */
function isStaleDaemon(info, bundle) {
  if (info.buildTag !== bundle.buildTag) {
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
  /** @type {PromiseWithResolvers<undefined>} */
  const timeout = Promise.withResolvers();
  using _listener = addAbortListener(signal, () => timeout.reject(signal.reason));
  using _timer = setTimeout(() => timeout.resolve(undefined), HELLO_PROBE_MS).unref();
  return await Promise.race([connection.hello, timeout.promise]);
}

/**
 * @param {ReturnType<typeof connect>} connection
 * @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle
 * @param {AbortSignal} signal
 * @returns {Promise<{ info: HelloInfo, stale: boolean }>}
 */
async function inspectDaemonIdentity(connection, bundle, signal) {
  try {
    const info = await probeHello(connection, signal);
    if (info === undefined) {
      throw new Error("Shared Macuse Helper did not identify itself before dispatch.");
    }
    return { info, stale: isStaleDaemon(info, bundle) };
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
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
  /** @type {string | undefined} */
  #launchError;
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

  /** @param {number | undefined} delayMs */
  #scheduleRecordingExpiryCheck(delayMs) {
    this.#clearRecordingCheckTimer();
    const connection = this.#connection;
    if (delayMs === undefined || this.#idleTimeoutMs <= 0 || connection === undefined) {
      return;
    }
    const { signal } = connection.ended;
    const timer = setTimeout(() => {
      void this.call("record_status", {}, { signal, timeoutMs: 5_000 }).catch(() => {
        // A newer status, stop or disconnect supersedes this check.
        if (this.#recordingCheckTimer === timer) {
          this.#scheduleRecordingExpiryCheck(RECORDING_POLL_MS);
        }
      });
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

  /** @param {Awaited<ReturnType<typeof helper.ensureHelperBundle>>} bundle @param {AbortSignal} signal @param {boolean} [restart] */
  async #connectSession(bundle, signal, restart = false) {
    if (restart && !this.stdio && process.env["MACUSE_ISOLATED_HELPER"] !== "1") {
      const path = helper.daemonSocketPath(bundle.appPath);
      if (path !== undefined) {
        const running = await helper.connectDaemon(path, signal);
        if (running !== undefined) {
          await shutdownDaemonConnection(connect(running));
        }
      }
    }
    const session = await helper.launchHelperSession(bundle.appPath, {
      signal,
      stdio: this.stdio,
      promptOnFirstUse: this.#promptOnFirstUse ?? false,
    });
    return connect(session);
  }

  /** @param {AbortSignal} lifecycleSignal @param {boolean} [restart] @returns {Promise<ReturnType<typeof connect>>} */
  async #openConnection(lifecycleSignal, restart = false) {
    if (this.#connection?.ended.signal.aborted === true) {
      await this.#close();
    }
    if (this.#connection !== undefined) {
      return this.#connection;
    }
    try {
      return await this.#launchConnection(lifecycleSignal, restart);
    } catch (error) {
      if (!lifecycleSignal.aborted) {
        this.#bundle = undefined;
        this.#launchError = error instanceof Error ? error.message : String(error);
      }
      throw error;
    }
  }

  /** @param {AbortSignal} lifecycleSignal @param {boolean} restart */
  async #launchConnection(lifecycleSignal, restart) {
    // Another installation can replace the stable bundle between helper starts.
    const bundle = await helper.ensureHelperBundle(lifecycleSignal);
    lifecycleSignal.throwIfAborted();
    let connection = await this.#connectSession(bundle, lifecycleSignal, restart);
    if (connection.session.sharedDaemon === true) {
      connection = await this.#verifySharedConnection(connection, bundle, lifecycleSignal);
    }
    if (lifecycleSignal.aborted || lifecycleSignal !== this.#generation.signal) {
      await connection.close().catch(() => undefined);
      lifecycleSignal.throwIfAborted();
      throw new Error("Native client generation changed.");
    }
    if (connection.ended.signal.aborted) {
      await connection.close().catch(() => undefined);
      connection.ended.signal.throwIfAborted();
    }
    this.#bundle = bundle;
    this.#connection = connection;
    this.#launchError = undefined;
    connection.ended.signal.addEventListener(
      "abort",
      () => {
        if (this.#connection === connection) {
          this.#clearIdleTimer();
          this.#clearRecordingCheckTimer();
          this.#recordingActive = false;
        }
      },
      { once: true },
    );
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
    const connection = this.#connection;
    try {
      await connection?.close();
    } finally {
      if (this.#connection === connection) {
        this.#connection = undefined;
      }
    }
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
    using budget = callBudget(this.#generation.signal, options);
    const spec = requestSpec(method, budget.signal, params, this.#promptOnFirstUse);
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
        isObject(error) && typeof error["code"] === "string" ? error["code"] : "action_failed",
        error instanceof Error ? error.message : String(error),
        { outcome: "not_dispatched", dispatched: false },
        { cause: error },
      );
    });
    if (connection.ended.signal.aborted) {
      await this.#close(connection).catch(() => undefined);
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
      const line = JSON.stringify({ cancel: id }) + "\n";
      const { output } = connection.session;
      try {
        if (access === "shared") {
          output.write(line);
          return;
        }
        // The daemon drains requests at EOF. Flush cancellation before disconnecting.
        output.end(line);
        await finished(output, {
          readable: false,
          cleanup: true,
          signal: AbortSignal.timeout(SHUTDOWN_TIMEOUT_MS),
        });
      } catch (error) {
        await this.#close(connection).catch(() => undefined);
        return error;
      }
    }
    await this.#close(connection).catch(() => undefined);
    return;
  }

  /** @param {string} method @param {unknown} reply @param {ReturnType<typeof connect>} connection */
  #observeReply(method, reply, connection) {
    if (!isObject(reply) || connection.ended.signal.aborted) {
      return;
    }
    if (method === "ping" && validPid(reply["pid"])) {
      connection.recordPid(reply["pid"]);
    }
    if (
      (method === "record_start" || method === "record_status" || method === "record_stop") &&
      typeof reply["active"] === "boolean"
    ) {
      this.#recordingActive = reply["active"];
      if (!reply["active"]) {
        this.#clearRecordingCheckTimer();
      } else {
        const delayMs = recordingCheckDelayMs(reply);
        if (delayMs !== undefined) {
          this.#scheduleRecordingExpiryCheck(delayMs);
        }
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
          await this.#close(connection).catch(() => undefined);
        }
        throw error;
      }
      const cause = (await this.#lostReply(connection, spec)) ?? error;
      const reason = error instanceof Error ? error.message : "RPC disconnected.";
      throw new NativeRpcError(
        "unknown_outcome",
        `Lost ${method} reply after dispatch: ${reason}`,
        { outcome: "unknown", dispatched: true },
        { cause },
      );
    }
    this.#observeReply(method, reply, connection);
    return reply;
  }

  /** @param {AbortSignal} signal */
  async #prepareRestart(signal) {
    signal.throwIfAborted();
    const connection = this.#connection;
    if (connection === undefined || connection.ended.signal.aborted) {
      await this.#openConnection(signal, true);
      return;
    }
    if (connection.session.sharedDaemon === true) {
      this.#clearIdleTimer();
      this.#clearRecordingCheckTimer();
      this.#recordingActive = false;
      this.#connection = undefined;
      await shutdownDaemonConnection(connection, connection.pid);
      return;
    }
    await this.#close();
  }

  /** @param {{restart?:boolean}} [options] @returns {Promise<{restarted:boolean,cleared?:number}>} */
  async reset(options = {}) {
    if (options.restart === true) {
      const signal = await this.#retire(true);
      signal.throwIfAborted();
      await this.call("ping");
      return { restarted: true };
    }
    const spec = requestSpec("reset_snapshots", this.#generation.signal);
    const result = await this.#enqueueCancellable(spec, async () => {
      const connection = this.#connection;
      if (connection === undefined || connection.ended.signal.aborted) {
        if (connection !== undefined) {
          await this.#close(connection).catch(() => undefined);
        }
        return { cleared: 0 };
      }
      connection.session.setReferenced(true);
      return this.#send(connection, spec);
    });
    return {
      restarted: false,
      ...(isObject(result) && typeof result["cleared"] === "number"
        ? { cleared: result["cleared"] }
        : {}),
    };
  }

  /** @param {boolean} restart */
  #retire(restart) {
    this.#clearIdleTimer();
    this.#clearRecordingCheckTimer();
    const oldStarting = this.#starting;
    this.#generation.abort(
      new Error(restart ? "Native client restarted." : "Native client stopped."),
    );
    this.#generation = new AbortController();
    const { signal } = this.#generation;
    this.#starting = undefined;
    return this.#queue.enqueue("exclusive", async () => {
      if (oldStarting !== undefined) {
        await Promise.allSettled([oldStarting]);
      }
      if (restart) {
        await this.#prepareRestart(signal);
      } else {
        await this.#close();
      }
      return signal;
    });
  }

  async stop() {
    await this.#retire(false);
  }

  async [Symbol.asyncDispose]() {
    await this.stop();
  }

  /** @returns {NativeStatus} */
  status() {
    const connection =
      this.#connection?.ended.signal.aborted === false ? this.#connection : undefined;
    return {
      running: connection !== undefined,
      activeRequests: this.#activeRequests,
      ...(this.#launchError === undefined ? {} : { launchError: this.#launchError }),
      ...(this.#bundle === undefined
        ? {}
        : { bundlePath: this.#bundle.appPath, signingMode: this.#bundle.signingMode }),
      ...(connection === undefined ? {} : { transport: connection.session.transport }),
      ...(connection?.session.sharedDaemon === true ? { sharedDaemon: true } : {}),
      ...(connection?.pid === undefined ? {} : { pid: connection.pid }),
    };
  }
}
