import { describe, expect, it } from 'vitest';
import { parseGleifRecord } from '../../src/domain/kyb-parsers.js';
import {
  parseActorInput,
  type EuVatResult,
  type GleifEntity,
} from '../../src/domain/kyb-schema.js';
import {
  computeWatchlistId,
  diffEntity,
  mergeSanctionsSnapshot,
  snapshotFromRecord,
  type EntitySnapshot,
  type SanctionsSnapshot,
} from '../../src/domain/monitor.js';
import type { SanctionsScreenRecord } from '../../src/domain/sanctions-schema.js';

const T0 = '2026-11-01T06:00:00.000Z';
const T1 = '2026-11-30T06:00:00.000Z';

function vat(overrides: Partial<EuVatResult> = {}): EuVatResult {
  return {
    recordType: 'eu_vat',
    recordId: 'vat:IE6388047V',
    countryCode: 'IE',
    vatNumber: '6388047V',
    valid: true,
    viesStatus: 'ok',
    viesError: null,
    name: 'GOOGLE IRELAND LIMITED',
    address: '3RD FLOOR, GORDON HOUSE, DUBLIN 4',
    requestDate: '2026-11-30+01:00',
    ...overrides,
  };
}

function lei(overrides: Partial<GleifEntity> = {}): GleifEntity {
  return {
    recordType: 'gleif_entity',
    recordId: 'lei:HWUPKR0MPOU8FGXBT394',
    lei: 'HWUPKR0MPOU8FGXBT394',
    legalName: 'Apple Inc.',
    country: 'US',
    city: 'Cupertino',
    addressLines: ['One Apple Park Way'],
    postalCode: '95014',
    entityStatus: 'ACTIVE',
    registrationStatus: 'ISSUED',
    legalFormId: 'XTIQ',
    category: 'GENERAL',
    nextRenewalDate: '2027-03-08T17:27:20Z',
    lastUpdateDate: '2026-03-03T16:34:33Z',
    directParent: null,
    ultimateParent: null,
    gleifUrl: 'https://search.gleif.org/#/record/HWUPKR0MPOU8FGXBT394',
    ...overrides,
  };
}

function screen(
  matches: Array<{ list: 'ofac_sdn' | 'eu_fsf' | 'uk_fcdo'; id: string }>,
  lists: Array<'ofac_sdn' | 'eu_fsf' | 'uk_fcdo'> = ['ofac_sdn', 'eu_fsf', 'uk_fcdo'],
): SanctionsScreenRecord {
  return {
    recordType: 'sanctions_screen',
    recordId: 'sanctions:input:Sovcomflot',
    screenedName: 'Sovcomflot',
    screenedIdentifiers: [],
    origin: 'input',
    originRecordId: null,
    matchCount: matches.length,
    matches: matches.map((m) => ({
      list: m.list,
      listEntryId: m.id,
      entityName: `SOVCOMFLOT ${m.id}`,
      entityType: 'entity',
      matchedName: 'SOVCOMFLOT',
      matchedIdentifier: null,
      score: 1,
      matchType: 'exact_name',
      programmes: ['RUSSIA-EO14024'],
      listedOn: null,
      listLastUpdated: '2026-11-23',
    })),
    listsScreened: lists.map((list) => ({
      list,
      lastUpdated: `2026-11-2${lists.indexOf(list)}`,
      entityCount: 100,
      fetchedAt: T1,
      fromCache: false,
    })),
    listsUnavailable: [],
    complete: true,
    summary: '',
    disclaimer: '',
  };
}

const snap = (record: Parameters<typeof snapshotFromRecord>[0], at = T0): EntitySnapshot => {
  const s = snapshotFromRecord(record, at);
  if (!s) throw new Error('no snapshot');
  return s;
};

const diff = (key: string, prev: EntitySnapshot | undefined, curr: EntitySnapshot) =>
  diffEntity({
    watchlistId: 'wl-test',
    entityKey: key,
    previous: prev,
    current: curr,
    detectedAt: T1,
  });

