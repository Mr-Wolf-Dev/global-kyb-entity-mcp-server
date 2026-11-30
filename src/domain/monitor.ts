import { createHash } from 'node:crypto';
import {
  tryNormalizeVatNumber,
  type ActorInput,
  type KybOutputRecord,
  type MonitorChangeRecord,
  type MonitorChangeType,
} from './kyb-schema.js';
import type { SanctionsListId } from './sanctions-schema.js';

/**
 * Monitor mode: a scheduled run re-checks a watchlist and reports only what changed since the
 * previous run. The previous state is a snapshot per watched entity, reduced to the fields
 * that matter, so cosmetic differences never become alerts.
 */

/** An LEI whose renewal date is this close (or past, while still ISSUED) gets lei_renewal_due. */
export const RENEWAL_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface VatSnapshot {
  checkType: 'vat';
  valid: boolean;
  name: string | null;
  address: string | null;
  /** VIES requestDate. */
  sourceDate: string | null;
  checkedAt: string;
}

export interface LeiSnapshot {
  checkType: 'lei';
  legalName: string;
  address: string | null;
  entityStatus: string | null;
  registrationStatus: string | null;
  nextRenewalDate: string | null;
  directParentLei: string | null;
  ultimateParentLei: string | null;
  /** GLEIF lastUpdateDate. */
  sourceDate: string | null;
  checkedAt: string;
}

export interface SanctionsMatchSnapshot {
  list: SanctionsListId;
  entryId: string;
  entityName: string;
  programmes: string[];
}

export interface SanctionsSnapshot {
  checkType: 'sanctions';
  originRecordId: string | null;
  /** Lists screened at least once (sorted). Matches of a list not screened this run are kept. */
  listsScreened: SanctionsListId[];
  /** Publication date stated by each list when it was last screened. */
  listDates: Partial<Record<SanctionsListId, string | null>>;
  matches: SanctionsMatchSnapshot[];
  checkedAt: string;
}

export type EntitySnapshot = VatSnapshot | LeiSnapshot | SanctionsSnapshot;

/** State of one watchlist, stored between runs (key-value store record, key = watchlistId). */
export interface MonitorState {
  version: 1;
  watchlistId: string;
  updatedAt: string;
  /** Keyed by entity key (the recordId of the watched entity). */
  entities: Record<string, EntitySnapshot>;
}

/** Run summary written to the default key-value store as SUMMARY. */
export interface MonitorSummary {
  mode: 'monitor';
  watchlistId: string;
  /** true when no previous state existed for this watchlist. */
  baselineRun: boolean;
  startedAt: string;
  finishedAt: string;
  /** Entities whose source answered (VIES verdict, GLEIF record, at least one list loaded). */
  checked: number;
  /** Checked entities seen for the first time. */
  baseline: number;
  /** Checked entities with at least one monitor_change. */
  changed: number;
  /** monitor_change records written. */
  changes: number;
  unchanged: number;
  /** Entities whose source did not answer: previous state kept, not charged. */
  unavailable: number;
  /** Inputs that can never be checked (malformed VAT or LEI, LEI not found). */
  invalid: number;
  changesByType: Partial<Record<MonitorChangeType, number>>;
  /** Inputs that monitor mode does not use (e.g. the name search query). */
  ignoredInputs: string[];
  stateStore: string;
}

/** Collapses whitespace; used for stored values. */
function clean(value: string | null | undefined): string | null {
  const v = value?.replace(/\s+/g, ' ').trim();
  return v ? v : null;
}

/** Comparison key: whitespace and letter case never count as a change. */
function same(a: string | null, b: string | null): boolean {
  return (a ?? '').toUpperCase() === (b ?? '').toUpperCase();
}

/** Snapshot of a record whose source answered, or null (unanswered or malformed check). */
export function snapshotFromRecord(
  record: KybOutputRecord,
  checkedAt: string,
): EntitySnapshot | null {
  if (record.recordType === 'eu_vat') {
    if (record.viesStatus !== 'ok' || record.valid === null) return null;
    return {
      checkType: 'vat',
      valid: record.valid,
      name: clean(record.name),
      address: clean(record.address),
      sourceDate: record.requestDate,
      checkedAt,
    };
  }
  if (record.recordType === 'gleif_entity') {
    const address = [...record.addressLines, record.city, record.postalCode, record.country]
      .map((p) => clean(p))
      .filter((p): p is string => p !== null)
      .join(', ');
    return {
      checkType: 'lei',
      legalName: clean(record.legalName) ?? record.lei,
      address: address || null,
      entityStatus: record.entityStatus,
      registrationStatus: record.registrationStatus,
      nextRenewalDate: record.nextRenewalDate,
      directParentLei: record.directParent?.lei ?? null,
      ultimateParentLei: record.ultimateParent?.lei ?? null,
      sourceDate: record.lastUpdateDate,
      checkedAt,
    };
  }
  if (record.recordType === 'sanctions_screen') {
    const listDates: SanctionsSnapshot['listDates'] = {};
    for (const l of record.listsScreened) listDates[l.list] = l.lastUpdated;
    return {
      checkType: 'sanctions',
      originRecordId: record.originRecordId,
      listsScreened: record.listsScreened.map((l) => l.list).sort(),
      listDates,
      matches: sortMatches(
        record.matches.map((m) => ({
          list: m.list,
          entryId: m.listEntryId,
          entityName: m.entityName,
          programmes: [...m.programmes],
        })),
      ),
      checkedAt,
    };
  }
  return null;
}

