import type { MessageData } from "@earendil-works/pi-roam/v1";
import { isUnknownArray } from "../lib/guards.mjs";
import {
  actionKindOf,
  actionsOf,
  actionSpec,
  argsOf,
  type Call,
  cleanInline,
  conditionSpecOf,
  contradictedNotDispatched,
  evidence,
  type Failure,
  type Fields,
  hasTargetSpec,
  isPartialBatch,
  NO_TARGET,
  nonNegativeInt,
  notDispatched,
  reasonOf,
  record,
  recoveryKey,
  renderObjectSpec,
  renderTarget,
  rows,
  sanitizeInline,
  showNotSent,
  stepFailed,
  stepUnknown,
  type TargetSpec,
  targetSpecOf,
} from "./macuse-card-format.ts";
import {
  type CountTuple,
  type MacuseTranslator,
  messages,
  type StaticFactKey,
} from "./messages.ts";

function validPath(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" && !value.includes("\0") ? value : undefined;
}

function savedImage(result: Fields, subject: unknown) {
  const { path, width, height, mimeType } = record(result["savedImage"]);
  const direct = validPath(path);
  if (direct !== undefined) {
    const positive = (v: unknown): v is number =>
      typeof v === "number" && Number.isFinite(v) && v > 0;
    const size = positive(width) && positive(height) ? `${width} × ${height}` : "";
    const format =
      typeof mimeType === "string" && /^image\/(?:png|webp|jpeg|gif)$/u.test(mimeType)
        ? mimeType.slice(6).toUpperCase()
        : "";
    return { path: direct, metadata: [size, format].filter(Boolean).join(" · ") };
  }
  const settled = record(subject);
  const fallback =
    validPath(settled["savedImagePath"]) ??
    validPath(settled["path"]) ??
    validPath(record(settled["savedImage"])["path"]);
  return fallback === undefined ? undefined : { path: fallback, metadata: "" };
}

export function file(call: Call): string | undefined {
  return savedImage(evidence(call), call.subject)?.path;
}

function countTuple(result: Fields): CountTuple {
  const windows = rows(result["windows"]);
  const browsers = [
    ...rows(result["browsers"]),
    ...windows.map((window) => record(window["browser"])),
  ];
  const tabs = browsers.reduce((n, browser) => n + rows(browser["tabs"]).length, 0);
  return [
    isUnknownArray(result["apps"]) ? result["apps"].length : null,
    isUnknownArray(result["windows"]) ? windows.length : null,
    isUnknownArray(result["browsers"]) || tabs > 0 ? tabs : null,
    isUnknownArray(result["displays"]) ? result["displays"].length : null,
    isUnknownArray(result["elements"])
      ? result["elements"].length
      : nonNegativeInt(result["elementCount"]),
    nonNegativeInt(result["stepCount"]),
  ];
}

const FOCUS_FLAGS = [
  ["userFocusChanged", "focusMoved"],
  ["browserTabChanged", "tabChanged"],
  ["browserFocusChanged", "browserFocus"],
  ["focusChanged", "windowFocus"],
] as const;

function focusOf(result: Fields): (typeof FOCUS_FLAGS)[number][1] | undefined {
  return FOCUS_FLAGS.find(([key]) => result[key] === true)?.[1];
}

type FactSpec =
  | { readonly kind: "none" }
  | { readonly kind: "recording"; readonly active: boolean; readonly counts: CountTuple }
  | { readonly kind: "static"; readonly key: StaticFactKey }
  | {
      readonly kind: "completed";
      readonly completed: number;
      readonly total: number;
      readonly closed: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "counts";
      readonly counts: CountTuple;
      readonly closed: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "listScope";
      readonly apps: boolean;
      readonly windows: boolean;
      readonly displays: boolean;
      readonly tabs: boolean;
      readonly query: string;
    }
  | {
      readonly kind: "wait";
      readonly condKind: string;
      readonly text: string;
      readonly running: boolean;
    }
  | { readonly kind: "headline"; readonly tool: string; readonly running: boolean };

function selectRequestFactSpec(call: Call, args: Fields, hasTarget: boolean): FactSpec {
  switch (call.name) {
    case "macuse_list":
      return call.args.kind === "cut"
        ? { kind: "static", key: "requestMacTargets" }
        : {
            kind: "listScope",
            apps: args["includeApps"] !== false,
            windows: args["includeWindows"] !== false,
            displays: args["includeDisplays"] === true,
            tabs: args["includeBrowserTabs"] === true,
            query: sanitizeInline(args["query"]),
          };
    case "macuse_reset":
      if (call.args.kind === "cut") {
        return { kind: "static", key: "requestMacuseSession" };
      }
      return {
        kind: "static",
        key: args["restart"] === true ? "requestRestartHelper" : "requestResetSession",
      };
    case "macuse_wait": {
      const { condKind, text } = conditionSpecOf(args["condition"]);
      return { kind: "wait", condKind, text, running: call.status !== "done" };
    }
    case "macuse_observe":
      return hasTarget ? { kind: "none" } : { kind: "static", key: "requestMacScreen" };
    case "macuse_act":
      if (call.args.kind === "cut") {
        return { kind: "static", key: "factActionDetailsTruncated" };
      }
      return hasTarget ? { kind: "none" } : { kind: "static", key: "requestMacActions" };
    default:
      return { kind: "headline", tool: call.name, running: call.status !== "done" };
  }
}

