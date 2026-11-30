import { describe, expect, it } from 'vitest';
import { runKybExtraction, type KybBillingEvent } from '../../src/adapters/apify-actor.js';
import type { RawEuVatResponse, RawGleifRecord } from '../../src/domain/kyb-parsers.js';
import type { MonitorState } from '../../src/domain/monitor.js';
import type { LoadedSanctionsList, SanctionsListId } from '../../src/domain/sanctions-schema.js';
import type { KybSource } from '../../src/ports/kyb-source.js';
import type { MonitorStateStore, MonitorSummary } from '../../src/ports/monitor-state.js';
import type { SanctionsListProvider } from '../../src/ports/sanctions-source.js';

const LEI_A = 'HWUPKR0MPOU8FGXBT394';
const LEI_B = '5493001KJTIIGC8Y1R12';

/** Mutable world: each test edits it between runs to simulate what changed at the source. */
function world() {
  const vat: Record<string, RawEuVatResponse | 'throw'> = {
    IE6388047V: {
      valid: true,
      name: 'GOOGLE IRELAND LIMITED',
      address: 'DUBLIN 4',
      requestDate: '2026-11-30+01:00',
    },
    DE123456789: { valid: true, requestDate: '2026-11-30+01:00' },
  };
  const gleif: Record<string, RawGleifRecord | null | 'throw'> = {
    [LEI_A]: {
      id: LEI_A,
      attributes: {
        lei: LEI_A,
        entity: {
          legalName: { name: 'Apple Inc.' },
          legalAddress: { country: 'US', city: 'Cupertino' },
          status: 'ACTIVE',
        },
        registration: {
          status: 'ISSUED',
          nextRenewalDate: '2027-03-08T17:27:20Z',
          lastUpdateDate: '2026-03-03T16:34:33Z',
        },
      },
    },
    [LEI_B]: {
      id: LEI_B,
      attributes: {
        lei: LEI_B,
        entity: {
          legalName: { name: 'Sovcomflot' },
          legalAddress: { country: 'RU' },
          status: 'ACTIVE',
        },
        registration: { status: 'ISSUED', nextRenewalDate: '2027-06-01T00:00:00Z' },
      },
    },
  };
  const sdnEntries: LoadedSanctionsList['entries'] = [];
  const failingLists = new Set<SanctionsListId>();
  const calls: string[] = [];
  const source: KybSource = {
    async searchGleifEntities(query) {
      calls.push(`gleif-search:${query}`);
      return [];
    },
    async getGleifEntityByLei(lei) {
      calls.push(`gleif-lei:${lei}`);
      const r = gleif[lei];
      if (r === 'throw') throw new Error('GLEIF HTTP 503');
      return r ?? null;
    },
    async getGleifParents() {
      return { directParent: null, ultimateParent: null };
    },
    async checkEuVat(countryCode, vatNumber) {
      calls.push(`vies:${countryCode}${vatNumber}`);
      const r = vat[`${countryCode}${vatNumber}`];
      if (r === 'throw') throw new Error('timeout');
      return { countryCode, vatNumber, ...(r ?? { valid: false }) };
    },
    async searchFrenchCompanies(query) {
      calls.push(`sirene:${query}`);
      return [];
    },
  };
  const list = (id: SanctionsListId): LoadedSanctionsList => ({
    list: id,
    lastUpdated: '2026-11-23',
    sourceUrl: `https://${id}.test`,
    fetchedAt: '2026-11-30T05:00:00.000Z',
    fromCache: false,
    entries: id === 'ofac_sdn' ? sdnEntries : [],
  });
  const sanctions: SanctionsListProvider = {
    async load(lists) {
      return {
        loaded: lists.filter((l) => !failingLists.has(l)).map(list),
        failed: lists
          .filter((l) => failingLists.has(l))
          .map((l) => ({ list: l, error: 'HTTP 503' })),
      };
    },
  };
  return { vat, gleif, sdnEntries, failingLists, calls, source, sanctions };
}

