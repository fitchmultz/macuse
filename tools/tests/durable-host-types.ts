import {
  type ConversationId,
  type DocumentReader,
  type Extension,
  defineDoc,
  defineExtension,
  defineTool,
  section,
} from "@earendil-works/pi-durable";
import type { Context, FacetSelf, defineFacet } from "@earendil-works/pi-roam/v1";
import * as worker from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import {
  createMacuseDurableExtension,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHost,
  createMacuseDurableHostWithPrimitives,
} from "@fitchmultz/macuse/durable";
import macuseWorker from "../../roam/worker.ts";

export const durable: Extension = createMacuseDurableExtension({
  defineExtension,
  defineTool,
  section,
  defineDoc,
});

export function stop(
  conversationId: ConversationId,
  read: DocumentReader,
  context: Context,
): Promise<void> {
  const handle = createMacuseDurableHost({ defineExtension, defineTool, section, defineDoc });
  return handle.controller.stopConversation(conversationId, { read, context });
}

export const facet: ReturnType<typeof defineFacet> = macuseWorker;
export const roam: worker.Extension = createMacuseDurableExtensionWithPrimitives(worker, {
  host: "roam",
});

export function register(self: FacetSelf): void {
  const handle = createMacuseDurableHostWithPrimitives(worker, { host: "roam" });
  self.contribute(HarnessPlugins, [handle.extension]);
}
