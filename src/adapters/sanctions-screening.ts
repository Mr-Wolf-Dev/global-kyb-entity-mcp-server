import { createLookupError, type LookupErrorRecord } from '../domain/kyb-schema.js';
import {
  buildSanctionsIndex,
  buildSanctionsScreenRecord,
  screenEntity,
  type SanctionsIndex,
} from '../domain/sanctions-match.js';
import type {
  SanctionsListId,
  SanctionsLoadResult,
  SanctionsScreenRecord,
  ScreeningTarget,
} from '../domain/sanctions-schema.js';
import type { SanctionsListProvider } from '../ports/sanctions-source.js';

export interface LoadedSanctions {
  load: SanctionsLoadResult;
  /** null when no list could be loaded. */
  index: SanctionsIndex | null;
}

// The index of the last load is reused while the provider returns the same list copies
// (Standby: lists are memoised for hours, the index costs ~0.3 s to build).
let lastIndex: { key: string; index: SanctionsIndex } | null = null;

function indexKey(load: SanctionsLoadResult): string {
  return load.loaded
    .map((l) => `${l.list}|${l.fetchedAt}|${l.lastUpdated}|${l.entries.length}`)
    .join(';');
}

/** Loads the lists and builds the index. Never throws: a provider error means no list loaded. */
export async function loadSanctions(
  provider: SanctionsListProvider | undefined,
  lists: readonly SanctionsListId[],
): Promise<LoadedSanctions> {
  let load: SanctionsLoadResult;
  try {
    if (!provider) throw new Error('sanctions screening is not configured');
    load = await provider.load(lists);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    load = { loaded: [], failed: lists.map((list) => ({ list, error: message })) };
  }
  if (load.loaded.length === 0) return { load, index: null };
  const key = indexKey(load);
  if (lastIndex?.key !== key) lastIndex = { key, index: buildSanctionsIndex(load.loaded) };
  return { load, index: lastIndex.index };
}

/**
 * Screens one target. Returns a sanctions_screen record (billable) when at least one list was
 * loaded, otherwise a lookup_error naming every list that failed (never billed).
 */
export function screenTarget(
  sanctions: LoadedSanctions,
  target: ScreeningTarget,
  options: { minScore: number; maxMatches?: number },
): SanctionsScreenRecord | LookupErrorRecord {
  const input = target.originRecordId ?? target.name ?? target.identifiers.join(',');
  const unavailable = (message: string): LookupErrorRecord => ({
    ...createLookupError('sanctions', input, 'SANCTIONS_LISTS_UNAVAILABLE', message),
    listsUnavailable: sanctions.load.failed,
  });
  if (!sanctions.index) {
    return unavailable(
      `No sanctions list could be loaded (${sanctions.load.failed
        .map((f) => `${f.list}: ${f.error}`)
        .join('; ')}). Not screened, not charged.`,
    );
  }
  try {
    const matches = screenEntity(
      sanctions.index,
      { ...(target.name ? { name: target.name } : {}), identifiers: target.identifiers },
      options,
    );
    return buildSanctionsScreenRecord({ target, matches, load: sanctions.load });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return createLookupError('sanctions', input, 'LOOKUP_FAILED', message);
  }
}
