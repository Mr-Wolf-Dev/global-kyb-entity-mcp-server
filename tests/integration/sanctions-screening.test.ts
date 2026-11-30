import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { runKybExtraction, type KybBillingEvent } from '../../src/adapters/apify-actor.js';
import { createKybMcpHttpServer } from '../../src/adapters/mcp-server.js';
import type { LoadedSanctionsList, SanctionsListId } from '../../src/domain/sanctions-schema.js';
import type { KybSource } from '../../src/ports/kyb-source.js';
import type { SanctionsListProvider } from '../../src/ports/sanctions-source.js';
import type { BillingMeter } from '../../src/shared/billing-meter.js';

const LISTS: Record<SanctionsListId, LoadedSanctionsList> = {
  ofac_sdn: {
    list: 'ofac_sdn',
    lastUpdated: '2026-11-23',
    sourceUrl: 'https://ofac.test/SDN.XML',
    fetchedAt: '2026-11-30T08:00:00.000Z',
    fromCache: false,
    entries: [
      {
        list: 'ofac_sdn',
        entryId: '34741',
        entityType: 'entity',
        primaryName: 'JOINT STOCK COMPANY SOVCOMFLOT',
        aliases: ['PAO SOVCOMFLOT'],
        identifiers: [{ type: 'Registration Number', value: '1027739028712' }],
        programmes: ['RUSSIA-EO14024'],
        listedOn: null,
      },
    ],
  },
  ofac_consolidated: {
    list: 'ofac_consolidated',
    lastUpdated: '2026-11-04',
    sourceUrl: 'https://ofac.test/CONSOLIDATED.XML',
    fetchedAt: '2026-11-30T08:00:00.000Z',
    fromCache: false,
    entries: [],
  },
  eu_fsf: {
    list: 'eu_fsf',
    lastUpdated: '2026-11-27T12:03:46.168+01:00',
    sourceUrl: 'https://eu.test/fsf.xml',
    fetchedAt: '2026-11-30T08:00:00.000Z',
    fromCache: true,
    entries: [
      {
        list: 'eu_fsf',
        entryId: 'EU.11824.28',
        entityType: 'entity',
        primaryName: 'JSC Sovcomflot',
        aliases: [],
        identifiers: [],
        programmes: ['RUS'],
        listedOn: '2024-06-24',
      },
    ],
  },
  uk_fcdo: {
    list: 'uk_fcdo',
    lastUpdated: '2026-11-26',
    sourceUrl: 'https://uk.test/list.xml',
    fetchedAt: '2026-11-30T08:00:00.000Z',
    fromCache: false,
    entries: [
      {
        list: 'uk_fcdo',
        entryId: 'DPR0075',
        entityType: 'vessel',
        primaryName: 'Petrel 8',
        aliases: [],
        identifiers: [{ type: 'IMONumber', value: 'IMO9562233' }],
        programmes: ['DPRK'],
        listedOn: '2017-10-03',
      },
    ],
  },
};

function fakeProvider(failing: SanctionsListId[] = [], throws = false) {
  const calls: SanctionsListId[][] = [];
  const provider: SanctionsListProvider = {
    async load(lists) {
      calls.push([...lists]);
      if (throws) throw new Error('boom');
      return {
        loaded: lists.filter((l) => !failing.includes(l)).map((l) => LISTS[l]),
        failed: lists
          .filter((l) => failing.includes(l))
          .map((l) => ({ list: l, error: 'HTTP 503' })),
      };
    },
  };
  return { provider, calls };
}

const source: KybSource = {
  async searchGleifEntities(query) {
    return [
      {
        id: '253400JPTC5F2CI3RZ48',
        attributes: {
          lei: '253400JPTC5F2CI3RZ48',
          entity: { legalName: { name: `PAO ${query}` }, legalAddress: { country: 'RU' } },
        },
      },
    ];
  },
  async getGleifEntityByLei() {
    return null;
  },
  async getGleifParents() {
    return { directParent: null, ultimateParent: null };
  },
  async checkEuVat(countryCode, vatNumber) {
    return {
      countryCode,
      vatNumber,
      valid: true,
      name: 'APPLE DISTRIBUTION INTERNATIONAL',
      address: 'Cork',
    };
  },
  async searchFrenchCompanies(query) {
    return [{ siren: '919781021', nom_complet: `${query} FRANCE`, etat_administratif: 'A' }];
  },
};

