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
  type DurableContext,
  type DurableDoc,
  type DurableDocumentReader,
  type MacuseDurableController,
  type MacuseDurableExtension,
  type MacuseDurableOptions,
  type MacuseDurableSection,
  type MacuseSessionKey,
  type StoreToken,
  createMacuseDurableExtension,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHost,
  createMacuseDurableHostWithPrimitives,
  isDurableHost,
  loadMacuseDurableExtension,
} from "@fitchmultz/macuse/durable";
import macuseWorker from "../../roam/worker.ts";

export const durable: Extension = createMacuseDurableExtension({
  defineExtension,
  defineTool,
  section,
  defineDoc,
});

export const minimalHost = createMacuseDurableHost({
  defineExtension,
  defineTool,
  section,
});

export const minimalExtension: Extension = createMacuseDurableExtensionWithPrimitives({
  defineExtension,
  defineTool,
  section,
});

export const fullOptions: MacuseDurableOptions = {
  name: "fitchmultz.macuse.custom",
  host: "durable",
  roamSkillAvailable: false,
  requireLocalEnv: false,
  cwd: "/tmp",
  hostId: "mac-types",
  platform: "darwin",
  arch: "arm64",
  supportsEnvironment: (env) => env.id === "node:local",
  requestCode: async (_host, _signal, _context) => "123456",
};

export function loadDefault(options?: MacuseDurableOptions): Promise<MacuseDurableExtension> {
  return loadMacuseDurableExtension(options);
}

export function fromUnknownHost(candidate: unknown): MacuseDurableExtension | undefined {
  if (!isDurableHost(candidate)) {
    return undefined;
  }
  return createMacuseDurableExtension(candidate, fullOptions);
}

export async function exerciseController(
  controller: MacuseDurableController<Context, DurableDoc>,
  conversationId: ConversationId,
  read: DurableDocumentReader<Context, DurableDoc>,
  context: Context,
  readNoContext: DurableDocumentReader<undefined, DurableDoc>,
): Promise<string> {
  const hostId: string = controller.hostId;
  const runtimeId: string = controller.runtimeId;
  const ids: string[] = controller.activeConversationIds();
  const keys: MacuseSessionKey[] = controller.activeSessionKeys();
  const tasks: Promise<void>[] = [
    controller.stopConversation(conversationId),
    controller.stopConversation(conversationId, { read, context }),
    controller.stopConversation(conversationId, { read: readNoContext }),
    controller.stopAll(),
  ];
  const [firstKey] = keys;
  if (firstKey !== undefined) {
    tasks.push(controller.stopSession(firstKey));
  }
  await Promise.all(tasks);
  return [hostId, runtimeId, ...ids].join(":");
}

type CustomContext = DurableContext & { readonly requestId: string };
type CustomDoc = DurableDoc & { readonly tag: "custom" };

export function checkSectionGenerics(
  token: StoreToken<CustomDoc>,
): MacuseDurableSection<CustomContext, CustomDoc> {
  return {
    key: "macos",
    async render(input, context) {
      const store = await input.read?.snapshot(token, context);
      return `${context.requestId}:${store?.storeId ?? "none"}`;
    },
  };
}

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
