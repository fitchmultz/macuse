import type { ExtensionContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import type { ModelImageResizeOptions } from "@earendil-works/pi-ai";
type AgentMessage = MessageEndEvent["message"];
export type HookMessage = {
  readonly role: string;
  readonly toolName?: string | undefined;
  readonly toolCallId?: string | undefined;
  readonly timestamp?: unknown;
  readonly content?: unknown;
  readonly details?: unknown;
};
export type ModelLike = {
  id: string;
  api: string;
  input?: readonly string[];
};
export const MACUSE_IMAGE_TOOLS: ReadonlySet<string>;
export function canRestoreMacuseImages(model: ModelLike | null | undefined): boolean;
export function retainMacuseOriginals(
  message: AgentMessage,
  resizeOptions?: ModelImageResizeOptions,
): void | Promise<void>;
export function restoreMacuseImages(
  payload: unknown,
  retained: Map<string, AgentMessage>,
  model: ModelLike | null | undefined,
): unknown;
export function macuseImageIndex(): {
  reset: () => void;
  messageEnd: (
    message: AgentMessage,
    resizeOptions?: ModelImageResizeOptions,
  ) => void | Promise<void>;
  select: (
    manager: ExtensionContext["sessionManager"],
    messages: readonly HookMessage[],
    resizeOptions?: ModelImageResizeOptions,
  ) => Map<string, AgentMessage> | Promise<Map<string, AgentMessage>>;
};