const matchKey = (m: SanctionsMatchSnapshot) => `${m.list}:${m.entryId}`;

function sortMatches(matches: SanctionsMatchSnapshot[]): SanctionsMatchSnapshot[] {
  return [...matches].sort((a, b) => matchKey(a).localeCompare(matchKey(b)));
}

/**
 * State to store after a sanctions check: this run's lists replace the previous ones; matches
 * and dates of lists that could not be loaded this time are carried forward unchanged.
 */
export function mergeSanctionsSnapshot(
  previous: SanctionsSnapshot | undefined,
  current: SanctionsSnapshot,
): SanctionsSnapshot {
  if (!previous) return current;
  const screenedNow = new Set(current.listsScreened);
  const carried = previous.listsScreened.filter((l) => !screenedNow.has(l));
  const listDates: SanctionsSnapshot['listDates'] = { ...current.listDates };
  for (const l of carried) listDates[l] = previous.listDates[l] ?? null;
  return {
    ...current,
    listsScreened: [...current.listsScreened, ...carried].sort(),
    listDates,
    matches: sortMatches([
      ...current.matches,
      ...previous.matches.filter((m) => !screenedNow.has(m.list)),
    ]),
  };
}

function daysUntil(dateIso: string | null, atIso: string): number | null {
  if (!dateIso) return null;
  const due = Date.parse(dateIso);
  const at = Date.parse(atIso);
  if (Number.isNaN(due) || Number.isNaN(at)) return null;
  return (due - at) / DAY_MS;
}

function renewalDue(s: LeiSnapshot, atIso: string, windowDays: number): boolean {
  if (s.registrationStatus !== 'ISSUED') return false;
  const days = daysUntil(s.nextRenewalDate, atIso);
  return days !== null && days <= windowDays;
}

export interface DiffArgs {
  watchlistId: string;
  entityKey: string;
  /** undefined on the first check of this entity: only time-based alerts are reported. */
  previous: EntitySnapshot | undefined;
  current: EntitySnapshot;
  detectedAt: string;
  renewalWindowDays?: number;
}

/** Compares two snapshots of one entity. Returns one monitor_change per detected change. */
export function diffEntity(args: DiffArgs): MonitorChangeRecord[] {
  const { watchlistId, entityKey, previous, current, detectedAt } = args;
  const out: MonitorChangeRecord[] = [];
  const add = (
    change: MonitorChangeType,
    field: string,
    prev: unknown,
    curr: unknown,
    sourceDate: string | null,
    summary: string,
    idSuffix = '',
  ) =>
    out.push({
      recordType: 'monitor_change',
      recordId: `change:${entityKey}:${change}${idSuffix}`,
      watchlistId,
      entityKey,
      checkType: current.checkType,
      change,
      field,
      previous: prev,
      current: curr,
      detectedAt,
      previousCheckedAt: previous?.checkedAt ?? null,
      sourceDate,
      summary,
    });

  if (current.checkType === 'lei') {
    const window = args.renewalWindowDays ?? RENEWAL_WINDOW_DAYS;
    const prev = previous?.checkType === 'lei' ? previous : undefined;
    if (prev) diffLei(prev, current, add);
    const wasDue =
      prev !== undefined &&
      prev.nextRenewalDate === current.nextRenewalDate &&
      renewalDue(prev, prev.checkedAt, window);
    if (renewalDue(current, detectedAt, window) && !wasDue) {
      const days = Math.ceil(daysUntil(current.nextRenewalDate, detectedAt) ?? 0);
      add(
        'lei_renewal_due',
        'nextRenewalDate',
        prev?.nextRenewalDate ?? null,
        current.nextRenewalDate,
        current.sourceDate,
        days >= 0
          ? `LEI renewal due in ${days} days (${current.nextRenewalDate}); it lapses if not renewed.`
          : `LEI renewal date ${current.nextRenewalDate} has passed; GLEIF still shows it ISSUED.`,
      );
    }
    return out;
  }

  if (!previous || previous.checkType !== current.checkType) return out;

  if (current.checkType === 'vat' && previous.checkType === 'vat') {
    const src = current.sourceDate;
    if (previous.valid && !current.valid) {
      add(
        'vat_invalidated',
        'valid',
        true,
        false,
        src,
        `VAT number ${entityKey.slice(4)} is no longer valid on VIES.`,
      );
    } else if (!previous.valid && current.valid) {
      add(
        'vat_revalidated',
        'valid',
        false,
        true,
        src,
        `VAT number ${entityKey.slice(4)} is valid again on VIES.`,
      );
    } else if (previous.valid && current.valid) {
      // Compared only when both are disclosed: member states sometimes omit name/address.
      if (previous.name && current.name && !same(previous.name, current.name)) {
        add(
          'vat_name_changed',
          'name',
          previous.name,
          current.name,
          src,
          `VIES trader name changed from "${previous.name}" to "${current.name}".`,
        );
      }
      if (previous.address && current.address && !same(previous.address, current.address)) {
        add(
          'vat_address_changed',
          'address',
          previous.address,
          current.address,
          src,
          'VIES trader address changed.',
        );
      }
    }
    return out;
  }

  if (current.checkType === 'sanctions' && previous.checkType === 'sanctions') {
    const before = new Map(previous.matches.map((m) => [matchKey(m), m]));
    const now = new Map(current.matches.map((m) => [matchKey(m), m]));
    const screenedNow = new Set(current.listsScreened);
    for (const [key, m] of now) {
      if (before.has(key)) continue;
      add(
        'new_sanctions_match',
        'match',
        null,
        m,
        current.listDates[m.list] ?? null,
        `New potential match on ${m.list}: ${m.entityName} (entry ${m.entryId}). Review it against the official entry.`,
        `:${key}`,
      );
    }
    for (const [key, m] of before) {
      // A list that could not be loaded this run says nothing about its matches.
      if (now.has(key) || !screenedNow.has(m.list)) continue;
      add(
        'sanctions_match_removed',
        'match',
        m,
        null,
        current.listDates[m.list] ?? null,
        `Match no longer found on ${m.list}: ${m.entityName} (entry ${m.entryId}), delisted or renamed.`,
        `:${key}`,
      );
    }
  }
  return out;
}

