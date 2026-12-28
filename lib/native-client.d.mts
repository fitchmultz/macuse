export declare const MAX_RPC_FRAME_BYTES: number;
export interface NativeCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface NativeStatus {
  running: boolean;
  launchError?: string;
  activeRequests: number;
  bundlePath?: string;
  signingMode?: "release" | "configured";
  pid?: number;
  transport?: "stdio" | "socket";
  sharedDaemon?: boolean;
}
export class NativeRpcError extends Error {
  readonly code: string;
  readonly details: unknown;
  constructor(code: string, message: string, details?: unknown, options?: ErrorOptions);
}
export class NativeClient {
  readonly stdio: boolean;
  constructor(options?: { stdio?: boolean; promptOnFirstUse?: boolean; idleTimeoutMs?: number });
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: NativeCallOptions,
  ): Promise<unknown>;
  reset(options?: { restart?: boolean }): Promise<{ restarted: boolean; cleared?: number }>;
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  status(): NativeStatus;
}
