import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import type { Content, MacuseSession, MacuseStructuredContent } from "../macuse-session.mjs";
import type { ToolSpec } from "../tools.mjs";

export type DurableContext = {
  readonly abortSignal?: AbortSignal | undefined;
};

export type DurableExecutionEnv = {
  readonly id: string;
  readonly cwd: string;
};

export type MacuseStoreState = { storeId: string | null };

export type MacuseLocalityState = {
  hostId: string | null;
  runtimeId: string | null;
  envId: string | null;
  observedOnRuntimeId: string | null;
  activeRecordingRuntimeId: string | null;
  activeRecordingSessionId: string | null;
  activeRecordingConversationId: string | null;
  activeRecordingHostId: string | null;
  migratedFromHostId: string | null;
  migratedFromRuntimeId: string | null;
  hostTransitionCount: number;
  priorHostWindowIds: number[];
  priorHostPids: number[];
  priorHostDisplayIds: number[];
  priorHostTabIds: string[];
  priorHostBrowserIds: string[];
  priorHostIdsOverflowed: boolean;
  currentHostWindowIds: number[];
  currentHostPids: number[];
  currentHostDisplayIds: number[];
  currentHostTabIds: string[];
  currentHostBrowserIds: string[];
  currentHostIdsOverflowed: boolean;
};

export type DurableDocDefinition<T extends JsonObject = JsonObject> = {
  readonly kind: string;
  readonly version: number;
  readonly initial: () => T;
  readonly checkpointWhen: () => boolean;
} & (
  | { readonly scope: "session" }
  | { readonly scope: "conversation"; readonly history: "latest"; readonly fork: "current" }
);

export type DurableDoc<T extends JsonObject = JsonObject> = {
  readonly definition?: {
    readonly kind: string;
    readonly version?: number;
    readonly scope?: string;
    readonly initial?: () => T;
  };
  readonly kind?: string;
};

export type DurableTx<TConversationId = unknown, TDoc = DurableDoc<MacuseLocalityState>> = {
  readonly doc: {
    (token: DurableDoc<MacuseStoreState>): Promise<MacuseStoreState>;
    (token: TDoc, id: TConversationId): Promise<MacuseLocalityState>;
  };
};

export type DurableToolExecutionApi<
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc<MacuseLocalityState>,
> = {
  readonly conversationId: TConversationId;
  readonly taskId?: unknown;
  readonly callId?: string | undefined;
  readonly env?: DurableExecutionEnv | undefined;
  readonly snapshot?: {
    (
      token: DurableDoc<MacuseStoreState>,
      context: TContext,
    ): Promise<Readonly<MacuseStoreState> | undefined>;
    (
      token: TDoc,
      id: TConversationId,
      context: TContext,
    ): Promise<Readonly<MacuseLocalityState> | undefined>;
  };
  readonly commit?: <T>(
    change: (tx: DurableTx<TConversationId, TDoc>) => T | Promise<T>,
    context: TContext,
  ) => Promise<T>;
  readonly memo?: <T extends JsonValue>(key: string, value: T, context: TContext) => Promise<T>;
};

export type DurableToolDetails = {
  readonly macuse: JsonObject;
};

export type DurableToolExecutionResult = {
  readonly output: Content[];
  readonly isError?: boolean;
  readonly structuredOutput?: MacuseStructuredContent;
  readonly details?: DurableToolDetails;
};

export type DurablePromptInput<TContext extends DurableContext = DurableContext> = {
  readonly env?: DurableExecutionEnv | undefined;
  readonly conversationId?: unknown;
  readonly read?: {
    readonly snapshot: (
      token: DurableDoc<MacuseStoreState>,
      context: TContext,
    ) => Promise<Readonly<MacuseStoreState> | undefined>;
  };
};

export type MacuseDurableToolDefinition<
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc<MacuseLocalityState>,
> = {
  readonly name: ToolSpec["name"];
  readonly description: string;
  readonly parameters: ToolSpec["inputSchema"];
  readonly structuredOutputSchema: ToolSpec["outputSchema"];
  readonly constrainedSampling: {
    readonly type: "json_schema";
    readonly strict: "prefer";
  };
  readonly executionMode: "parallel" | "sequential";
  readonly replay: "safe" | "unsafe";
  readonly deferred?: true;
  readonly direct?: true;
  readonly execute: (
    args: unknown,
    api: DurableToolExecutionApi<TContext, TConversationId, TDoc>,
    context: TContext,
  ) => Promise<DurableToolExecutionResult>;
};

export type MacuseDurableTool = MacuseDurableToolDefinition;

export type MacuseDurableSection<TContext extends DurableContext = DurableContext> = {
  readonly key: string;
  readonly render: (
    input: DurablePromptInput<TContext>,
    context: TContext,
  ) => string | undefined | Promise<string | undefined>;
};

export type MacuseDurableExtensionDefinition<
  TTool = MacuseDurableTool,
  TSection = MacuseDurableSection,
> = {
  readonly name: string;
  readonly tools: readonly TTool[];
  readonly sections: readonly TSection[];
};

export type MacuseDurableExtension<
  TTool = MacuseDurableTool,
  TSection = MacuseDurableSection,
> = MacuseDurableExtensionDefinition<TTool, TSection>;

export type MacuseDurablePrimitives<
  TTool = MacuseDurableTool,
  TSection = MacuseDurableSection,
  TExtension = MacuseDurableExtension<TTool, TSection>,
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc<MacuseLocalityState>,
> = {
  readonly defineExtension: (
    definition: MacuseDurableExtensionDefinition<TTool, TSection>,
  ) => TExtension;
  readonly defineTool: (
    definition: MacuseDurableToolDefinition<TContext, TConversationId, TDoc>,
  ) => TTool;
  readonly section: (
    key: string,
    render: (
      input: DurablePromptInput<TContext>,
      context: TContext,
    ) => string | undefined | Promise<string | undefined>,
  ) => TSection;
  readonly defineDoc?: {
    (definition: DurableDocDefinition<MacuseStoreState>): DurableDoc<MacuseStoreState>;
    (definition: DurableDocDefinition<MacuseLocalityState>): TDoc;
  };
};

export type MacuseSessionLike = {
  readonly callTool: MacuseSession["callTool"];
  readonly reset: MacuseSession["reset"];
  readonly status: MacuseSession["status"];
  readonly stop: MacuseSession["stop"];
};

export type MacuseDurableOptions = {
  readonly name?: string | undefined;
  readonly host?: "durable" | "roam" | undefined;
  readonly requireLocalEnv?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly hostId?: string | undefined;
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
  readonly createSession?:
    | ((options: {
        readonly cwd?: string | undefined;
      }) => MacuseSessionLike | Promise<MacuseSessionLike>)
    | undefined;
  readonly requestCode?:
    | ((host: string, signal: AbortSignal) => Promise<string | undefined>)
    | undefined;
};

export type MacuseDurableController = {
  readonly hostId: string;
  readonly runtimeId: string;
  readonly activeConversationIds: () => string[];
  readonly stopConversation: (conversationId: unknown) => Promise<void>;
  readonly stopAll: () => Promise<void>;
};

export type MacuseDurableHandle<TExtension = MacuseDurableExtension> = {
  readonly extension: TExtension;
  readonly controller: MacuseDurableController;
};