type Add = (
  change: MonitorChangeType,
  field: string,
  prev: unknown,
  curr: unknown,
  sourceDate: string | null,
  summary: string,
) => void;

function diffLei(prev: LeiSnapshot, curr: LeiSnapshot, add: Add): void {
  const src = curr.sourceDate;
  if (prev.registrationStatus !== curr.registrationStatus) {
    add(
      curr.registrationStatus === 'LAPSED' ? 'lei_lapsed' : 'lei_status_changed',
      'registrationStatus',
      prev.registrationStatus,
      curr.registrationStatus,
      src,
      `LEI registration status changed from ${prev.registrationStatus} to ${curr.registrationStatus}.`,
    );
  }
  if (prev.entityStatus !== curr.entityStatus) {
    add(
      'lei_status_changed',
      'entityStatus',
      prev.entityStatus,
      curr.entityStatus,
      src,
      `Entity status changed from ${prev.entityStatus} to ${curr.entityStatus}.`,
    );
  }
  if (!same(prev.legalName, curr.legalName)) {
    add(
      'lei_name_changed',
      'legalName',
      prev.legalName,
      curr.legalName,
      src,
      `Legal name changed from "${prev.legalName}" to "${curr.legalName}".`,
    );
  }
  if (!same(prev.address, curr.address)) {
    add(
      'lei_address_changed',
      'address',
      prev.address,
      curr.address,
      src,
      'Legal address changed.',
    );
  }
  if (prev.nextRenewalDate !== curr.nextRenewalDate) {
    add(
      'lei_renewal_date_changed',
      'nextRenewalDate',
      prev.nextRenewalDate,
      curr.nextRenewalDate,
      src,
      `Next renewal date changed from ${prev.nextRenewalDate} to ${curr.nextRenewalDate}.`,
    );
  }
  for (const field of ['directParentLei', 'ultimateParentLei'] as const) {
    if (prev[field] !== curr[field]) {
      add(
        'lei_parent_changed',
        field,
        prev[field],
        curr[field],
        src,
        `${field === 'directParentLei' ? 'Direct' : 'Ultimate'} parent changed from ${prev[field] ?? 'none'} to ${curr[field] ?? 'none'}.`,
      );
    }
  }
}

/**
 * Default watchlist id: a hash of everything that decides what is checked and how, independent
 * of order, letter case and VAT formatting. Editing the list therefore starts a new baseline;
 * set watchlistId explicitly to keep the history while adding or removing entries.
 */
export function computeWatchlistId(input: ActorInput): string {
  const vat = input.vatNumbers
    .map((v) => {
      const p = tryNormalizeVatNumber(v);
      return p.ok ? `${p.countryCode}${p.vatNumber}` : v.trim().toUpperCase();
    })
    .sort();
  const leis = [...input.leis, ...(input.lei ? [input.lei] : [])]
    .map((l) => l.trim().toUpperCase())
    .sort();
  const canonical = JSON.stringify({
    vat: [...new Set(vat)],
    leis: [...new Set(leis)],
    names: [...new Set(input.sanctionsNames)].sort(),
    ids: [...new Set(input.sanctionsIdentifiers)].sort(),
    resolved: input.screenResolvedEntities,
    lists: [...input.sanctionsLists].sort(),
    minScore: input.sanctionsMinScore,
    parents: input.includeParents,
  });
  return `wl-${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
}
