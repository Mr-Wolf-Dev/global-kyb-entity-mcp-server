import type {
  LoadedSanctionsList,
  SanctionsListId,
  SanctionsLoadResult,
} from '../domain/sanctions-schema.js';

/** Loads the requested sanctions lists. Never throws: a list that cannot be loaded is in `failed`. */
export interface SanctionsListProvider {
  load(lists: readonly SanctionsListId[]): Promise<SanctionsLoadResult>;
}

export interface SanctionsCacheEntry {
  /** ETag or Last-Modified of the source when the copy was taken (null if the source gave none). */
  validator: string | null;
  /** When the copy was stored (ISO date-time). */
  storedAt: string;
  data: LoadedSanctionsList;
}

/** Persistent cache of parsed lists between runs (an Apify key-value store in production). */
export interface SanctionsCache {
  get(list: SanctionsListId): Promise<SanctionsCacheEntry | null>;
  set(list: SanctionsListId, entry: SanctionsCacheEntry): Promise<void>;
}