describe('GLEIF parser: renewal and update dates', () => {
  it('reads nextRenewalDate and lastUpdateDate from the registration block', () => {
    const entity = parseGleifRecord({
      id: 'X',
      attributes: {
        lei: 'X',
        registration: {
          status: 'LAPSED',
          nextRenewalDate: '2026-12-01T00:00:00Z',
          lastUpdateDate: '2026-11-02T10:00:00Z',
        },
      },
    });
    expect(entity.registrationStatus).toBe('LAPSED');
    expect(entity.nextRenewalDate).toBe('2026-12-01T00:00:00Z');
    expect(entity.lastUpdateDate).toBe('2026-11-02T10:00:00Z');
    expect(parseGleifRecord({ id: 'Y' })).toMatchObject({
      nextRenewalDate: null,
      lastUpdateDate: null,
    });
  });
});

describe('snapshotFromRecord', () => {
  it('keeps only the fields that matter, and nothing for unanswered VAT checks', () => {
    expect(snap(vat())).toEqual({
      checkType: 'vat',
      valid: true,
      name: 'GOOGLE IRELAND LIMITED',
      address: '3RD FLOOR, GORDON HOUSE, DUBLIN 4',
      sourceDate: '2026-11-30+01:00',
      checkedAt: T0,
    });
    expect(snapshotFromRecord(vat({ viesStatus: 'unavailable', valid: null }), T0)).toBeNull();
    expect(snapshotFromRecord(vat({ viesStatus: 'invalid_format', valid: null }), T0)).toBeNull();
    expect(snap(lei({ directParent: { lei: 'P1', legalName: 'Parent', country: 'US' } }))).toEqual({
      checkType: 'lei',
      legalName: 'Apple Inc.',
      address: 'One Apple Park Way, Cupertino, 95014, US',
      entityStatus: 'ACTIVE',
      registrationStatus: 'ISSUED',
      nextRenewalDate: '2027-03-08T17:27:20Z',
      directParentLei: 'P1',
      ultimateParentLei: null,
      sourceDate: '2026-03-03T16:34:33Z',
      checkedAt: T0,
    });
    expect(
      snap(
        screen([
          { list: 'eu_fsf', id: 'EU.1' },
          { list: 'ofac_sdn', id: '34741' },
        ]),
      ),
    ).toEqual({
      checkType: 'sanctions',
      originRecordId: null,
      listsScreened: ['eu_fsf', 'ofac_sdn', 'uk_fcdo'],
      listDates: { ofac_sdn: '2026-11-20', eu_fsf: '2026-11-21', uk_fcdo: '2026-11-22' },
      matches: [
        {
          list: 'eu_fsf',
          entryId: 'EU.1',
          entityName: 'SOVCOMFLOT EU.1',
          programmes: ['RUSSIA-EO14024'],
        },
        {
          list: 'ofac_sdn',
          entryId: '34741',
          entityName: 'SOVCOMFLOT 34741',
          programmes: ['RUSSIA-EO14024'],
        },
      ],
      checkedAt: T0,
    });
  });
});

