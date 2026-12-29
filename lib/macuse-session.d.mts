import type { JsonObject } from "@earendil-works/pi-ai";

export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type MacuseStructuredContent = JsonObject & {
  tool: string;
  isError: boolean;
  error: (JsonObject & { message: string }) | null;
  dispatched: boolean | null;
  outcome: "not_dispatched" | "unknown" | null;
  steps: JsonObject[];
  completedCount: number | null;
  totalCount: number | null;
  savedImage: JsonObject | null;
  image?: Extract<Content, { type: "image" }>;
};

export type MacuseResult = {
  content: Content[];
  isError: boolean;
  details: { macuse: Record<string, unknown> };
  structuredContent: MacuseStructuredContent;
};

export function failureResult(
  tool: string,
  message: string,
  outcome: NonNullable<MacuseStructuredContent["outcome"]>,
  actionCount?: number | null,
  code?: string,
): MacuseResult;

export type SessionCallOptions = {
  cwd?: string | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** Local interactive input only. Return undefined to cancel without filling. */
  requestCode?: (host: string, signal: AbortSignal) => Promise<string | undefined>;
};

export type SessionNativeClient = {
  call: (
    method: string,
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<unknown>;
  reset: (options?: { restart?: boolean }) => Promise<{ cleared?: number; restarted?: boolean }>;
  stop: () => Promise<void>;
  status: () => {
    running: boolean;
    launchError?: string;
    bundlePath?: string;
    signingMode?: string;
    pid?: number;
    transport?: "stdio" | "socket";
    sharedDaemon?: boolean;
    activeRequests: number;
  };
};

export type SessionOptions = {
  cwd?: string | undefined;
  nativeClient?: SessionNativeClient;
  idleTimeoutMs?: number | undefined;
  promptOnFirstUse?: boolean | undefined;
};

export class MacuseSession {
  readonly cwd: string;
  constructor(options?: SessionOptions);
  /** Dispatches a native tool, including workflow recording in the owned helper session. */
  callTool(tool: string, input?: unknown, options?: SessionCallOptions): Promise<MacuseResult>;
  reset(input?: { restart?: boolean | undefined }): Promise<MacuseResult>;
  status(): { native: ReturnType<SessionNativeClient["status"]> };
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
