import {
  SANCTIONS_DISCLAIMER,
  SANCTIONS_LIST_IDS,
  SANCTIONS_LIST_LABELS,
  type LoadedSanctionsList,
  type SanctionsEntry,
  type SanctionsIdentifier,
  type SanctionsLoadResult,
  type SanctionsMatch,
  type SanctionsMatchType,
  type SanctionsScreenRecord,
  type ScreeningTarget,
} from './sanctions-schema.js';
import type { KybOutputRecord } from './kyb-schema.js';

/**
 * Legal-form words and phrases (already normalised) stripped from the start and the end of a
 * name: "OOO Romashka", "Romashka LLC", "Fiat S.p.A.", "Joint Stock Company Rosneft".
 */
const LEGAL_FORMS: string[][] = [
  'ltd limited llc inc incorporated corp corporation co company gmbh mbh ag sa spa srl sarl sas sl',
  'bv nv plc oy oyj ab as asa aps llp lp kg kgaa se ooo oao zao pao ao ojsc cjsc jsc pjsc tov pt',
  'tbk bhd sdn pte pvt fze fzco fzc fzllc dmcc ltda eirl sac the',
]
  .join(' ')
  .split(' ')
  .map((w) => [w])
  .concat(
    [
      'joint stock company',
      'public joint stock company',
      'open joint stock company',
      'closed joint stock company',
      'joint stock commercial bank',
      'limited liability company',
      'limited liability partnership',
      'public limited company',
      'private limited',
      'co ltd',
      'company limited',
      'and co',
      'l l c',
      's a',
      's p a',
      's r l',
      'b v',
      'n v',
      's a s',
      's de r l',
      's a de c v',
      'de c v',
      'sociedad anonima',
      'societe anonyme',
      'aktiengesellschaft',
      'gesellschaft mit beschrankter haftung',
      'obshchestvo s ogranichennoy otvetstvennostyu',
      'aktsionernoe obshchestvo',
      'publichnoe aktsionernoe obshchestvo',
      'otkrytoe aktsionernoe obshchestvo',
      'zakrytoe aktsionernoe obshchestvo',
    ].map((p) => p.split(' ')),
  )
  // Longest phrases first, so "joint stock company" wins over "company".
  .sort((a, b) => b.length - a.length);

const SPECIAL_LETTERS: Record<string, string> = {
  ß: 'ss',
  ø: 'o',
  æ: 'ae',
  œ: 'oe',
  đ: 'd',
  ł: 'l',
  ı: 'i',
  þ: 'th',
};

