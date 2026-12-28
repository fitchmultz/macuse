import type {
  DurableContext,
  DurableDoc,
  MacuseDurableExtension,
  MacuseDurableHandle,
  MacuseDurableOptions,
  MacuseDurablePrimitives,
  MacuseDurableSection,
  MacuseDurableTool,
  MacuseLocalityState,
} from "./types.d.mts";

export type * from "./types.d.mts";

export {
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  MACUSE_DISPATCH_MEMO_KEY,
  isDurableHost,
  createMacuseDurableHostWithPrimitives,
  createMacuseDurableExtensionWithPrimitives,
} from "./core.mjs";

export function createMacuseDurableHost<
  TTool = MacuseDurableTool,
  TSection = MacuseDurableSection,
  TExtension = MacuseDurableExtension<TTool, TSection>,
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc<MacuseLocalityState>,
>(
  primitives: MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>,
  options?: MacuseDurableOptions,
): MacuseDurableHandle<TExtension>;

export function createMacuseDurableExtension<
  TTool = MacuseDurableTool,
  TSection = MacuseDurableSection,
  TExtension = MacuseDurableExtension<TTool, TSection>,
  TContext extends DurableContext = DurableContext,
  TConversationId = unknown,
  TDoc = DurableDoc<MacuseLocalityState>,
>(
  primitives: MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>,
  options?: MacuseDurableOptions,
): TExtension;

export function loadMacuseDurableExtension(
  options?: MacuseDurableOptions,
): Promise<MacuseDurableExtension>;