function selectFactSpec(
  call: Call,
  args: Fields,
  result: Fields,
  reason: Failure | undefined,
  hasTarget: boolean,
  itemCount: number,
  truncated: boolean,
): FactSpec {
  const counts = countTuple(result);
  const closed = result["observationSkipped"] === "window_closed";
  if (call.name.startsWith("macuse_record_") && typeof result["active"] === "boolean") {
    return { kind: "recording", active: result["active"], counts };
  }
  if (result["matched"] === true) {
    return {
      kind: "static",
      key:
        record(result["matchedCondition"])["kind"] === "window_absent"
          ? "factWindowClosed"
          : "factConditionMet",
    };
  }
  if (
    call.name === "macuse_reset" &&
    call.status === "done" &&
    result["isError"] !== true &&
    reason === undefined
  ) {
    return { kind: "static", key: "factClearedSnapshots" };
  }
  if (typeof result["completedCount"] === "number" && typeof result["totalCount"] === "number") {
    return {
      kind: "completed",
      completed: result["completedCount"],
      total: result["totalCount"],
      closed,
      truncated,
    };
  }
  if (counts.some((count) => count !== null) || closed) {
    return { kind: "counts", counts, closed, truncated };
  }
  if (itemCount === 0) {
    return selectRequestFactSpec(call, args, hasTarget);
  }
  return truncated ? { kind: "static", key: "factActionDetailsTruncated" } : { kind: "none" };
}

function factSpecMessage(
  spec: FactSpec,
  targetSpec: TargetSpec = NO_TARGET,
  metadata = "",
): MessageData | undefined {
  const { kind, arg } = targetSpec;
  switch (spec.kind) {
    case "none":
      return hasTargetSpec(targetSpec) || metadata !== ""
        ? messages.message("contextFact", kind, arg, null, metadata)
        : undefined;
    case "recording":
      return messages.message("contextRecording", kind, arg, spec.active, metadata, ...spec.counts);
    case "static":
      return messages.message("contextFact", kind, arg, spec.key, metadata);
    case "completed":
      return messages.message(
        "contextCompleted",
        kind,
        arg,
        spec.completed,
        spec.total,
        spec.closed,
        spec.truncated,
        metadata,
      );
    case "counts":
      return messages.message(
        "contextCounts",
        kind,
        arg,
        spec.closed,
        spec.truncated,
        metadata,
        ...spec.counts,
      );
    case "listScope":
      return messages.message(
        "contextListScope",
        kind,
        arg,
        spec.apps,
        spec.windows,
        spec.displays,
        spec.tabs,
        spec.query,
      );
    case "wait":
      return messages.message(
        "contextWait",
        kind,
        arg,
        spec.condKind,
        spec.text,
        spec.running,
        metadata,
      );
    case "headline":
      return messages.message("contextHeadline", kind, arg, spec.tool, spec.running, metadata);
  }
}

function recordingNoticeOf(result: Fields): MessageData | undefined {
  if (result["stopReason"] !== "disconnect") {
    return;
  }
  const previousHost = cleanInline(result["recordingHostId"]);
  const currentHost = cleanInline(result["hostId"]);
  if (previousHost !== "" && currentHost !== "" && previousHost !== currentHost) {
    return messages.message("disconnectedAcrossHosts", previousHost, currentHost);
  }
  return messages.message(
    result["recordingHostId"] === undefined ? "disconnected" : "disconnectedFromHost",
  );
}

type StepStatus = "done" | "failed" | "unconfirmed" | "pending" | "queued" | "notRun";

export interface Detail {
  target: string;
  facts: string;
  image: ReturnType<typeof savedImage>;
  focus: ReturnType<typeof focusOf>;
  reason: Failure | undefined;
  waitTimeout: boolean;
  recordingNotice: string | undefined;
  notSent: boolean;
  truncatedActions: boolean;
  items: {
    index: number;
    kind: string;
    object: string;
    status: StepStatus;
  }[];
}

function isWaitKind(kind: string): boolean {
  return kind === "wait" || kind === "page_wait";
}

