import type { Readable, Writable } from "node:stream";
export const HELPER_BUNDLE_ID: string;
export interface HelperSession {
  input: Readable;
  output: Writable;
  transport: "socket" | "stdio";
  setReferenced: (active: boolean) => void;
  close: () => Promise<void>;
}
/** Install or reuse the verified helper at its stable bundle path. */
export function ensureHelperBundle(signal?: AbortSignal): Promise<{
  appPath: string;
  bundleId: string;
  signingMode: string;
}>;
export function launchHelperSession(
  appPath: string,
  options?: { stdio?: boolean; signal?: AbortSignal; promptOnFirstUse?: boolean },
): Promise<HelperSession>;
