export function isNativeMacosArm64(platform?: string, arch?: string): boolean;
export function resolveHostId(options?: {
  hostId?: string | undefined;
  stateDir?: string | undefined;
}): string;
export function isLocalExecutionEnv(env: { readonly id?: string | undefined } | undefined): boolean;
export function validateLocalCwd(
  cwd: unknown,
): { readonly ok: true; readonly cwd: string } | { readonly ok: false; readonly message: string };

export type HostHandleRefs = {
  isPageBatch: boolean;
  snapshotIds: string[];
  windowSelectors: {
    windowId: number;
    pid?: number;
    app?: string;
    windowTitle?: string;
    snapshotId?: string;
    hasSnapshotId: boolean;
  }[];
  pids: number[];
  pidSelectors: { pid: number; snapshotId?: string; hasSnapshotId: boolean }[];
  displayIds: number[];
  linkedPageSelectors: {
    browserId?: string;
    tabId?: string;
    isPageOpen: boolean;
    isReadOnlyPageStep: boolean;
  }[];
  windowPageSelectors: {
    windowId: number;
    tabId?: string;
    tabIndex?: number;
    snapshotId?: string;
    isReadOnlyPageStep: boolean;
  }[];
  nativeTabSelectors: {
    app?: string;
    pid?: number;
    snapshotId?: string;
    tabId?: string;
    tabIndex?: number;
  }[];
};

export function extractHostHandleRefs(tool: string, params: unknown): HostHandleRefs;
export function inspectHostHandleRefs(
  tool: string,
  params: unknown,
): {
  readonly hasSnapshotRef: boolean;
  readonly hasHostNumericRef: boolean;
  readonly omitsBrowserIdOnPageAct: boolean;
};

export type VerifiedHostTarget = {
  readonly ok: true;
  readonly resolvedBrowserId?: string;
  readonly resolvedWindowId?: number;
};

export type ObservedHostTargets = {
  invalidateClosedTabs: (structuredContent: unknown) => void;
  recordResult: (
    structuredContent: unknown,
    options?: {
      isObserve?: boolean;
      fromObserve?: boolean;
      fromReadOnlyPageAct?: boolean;
      createdLinkedTab?: boolean;
    },
  ) => void;
  hasProvenanceFor: (
    refs: HostHandleRefs,
    options?: { isObserve?: boolean },
  ) => VerifiedHostTarget | { readonly ok: false; readonly reason: string };
};

export type HostNumericIds = {
  windowIds: number[];
  pids: number[];
  displayIds: number[];
  tabIds: string[];
  browserIds: string[];
};
export function observedHostNumericIds(structuredContent: unknown): HostNumericIds;
export function extractMintedSnapshotIds(structuredContent: unknown): string[];
export function extractUsedIds(tool: string, args: unknown): HostNumericIds;
export function compactHostProvenance(structuredContent: unknown): Record<string, unknown>;
export type HostTargetOptions = {
  priorHostNumericIds?: { [K in keyof HostNumericIds]?: Iterable<HostNumericIds[K][number]> };
  priorHostBrowserIds?: Iterable<string>;
  priorHostTabIds?: Iterable<string>;
  priorHostIdsOverflowed?: boolean;
};
export function createObservedHostTargets(options?: HostTargetOptions): ObservedHostTargets;
export function pinVerifiedTarget<T>(args: T, target: VerifiedHostTarget | undefined): T;
export function listRequestsPrompt(params: unknown): boolean;
