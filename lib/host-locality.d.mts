export function isNativeMacosArm64(platform?: string, arch?: string): boolean;
export function resolveHostId(options?: {
  hostId?: string | undefined;
  stateDir?: string | undefined;
}): string;
export type ExecutionTarget = {
  readonly id: string;
  readonly os?: string | undefined;
  readonly arch?: string | undefined;
};
export function isLocalExecutionEnv(env: Partial<ExecutionTarget> | undefined): boolean;
export function validateLocalCwd(
  cwd: unknown,
): { readonly ok: true; readonly cwd: string } | { readonly ok: false; readonly message: string };

export const SNAPSHOT_RETENTION_LIMIT: 64;
export function addBoundedSnapshot(snapshots: Set<string>, id: string): void;
export function extractMintedSnapshotIds(result: unknown): string[];
export function extractSnapshotIds(args: unknown): string[];
export function hasHostHandles(args: unknown): boolean;
export function compactHostProvenance(
  runtime: { hostId: string; runtimeId: string },
  toolCallId: string,
  isError: boolean,
): { hostId: string; runtimeId: string; toolCallId: string; isError: boolean };

export type TargetCheck<T> =
  | { args: T }
  | { code: "wrong_host" | "stale_snapshot"; message: string };

export type RuntimeTargets = {
  readonly recordResult: (result: Record<string, unknown>, request?: unknown) => void;
  readonly checkCall: {
    <T>(
      tool: string,
      args: T & Record<string, unknown> & { browserId?: string },
    ): TargetCheck<T & { browserId?: string }>;
    <T>(tool: string, args: T): TargetCheck<T>;
  };
};

export function targetMetadata(
  result: Record<string, unknown>,
  args: unknown,
): Record<string, unknown>;
export function checkRuntimeCall<T>(
  state: { liveSnapshots: Set<string>; observedTargets?: RuntimeTargets | undefined },
  tool: string,
  args: T,
): TargetCheck<T>;
export function createRuntimeTargets(
  reason: "migrated" | "restarted",
  fromHostId?: string | null,
): RuntimeTargets;
export function listRequestsPrompt(params: unknown): boolean;
