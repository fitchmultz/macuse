export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type MacuseResult = {
  content: Content[];
  isError: boolean;
  details: { macuse: Record<string, unknown> };
};

export type SessionCallOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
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
    bundlePath?: string;
    signingMode?: string;
    pid?: number;
    activeRequests: number;
  };
};

export type SessionAuxiliary = {
  callTool: (
    tool: string,
    input?: Record<string, unknown>,
    options?: SessionCallOptions,
  ) => Promise<MacuseResult>;
  stop: () => Promise<void>;
  status: () => unknown;
};

export type SessionOptions = {
  cwd?: string | undefined;
  nativeClient?: SessionNativeClient;
  auxiliaryRuntime?: SessionAuxiliary;
};

export class MacuseSession {
  readonly cwd: string;
  constructor(options?: SessionOptions);
  callTool(tool: string, input?: unknown, options?: SessionCallOptions): Promise<MacuseResult>;
  reset(input?: { restart?: boolean | undefined }): Promise<MacuseResult>;
  status(): { native: ReturnType<SessionNativeClient["status"]>; auxiliary: unknown };
  stop(): Promise<void>;
}
