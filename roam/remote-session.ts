import { constants } from "node:buffer";
import { addAbortListener } from "node:events";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  type Context,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { PipeTransport } from "@earendil-works/pi-roam/v1/worker";
import type {
  MachineProcess,
  MachineProcessOptions,
} from "@earendil-works/pi-roam/v1/worker/environments";
import type {
  DurableExecutionEnv,
  DurableSessionCallOptions,
  MacuseSessionLike,
} from "../lib/durable/types.d.mts";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import type { MacuseResult, SessionCallOptions } from "../lib/macuse-session.mjs";

type StartProcess = (
  handlers: Pick<MachineProcessOptions, "onStdout" | "onStderr">,
  ctx: Context,
  env: DurableExecutionEnv | undefined,
) => Promise<MachineProcess>;
type PendingCall = {
  readonly tool: string;
  readonly result: PromiseWithResolvers<MacuseResult>;
  readonly signal: AbortSignal;
  readonly requestCode: SessionCallOptions["requestCode"];
};

function isNullableNumber(value: unknown): boolean {
  return value === null || typeof value === "number";
}

function isToolEvidence(content: Record<string, unknown>, tool: string, failed: boolean): boolean {
  return (
    content["tool"] === tool &&
    content["isError"] === failed &&
    (content["error"] === null ||
      (isObject(content["error"]) && typeof content["error"]["message"] === "string")) &&
    (content["dispatched"] === null || typeof content["dispatched"] === "boolean") &&
    (content["outcome"] === null ||
      content["outcome"] === "not_dispatched" ||
      content["outcome"] === "unknown") &&
    isUnknownArray(content["steps"]) &&
    content["steps"].every(isObject) &&
    [content["completedCount"], content["totalCount"]].every(isNullableNumber) &&
    (content["savedImage"] === null || isObject(content["savedImage"]))
  );
}

function isMacuseResult(value: unknown, tool: string): value is MacuseResult {
  return (
    isObject(value) &&
    typeof value["isError"] === "boolean" &&
    isObject(value["structuredContent"]) &&
    isObject(value["details"]) &&
    isObject(value["details"]["macuse"]) &&
    isUnknownArray(value["content"]) &&
    isToolEvidence(value["structuredContent"], tool, value["isError"]) &&
    value["content"].every((part) => {
      if (!isObject(part)) {
        return false;
      }
      return part["type"] === "text"
        ? typeof part["text"] === "string"
        : part["type"] === "image" &&
            typeof part["data"] === "string" &&
            typeof part["mimeType"] === "string";
    })
  );
}

function batchActionCount(input: unknown): number | null {
  if (!isObject(input)) {
    return null;
  }
  if (isUnknownArray(input["actions"])) {
    return input["actions"].length;
  }
  return isObject(input["action"]) ? 1 : null;
}

function notDispatched(tool: string, input: unknown, message: string): MacuseResult {
  const evidence = { tool, isError: true, dispatched: false, outcome: "not_dispatched" } as const;
  const batch = tool === "macuse_act";
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    details: { macuse: evidence },
    structuredContent: {
      ...evidence,
      error: { message },
      steps: [],
      completedCount: batch ? 0 : null,
      totalCount: batch ? batchActionCount(input) : null,
      savedImage: null,
    },
  };
}

