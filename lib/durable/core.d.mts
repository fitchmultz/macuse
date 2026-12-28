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

export const MACUSE_DURABLE_EXTENSION_NAME: "fitchmultz.macuse";
export const MACUSE_LOCALITY_DOC_KIND: "fitchmultz.macuse.locality";
export const MACUSE_DISPATCH_MEMO_KEY: "macuseDispatch";

export function isDurableHost(value: unknown): value is MacuseDurablePrimitives;

export function createMacuseDurableHostWithPrimitives<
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

export function createMacuseDurableExtensionWithPrimitives<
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