function baseNormalize(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[ßøæœđłıþ]/g, (c) => SPECIAL_LETTERS[c] ?? c)
    .replace(/&/g, ' and ')
    .replace(/[.'’‘`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function startsWith(tokens: string[], phrase: string[], at: number): boolean {
  if (at < 0 || at + phrase.length > tokens.length) return false;
  return phrase.every((w, i) => tokens[at + i] === w);
}

/**
 * Normalises an entity name for matching: case, diacritics and punctuation folded, "&" read as
 * "and", legal-form words removed at both ends. A name made only of legal-form words is kept.
 */
export function normalizeEntityName(raw: string): string {
  let tokens = baseNormalize(raw).split(' ').filter(Boolean);
  let changed = true;
  while (changed && tokens.length > 1) {
    changed = false;
    for (const phrase of LEGAL_FORMS) {
      if (
        phrase.length < tokens.length &&
        startsWith(tokens, phrase, tokens.length - phrase.length)
      ) {
        tokens = tokens.slice(0, tokens.length - phrase.length);
        changed = true;
        break;
      }
    }
    for (const phrase of LEGAL_FORMS) {
      if (phrase.length < tokens.length && startsWith(tokens, phrase, 0)) {
        tokens = tokens.slice(phrase.length);
        changed = true;
        break;
      }
    }
  }
  return tokens.join(' ');
}

/** Identifiers compare on letters and digits only, upper-cased; "IMO 1234567" becomes "1234567". */
export function normalizeIdentifier(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^IMO\d{7}$/.test(cleaned) ? cleaned.slice(3) : cleaned;
}

/** Identifiers shorter than this are too ambiguous to match across countries. */
const MIN_IDENTIFIER_LENGTH = 5;
/** Fuzzy matching only for names at least this long (normalised) on both sides. */
const MIN_FUZZY_LENGTH = 4;
/** Below this length only exact normalised matches count. */
const MIN_NAME_LENGTH = 3;
const TOKEN_SET_SCORE = 0.95;

interface NameRef {
  entry: SanctionsEntry;
  name: string;
}

interface FuzzyKey {
  key: string;
  tokenCount: number;
  refs: NameRef[];
}

export interface SanctionsIndex {
  lists: LoadedSanctionsList[];
  byName: Map<string, NameRef[]>;
  byTokenSet: Map<string, NameRef[]>;
  fuzzyKeys: FuzzyKey[];
  byIdentifier: Map<string, Array<{ entry: SanctionsEntry; identifier: SanctionsIdentifier }>>;
  lastUpdated: Map<string, string | null>;
}

function tokenSetKey(normalized: string): string {
  return [...new Set(normalized.split(' '))].sort().join(' ');
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

export function buildSanctionsIndex(lists: LoadedSanctionsList[]): SanctionsIndex {
  const byName = new Map<string, NameRef[]>();
  const byTokenSet = new Map<string, NameRef[]>();
  const byIdentifier: SanctionsIndex['byIdentifier'] = new Map();
  const lastUpdated = new Map<string, string | null>();
  for (const list of lists) {
    lastUpdated.set(list.list, list.lastUpdated);
    for (const entry of list.entries) {
      for (const name of [entry.primaryName, ...entry.aliases]) {
        const normalized = normalizeEntityName(name);
        if (!normalized) continue;
        pushTo(byName, normalized, { entry, name });
        pushTo(byTokenSet, tokenSetKey(normalized), { entry, name });
      }
      for (const identifier of entry.identifiers) {
        const normalized = normalizeIdentifier(identifier.value);
        if (normalized.length >= MIN_IDENTIFIER_LENGTH) {
          pushTo(byIdentifier, normalized, { entry, identifier });
        }
      }
    }
  }
  const fuzzyKeys = [...byTokenSet.entries()]
    .filter(([key]) => key.length >= MIN_FUZZY_LENGTH)
    .map(([key, refs]) => ({ key, tokenCount: key.split(' ').length, refs }));
  return { lists, byName, byTokenSet, fuzzyKeys, byIdentifier, lastUpdated };
}

/** Levenshtein distance, giving up (returning max + 1) once the distance must exceed max. */
function boundedLevenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const value = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      curr.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    prev = curr;
  }
  return prev[b.length] ?? max + 1;
}