describe('diffEntity: VAT', () => {
  it('reports nothing when only whitespace or letter case changed', () => {
    const curr = snap(vat({ name: ' google  ireland limited ' }), T1);
    expect(diff('vat:IE6388047V', snap(vat()), curr)).toEqual([]);
  });

  it('reports vat_invalidated with previous and current values, without a name change', () => {
    const changes = diff(
      'vat:IE6388047V',
      snap(vat()),
      snap(vat({ valid: false, name: null, address: null }), T1),
    );
    expect(changes).toEqual([
      expect.objectContaining({
        recordType: 'monitor_change',
        recordId: 'change:vat:IE6388047V:vat_invalidated',
        watchlistId: 'wl-test',
        entityKey: 'vat:IE6388047V',
        checkType: 'vat',
        change: 'vat_invalidated',
        field: 'valid',
        previous: true,
        current: false,
        detectedAt: T1,
        previousCheckedAt: T0,
        sourceDate: '2026-11-30+01:00',
      }),
    ]);
    expect(changes[0]?.summary).toMatch(/no longer valid/i);
  });

  it('reports vat_revalidated, vat_name_changed and vat_address_changed', () => {
    expect(
      diff('vat:IE6388047V', snap(vat({ valid: false, name: null })), snap(vat(), T1)).map(
        (c) => c.change,
      ),
    ).toEqual(['vat_revalidated']);
    const changes = diff(
      'vat:IE6388047V',
      snap(vat()),
      snap(vat({ name: 'GOOGLE IRELAND HOLDINGS', address: 'DUBLIN 2' }), T1),
    );
    expect(changes.map((c) => [c.change, c.previous, c.current])).toEqual([
      ['vat_name_changed', 'GOOGLE IRELAND LIMITED', 'GOOGLE IRELAND HOLDINGS'],
      ['vat_address_changed', '3RD FLOOR, GORDON HOUSE, DUBLIN 4', 'DUBLIN 2'],
    ]);
  });

  it('does not report a name that a member state stopped (or started) disclosing', () => {
    expect(
      diff('vat:IE6388047V', snap(vat()), snap(vat({ name: null, address: null }), T1)),
    ).toEqual([]);
  });
});

describe('diffEntity: LEI', () => {
  it('reports lei_lapsed, other status changes, name, address, parent and renewal date changes', () => {
    const changes = diff(
      'lei:HWUPKR0MPOU8FGXBT394',
      snap(lei()),
      snap(
        lei({
          registrationStatus: 'LAPSED',
          entityStatus: 'INACTIVE',
          legalName: 'Apple Holdings Inc.',
          city: 'Austin',
          nextRenewalDate: '2028-03-08T17:27:20Z',
          ultimateParent: { lei: 'ULT1', legalName: 'Ult', country: 'US' },
          lastUpdateDate: '2026-11-29T00:00:00Z',
        }),
        T1,
      ),
    );
    expect(changes.map((c) => [c.change, c.field, c.previous, c.current])).toEqual([
      ['lei_lapsed', 'registrationStatus', 'ISSUED', 'LAPSED'],
      ['lei_status_changed', 'entityStatus', 'ACTIVE', 'INACTIVE'],
      ['lei_name_changed', 'legalName', 'Apple Inc.', 'Apple Holdings Inc.'],
      [
        'lei_address_changed',
        'address',
        'One Apple Park Way, Cupertino, 95014, US',
        'One Apple Park Way, Austin, 95014, US',
      ],
      [
        'lei_renewal_date_changed',
        'nextRenewalDate',
        '2027-03-08T17:27:20Z',
        '2028-03-08T17:27:20Z',
      ],
      ['lei_parent_changed', 'ultimateParentLei', null, 'ULT1'],
    ]);
    expect(changes.every((c) => c.sourceDate === '2026-11-29T00:00:00Z')).toBe(true);
    expect(
      diff('lei:X', snap(lei()), snap(lei({ registrationStatus: 'RETIRED' }), T1)).map(
        (c) => c.change,
      ),
    ).toEqual(['lei_status_changed']);
  });

  it('reports lei_renewal_due once when the renewal date enters the 30-day window', () => {
    const soon = '2026-12-20T00:00:00Z'; // 20 days after T1
    const prev = snap(lei({ nextRenewalDate: soon }), '2026-11-01T06:00:00.000Z'); // 49 days before
    const changes = diff('lei:X', prev, snap(lei({ nextRenewalDate: soon }), T1));
    expect(changes.map((c) => [c.change, c.current])).toEqual([['lei_renewal_due', soon]]);
    expect(changes[0]?.summary).toMatch(/20 days/);
    // Next day: already reported, same date, nothing new.
    const again = diffEntity({
      watchlistId: 'wl-test',
      entityKey: 'lei:X',
      previous: snap(lei({ nextRenewalDate: soon }), T1),
      current: snap(lei({ nextRenewalDate: soon }), '2026-12-01T06:00:00.000Z'),
      detectedAt: '2026-12-01T06:00:00.000Z',
    });
    expect(again).toEqual([]);
  });

  it('flags a renewal already due on the first check, but not for a lapsed LEI', () => {
    expect(
      diff('lei:X', undefined, snap(lei({ nextRenewalDate: '2026-12-05T00:00:00Z' }), T1)).map(
        (c) => c.change,
      ),
    ).toEqual(['lei_renewal_due']);
    expect(diff('lei:X', undefined, snap(lei(), T1))).toEqual([]);
    expect(
      diff(
        'lei:X',
        undefined,
        snap(lei({ registrationStatus: 'LAPSED', nextRenewalDate: '2026-11-01T00:00:00Z' }), T1),
      ),
    ).toEqual([]);
  });
});