function memoryStore() {
  const data = new Map<string, MonitorState>();
  const store: MonitorStateStore = {
    async get(id) {
      const v = data.get(id);
      return v ? structuredClone(v) : null;
    },
    async set(id, state) {
      data.set(id, structuredClone(state));
    },
  };
  return { data, store };
}

async function run(
  input: Record<string, unknown>,
  w: ReturnType<typeof world>,
  store: MonitorStateStore,
  at = '2026-11-30T06:00:00.000Z',
) {
  const charges: Array<{ eventName: KybBillingEvent; count: number }> = [];
  const pushed: Array<Record<string, unknown>> = [];
  const summaries: MonitorSummary[] = [];
  await runKybExtraction(
    { mode: 'monitor', ...input },
    {
      source: w.source,
      sanctions: w.sanctions,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
      pushData: async (items) => {
        pushed.push(...(items as unknown as Array<Record<string, unknown>>));
      },
      monitorState: store,
      saveSummary: async (s) => {
        summaries.push(s);
      },
      now: () => new Date(at),
    },
  );
  const total = (e: KybBillingEvent) =>
    charges.filter((c) => c.eventName === e).reduce((n, c) => n + c.count, 0);
  return { charges, pushed, summary: summaries[0], total, types: pushed.map((p) => p.recordType) };
}

const WATCHLIST = {
  watchlistId: 'suppliers-eu',
  vatNumbers: ['IE6388047V', 'DE123456789'],
  leis: [LEI_A],
  sanctionsNames: ['Sovcomflot'],
};