export interface ScreenOptions {
  /** Minimum score (0..1) for fuzzy matches. Exact, token-set and identifier matches always count. */
  minScore: number;
  /** Cap on matches returned per screened entity (default 20). */
  maxMatches?: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Screens one name and/or identifiers against the index. Returns at most one match per list
 * entry (the strongest), sorted by score then list order.
 */
export function screenEntity(
  index: SanctionsIndex,
  query: { name?: string; identifiers?: string[] },
  options: ScreenOptions,
): SanctionsMatch[] {
  const best = new Map<string, SanctionsMatch>();
  const consider = (
    entry: SanctionsEntry,
    score: number,
    matchType: SanctionsMatchType,
    matchedName: string | null,
    matchedIdentifier: SanctionsIdentifier | null,
  ) => {
    const key = `${entry.list}\u0000${entry.entryId}`;
    const current = best.get(key);
    if (current && current.score >= score) return;
    best.set(key, {
      list: entry.list,
      listEntryId: entry.entryId,
      entityName: entry.primaryName,
      entityType: entry.entityType,
      matchedName,
      matchedIdentifier,
      score: round3(score),
      matchType,
      programmes: entry.programmes,
      listedOn: entry.listedOn,
      listLastUpdated: index.lastUpdated.get(entry.list) ?? null,
    });
  };

  const normalized = query.name ? normalizeEntityName(query.name) : '';
  if (normalized) {
    for (const ref of index.byName.get(normalized) ?? []) {
      consider(ref.entry, 1, 'exact_name', ref.name, null);
    }
    if (normalized.length >= MIN_NAME_LENGTH) {
      const setKey = tokenSetKey(normalized);
      for (const ref of index.byTokenSet.get(setKey) ?? []) {
        consider(ref.entry, TOKEN_SET_SCORE, 'token_set', ref.name, null);
      }
      if (setKey.length >= MIN_FUZZY_LENGTH) {
        const tokenCount = setKey.split(' ').length;
        for (const candidate of index.fuzzyKeys) {
          if (candidate.key === setKey || Math.abs(candidate.tokenCount - tokenCount) > 1) continue;
          const maxLen = Math.max(candidate.key.length, setKey.length);
          const maxDistance = Math.floor(maxLen * (1 - options.minScore));
          if (maxDistance < 1) continue;
          const distance = boundedLevenshtein(setKey, candidate.key, maxDistance);
          if (distance > maxDistance) continue;
          // Capped below the token-set score: a fuzzy match is never as strong as same tokens.
          const score = Math.min(TOKEN_SET_SCORE - 0.001, 1 - distance / maxLen);
          if (score < options.minScore) continue;
          for (const ref of candidate.refs) consider(ref.entry, score, 'fuzzy', ref.name, null);
        }
      }
    }
  }

  for (const raw of query.identifiers ?? []) {
    const id = normalizeIdentifier(raw);
    if (id.length < MIN_IDENTIFIER_LENGTH) continue;
    for (const hit of index.byIdentifier.get(id) ?? []) {
      consider(hit.entry, 1, 'identifier', null, hit.identifier);
    }
  }

  const listOrder = (id: string) => (SANCTIONS_LIST_IDS as readonly string[]).indexOf(id);
  return [...best.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        listOrder(a.list) - listOrder(b.list) ||
        a.listEntryId.localeCompare(b.listEntryId),
    )
    .slice(0, options.maxMatches ?? 20);
}

function describeLists(load: SanctionsLoadResult): string {
  return load.loaded
    .map((l) => `${SANCTIONS_LIST_LABELS[l.list]} (as of ${l.lastUpdated ?? 'unknown date'})`)
    .join(', ');
}

/** recordId of the sanctions_screen record of a target: sanctions:<origin>:<label>. */
export function sanctionsRecordId(target: ScreeningTarget): string {
  const label = target.originRecordId ?? target.name ?? target.identifiers.join(',');
  return `sanctions:${target.origin}:${label}`;
}

/** Builds the dataset record for one screened entity. Never claims the entity is "clear". */
export function buildSanctionsScreenRecord(args: {
  target: ScreeningTarget;
  matches: SanctionsMatch[];
  load: SanctionsLoadResult;
}): SanctionsScreenRecord {
  const { target, matches, load } = args;
  const lists = describeLists(load);
  let summary =
    matches.length === 0
      ? `No match found in ${lists}.`
      : `${matches.length} potential match${matches.length === 1 ? '' : 'es'} in ${lists}. ` +
        'A name match is not a confirmed identity: review each one.';
  if (load.failed.length > 0) {
    summary += ` Lists not screened (unavailable): ${load.failed
      .map((f) => SANCTIONS_LIST_LABELS[f.list])
      .join(', ')}.`;
  }
  return {
    recordType: 'sanctions_screen',
    recordId: sanctionsRecordId(target),
    screenedName: target.name ?? null,
    screenedIdentifiers: target.identifiers,
    origin: target.origin,
    originRecordId: target.originRecordId ?? null,
    matchCount: matches.length,
    matches,
    listsScreened: load.loaded.map((l) => ({
      list: l.list,
      lastUpdated: l.lastUpdated,
      entityCount: l.entries.length,
      fetchedAt: l.fetchedAt,
      fromCache: l.fromCache,
    })),
    listsUnavailable: load.failed,
    complete: load.failed.length === 0,
    summary,
    disclaimer: SANCTIONS_DISCLAIMER,
  };
}

/** VIES returns "---" (or nothing) when a member state does not disclose the trader name. */
const UNDISCLOSED_NAME = /^[\s-]*$/;

/**
 * Screening targets for the entities resolved in this run: GLEIF (name + LEI), SIRENE (name +
 * SIREN) and VAT numbers VIES confirmed valid with a disclosed name (name + full VAT number).
 */
export function resolvedScreeningTargets(records: KybOutputRecord[]): ScreeningTarget[] {
  const targets: ScreeningTarget[] = [];
  for (const record of records) {
    if (record.recordType === 'gleif_entity') {
      targets.push({
        name: record.legalName,
        identifiers: [record.lei],
        origin: 'gleif',
        originRecordId: record.recordId,
      });
    } else if (record.recordType === 'french_company') {
      targets.push({
        name: record.legalName,
        identifiers: [record.siren],
        origin: 'sirene',
        originRecordId: record.recordId,
      });
    } else if (
      record.recordType === 'eu_vat' &&
      record.valid === true &&
      record.name &&
      !UNDISCLOSED_NAME.test(record.name)
    ) {
      targets.push({
        name: record.name,
        identifiers: [`${record.countryCode ?? ''}${record.vatNumber}`],
        origin: 'vies',
        originRecordId: record.recordId,
      });
    }
  }
  return targets;
}
