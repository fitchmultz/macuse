import type { ExtensionContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import type { ModelImageResizeOptions } from "@earendil-works/pi-ai";
type AgentMessage = MessageEndEvent["message"];
export const MACUSE_IMAGE_TOOLS: ReadonlySet<string>;
export function canRestoreMacuseImages(model: { id: string; api: string } | undefined): boolean;
export function retainMacuseOriginals(
  message: AgentMessage,
  resizeOptions?: ModelImageResizeOptions,
): void | Promise<void>;
export function restoreMacuseImages(
  payload: unknown,
  retained: Map<string, AgentMessage>,
  model: { id: string; api: string } | undefined,
): unknown;
export function macuseImageIndex(): {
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