describe('diffEntity: sanctions', () => {
  it('reports one new_sanctions_match / sanctions_match_removed per list entry', () => {
    const prev = snap(screen([{ list: 'ofac_sdn', id: '34741' }]));
    const curr = snap(screen([{ list: 'eu_fsf', id: 'EU.1' }]), T1);
    const changes = diff('sanctions:input:Sovcomflot', prev, curr);
    expect(changes.map((c) => [c.recordId, c.change, c.previous, c.current, c.sourceDate])).toEqual(
      [
        [
          'change:sanctions:input:Sovcomflot:new_sanctions_match:eu_fsf:EU.1',
          'new_sanctions_match',
          null,
          {
            list: 'eu_fsf',
            entryId: 'EU.1',
            entityName: 'SOVCOMFLOT EU.1',
            programmes: ['RUSSIA-EO14024'],
          },
          '2026-11-21',
        ],
        [
          'change:sanctions:input:Sovcomflot:sanctions_match_removed:ofac_sdn:34741',
          'sanctions_match_removed',
          {
            list: 'ofac_sdn',
            entryId: '34741',
            entityName: 'SOVCOMFLOT 34741',
            programmes: ['RUSSIA-EO14024'],
          },
          null,
          '2026-11-20',
        ],
      ],
    );
  });

  it('never reports a removal on a list that was not screened this time, and carries its matches forward', () => {
    const prev = snap(
      screen([
        { list: 'ofac_sdn', id: '34741' },
        { list: 'eu_fsf', id: 'EU.1' },
      ]),
    );
    const curr = snap(
      screen([{ list: 'eu_fsf', id: 'EU.1' }], ['eu_fsf', 'uk_fcdo']),
      T1,
    ) as SanctionsSnapshot;
    expect(diff('sanctions:input:Sovcomflot', prev, curr)).toEqual([]);
    const merged = mergeSanctionsSnapshot(prev as SanctionsSnapshot, curr);
    expect(merged.listsScreened).toEqual(['eu_fsf', 'ofac_sdn', 'uk_fcdo']);
    expect(merged.matches.map((m) => `${m.list}:${m.entryId}`)).toEqual([
      'eu_fsf:EU.1',
      'ofac_sdn:34741',
    ]);
    expect(merged.listDates.ofac_sdn).toBe('2026-11-20');
    expect(merged.checkedAt).toBe(T1);
  });
});

describe('computeWatchlistId', () => {
  it('is stable for the same watchlist in any order and a valid key-value store key', () => {
    const a = computeWatchlistId(
      parseActorInput({
        mode: 'monitor',
        vatNumbers: ['IE6388047V', 'de 123456789'],
        leis: ['hwupkr0mpou8fgxbt394'],
      }),
    );
    const b = computeWatchlistId(
      parseActorInput({
        mode: 'monitor',
        vatNumbers: ['DE123456789', 'IE 6388047V'],
        leis: ['HWUPKR0MPOU8FGXBT394'],
      }),
    );
    const c = computeWatchlistId(parseActorInput({ mode: 'monitor', vatNumbers: ['IE6388047V'] }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^wl-[0-9a-f]{16}$/);
  });
});
