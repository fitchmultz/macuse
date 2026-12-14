import type { ExtensionContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import type { ModelImageResizeOptions } from "@earendil-works/pi-ai";
type AgentMessage = MessageEndEvent["message"];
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
export function macuseImageIndex(options?: { maxRetained?: number }): {
  reset: () => void;
  messageEnd: (
    message: AgentMessage,
    resizeOptions?: ModelImageResizeOptions,
  ) => void | Promise<void>;
  select: (
    manager: ExtensionContext["sessionManager"],
    messages: AgentMessage[],
    resizeOptions?: ModelImageResizeOptions,
  ) => Map<string, AgentMessage> | Promise<Map<string, AgentMessage>>;
};
