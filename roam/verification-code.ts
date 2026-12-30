import {
  type Context,
  NO_THING,
  type PersonId,
  ShareList,
  type Watchable,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import type { DurableContext, MacuseDurableOptions } from "../lib/durable/types.d.mts";

// Official Roam 1.12.0 has neither the export nor its types.
type SecretPrompt = (
  args: { to: PersonId[]; title: string; description: string; inputMode: "numeric" },
  context: Context,
) => Promise<{ kind: "answered"; value: string } | { kind: "declined" | "expired" | "closed" }>;

function supportsSecrets(worker: object): worker is { promptSecretAsAgents: SecretPrompt } {
  return "promptSecretAsAgents" in worker && typeof worker.promptSecretAsAgents === "function";
}

function isContext(context?: DurableContext): context is Context {
  return context !== undefined && "value" in context && typeof context.value === "function";
}

function safeHost(host: string): string {
  const sanitized = host.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  const name = sanitized === "" ? "verified site" : sanitized;
  // Keep the domain and port visible even with a long subdomain.
  const chars = Array.from(name);
  return chars.length > 96 ? `…${chars.slice(-95).join("")}` : name;
}

function codeEntryUnavailable(reason: string): Error {
  return Object.assign(
    new Error(
      `${reason} Have the user enter the code directly on the verified site, never in chat.`,
    ),
    { code: "code_entry_unavailable" },
  );
}

async function readOnce<R>(list: Watchable<{ readonly rows: readonly R[] }>, ctx: Context) {
  const watched = await list.watch(ctx);
  try {
    return watched.value.rows;
  } finally {
    await watched.stop();
  }
}

// ShareList computes each listed person's effective role and drops "none" overrides.
// Normal session workers cannot read unmanaged Group.members (and expanding managed
// groups could re-introduce a direct "none" override and fail the whole prompt).
function recipients(context: Context): Promise<PersonId[]> {
  return chord(async (ctx) => {
    if (ctx.principal?.kind !== "worker") {
      return [];
    }
    const share = await ctx.get(ShareList, { workspace: ctx.principal.session, thing: NO_THING });
    const rows = await readOnce(share.list, ctx);
    const people = new Set<PersonId>();
    for (const { party, role } of rows) {
      if (
        party.kind === "person" &&
        (role === "participant" || role === "editor" || role === "admin")
      ) {
        people.add(party.person);
      }
    }
    return [...people];
  }, context);
}

export function roamCodeRequester(worker: object): MacuseDurableOptions["requestCode"] {
  if (!supportsSecrets(worker)) {
    return;
  }
  return async function requestRoamVerificationCode(host, signal, context) {
    if (!isContext(context)) {
      throw codeEntryUnavailable("Roam private code entry requires an active worker context.");
    }
    const combined =
      context.abortSignal === undefined ? signal : AbortSignal.any([context.abortSignal, signal]);
    const aborted = () => combined.aborted;
    if (aborted()) {
      return;
    }
    const callContext = withAbortSignal(combined, context);
    let to: PersonId[];
    try {
      to = await recipients(callContext);
    } catch {
      throw codeEntryUnavailable("Roam could not read who can answer the private code prompt.");
    }
    if (aborted()) {
      return;
    }
    if (to.length === 0) {
      throw codeEntryUnavailable(
        "No directly shared participants can answer a private code prompt.",
      );
    }
    let outcome: Awaited<ReturnType<SecretPrompt>>;
    try {
      outcome = await worker.promptSecretAsAgents(
        {
          to,
          title: `Sign-in code: ${safeHost(host)}`,
          description:
            "Enter the numeric verification code here. It goes directly to the sign-in field and is never saved to the transcript.",
          inputMode: "numeric",
        },
        callContext,
      );
    } catch {
      throw codeEntryUnavailable("Roam could not open the private code prompt.");
    }
    switch (outcome.kind) {
      case "answered":
        return outcome.value;
      case "declined":
        throw codeEntryUnavailable("The private code prompt was declined.");
      case "expired":
        throw codeEntryUnavailable("The private code prompt expired.");
      case "closed":
        throw codeEntryUnavailable("The private code prompt was closed.");
      default:
        throw codeEntryUnavailable("Roam returned an unrecognized private code prompt response.");
    }
  };
}