function isWaitTimeout(
  call: Call,
  reason: Failure | undefined,
  actions: readonly Fields[],
  steps: readonly Fields[],
  completed: number,
): boolean {
  if (reason !== "timeout") {
    return false;
  }
  if (call.name === "macuse_wait") {
    return true;
  }
  const count = Math.max(actions.length, steps.length);
  for (let index = 0; index < count; index += 1) {
    const step = steps[index];
    if (
      step !== undefined &&
      !stepUnknown(step) &&
      index >= completed &&
      (stepFailed(step) || step["status"] !== "ok")
    ) {
      return isWaitKind(actionKindOf(actions[index] ?? step));
    }
  }
  if (count === 0) {
    return false;
  }
  for (let index = 0; index < count; index += 1) {
    if (!isWaitKind(actionKindOf(actions[index] ?? steps[index] ?? {}))) {
      return false;
    }
  }
  return true;
}

function contextOf(call: Call) {
  const args = argsOf(call);
  const result = evidence(call);
  const targetSpec = targetSpecOf(args, result);
  const steps = rows(result["steps"]);
  const actions = actionsOf(args);
  const reason = reasonOf(call, result, steps);
  const focus = focusOf(result);
  const truncatedActions = call.name === "macuse_act" && call.args.kind === "cut";
  const image = savedImage(result, call.subject);
  const completed = typeof result["completedCount"] === "number" ? result["completedCount"] : 0;
  const itemCount = Math.max(actions.length, steps.length);
  const factSpec = selectFactSpec(
    call,
    args,
    result,
    reason,
    hasTargetSpec(targetSpec),
    itemCount,
    truncatedActions,
  );
  return {
    result,
    actions,
    steps,
    targetSpec,
    factSpec,
    image,
    focus,
    reason,
    waitTimeout: isWaitTimeout(call, reason, actions, steps, completed),
    recordingNotice: recordingNoticeOf(result),
    notSent: showNotSent(call, reason, result, steps),
    truncatedActions,
    completed,
  };
}

export function cardDescription(call: Call): MessageData | undefined {
  const ctx = contextOf(call);
  const recover = recoveryKey(ctx);
  if (recover !== undefined) {
    return messages.message(recover);
  }
  if (ctx.recordingNotice !== undefined) {
    return ctx.recordingNotice;
  }
  if (ctx.focus !== undefined) {
    return messages.message(ctx.focus);
  }
  return factSpecMessage(ctx.factSpec, ctx.targetSpec, ctx.image?.metadata ?? "");
}

type CallContext = ReturnType<typeof contextOf>;

function stepStatus(
  step: Fields | undefined,
  index: number,
  ctx: CallContext,
  state: ReturnType<typeof stepStateOf>,
): StepStatus {
  if (stepUnknown(step)) {
    return "unconfirmed";
  }
  if (stepFailed(step)) {
    return "failed";
  }
  if (
    step?.["status"] === "ok" ||
    index < ctx.completed ||
    (step === undefined && state.succeeded)
  ) {
    return "done";
  }
  if (step !== undefined) {
    return "failed";
  }
  if (state.missingOutcomes) {
    return "unconfirmed";
  }
  if (state.running && index === ctx.steps.length) {
    return "pending";
  }
  return state.live ? "queued" : "notRun";
}

function stepStateOf(call: Call, ctx: CallContext) {
  const live =
    ctx.reason === undefined &&
    (call.status === "running" || call.status === "pending" || call.status === "parked");
  const running = live && call.status === "running" && call.parked !== true;
  // Contact can be lost after any prefix. Missing results do not prove a step never ran.
  const notSentBeforeStart = notDispatched(ctx.result, ctx.steps, undefined);
  const contradicted = contradictedNotDispatched(ctx.result, ctx.steps);
  const missingOutcomes =
    call.status === "interrupted" ||
    ctx.reason === "interrupted" ||
    ctx.reason === "unknown" ||
    contradicted ||
    (ctx.steps.length === 0 && ctx.reason !== undefined && !notSentBeforeStart);
  const succeeded =
    call.status === "done" &&
    ctx.reason === undefined &&
    !contradicted &&
    !isPartialBatch(ctx.result, ctx.actions.length);
  return { live, running, missingOutcomes, succeeded };
}

export function detailOf(call: Call, t: MacuseTranslator = messages): Detail {
  const ctx = contextOf(call);
  const target = renderTarget(ctx.targetSpec, t);
  const fact = factSpecMessage(ctx.factSpec);
  const state = stepStateOf(call, ctx);
  const items = Array.from(
    { length: Math.max(ctx.actions.length, ctx.steps.length) },
    (_, index) => {
      const step = ctx.steps[index];
      const spec = actionSpec(ctx.actions[index] ?? step ?? {}, NO_TARGET);
      return {
        index,
        kind: spec.kind,
        object: renderObjectSpec(spec.object, t),
        status: stepStatus(step, index, ctx, state),
      };
    },
  );
  return {
    target,
    items,
    facts: fact === undefined ? "" : t.render(fact),
    image: ctx.image,
    focus: ctx.focus,
    reason: ctx.reason,
    waitTimeout: ctx.waitTimeout,
    recordingNotice: ctx.recordingNotice === undefined ? undefined : t.render(ctx.recordingNotice),
    notSent: ctx.notSent,
    truncatedActions: ctx.truncatedActions,
  };
}
