import { gunzipSync, gzipSync } from 'node:zlib';
import { Actor } from 'apify';
import type { SanctionsListId } from '../domain/sanctions-schema.js';
import type { SanctionsCache, SanctionsCacheEntry } from '../ports/sanctions-source.js';

/** Named store: it outlives single runs, so later runs skip unchanged downloads. */
export const SANCTIONS_CACHE_STORE = 'global-kyb-sanctions-cache';

/**
 * Parsed lists cached as gzipped JSON (about 1 MB per list) in a named Apify key-value store
 * of the account running the Actor. Read and write errors are left to the caller, which
 * treats the cache as optional.
 */
export function createApifySanctionsCache(storeName = SANCTIONS_CACHE_STORE): SanctionsCache {
  let store: ReturnType<typeof Actor.openKeyValueStore> | undefined;
  const open = () => (store ??= Actor.openKeyValueStore(storeName));
  const key = (list: SanctionsListId) => `list-${list}`;
  return {
    async get(list) {
      const value = await (await open()).getValue<Buffer>(key(list));
      if (!value || !Buffer.isBuffer(value)) return null;
      return JSON.parse(gunzipSync(value).toString('utf8')) as SanctionsCacheEntry;
    },
    async set(list, entry) {
      const body = gzipSync(Buffer.from(JSON.stringify(entry), 'utf8'));
      await (await open()).setValue(key(list), body, { contentType: 'application/gzip' });
    },
  };
}
