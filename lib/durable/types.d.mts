import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import type { ExecutionTarget } from "../host-locality.mjs";
import type {
  Content,
  MacuseSession,
  MacuseStructuredContent,
  SessionCallOptions,
} from "../macuse-session.mjs";
import type { ToolSpec } from "../tools.mjs";

export type DurableContext = {
  readonly abortSignal?: AbortSignal | undefined;
};

export type DurableExecutionEnv = ExecutionTarget & {
  readonly cwd: string;
};

export type MacuseStoreState = { storeId: string | null };

export type MacuseLocalityState = {
  hostId: string | null;
  runtimeId: string | null;
  activeRecordingRuntimeId: string | null;
  activeRecordingSessionId: string | null;
  activeRecordingConversationId: string | null;
  activeRecordingHostId: string | null;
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

// Durable's overloaded readers distinguish singleton tokens by their definition.
// Do not infer the host's common token or conversation ID from the last (task-family) overload.
type SingletonToken<TDoc, T extends JsonObject, Scope> = NoInfer<TDoc> & {
  readonly definition: Omit<DurableDocDefinition<T>, "checkpointWhen" | "scope"> &
    Scope & {
      readonly checkpointWhen: (...args: never[]) => boolean;
    };
};

export type StoreToken<TDoc> = SingletonToken<
  TDoc,
  MacuseStoreState,
  { readonly scope: "session" }
>;
export type LocalityToken<TDoc> = SingletonToken<
  TDoc,
  MacuseLocalityState,
  { readonly scope: "conversation" } & (
    | { readonly history: "latest"; readonly fork: "current" | "initial" }
    | { readonly history: "rewindable"; readonly fork: "current" | "initial" | "asOf" }
  )
>;

export type DurableTx<TConversationId = unknown, TDoc = DurableDoc> = {
  readonly doc: {
    (token: StoreToken<TDoc>): Promise<MacuseStoreState>;
    (token: LocalityToken<TDoc>, id: NoInfer<TConversationId>): Promise<MacuseLocalityState>;
  };
};

export type DurableToolExecutionApi<
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc,
> = {
  readonly conversationId: TConversationId;
  readonly taskId?: unknown;
  readonly callId?: string | undefined;
  readonly env?: DurableExecutionEnv | undefined;
  readonly snapshot?: {
    (token: StoreToken<TDoc>, context: TContext): Promise<Readonly<MacuseStoreState> | undefined>;
    (
      token: LocalityToken<TDoc>,
      id: NoInfer<TConversationId>,
      context: TContext,
    ): Promise<Readonly<MacuseLocalityState> | undefined>;
  };
  readonly commit?: <T>(
    change: (tx: DurableTx<NoInfer<TConversationId>, TDoc>) => T | Promise<T>,
    context: TContext,
  ) => Promise<T>;
  readonly memo?: <T extends JsonValue>(key: string, value: T, context: TContext) => Promise<T>;
};

export type DurableToolDetails = {
  readonly macuse: JsonObject;
};

export type DurableToolOutcome = {
  readonly structuredOutput: JsonValue | undefined;
  readonly details: JsonValue | undefined;
};

export type MacuseToolSubject = { readonly savedImagePath?: string };

export type DurableToolExecutionResult = {
  readonly output: Content[];
  readonly isError?: boolean;
  readonly structuredOutput?: MacuseStructuredContent;
  readonly details?: DurableToolDetails;
};

export type DurableDocumentReader<
  TContext extends DurableContext | undefined = DurableContext,
  TDoc = DurableDoc,
> = {
  readonly snapshot: (
    token: StoreToken<TDoc>,
    context: TContext,
  ) => Promise<Readonly<MacuseStoreState> | undefined>;
};

export type DurablePromptInput<
  TContext extends DurableContext = DurableContext,
  TDoc = DurableDoc,
> = {
  readonly env?: DurableExecutionEnv | undefined;
  readonly conversationId?: unknown;
  readonly read?: DurableDocumentReader<TContext, TDoc>;
};

export type MacuseDurableToolDefinition<
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc,
  TResult = DurableToolExecutionResult,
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
  readonly subject?: (args: unknown, outcome?: DurableToolOutcome) => MacuseToolSubject;
  readonly execute: (
    args: unknown,
    api: DurableToolExecutionApi<TContext, TConversationId, TDoc>,
    context: TContext,
  ) => Promise<TResult>;
};

