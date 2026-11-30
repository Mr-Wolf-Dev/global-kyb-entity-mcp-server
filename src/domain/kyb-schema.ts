import { z } from 'zod';
import {
  SANCTIONS_LIST_IDS,
  type SanctionsListFailure,
  type SanctionsScreenRecord,
} from './sanctions-schema.js';

/**
 * Splits a European VAT string (e.g. "IE 6388047V" or "DE-123456789") into countryCode + vatNumber.
 */
export function normalizeVatNumber(raw: string): { countryCode: string; vatNumber: string } {
  const parsed = tryNormalizeVatNumber(raw);
  if (!parsed.ok) {
    throw new Error(`Invalid EU VAT number format: "${raw}". Expected e.g. "IE6388047V".`);
  }
  return { countryCode: parsed.countryCode, vatNumber: parsed.vatNumber };
}

/**
 * Non-throwing variant of normalizeVatNumber: a malformed value (not 2 letters + 2-20 letters or
 * digits once spaces, dots and dashes are removed) yields { ok: false } instead of an exception.
 */
export function tryNormalizeVatNumber(
  raw: string,
): { ok: true; countryCode: string; vatNumber: string } | { ok: false } {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const match = cleaned.match(/^([A-Z]{2})([A-Z0-9]{2,20})$/);
  if (!match?.[1] || !match[2]) return { ok: false };
  return { ok: true, countryCode: match[1], vatNumber: match[2] };
}

/** True for an ISO 17442 LEI shape: exactly 20 letters or digits (case-insensitive). */
export function isValidLeiFormat(raw: string): boolean {
  return /^[A-Z0-9]{20}$/.test(raw.trim().toUpperCase());
}

/** The French SIRENE search API rejects (HTTP 400) queries shorter than this. */
export const SIRENE_MIN_QUERY_LENGTH = 3;

// Lenient list of strings: blank or non-string entries are dropped instead of rejecting the batch.
const lenientStringList = z
  .array(z.unknown())
  .default([])
  .transform((items) =>
    items
      .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
      .map((v) => String(v).trim())
      .filter((v) => v.length > 0),
  );

/** Default fuzzy threshold: conservative, a small spelling difference on a long name. */
export const DEFAULT_SANCTIONS_MIN_SCORE = 0.85;

/** Characters allowed in an Apify key-value store key (the watchlist state is stored by id). */
export const WATCHLIST_ID_PATTERN = /^[a-zA-Z0-9!\-_.'()]{1,200}$/;

export const ActorInputSchema = z.object({
  query: z.string().trim().optional(),
  lei: z.string().trim().optional(),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  // Lenient on purpose: one blank or non-string entry must not reject the whole batch.
  // Blank entries are dropped; numbers are stringified and then validated one by one.
  vatNumbers: lenientStringList,
  includeFrenchRegistry: z.boolean().default(false),
  includeParents: z.boolean().default(true),
  maxItems: z.number().int().min(1).max(100).default(20),
  // Sanctions screening (off unless names/identifiers are given or screenResolvedEntities is on).
  sanctionsNames: lenientStringList,
  sanctionsIdentifiers: lenientStringList,
  screenResolvedEntities: z.boolean().default(false),
  sanctionsLists: z
    .array(z.enum(SANCTIONS_LIST_IDS))
    .min(1)
    .default([...SANCTIONS_LIST_IDS]),
  sanctionsMinScore: z.number().min(0.5).max(1).default(DEFAULT_SANCTIONS_MIN_SCORE),
  // Monitoring: "lookup" (default) is the one-off check; "monitor" re-checks a watchlist
  // (vatNumbers, leis + lei, sanctions names/identifiers) and reports only what changed.
  mode: z.enum(['lookup', 'monitor']).default('lookup'),
  leis: lenientStringList,
  // A blank watchlistId (Console form) means "derive it from the inputs".
  watchlistId: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z
      .string()
      .trim()
      .regex(
        WATCHLIST_ID_PATTERN,
        "watchlistId: 1-200 characters among letters, digits and ! - _ . ' ( )",
      )
      .optional(),
  ),
  emitUnchanged: z.boolean().default(false),
});

export type ActorInput = z.infer<typeof ActorInputSchema>;

export function parseActorInput(raw: unknown): ActorInput {
  return ActorInputSchema.parse(raw ?? {});
}

export interface GleifParentRef {
  lei: string;
  legalName: string | null;
  country: string | null;
}

export interface GleifEntity {
  recordType: 'gleif_entity';
  recordId: string;
  lei: string;
  legalName: string;
  country: string | null;
  city: string | null;
  addressLines: string[];
  postalCode: string | null;
  entityStatus: string | null;
  registrationStatus: string | null;
  /** GLEIF registration.nextRenewalDate: the LEI lapses if not renewed by then. */
  nextRenewalDate: string | null;
  /** GLEIF registration.lastUpdateDate: last change of the LEI record. */
  lastUpdateDate: string | null;
  legalFormId: string | null;
  category: string | null;
  directParent?: GleifParentRef | null;
  ultimateParent?: GleifParentRef | null;
  gleifUrl: string;
}