function recorder() {
  const charges: Array<{ eventName: KybBillingEvent; count: number }> = [];
  const pushed: Array<Record<string, unknown>> = [];
  const pushes: number[] = [];
  const billing: BillingMeter<KybBillingEvent> = {
    async charge(eventName, count = 1) {
      charges.push({ eventName, count });
    },
  };
  const pushData = async (items: unknown[]) => {
    pushes.push(items.length);
    pushed.push(...(items as Array<Record<string, unknown>>));
  };
  const total = (event: KybBillingEvent) =>
    charges.filter((c) => c.eventName === event).reduce((n, c) => n + c.count, 0);
  return { charges, pushed, pushes, billing, pushData, total };
}

describe('batch sanctions screening', () => {
  it('does not load any list when no screening is requested (existing behaviour)', async () => {
    const { provider, calls } = fakeProvider();
    const r = recorder();
    await runKybExtraction(
      { query: 'Apple', vatNumbers: ['IE6388047V'] },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    expect(calls).toEqual([]);
    expect(r.pushed.some((p) => p.recordType === 'sanctions_screen')).toBe(false);
    expect(r.total('sanctions-screen')).toBe(0);
  });

  it('writes one sanctions_screen record per name or identifier, pushed and charged one at a time', async () => {
    const { provider, calls } = fakeProvider();
    const r = recorder();
    const results = await runKybExtraction(
      {
        query: '',
        vatNumbers: [],
        sanctionsNames: ['Sovcomflot', 'Apple Inc.', ''],
        sanctionsIdentifiers: ['IMO 9562233'],
      },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    expect(calls).toEqual([['ofac_sdn', 'ofac_consolidated', 'eu_fsf', 'uk_fcdo']]);
    const screens = results.filter((x) => x.recordType === 'sanctions_screen');
    expect(screens).toHaveLength(3);
    expect(screens[0]).toMatchObject({
      recordId: 'sanctions:input:Sovcomflot',
      screenedName: 'Sovcomflot',
      matchCount: 2,
      complete: true,
    });
    expect(screens[0]?.matches.map((m) => [m.list, m.listEntryId, m.matchType])).toEqual([
      ['ofac_sdn', '34741', 'exact_name'],
      ['eu_fsf', 'EU.11824.28', 'exact_name'],
    ]);
    expect(screens[1]).toMatchObject({ screenedName: 'Apple Inc.', matchCount: 0 });
    expect(screens[1]?.summary).toMatch(/^No match found in OFAC SDN List \(as of 2026-11-23\)/);
    expect(screens[2]).toMatchObject({
      screenedIdentifiers: ['IMO 9562233'],
      matchCount: 1,
      matches: [expect.objectContaining({ list: 'uk_fcdo', matchType: 'identifier' })],
    });
    expect(r.pushes).toEqual([1, 1, 1]);
    expect(r.charges).toEqual([
      { eventName: 'sanctions-screen', count: 1 },
      { eventName: 'sanctions-screen', count: 1 },
      { eventName: 'sanctions-screen', count: 1 },
    ]);
  });

  it('screens only the selected lists and applies minScore', async () => {
    const { provider, calls } = fakeProvider();
    const r = recorder();
    const results = await runKybExtraction(
      {
        query: '',
        vatNumbers: [],
        sanctionsNames: ['Sovcomflott'],
        sanctionsLists: ['eu_fsf'],
        sanctionsMinScore: 0.99,
      },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    expect(calls).toEqual([['eu_fsf']]);
    expect(results[0]).toMatchObject({ recordType: 'sanctions_screen', matchCount: 0 });
  });

  it('screens the entities resolved by GLEIF, SIRENE and VIES when screenResolvedEntities is on', async () => {
    const { provider } = fakeProvider();
    const r = recorder();
    const results = await runKybExtraction(
      {
        query: 'Sovcomflot',
        includeFrenchRegistry: true,
        vatNumbers: ['IE6388047V'],
        screenResolvedEntities: true,
      },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    const screens = results.filter((x) => x.recordType === 'sanctions_screen');
    expect(
      screens.map((s) => [s.origin, s.originRecordId, s.screenedName, s.screenedIdentifiers]),
    ).toEqual([
      ['gleif', 'lei:253400JPTC5F2CI3RZ48', 'PAO Sovcomflot', ['253400JPTC5F2CI3RZ48']],
      ['sirene', 'fr:919781021', 'Sovcomflot FRANCE', ['919781021']],
      ['vies', 'vat:IE6388047V', 'APPLE DISTRIBUTION INTERNATIONAL', ['IE6388047V']],
    ]);
    expect(screens[0]).toMatchObject({ matchCount: 2 });
    expect(r.total('entity-checked')).toBe(3);
    expect(r.total('sanctions-screen')).toBe(3);
  });

  it('marks partial list availability and still charges', async () => {
    const { provider } = fakeProvider(['eu_fsf']);
    const r = recorder();
    const [record] = await runKybExtraction(
      { query: '', vatNumbers: [], sanctionsNames: ['Sovcomflot'] },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    expect(record).toMatchObject({
      recordType: 'sanctions_screen',
      complete: false,
      listsUnavailable: [{ list: 'eu_fsf', error: 'HTTP 503' }],
      matchCount: 1,
    });
    expect(r.total('sanctions-screen')).toBe(1);
  });

  it('writes a lookup_error per entity and charges nothing when no list could be loaded', async () => {
    const { provider } = fakeProvider(['ofac_sdn', 'ofac_consolidated', 'eu_fsf', 'uk_fcdo']);
    const r = recorder();
    const results = await runKybExtraction(
      { query: '', vatNumbers: [], sanctionsNames: ['Sovcomflot', 'Apple'] },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      recordType: 'lookup_error',
      source: 'sanctions',
      input: 'Sovcomflot',
      error: 'SANCTIONS_LISTS_UNAVAILABLE',
      listsUnavailable: expect.arrayContaining([{ list: 'ofac_sdn', error: 'HTTP 503' }]),
    });
    expect(r.charges).toEqual([]);
  });

  it('turns a provider exception into lookup_error records without stopping the run', async () => {
    const { provider } = fakeProvider([], true);
    const r = recorder();
    const results = await runKybExtraction(
      { query: '', vatNumbers: ['FR111'], sanctionsNames: ['Sovcomflot'] },
      { source, billing: r.billing, pushData: r.pushData, sanctions: provider },
    );
    expect(results.map((x) => x.recordType)).toEqual(['eu_vat', 'lookup_error']);
    expect(results[1]).toMatchObject({
      error: 'SANCTIONS_LISTS_UNAVAILABLE',
      message: expect.stringContaining('boom'),
    });
    expect(r.total('sanctions-screen')).toBe(0);
    expect(r.total('entity-checked')).toBe(1);
  });
});

async function withMcp<T>(
  provider: SanctionsListProvider,
  fn: (client: Client, charges: KybBillingEvent[]) => Promise<T>,
): Promise<T> {
  const charges: KybBillingEvent[] = [];
  const httpServer = createKybMcpHttpServer({
    source,
    sanctions: provider,
    billing: {
      async charge(eventName) {
        charges.push(eventName);
      },
    },
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  try {
    return await fn(client, charges);
  } finally {
    await client.close();
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

describe('MCP screen_sanctions', () => {
  it('lists the tool and screens names and identifiers, charging one mcp-query', async () => {
    const { provider } = fakeProvider();
    await withMcp(provider, async (client, charges) => {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('screen_sanctions');
      const res = await client.callTool({
        name: 'screen_sanctions',
        arguments: { names: ['Sovcomflot'], identifiers: ['IMO9562233'] },
      });
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '{}');
      expect(body.count).toBe(2);
      expect(body.results[0]).toMatchObject({ recordType: 'sanctions_screen', matchCount: 2 });
      expect(body.results[1]).toMatchObject({ matchCount: 1 });
      expect(charges).toEqual(['mcp-query']);
    });
  });

  it('does not charge when no list could be loaded', async () => {
    const { provider } = fakeProvider(['ofac_sdn', 'ofac_consolidated', 'eu_fsf', 'uk_fcdo']);
    await withMcp(provider, async (client, charges) => {
      const res = await client.callTool({
        name: 'screen_sanctions',
        arguments: { names: ['Sovcomflot'] },
      });
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '{}');
      expect(body.results[0]).toMatchObject({
        recordType: 'lookup_error',
        error: 'SANCTIONS_LISTS_UNAVAILABLE',
      });
      expect(charges).toEqual([]);
    });
  });
});
