import { MacuseSession } from "../macuse-session.mjs";
import {
  MACUSE_DISPATCH_MEMO_KEY,
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHostWithPrimitives,
  isDurableHost,
} from "./core.mjs";

/**
 * @import {
 *   DurableContext,
 *   DurableDoc,
 *   MacuseDurableExtension,
 *   MacuseDurableHandle,
 *   MacuseDurableOptions,
 *   MacuseDurablePrimitives,
 *   MacuseDurableSection,
 *   MacuseDurableTool,
 *   MacuseLocalityState,
 * } from "./types.d.mts"
 */

export {
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  MACUSE_DISPATCH_MEMO_KEY,
  isDurableHost,
  createMacuseDurableHostWithPrimitives,
  createMacuseDurableExtensionWithPrimitives,
};

/**
 * @param {MacuseDurableOptions} options
 * @returns {MacuseDurableOptions}
 */
function withDefaultSessionFactory(options) {
  if (options.createSession !== undefined) {
    return options;
  }
  return {
    ...options,
    createSession: (sessionOptions) => new MacuseSession(sessionOptions),
  };
}

/**
 * @param {string} specifier
 * @returns {Promise<unknown>}
 */
async function importDurablePackage(specifier) {
  return import(specifier);
}

/**
 * @template [TTool=MacuseDurableTool]
 * @template [TSection=MacuseDurableSection]
 * @template [TExtension=MacuseDurableExtension<TTool, TSection>]
 * @template {DurableContext} [TContext=DurableContext]
 * @template [TConversationId=unknown]
 * @template [TDoc=DurableDoc<MacuseLocalityState>]
 * @param {MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>} primitives
 * @param {MacuseDurableOptions} [options]
 * @returns {MacuseDurableHandle<TExtension>}
 */
export function createMacuseDurableHost(primitives, options = {}) {
  return createMacuseDurableHostWithPrimitives(primitives, withDefaultSessionFactory(options));
}

/**
 * @template [TTool=MacuseDurableTool]
 * @template [TSection=MacuseDurableSection]
 * @template [TExtension=MacuseDurableExtension<TTool, TSection>]
 * @template {DurableContext} [TContext=DurableContext]
 * @template [TConversationId=unknown]
 * @template [TDoc=DurableDoc<MacuseLocalityState>]
 * @param {MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>} primitives
 * @param {MacuseDurableOptions} [options]
 * @returns {TExtension}
 */
export function createMacuseDurableExtension(primitives, options = {}) {
  return createMacuseDurableHost(primitives, options).extension;
}

/**
 * @param {MacuseDurableOptions} [options]
 * @returns {Promise<MacuseDurableExtension>}
 */
export async function loadMacuseDurableExtension(options = {}) {
  if (options.host === "roam") {
    throw new Error(
      "Roam plugins must inject their worker primitives via createMacuseDurableExtensionWithPrimitives.",
    );
  }
  const durablePackage = "@earendil-works/pi-durable";
  const host = await importDurablePackage(durablePackage);
  if (!isDurableHost(host)) {
    throw new TypeError(
      `Package "${durablePackage}" does not export the required Durable extension primitives.`,
    );
  }
  return createMacuseDurableExtension(host, options);
}
