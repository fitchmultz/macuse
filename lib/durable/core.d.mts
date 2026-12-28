import type {
  MacuseDurableHandle,
  MacuseDurableOptions,
  MacuseDurablePrimitives,
} from "./types.d.mts";

export type * from "./types.d.mts";

export const MACUSE_DURABLE_EXTENSION_NAME: "fitchmultz.macuse";
export const MACUSE_LOCALITY_DOC_KIND: "fitchmultz.macuse.locality";
export const MACUSE_DISPATCH_MEMO_KEY: "macuseDispatch";

export function isDurableHost(value: unknown): value is MacuseDurablePrimitives;

// Infer the whole host before checking its generic functions. Contextually typing
// an inline object first loses Durable's Context and branded conversation ID.
type HostHandle<P> = [P] extends [
  MacuseDurablePrimitives<
    infer _Tool,
    infer _Section,
    infer Extension,
    infer Context,
    infer _ConversationId,
    infer Doc
  >,
]
  ? MacuseDurableHandle<Extension, Context, Doc>
  : never;

type CheckedPrimitives<P> = [HostHandle<P>] extends [never] ? never : P;

export function createMacuseDurableHostWithPrimitives<P>(
  primitives: CheckedPrimitives<P>,
  options?: MacuseDurableOptions,
): HostHandle<P>;

export function createMacuseDurableExtensionWithPrimitives<P>(
  primitives: CheckedPrimitives<P>,
  options?: MacuseDurableOptions,
): HostHandle<P>["extension"];
