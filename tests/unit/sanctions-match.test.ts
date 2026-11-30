import { describe, expect, it } from 'vitest';
import {
  buildSanctionsIndex,
  buildSanctionsScreenRecord,
  normalizeEntityName,
  normalizeIdentifier,
  screenEntity,
} from '../../src/domain/sanctions-match.js';
import type { LoadedSanctionsList, SanctionsEntry } from '../../src/domain/sanctions-schema.js';

function entry(
  partial: Partial<SanctionsEntry> & Pick<SanctionsEntry, 'entryId' | 'primaryName'>,
): SanctionsEntry {
  return {
    list: 'ofac_sdn',
    entityType: 'entity',
    aliases: [],
    identifiers: [],
    programmes: ['RUSSIA-EO14024'],
    listedOn: null,
    ...partial,
  };
}

function list(
  id: LoadedSanctionsList['list'],
  entries: SanctionsEntry[],
  lastUpdated = '2026-11-23',
): LoadedSanctionsList {
  return {
    list: id,
    lastUpdated,
    entries: entries.map((e) => ({ ...e, list: id })),
    sourceUrl: `https://example.test/${id}.xml`,
    fetchedAt: '2026-11-30T08:00:00.000Z',
    fromCache: false,
  };
}

describe('normalizeEntityName', () => {
  it('folds case, diacritics and punctuation', () => {
    expect(normalizeEntityName('Société Générale, S.A.')).toBe('societe generale');
    expect(normalizeEntityName("  O'Brien & Sons  ")).toBe('obrien and sons');
  });

  it('strips legal-form prefixes and suffixes', () => {
    expect(normalizeEntityName('OOO Romashka')).toBe('romashka');
    expect(normalizeEntityName('Romashka LLC')).toBe('romashka');
    expect(normalizeEntityName('Acme GmbH')).toBe('acme');
    expect(normalizeEntityName('Fiat S.p.A.')).toBe('fiat');
    expect(normalizeEntityName('ANGLO-CARIBBEAN CO., LTD.')).toBe('anglo caribbean');
    expect(normalizeEntityName('Joint Stock Company Rosneft Oil Company')).toBe('rosneft oil');
    expect(normalizeEntityName('AO Kronshtadt')).toBe('kronshtadt');
    expect(normalizeEntityName('PJSC Sovcomflot')).toBe('sovcomflot');
  });

  it('keeps a legal-form word that is the whole name', () => {
    expect(normalizeEntityName('Limited')).toBe('limited');
  });
});

describe('normalizeIdentifier', () => {
  it('keeps letters and digits only, upper-cased, and drops the IMO prefix', () => {
    expect(normalizeIdentifier('IMO 9562233')).toBe('9562233');
    expect(normalizeIdentifier('imo9562233')).toBe('9562233');
    expect(normalizeIdentifier('1027700043502 ')).toBe('1027700043502');
    expect(normalizeIdentifier('253400-JPTC5F2CI3RZ48')).toBe('253400JPTC5F2CI3RZ48');
  });
});

