import type { MessagesOf, Translator } from "@earendil-works/pi-roam/v1";
import {
  deCardPack,
  deConditionKeys,
  deMessages,
  deSurfaceKeys,
  deVerbKeys,
} from "./messages-de.ts";
import {
  enCardPack,
  enConditionKeys,
  enMessages,
  enVerbKeys,
  surfaceScopes,
} from "./messages-en.ts";
import { macusePlugin } from "./plugin.ts";

export type CountTuple = readonly [
  apps: number | null,
  windows: number | null,
  tabs: number | null,
  displays: number | null,
  elements: number | null,
  steps: number | null,
];

export type StaticFactKey = keyof typeof enCardPack.facts;

function joinParts(...parts: string[]): string {
  return parts.filter(Boolean).join(" · ");
}

interface LocaleCardPack {
  readonly headline: (object: string, kind: string, running: boolean, count: number) => string;
  readonly plainHeadline: (object: string, kind: string, count: number) => string;
  readonly runSummary: (tool: string, count: number, place: "first" | "later") => string;
  readonly target: (kind: string, arg: string) => string;
  readonly inTarget: (kind: string, arg: string) => string;
  readonly onTarget: (kind: string, arg: string) => string;
  readonly condition: (kind: string, text: string) => string;
  readonly counts: (...values: CountTuple) => string;
  readonly listScope: (
    apps: boolean,
    windows: boolean,
    displays: boolean,
    tabs: boolean,
    query: string,
  ) => string;
  readonly facts: Readonly<Record<StaticFactKey, string>>;
  readonly forPrep: string;
  readonly toPrep: string;
  readonly completedOf: (completed: number, total: number) => string;
}

function buildCardMessages(pack: LocaleCardPack) {
  const {
    headline,
    plainHeadline,
    runSummary,
    target,
    inTarget,
    onTarget,
    condition,
    counts,
    listScope,
    facts,
    forPrep,
    toPrep,
    completedOf,
  } = pack;
  const pickHeadline = (object: string, kind: string, running: boolean, plain: boolean): string =>
    plain ? plainHeadline(object, kind, 1) : headline(object, kind, running, 1);

  return {
    headline,
    plainHeadline,
    headlineWait: (text: string, condKind: string, running: boolean, plain: boolean) =>
      pickHeadline(condition(condKind, text), "wait", running, plain),
    headlineTarget: (
      targetKind: string,
      targetArg: string,
      kind: string,
      running: boolean,
      plain: boolean,
    ) => pickHeadline(target(targetKind, targetArg), kind, running, plain),
    headlineHost: (host: string, kind: string, running: boolean, plain: boolean) =>
      pickHeadline(`${kind === "page_open" ? forPrep : toPrep} ${host}`, kind, running, plain),
    headlineInField: (
      targetArg: string,
      targetKind: string,
      kind: string,
      running: boolean,
      plain: boolean,
    ) => pickHeadline(inTarget(targetKind, targetArg), kind, running, plain),
    headlineAction: (
      advertised: string,
      targetKind: string,
      targetArg: string,
      running: boolean,
      plain: boolean,
    ) => pickHeadline(`${advertised} ${onTarget(targetKind, targetArg)}`, "action", running, plain),
    runSummary,
    target,
    condition,
    actionOn: (advertised: string, targetKind: string, targetArg: string) =>
      `${advertised} ${onTarget(targetKind, targetArg)}`,
    actionIn: inTarget,
    actionFor: (host: string) => `${forPrep} ${host}`,
    actionTo: (host: string) => `${toPrep} ${host}`,
    contextFact: (
      targetKind: string,
      targetArg: string,
      factKey: StaticFactKey | null,
      metadata: string,
    ) => joinParts(target(targetKind, targetArg), factKey === null ? "" : facts[factKey], metadata),
    contextCompleted: (
      targetKind: string,
      targetArg: string,
      completed: number,
      total: number,
      closed: boolean,
      truncated: boolean,
      metadata: string,
    ) =>
      joinParts(
        target(targetKind, targetArg),
        completedOf(completed, total),
        closed ? facts.factWindowClosed : "",
        truncated ? facts.factActionDetailsTruncated : "",
        metadata,
      ),
    contextRecording: (
      targetKind: string,
      targetArg: string,
      active: boolean,
      metadata: string,
      ...reported: CountTuple
    ) =>
      joinParts(
        target(targetKind, targetArg),
        active ? facts.factRecording : facts.factNotRecording,
        counts(...reported),
        metadata,
      ),
    contextCounts: (
      targetKind: string,
      targetArg: string,
      closed: boolean,
      truncated: boolean,
      metadata: string,
      ...reported: CountTuple
    ) =>
      joinParts(
        target(targetKind, targetArg),
        counts(...reported),
        closed ? facts.factWindowClosed : "",
        truncated ? facts.factActionDetailsTruncated : "",
        metadata,
      ),
    contextListScope: (
      targetKind: string,
      targetArg: string,
      apps: boolean,
      windows: boolean,
      displays: boolean,
      tabs: boolean,
      query: string,
    ) => joinParts(target(targetKind, targetArg), listScope(apps, windows, displays, tabs, query)),
    contextWait: (
      targetKind: string,
      targetArg: string,
      condKind: string,
      condText: string,
      running: boolean,
      metadata: string,
    ) =>
      joinParts(
        target(targetKind, targetArg),
        headline(condition(condKind, condText), "wait", running, 1),
        metadata,
      ),
    contextHeadline: (
      targetKind: string,
      targetArg: string,
      tool: string,
      running: boolean,
      metadata: string,
    ) => joinParts(target(targetKind, targetArg), headline("", tool, running, 1), metadata),
  };
}

export const messages = macusePlugin.messages({
  en: { ...buildCardMessages(enCardPack), ...enMessages },
  de: { ...buildCardMessages(deCardPack), ...deMessages },
});

export type MacuseTranslator = Translator<typeof messages.namespace, MessagesOf<typeof messages>>;

export const SURFACE_SCOPES: ReadonlySet<string> = surfaceScopes;
export const MACUSE_VERB_KEYS: readonly string[] = enVerbKeys;
export const MACUSE_DE_VERB_KEYS: readonly string[] = deVerbKeys;
export const MACUSE_CONDITION_KEYS: readonly string[] = enConditionKeys;
export const MACUSE_DE_CONDITION_KEYS: readonly string[] = deConditionKeys;
export const MACUSE_DE_SURFACE_KEYS: readonly string[] = deSurfaceKeys;
