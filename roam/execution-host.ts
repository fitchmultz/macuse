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
type Machine = Location["machine"];
export type VerifiedHosts = ReadonlyMap<Machine, string>;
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
  let stdout = "";
  const result = await env
    .exec(
      ["/usr/bin/uname", "-sm"],
      {
        timeout: 5,
        onOutput: (chunk, _, { stream }) => {
          if (stream === "stdout") {
            stdout += chunk;
          }
        },
      },
      ctx,
    )
    .catch(() => undefined);
  ctx.abortSignal?.throwIfAborted();
  const name = stdout.trim();
  if (result?.ok !== true || result.value.exitCode !== 0 || !/^\S+\s+\S+$/u.test(name)) {
    return "unknown";
  }
  return /^Darwin\s+arm64$/u.test(name) ? "supported" : "unsupported";
}

export async function probeHosts(
  open: Pick<OpenHarness, "env">,
  locations: Locations,
  previous: VerifiedHosts,
  ctx: Context,
  onProbed?: (machine: Machine, id: string | undefined) => void,
): Promise<VerifiedHosts> {
  const unique = new Map(Object.values(locations).map((location) => [location.machine, location]));
  const probes = await Promise.allSettled(
    [...unique.values()].map(async (location) => {
      const env = await open.env(location, ctx).catch(() => undefined);
      ctx.abortSignal?.throwIfAborted();
      // A transient lookup failure preserves the same machine's last verified identity only.
      let id: string | undefined;
      if (env === undefined) {
        id = previous.get(location.machine);
      } else {
        const platform = await probePlatform(env, ctx);
        if (
          platform === "supported" ||
          (platform === "unknown" && previous.get(location.machine) === env.id)
        ) {
          id = env.id;
        }
      }
      onProbed?.(location.machine, id);
      return id === undefined ? undefined : ([location.machine, id] as const);
    }),
  );
  return new Map(
    probes.flatMap((probe) =>
      probe.status === "fulfilled" && probe.value !== undefined ? [probe.value] : [],
    ),
  );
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