export interface EuVatResult {
  recordType: 'eu_vat';
  recordId: string;
  /** null when the input was malformed (viesStatus "invalid_format"). */
  countryCode: string | null;
  /** The number without prefix, or the raw trimmed input when malformed. */
  vatNumber: string;
  /** true/false only when VIES answered; null when unavailable or malformed (never checked). */
  valid: boolean | null;
  /**
   * "ok" = VIES answered with a validity result; "unavailable" = service error after retries;
   * "invalid_format" = the input is not a VAT number shape, VIES was not called.
   */
  viesStatus: 'ok' | 'unavailable' | 'invalid_format';
  /** Error code (e.g. MS_MAX_CONCURRENT_REQ, INVALID_FORMAT) when viesStatus is not "ok". */
  viesError: string | null;
  name: string | null;
  address: string | null;
  requestDate: string | null;
}

export interface FrenchCompanyRecord {
  recordType: 'french_company';
  recordId: string;
  siren: string;
  siretSiege: string | null;
  legalName: string;
  nafCode: string | null;
  legalNatureCode: string | null;
  employeeRange: string | null;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  active: boolean;
  creationDate: string | null;
  directors: string[];
  annuaireUrl: string;
}

/**
 * A registry step (GLEIF or SIRENE) that could not run or failed: bad input or upstream error.
 * Written to the dataset so the caller sees why there are no records, never billed.
 */
export interface LookupErrorRecord {
  recordType: 'lookup_error';
  recordId: string;
  /** "vies" only in monitor mode (lookup mode writes unanswered VAT checks as eu_vat records). */
  source: 'gleif' | 'sirene' | 'sanctions' | 'vies';
  input: string;
  /**
   * INVALID_LEI_FORMAT, QUERY_TOO_SHORT, LOOKUP_FAILED or SANCTIONS_LISTS_UNAVAILABLE; in monitor
   * mode also SOURCE_UNAVAILABLE (VIES did not answer) and LEI_NOT_FOUND (GLEIF has no such LEI).
   */
  error:
    | 'INVALID_LEI_FORMAT'
    | 'QUERY_TOO_SHORT'
    | 'LOOKUP_FAILED'
    | 'SANCTIONS_LISTS_UNAVAILABLE'
    | 'SOURCE_UNAVAILABLE'
    | 'LEI_NOT_FOUND';
  message: string;
  /** sanctions only: every requested list and why it could not be loaded. */
  listsUnavailable?: SanctionsListFailure[];
}

export function createLookupError(
  source: LookupErrorRecord['source'],
  input: string,
  error: LookupErrorRecord['error'],
  message: string,
): LookupErrorRecord {
  return {
    recordType: 'lookup_error',
    recordId: `error:${source}:${input}`,
    source,
    input,
    error,
    message,
  };
}

export type KybOutputRecord =
  | GleifEntity
  | EuVatResult
  | FrenchCompanyRecord
  | LookupErrorRecord
  | SanctionsScreenRecord
  | MonitorChangeRecord;

/** Change types reported by monitor mode. */
export const MONITOR_CHANGE_TYPES = [
  'vat_invalidated',
  'vat_revalidated',
  'vat_name_changed',
  'vat_address_changed',
  'lei_lapsed',
  'lei_status_changed',
  'lei_renewal_due',
  'lei_renewal_date_changed',
  'lei_name_changed',
  'lei_address_changed',
  'lei_parent_changed',
  'new_sanctions_match',
  'sanctions_match_removed',
] as const;

export type MonitorChangeType = (typeof MONITOR_CHANGE_TYPES)[number];

/** One change detected by monitor mode on one watched entity (one record per changed field). */
export interface MonitorChangeRecord {
  recordType: 'monitor_change';
  /** change:<entityKey>:<change>[:<list>:<entryId>] */
  recordId: string;
  watchlistId: string;
  /** recordId of the watched entity: vat:<CC><number>, lei:<LEI> or sanctions:<origin>:<label>. */
  entityKey: string;
  checkType: 'vat' | 'lei' | 'sanctions';
  change: MonitorChangeType;
  /** Field that changed (valid, registrationStatus, legalName, match...). */
  field: string;
  previous: unknown;
  current: unknown;
  /** When this run detected the change (ISO date-time). */
  detectedAt: string;
  /** When the previous value was checked (null for an alert on a first check). */
  previousCheckedAt: string | null;
  /** Date given by the source: VIES requestDate, GLEIF lastUpdateDate, list publication date. */
  sourceDate: string | null;
  summary: string;
}

/**
 * True for records billed as `entity-checked`: registry records and VAT numbers VIES answered.
 * Unavailable or malformed VAT numbers and lookup errors are written but never charged;
 * sanctions_screen records have their own event (`sanctions-screen`).
 */
export function isBillableRecord(record: KybOutputRecord): boolean {
  if (
    record.recordType === 'lookup_error' ||
    record.recordType === 'sanctions_screen' ||
    record.recordType === 'monitor_change'
  )
    return false;
  if (record.recordType === 'eu_vat') return record.viesStatus === 'ok';
  return true;
}
