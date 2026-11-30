/**
 * Sanctions screening types. Only official primary sources whose terms allow commercial reuse
 * (see docs in README): OFAC SDN + Consolidated (US public domain), EU FSF (CC BY 4.0),
 * UK Sanctions List (OGL v3). The UN list is excluded (un.org terms: non-commercial only).
 * Entities, vessels and aircraft only: natural persons are not indexed in this version.
 */

export const SANCTIONS_LIST_IDS = ['ofac_sdn', 'ofac_consolidated', 'eu_fsf', 'uk_fcdo'] as const;

export type SanctionsListId = (typeof SANCTIONS_LIST_IDS)[number];

export const SANCTIONS_LIST_LABELS: Record<SanctionsListId, string> = {
  ofac_sdn: 'OFAC SDN List',
  ofac_consolidated: 'OFAC Consolidated (non-SDN) List',
  eu_fsf: 'EU Financial Sanctions (FSF) List',
  uk_fcdo: 'UK Sanctions List (FCDO)',
};

export function isSanctionsListId(value: string): value is SanctionsListId {
  return (SANCTIONS_LIST_IDS as readonly string[]).includes(value);
}

export interface SanctionsIdentifier {
  /** Identifier type as written by the list (e.g. "Registration Number", "imo", "IMONumber"). */
  type: string;
  value: string;
}

export interface SanctionsEntry {
  list: SanctionsListId;
  /** The list's own id: OFAC uid, EU reference number, UK unique id. */
  entryId: string;
  entityType: 'entity' | 'vessel' | 'aircraft';
  primaryName: string;
  aliases: string[];
  identifiers: SanctionsIdentifier[];
  /** OFAC programmes, EU programme codes, UK regime names. */
  programmes: string[];
  /** ISO date of designation when the list publishes it (OFAC's XML does not: null). */
  listedOn: string | null;
}

export interface ParsedSanctionsList {
  list: SanctionsListId;
  /** ISO date (or date-time) of the list publication as stated in the file itself. */
  lastUpdated: string | null;
  entries: SanctionsEntry[];
}

export interface LoadedSanctionsList extends ParsedSanctionsList {
  sourceUrl: string;
  /** When this copy was downloaded from the source (ISO date-time). */
  fetchedAt: string;
  /** true when served from the key-value store cache instead of a fresh download. */
  fromCache: boolean;
}

export interface SanctionsListFailure {
  list: SanctionsListId;
  error: string;
}

export interface SanctionsLoadResult {
  loaded: LoadedSanctionsList[];
  failed: SanctionsListFailure[];
}

export type SanctionsMatchType = 'exact_name' | 'token_set' | 'fuzzy' | 'identifier';

export interface SanctionsMatch {
  list: SanctionsListId;
  listEntryId: string;
  entityName: string;
  entityType: SanctionsEntry['entityType'];
  /** The name or alias on the list that matched (null for identifier-only matches). */
  matchedName: string | null;
  matchedIdentifier: SanctionsIdentifier | null;
  /** 0..1; 1 = exact normalised name or identifier. */
  score: number;
  matchType: SanctionsMatchType;
  programmes: string[];
  listedOn: string | null;
  listLastUpdated: string | null;
}

export interface ScreeningTarget {
  name?: string;
  identifiers: string[];
  /** Where the screened name comes from: the input or a record resolved in this run. */
  origin: 'input' | 'gleif' | 'sirene' | 'vies';
  originRecordId?: string;
}

export interface SanctionsScreenRecord {
  recordType: 'sanctions_screen';
  recordId: string;
  screenedName: string | null;
  screenedIdentifiers: string[];
  origin: ScreeningTarget['origin'];
  originRecordId: string | null;
  matchCount: number;
  matches: SanctionsMatch[];
  listsScreened: Array<{
    list: SanctionsListId;
    /** Publication date stated by the list itself. */
    lastUpdated: string | null;
    entityCount: number;
    /** When this copy was downloaded from the official source. */
    fetchedAt: string;
    /** true when served from the key-value store cache (unchanged at the source, or source down). */
    fromCache: boolean;
  }>;
  listsUnavailable: SanctionsListFailure[];
  /** false when at least one requested list could not be loaded. */
  complete: boolean;
  summary: string;
  disclaimer: string;
}

export const SANCTIONS_DISCLAIMER =
  'Automated name and identifier screening against the official lists named above only. ' +
  'This is not legal advice nor a complete compliance screening: individuals, ownership and ' +
  'control (e.g. the OFAC 50% rule), other lists and PEPs are not covered, and both false ' +
  'positives and false negatives are possible. Verify every match against the official source.';