describe('monitor mode', () => {
  it('first run is a baseline: every checked entity is written once, charged as usual plus one monitor-run', async () => {
    const w = world();
    const { data, store } = memoryStore();
    const r = await run(WATCHLIST, w, store);
    expect(r.types).toEqual(['eu_vat', 'eu_vat', 'gleif_entity', 'sanctions_screen']);
    expect(
      r.pushed.every((p) => p.monitorStatus === 'baseline' && p.watchlistId === 'suppliers-eu'),
    ).toBe(true);
    expect(r.total('entity-checked')).toBe(3);
    expect(r.total('sanctions-screen')).toBe(1);
    expect(r.total('monitor-run')).toBe(1);
    expect(r.summary).toMatchObject({
      watchlistId: 'suppliers-eu',
      baselineRun: true,
      checked: 4,
      baseline: 4,
      changed: 0,
      changes: 0,
      unchanged: 0,
      unavailable: 0,
      invalid: 0,
    });
    expect(Object.keys(data.get('suppliers-eu')?.entities ?? {}).sort()).toEqual([
      `lei:${LEI_A}`,
      'sanctions:input:Sovcomflot',
      'vat:DE123456789',
      'vat:IE6388047V',
    ]);
    // Monitor mode never runs a name search, even with the Console prefill "Apple".
    expect(w.calls.some((c) => c.startsWith('gleif-search'))).toBe(false);
  });

  it('a second run with nothing changed writes no records but still charges the checks', async () => {
    const w = world();
    const { store } = memoryStore();
    await run(WATCHLIST, w, store);
    const r = await run({ ...WATCHLIST, query: 'Apple' }, w, store, '2026-12-01T06:00:00.000Z');
    expect(r.pushed).toEqual([]);
    expect(r.total('entity-checked')).toBe(3);
    expect(r.total('sanctions-screen')).toBe(1);
    expect(r.total('monitor-run')).toBe(1);
    expect(r.summary).toMatchObject({ baselineRun: false, checked: 4, unchanged: 4, changed: 0 });
    expect(r.summary?.ignoredInputs).toEqual(['query']);
  });

  it('emitUnchanged writes the unchanged records too', async () => {
    const w = world();
    const { store } = memoryStore();
    await run(WATCHLIST, w, store);
    const r = await run({ ...WATCHLIST, emitUnchanged: true }, w, store);
    expect(r.pushed.map((p) => [p.recordType, p.monitorStatus])).toEqual([
      ['eu_vat', 'unchanged'],
      ['eu_vat', 'unchanged'],
      ['gleif_entity', 'unchanged'],
      ['sanctions_screen', 'unchanged'],
    ]);
  });

  it('reports only the changes: invalidated VAT, lapsed LEI, new sanctions match', async () => {
    const w = world();
    const { data, store } = memoryStore();
    await run(WATCHLIST, w, store);

    w.vat.IE6388047V = { valid: false, requestDate: '2026-12-01+01:00' };
    const rec = w.gleif[LEI_A] as RawGleifRecord;
    rec.attributes!.registration = {
      status: 'LAPSED',
      nextRenewalDate: '2026-11-25T00:00:00Z',
      lastUpdateDate: '2026-11-26T00:00:00Z',
    };
    w.sdnEntries.push({
      list: 'ofac_sdn',
      entryId: '34741',
      entityType: 'entity',
      primaryName: 'JOINT STOCK COMPANY SOVCOMFLOT',
      aliases: [],
      identifiers: [],
      programmes: ['RUSSIA-EO14024'],
      listedOn: null,
    });

    const r = await run(WATCHLIST, w, store, '2026-12-01T06:00:00.000Z');
    expect(r.types.every((t) => t === 'monitor_change')).toBe(true);
    expect(r.pushed.map((p) => [p.entityKey, p.change, p.previous, p.current])).toEqual([
      ['vat:IE6388047V', 'vat_invalidated', true, false],
      [`lei:${LEI_A}`, 'lei_lapsed', 'ISSUED', 'LAPSED'],
      [`lei:${LEI_A}`, 'lei_renewal_date_changed', '2027-03-08T17:27:20Z', '2026-11-25T00:00:00Z'],
      [
        'sanctions:input:Sovcomflot',
        'new_sanctions_match',
        null,
        {
          list: 'ofac_sdn',
          entryId: '34741',
          entityName: 'JOINT STOCK COMPANY SOVCOMFLOT',
          programmes: ['RUSSIA-EO14024'],
        },
      ],
    ]);
    expect(r.pushed[0]).toMatchObject({
      watchlistId: 'suppliers-eu',
      checkType: 'vat',
      detectedAt: '2026-12-01T06:00:00.000Z',
      previousCheckedAt: '2026-11-30T06:00:00.000Z',
      sourceDate: '2026-12-01+01:00',
    });
    expect(r.summary).toMatchObject({
      checked: 4,
      changed: 3,
      changes: 4,
      unchanged: 1,
      changesByType: {
        vat_invalidated: 1,
        lei_lapsed: 1,
        lei_renewal_date_changed: 1,
        new_sanctions_match: 1,
      },
    });
    // The new state is the baseline for the next run: a third identical run reports nothing.
    expect(data.get('suppliers-eu')?.entities['vat:IE6388047V']).toMatchObject({ valid: false });
    const r3 = await run(WATCHLIST, w, store, '2026-12-02T06:00:00.000Z');
    expect(r3.pushed).toEqual([]);
  });

  it('an unavailable source is never a change: error record, previous state kept, not charged', async () => {
    const w = world();
    const { data, store } = memoryStore();
    await run(WATCHLIST, w, store);
    const before = structuredClone(data.get('suppliers-eu')!.entities);

    w.vat.IE6388047V = { actionSucceed: false, errorWrappers: [{ error: 'MS_UNAVAILABLE' }] };
    w.vat.DE123456789 = 'throw';
    w.gleif[LEI_A] = 'throw';
    for (const l of ['ofac_sdn', 'ofac_consolidated', 'eu_fsf', 'uk_fcdo'] as const)
      w.failingLists.add(l);

    const r = await run(WATCHLIST, w, store, '2026-12-01T06:00:00.000Z');
    expect(
      r.pushed.map((p) => [p.recordType, p.source, p.error, p.entityKey, p.monitorStatus]),
    ).toEqual([
      ['lookup_error', 'vies', 'SOURCE_UNAVAILABLE', 'vat:IE6388047V', 'unavailable'],
      ['lookup_error', 'vies', 'SOURCE_UNAVAILABLE', 'vat:DE123456789', 'unavailable'],
      ['lookup_error', 'gleif', 'LOOKUP_FAILED', `lei:${LEI_A}`, 'unavailable'],
      [
        'lookup_error',
        'sanctions',
        'SANCTIONS_LISTS_UNAVAILABLE',
        'sanctions:input:Sovcomflot',
        'unavailable',
      ],
    ]);
    expect(String(r.pushed[0]?.message)).toMatch(/MS_UNAVAILABLE/);
    expect(r.charges).toEqual([]);
    expect(r.summary).toMatchObject({ checked: 0, unavailable: 4, changed: 0 });
    expect(data.get('suppliers-eu')!.entities).toEqual(before);

    // Back online and unchanged: still nothing to report.
    w.vat.IE6388047V = {
      valid: true,
      name: 'GOOGLE IRELAND LIMITED',
      address: 'DUBLIN 4',
      requestDate: '2026-12-02+01:00',
    };
    w.vat.DE123456789 = { valid: true };
    w.gleif[LEI_A] = world().gleif[LEI_A]!;
    w.failingLists.clear();
    const r2 = await run(WATCHLIST, w, store, '2026-12-02T06:00:00.000Z');
    expect(r2.pushed).toEqual([]);
  });

  it('isolates failures: one unavailable entity does not hide another entity change', async () => {
    const w = world();
    const { store } = memoryStore();
    await run(WATCHLIST, w, store);
    w.vat.IE6388047V = 'throw';
    w.vat.DE123456789 = { valid: false };
    const r = await run(WATCHLIST, w, store, '2026-12-01T06:00:00.000Z');
    expect(r.pushed.map((p) => [p.recordType, p.entityKey, p.change ?? p.error])).toEqual([
      ['lookup_error', 'vat:IE6388047V', 'SOURCE_UNAVAILABLE'],
      ['monitor_change', 'vat:DE123456789', 'vat_invalidated'],
    ]);
    expect(r.total('entity-checked')).toBe(2); // DE VAT + LEI; the unavailable VAT is not charged
    expect(r.total('monitor-run')).toBe(1);
  });

  it('a sanctions list down for one run does not remove its matches', async () => {
    const w = world();
    const { store } = memoryStore();
    w.sdnEntries.push({
      list: 'ofac_sdn',
      entryId: '34741',
      entityType: 'entity',
      primaryName: 'SOVCOMFLOT',
      aliases: [],
      identifiers: [],
      programmes: [],
      listedOn: null,
    });
    await run({ sanctionsNames: ['Sovcomflot'], watchlistId: 's' }, w, store);
    w.failingLists.add('ofac_sdn');
    const r = await run(
      { sanctionsNames: ['Sovcomflot'], watchlistId: 's' },
      w,
      store,
      '2026-12-01T06:00:00.000Z',
    );
    expect(r.pushed).toEqual([]);
    expect(r.total('sanctions-screen')).toBe(1);
    w.failingLists.clear();
    const r2 = await run(
      { sanctionsNames: ['Sovcomflot'], watchlistId: 's' },
      w,
      store,
      '2026-12-02T06:00:00.000Z',
    );
    expect(r2.pushed).toEqual([]);
  });

  it('a new entity added to the watchlist later is a baseline, the others are diffed', async () => {
    const w = world();
    const { store } = memoryStore();
    await run(WATCHLIST, w, store);
    const r = await run({ ...WATCHLIST, leis: [LEI_A, LEI_B] }, w, store);
    expect(r.pushed.map((p) => [p.recordType, p.recordId, p.monitorStatus])).toEqual([
      ['gleif_entity', `lei:${LEI_B}`, 'baseline'],
    ]);
    expect(r.summary).toMatchObject({ baselineRun: false, baseline: 1, unchanged: 4 });
  });

  it('screens resolved entities and diffs them by their origin record', async () => {
    const w = world();
    const { store } = memoryStore();
    const input = { watchlistId: 'res', leis: [LEI_B], screenResolvedEntities: true };
    await run(input, w, store);
    w.sdnEntries.push({
      list: 'ofac_sdn',
      entryId: '34741',
      entityType: 'entity',
      primaryName: 'SOVCOMFLOT',
      aliases: [],
      identifiers: [],
      programmes: [],
      listedOn: null,
    });
    const r = await run(input, w, store, '2026-12-01T06:00:00.000Z');
    expect(r.pushed.map((p) => [p.entityKey, p.change])).toEqual([
      [`sanctions:gleif:lei:${LEI_B}`, 'new_sanctions_match'],
    ]);
  });

  it('writes invalid inputs as errors every run, never stores them and never charges for them', async () => {
    const w = world();
    const { data, store } = memoryStore();
    const r = await run(
      {
        watchlistId: 'bad',
        vatNumbers: ['12345'],
        leis: ['SHORT', LEI_B],
        lei: '00000000000000000000',
      },
      w,
      store,
    );
    expect(r.pushed.map((p) => [p.recordType, p.error ?? p.viesStatus, p.monitorStatus])).toEqual([
      ['eu_vat', 'invalid_format', 'invalid'],
      ['lookup_error', 'INVALID_LEI_FORMAT', 'invalid'],
      ['gleif_entity', undefined, 'baseline'],
      ['lookup_error', 'LEI_NOT_FOUND', 'invalid'],
    ]);
    expect(r.total('entity-checked')).toBe(1);
    expect(Object.keys(data.get('bad')!.entities)).toEqual([`lei:${LEI_B}`]);
  });

  it('charges nothing (not even monitor-run) and stores nothing when every check failed on a first run', async () => {
    const w = world();
    const { data, store } = memoryStore();
    w.vat.IE6388047V = 'throw';
    const r = await run({ watchlistId: 'x', vatNumbers: ['IE6388047V'] }, w, store);
    expect(r.charges).toEqual([]);
    expect(data.has('x')).toBe(false);
  });

  it('derives the watchlistId from the inputs when none is given', async () => {
    const w = world();
    const { data, store } = memoryStore();
    const r = await run({ vatNumbers: ['IE6388047V'] }, w, store);
    expect(r.summary?.watchlistId).toMatch(/^wl-[0-9a-f]{16}$/);
    expect(data.has(r.summary!.watchlistId)).toBe(true);
  });

  it('fails before any check or charge when the previous state cannot be read', async () => {
    const w = world();
    const charges: unknown[] = [];
    await expect(
      runKybExtraction(
        { mode: 'monitor', vatNumbers: ['IE6388047V'] },
        {
          source: w.source,
          billing: {
            async charge(e) {
              charges.push(e);
            },
          },
          pushData: async () => {},
          monitorState: {
            async get() {
              throw new Error('kv down');
            },
            async set() {},
          },
        },
      ),
    ).rejects.toThrow(/kv down/);
    expect(w.calls).toEqual([]);
    expect(charges).toEqual([]);
  });

  it('rejects a watchlistId that is not a valid key-value store key', async () => {
    const w = world();
    const { store } = memoryStore();
    await expect(
      run({ watchlistId: 'my list/1', vatNumbers: ['IE6388047V'] }, w, store),
    ).rejects.toThrow();
  });

  it('lookup mode (the default) is unchanged and never touches the monitor state', async () => {
    const w = world();
    const { data, store } = memoryStore();
    const charges: KybBillingEvent[] = [];
    await runKybExtraction(
      { vatNumbers: ['IE6388047V'], leis: [LEI_A] },
      {
        source: w.source,
        billing: {
          async charge(e) {
            charges.push(e);
          },
        },
        pushData: async () => {},
        monitorState: store,
      },
    );
    expect(charges).toEqual(['entity-checked']);
    expect(data.size).toBe(0);
  });
});