function openBridge(start: StartProcess, env: DurableExecutionEnv | undefined, onEnd: () => void) {
  const ended = new AbortController();
  const ready = Promise.withResolvers<undefined>();
  const calls = new Map<number, PendingCall>();
  const launch = AbortSignal.any([ended.signal, AbortSignal.timeout(30_000)]);
  const launchContext = withAbortSignal(launch, BACKGROUND_CONTEXT);
  let nextId = 0;
  let waiters = 0;
  let running = false;
  let closing: Promise<void> | undefined;
  const pipe = new PipeTransport({
    // This is the request/response pipe, not a model output buffer. Preserve image results.
    maxMessageBytes: constants.MAX_STRING_LENGTH,
    open: async (handlers) => {
      launch.throwIfAborted();
      const opening = start(handlers, launchContext, env);
      try {
        return await awaitWithContext(opening, launchContext);
      } catch (error) {
        if (launch.aborted) {
          // SSH startup may ignore cancellation. The transport never owned this process.
          void opening
            .then((late) => {
              void late.exited.catch(() => undefined);
              late.close();
            })
            .catch(() => undefined);
        }
        throw error;
      }
    },
  });
  const started = Promise.resolve().then(() => pipe.start());
  const stop = (cause = new Error("Macuse on the target Mac disconnected.")): Promise<void> => {
    if (closing === undefined) {
      closing = Promise.resolve().then(() => pipe.close());
      ended.abort(cause);
      ready.reject(cause);
      try {
        onEnd();
      } catch {
        // Disconnect notification must not interrupt teardown.
      }
    }
    return closing;
  };
  const connected = awaitWithContext(Promise.all([started, ready.promise]), launchContext).then(
    () => {
      running = true;
      return running;
    },
    async (cause: unknown) => {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      await stop(error);
      throw error;
    },
  );
  const lost = (cause?: Error) => {
    void stop(cause).catch(() => undefined);
  };
  pipe.onError((error) => {
    const diagnostic = pipe.stderr.trim();
    lost(
      diagnostic === "" ? error : new Error(`${error.message}: ${diagnostic}`, { cause: error }),
    );
  });
  pipe.onClose(() => {
    const diagnostic = pipe.stderr.trim();
    lost(
      diagnostic === "" ? undefined : new Error(`Macuse on the target Mac stopped: ${diagnostic}`),
    );
  });

  const answerCode = async (id: number, host: unknown, call: PendingCall) => {
    // Private answers only cross the process pipe, never the shell command, files, or a tool result.
    let answer;
    try {
      if (typeof host !== "string" || host.trim() === "") {
        throw new Error("Invalid verification host.");
      }
      answer = { value: await call.requestCode?.(host, call.signal) };
    } catch (error) {
      const message =
        error instanceof Error && "code" in error && error.code === "code_entry_unavailable"
          ? error.message
          : "Private code entry unavailable. Nothing was filled.";
      answer = { error: { code: "code_entry_unavailable", message } };
    }
    if (calls.get(id) === call && !call.signal.aborted) {
      await pipe.send({ jsonrpc: "2.0", method: "code/answer", params: { id, ...answer } });
    }
  };

  pipe.onMessage((frame) => {
    if ("method" in frame) {
      if (frame.method === "ready") {
        ready.resolve(undefined);
      } else if (frame.method === "code/request" && isObject(frame.params)) {
        const { id, host } = frame.params;
        const call = typeof id === "number" ? calls.get(id) : undefined;
        if (call !== undefined && typeof id === "number") {
          void answerCode(id, host, call).catch(() => lost());
        }
      }
      return;
    }
    const call = typeof frame.id === "number" ? calls.get(frame.id) : undefined;
    if (call === undefined) {
      return; // A cancelled call can still finish on the Mac.
    }
    if ("result" in frame && isMacuseResult(frame.result, call.tool)) {
      call.result.resolve(frame.result);
    } else {
      const message = "error" in frame ? frame.error.message : "Invalid Macuse result.";
      call.result.reject(new Error(message));
    }
  });

  return {
    async waitForReady(signal: AbortSignal): Promise<void> {
      waiters += 1;
      try {
        await awaitWithContext(connected, withAbortSignal(signal, BACKGROUND_CONTEXT));
      } finally {
        waiters -= 1;
        if (waiters === 0 && !running) {
          await stop();
        }
      }
    },
    ended: ended.signal,
    stop,
    async call(tool: string, input: unknown, options: SessionCallOptions): Promise<MacuseResult> {
      const signal =
        options.signal === undefined
          ? ended.signal
          : AbortSignal.any([options.signal, ended.signal]);
      const result = Promise.withResolvers<MacuseResult>();
      const id = ++nextId;
      signal.throwIfAborted();
      const prompt = new AbortController();
      calls.set(id, {
        tool,
        result,
        signal: AbortSignal.any([signal, prompt.signal]),
        requestCode: options.requestCode,
      });
      using _cancel = addAbortListener(signal, () => {
        result.reject(signal.reason);
        if (!ended.signal.aborted) {
          void pipe.send({ jsonrpc: "2.0", method: "cancel", params: { id } }).catch(() => lost());
        }
      });
      try {
        void pipe
          .send({
            jsonrpc: "2.0",
            id,
            method: "call",
            params: {
              tool,
              input,
              cwd: options.cwd,
              timeoutMs: options.timeoutMs,
              privateCode: options.requestCode !== undefined,
            },
          })
          .catch(result.reject);
        return await result.promise;
      } finally {
        calls.delete(id);
        prompt.abort();
      }
    },
  };
}

export class RemoteMacuseSession implements MacuseSessionLike {
  readonly #start: StartProcess;
  readonly #onDisconnect: (() => void) | undefined;
  #bridge: ReturnType<typeof openBridge> | undefined;
  #stopped = false;

  constructor(start: StartProcess, onDisconnect?: () => void) {
    this.#start = start;
    this.#onDisconnect = onDisconnect;
  }

  async callTool(
    tool: string,
    input: unknown,
    options: DurableSessionCallOptions = {},
  ): Promise<MacuseResult> {
    const cancelled = () => options.signal?.aborted === true;
    const stopped = () => this.#stopped;
    if (stopped()) {
      return notDispatched(tool, input, "Macuse session is stopped.");
    }
    if (cancelled()) {
      return notDispatched(tool, input, "Cancelled before dispatch.");
    }
    if (this.#bridge === undefined) {
      const opened = openBridge(this.#start, options.env, () => {
        if (this.#bridge === opened) {
          this.#bridge = undefined;
          if (!this.#stopped) {
            this.#onDisconnect?.();
          }
        }
      });
      this.#bridge = opened;
    }
    const bridge = this.#bridge;
    try {
      const signal = options.signal ?? bridge.ended;
      await bridge.waitForReady(signal);
      signal.throwIfAborted();
      bridge.ended.throwIfAborted();
    } catch (error) {
      if (stopped()) {
        return notDispatched(tool, input, "Macuse session is stopped.");
      }
      if (cancelled()) {
        return notDispatched(tool, input, "Cancelled before dispatch.");
      }
      const cause: unknown = bridge.ended.aborted ? bridge.ended.reason : error;
      return notDispatched(tool, input, cause instanceof Error ? cause.message : String(cause));
    }
    return bridge.call(tool, input, options);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#bridge?.stop();
  }
}