describe('screenEntity', () => {
  const index = buildSanctionsIndex([
    list('ofac_sdn', [
      entry({
        entryId: '100',
        primaryName: 'ROSNEFT OIL COMPANY',
        aliases: ['OAO ROSNEFT'],
        identifiers: [{ type: 'Registration Number', value: '1027700043502' }],
      }),
      entry({
        entryId: '200',
        primaryName: 'PETREL 8',
        entityType: 'vessel',
        identifiers: [{ type: 'Vessel Registration Identification', value: 'IMO 9562233' }],
      }),
      entry({ entryId: '300', primaryName: 'BANK MELLI IRAN' }),
      entry({ entryId: '400', primaryName: 'AB' }),
    ]),
    list(
      'uk_fcdo',
      [entry({ entryId: 'RUS0001', primaryName: 'Rosneft Oil Company PJSC' })],
      '2026-11-26',
    ),
  ]);

  it('matches an exact normalised name on every list that carries it', () => {
    const matches = screenEntity(index, { name: 'Rosneft Oil Company' }, { minScore: 0.85 });
    expect(matches.map((m) => [m.list, m.listEntryId, m.matchType, m.score])).toEqual([
      ['ofac_sdn', '100', 'exact_name', 1],
      ['uk_fcdo', 'RUS0001', 'exact_name', 1],
    ]);
    expect(matches[0]).toMatchObject({
      matchedName: 'ROSNEFT OIL COMPANY',
      entityName: 'ROSNEFT OIL COMPANY',
      programmes: ['RUSSIA-EO14024'],
      listLastUpdated: '2026-11-23',
      entityType: 'entity',
    });
  });

  it('matches an alias and reports which alias matched', () => {
    const [match] = screenEntity(index, { name: 'Rosneft' }, { minScore: 0.85 });
    expect(match).toMatchObject({
      listEntryId: '100',
      matchedName: 'OAO ROSNEFT',
      matchType: 'exact_name',
    });
  });

  it('matches the same tokens in another order as token_set', () => {
    const [match] = screenEntity(index, { name: 'Iran Bank Melli' }, { minScore: 0.85 });
    expect(match).toMatchObject({ listEntryId: '300', matchType: 'token_set', score: 0.95 });
  });

  it('matches a small spelling difference as fuzzy, only above minScore', () => {
    const [match] = screenEntity(index, { name: 'Bank Meli Iran' }, { minScore: 0.85 });
    expect(match).toMatchObject({ listEntryId: '300', matchType: 'fuzzy' });
    expect(match?.score).toBeGreaterThanOrEqual(0.85);
    expect(match?.score).toBeLessThan(0.95);
    expect(screenEntity(index, { name: 'Bank Meli Iran' }, { minScore: 0.99 })).toEqual([]);
  });

  it('does not fuzzy-match unrelated or very short names', () => {
    expect(screenEntity(index, { name: 'Bank of Italy' }, { minScore: 0.85 })).toEqual([]);
    expect(screenEntity(index, { name: 'AC' }, { minScore: 0.5 })).toEqual([]);
    expect(screenEntity(index, { name: 'Apple Inc.' }, { minScore: 0.85 })).toEqual([]);
  });

  it('matches identifiers (IMO, registration numbers) after normalisation', () => {
    const [vessel] = screenEntity(index, { identifiers: ['IMO9562233'] }, { minScore: 0.85 });
    expect(vessel).toMatchObject({
      listEntryId: '200',
      matchType: 'identifier',
      score: 1,
      matchedIdentifier: { type: 'Vessel Registration Identification', value: 'IMO 9562233' },
    });
    const [company] = screenEntity(index, { identifiers: ['1027700043502'] }, { minScore: 0.85 });
    expect(company).toMatchObject({ listEntryId: '100', matchType: 'identifier' });
  });

  it('returns one match per list entry, keeping the strongest', () => {
    const matches = screenEntity(
      index,
      { name: 'Rosneft Oil Company', identifiers: ['1027700043502'] },
      { minScore: 0.85 },
    );
    expect(matches.filter((m) => m.list === 'ofac_sdn' && m.listEntryId === '100')).toHaveLength(1);
  });

  it('caps the number of matches', () => {
    const matches = screenEntity(
      index,
      { name: 'Rosneft Oil Company' },
      { minScore: 0.85, maxMatches: 1 },
    );
    expect(matches).toHaveLength(1);
  });
});

describe('buildSanctionsScreenRecord', () => {
  const loaded = [list('ofac_sdn', [entry({ entryId: '300', primaryName: 'BANK MELLI IRAN' })])];
  const index = buildSanctionsIndex(loaded);

  it('never says "clear": no match is "no match found in <lists> as of <dates>" plus a disclaimer', () => {
    const record = buildSanctionsScreenRecord({
      target: { name: 'Apple Inc.', identifiers: [], origin: 'input' },
      matches: screenEntity(index, { name: 'Apple Inc.' }, { minScore: 0.85 }),
      load: { loaded, failed: [{ list: 'eu_fsf', error: 'HTTP 503' }] },
    });
    expect(record).toMatchObject({
      recordType: 'sanctions_screen',
      recordId: 'sanctions:input:Apple Inc.',
      screenedName: 'Apple Inc.',
      matchCount: 0,
      matches: [],
      complete: false,
      listsScreened: [
        {
          list: 'ofac_sdn',
          lastUpdated: '2026-11-23',
          entityCount: 1,
          fetchedAt: '2026-11-30T08:00:00.000Z',
          fromCache: false,
        },
      ],
      listsUnavailable: [{ list: 'eu_fsf', error: 'HTTP 503' }],
    });
    expect(record.summary).toContain('No match found in OFAC SDN List (as of 2026-11-23)');
    expect(record.summary).toContain('not screened');
    expect(record.summary.toLowerCase()).not.toContain('clear');
    expect(record.disclaimer).toMatch(/not legal advice/i);
  });

  it('summarises potential matches', () => {
    const record = buildSanctionsScreenRecord({
      target: {
        name: 'Bank Melli Iran',
        identifiers: [],
        origin: 'gleif',
        originRecordId: 'lei:X',
      },
      matches: screenEntity(index, { name: 'Bank Melli Iran' }, { minScore: 0.85 }),
      load: { loaded, failed: [] },
    });
    expect(record).toMatchObject({
      matchCount: 1,
      complete: true,
      origin: 'gleif',
      originRecordId: 'lei:X',
    });
    expect(record.summary).toMatch(/^1 potential match/);
  });
});
