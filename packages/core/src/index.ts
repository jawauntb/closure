/**
 * @closure/core — public surface.
 *
 * The record schema and hashing are the frozen contract. The Store class is
 * the only writer to the store; construct it read-only for the load layer.
 */
export * from './types.js';
export {
  contentHash,
  shortId,
  canonicalizeUrl,
  canonicalizeBody,
  canonicalString,
} from './hash.js';
export { Store, type StoreOptions } from './store.js';
