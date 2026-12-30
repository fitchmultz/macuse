import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelImageResizeOptions, ToolResultMessage } from "@earendil-works/pi-ai";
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
export const MACUSE_IMAGE_TOOLS: Readonly<Pick<ReadonlySet<string>, "has">>;
export function canRestoreMacuseImages(model: ModelLike | null | undefined): boolean;
export function retainMacuseOriginals(
  message: HookMessage | null | undefined,
  resizeOptions?: ModelImageResizeOptions,
): void | Promise<void>;
export function restoreMacuseImages(
  payload: unknown,
  retained: ReadonlyMap<string, HookMessage | null>,
  model: ModelLike | null | undefined,
): { input: unknown[] } | undefined;
export function macuseImageIndex(): {
  reset: () => void;
  messageEnd: (
    message: HookMessage | null | undefined,
    resizeOptions?: ModelImageResizeOptions,
  ) => void | Promise<void>;
  select: (
    manager: ExtensionContext["sessionManager"],
    messages: readonly HookMessage[],
    resizeOptions?: ModelImageResizeOptions,
  ) => Map<string, ToolResultMessage> | Promise<Map<string, ToolResultMessage>>;
};