export type MacuseDurableTool = MacuseDurableToolDefinition;

export type MacuseDurableSection<
  TContext extends DurableContext = DurableContext,
  TDoc = DurableDoc,
> = {
  readonly key: string;
  readonly render: (
    input: DurablePromptInput<TContext, TDoc>,
    context: TContext,
  ) => string | undefined | Promise<string | undefined>;
};

export type MacuseDurableExtensionDefinition<
  TTool = MacuseDurableTool,
  TSection = MacuseDurableSection,
> = {
  readonly name: string;
  readonly namespace?: { readonly name: string; readonly description: string };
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
  TDoc = DurableDoc,
> = {
  readonly defineExtension: (
    definition: MacuseDurableExtensionDefinition<TTool, TSection>,
  ) => TExtension;
  // Registration only needs the common result fields. Durable and Pi disagree
  // on readonly JSON arrays in the optional program and UI channels.
  readonly defineTool: (
    definition: MacuseDurableToolDefinition<
      TContext,
      TConversationId,
      TDoc,
      Pick<DurableToolExecutionResult, "output" | "isError">
    >,
  ) => TTool;
  readonly section: (
    key: string,
    render: (
      input: DurablePromptInput<TContext, TDoc>,
      context: TContext,
    ) => string | undefined | Promise<string | undefined>,
  ) => TSection;
  readonly defineDoc?: {
    (
      definition: DurableDocDefinition<MacuseStoreState> & { readonly scope: "session" },
    ): StoreToken<TDoc>;
    (
      definition: DurableDocDefinition<MacuseLocalityState> & { readonly scope: "conversation" },
    ): LocalityToken<TDoc>;
  };
};

export type DurableSessionCallOptions = SessionCallOptions & {
  readonly env?: DurableExecutionEnv | undefined;
};

export type MacuseSessionLike = Pick<MacuseSession, "stop"> & {
  readonly callTool: (
    tool: string,
    input?: unknown,
    options?: DurableSessionCallOptions,
  ) => ReturnType<MacuseSession["callTool"]>;
};

export type MacuseDurableOptions = {
  readonly name?: string | undefined;
  readonly host?: "durable" | "roam" | undefined;
  readonly roamSkillAvailable?: boolean | undefined;
  readonly requireLocalEnv?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly hostId?: string | undefined;
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
  /** Hosts that can start remote sessions may allow the execution environments they verified. */
  readonly supportsEnvironment?: ((env: DurableExecutionEnv) => boolean) | undefined;
  /** A session can report an unexpected disconnect through its own callback. */
  readonly createSession?:
    | ((
        options: {
          readonly cwd?: string | undefined;
          readonly env?: DurableExecutionEnv | undefined;
        },
        onDisconnect: () => void,
      ) => MacuseSessionLike | Promise<MacuseSessionLike>)
    | undefined;
  readonly requestCode?:
    | ((host: string, signal: AbortSignal, context?: DurableContext) => Promise<string | undefined>)
    | undefined;
};

export type MacuseSessionKey = string & { readonly __brand: "MacuseSessionKey" };

export type MacuseDurableController<
  TContext extends DurableContext = DurableContext,
  TDoc = DurableDoc,
> = {
  readonly hostId: string;
  readonly runtimeId: string;
  readonly activeConversationIds: () => string[];
  readonly activeSessionKeys: () => MacuseSessionKey[];
  readonly stopSession: (sessionKey: MacuseSessionKey) => Promise<void>;
  readonly stopConversation: (
    conversationId: unknown,
    options?:
      | { readonly read?: DurableDocumentReader<TContext, TDoc>; readonly context: TContext }
      | { readonly read?: DurableDocumentReader<undefined, TDoc> },
  ) => Promise<void>;
  readonly stopAll: () => Promise<void>;
};

export type MacuseDurableHandle<
  TExtension = MacuseDurableExtension,
  TContext extends DurableContext = DurableContext,
  TDoc = DurableDoc,
> = {
  readonly extension: TExtension;
  readonly controller: MacuseDurableController<TContext, TDoc>;
};
