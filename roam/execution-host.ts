import type { Context } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
  type ExecutionTarget,
  isLocalExecutionEnv,
  isNativeMacosArm64,
} from "../lib/host-locality.mjs";

type Locations = Readonly<Record<string, Location>>;
export type ConversationTarget =
  | { readonly location: undefined; readonly envId: "node:local" }
  | { readonly location: Location; readonly envId: string };

// Official Roam 1.12 does not publish these fields. Reject a known mismatch without running uname.
export function targetMacPlatform({ os, arch }: ExecutionTarget): boolean | undefined {
  if ((os !== undefined && os !== "darwin") || (arch !== undefined && arch !== "arm64")) {
    return false;
  }
  return os === "darwin" && arch === "arm64" ? true : undefined;
}

type PlatformProbe = "supported" | "unsupported" | "unknown";

async function probePlatform(env: ExecutionEnv, ctx: Context): Promise<PlatformProbe> {
  if (env.id === "node:local") {
    return isNativeMacosArm64() && isLocalExecutionEnv(env) ? "supported" : "unsupported";
  }
  const platform = targetMacPlatform(env);
  if (platform !== undefined) {
    return platform ? "supported" : "unsupported";
  }
  const output: { stdout: string | undefined } = { stdout: "" };
  let result;
  try {
    result = await env.exec(
      ["/usr/bin/uname", "-sm"],
      {
        // A cold SSH command also has to connect and start the pi-env daemon.
        timeout: 25,
        onOutput: (chunk, _, { stream }) => {
          const { stdout } = output;
          if (stream === "stdout" && stdout !== undefined) {
            output.stdout = chunk.length <= 256 - stdout.length ? stdout + chunk : undefined;
          }
        },
      },
      ctx,
    );
  } catch {
    result = undefined;
  }
  ctx.abortSignal?.throwIfAborted();
  const name = output.stdout?.trim();
  if (
    name === undefined ||
    result?.ok !== true ||
    result.value.exitCode !== 0 ||
    !/^\S+\s+\S+$/u.test(name)
  ) {
    return "unknown";
  }
  return /^Darwin\s+arm64$/u.test(name) ? "supported" : "unsupported";
}

export async function probeHost(
  open: Pick<OpenHarness, "env">,
  location: Location,
  previousId: string | undefined,
  ctx: Context,
): Promise<{ id: string | undefined; retry: boolean }> {
  let env;
  try {
    env = await open.env(location, ctx);
  } catch {
    env = undefined;
  }
  ctx.abortSignal?.throwIfAborted();
  if (env === undefined) {
    return { id: previousId, retry: true };
  }
  const platform = await probePlatform(env, ctx);
  const retry = platform === "unknown";
  // An inconclusive platform probe only preserves the same environment on this machine.
  const id = platform === "supported" || (retry && previousId === env.id) ? env.id : undefined;
  return { id, retry };
}

export async function includeInheritedLocations(
  open: Pick<OpenHarness, "location">,
  configured: Locations,
  targets: ReadonlyMap<ConversationKey, ConversationTarget>,
  ctx: Context,
): Promise<Locations> {
  // The location watch lists explicit choices. A running conversation can inherit another's.
  const inherited = [...targets].filter(([key]) => configured[key] === undefined);
  const resolved = await Promise.allSettled(
    inherited.map(async ([key, target]) => {
      const location = await open.location(key, ctx).catch(() => target.location);
      return location === undefined ? undefined : ([key, location] as const);
    }),
  );
  return {
    ...configured,
    ...Object.fromEntries(
      resolved.flatMap((entry) =>
        entry.status === "fulfilled" && entry.value !== undefined ? [entry.value] : [],
      ),
    ),
  };
}
