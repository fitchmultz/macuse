import type { Readable, Writable } from "node:stream";
export const HELPER_BUNDLE_ID: string;
export interface HelperSession {
  input: Readable;
  output: Writable;
  transport: "socket" | "stdio";
  sharedDaemon?: boolean;
  pid?: number;
  setPid?: (pid: number) => void;
  setReferenced: (active: boolean) => void;
  close: () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
}
export function terminateHelperPid(pid: number | undefined, signal?: AbortSignal): Promise<void>;
export function daemonSocketPath(appPath: string): string;
export function connectDaemon(
  path: string,
  signal: AbortSignal,
): Promise<HelperSession | undefined>;
/** Install or reuse the verified helper at its stable bundle path. */
export function ensureHelperBundle(signal?: AbortSignal): Promise<{
  appPath: string;
  bundleId: string;
  signingMode: "release" | "configured";
  buildTag: string;
}>;
export function launchHelperSession(
  appPath: string,
  options?: {
    stdio?: boolean;
    isolated?: boolean;
    signal?: AbortSignal;
    promptOnFirstUse?: boolean;
  },
): Promise<HelperSession>;
