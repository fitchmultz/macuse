import type {
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHostWithPrimitives,
} from "./core.mjs";
import type { MacuseDurableExtension, MacuseDurableOptions } from "./types.d.mts";

export type * from "./types.d.mts";

export {
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  MACUSE_DISPATCH_MEMO_KEY,
  isDurableHost,
  createMacuseDurableHostWithPrimitives,
  createMacuseDurableExtensionWithPrimitives,
} from "./core.mjs";

export const createMacuseDurableHost: typeof createMacuseDurableHostWithPrimitives;
export const createMacuseDurableExtension: typeof createMacuseDurableExtensionWithPrimitives;

export function loadMacuseDurableExtension(
  options?: MacuseDurableOptions,
): Promise<MacuseDurableExtension>;
