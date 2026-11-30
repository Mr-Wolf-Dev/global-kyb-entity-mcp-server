import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runKybExtraction, type KybBillingEvent } from '../../src/adapters/apify-actor.js';
import { KybHttpClient } from '../../src/adapters/kyb-http-client.js';
import { createKybMcpHttpServer } from '../../src/adapters/mcp-server.js';
import type { KybSource } from '../../src/ports/kyb-source.js';
import type { BillingMeter } from '../../src/shared/billing-meter.js';

const calls: string[] = [];

const baseSource: KybSource = {
  async searchGleifEntities(query) {
    calls.push(`gleif-search:${query}`);
    return [
      {
        id: 'LEIAPPLE000000000000',
        attributes: {
          lei: 'LEIAPPLE000000000000',
          entity: { legalName: { name: `${query} Inc.` }, legalAddress: { country: 'US' } },
        },
      },
    ];
  },
  async getGleifEntityByLei(lei) {
    calls.push(`gleif-lei:${lei}`);
    return { id: lei, attributes: { lei, entity: { legalName: { name: 'Exact Ltd' } } } };
  },
  async getGleifParents() {
    return { directParent: null, ultimateParent: null };
  },
  async checkEuVat(countryCode, vatNumber) {
    calls.push(`vies:${countryCode}${vatNumber}`);
    return { countryCode, vatNumber, valid: true, name: 'X', address: 'Y' };
  },
  async searchFrenchCompanies(query) {
    calls.push(`sirene:${query}`);
    return [{ siren: '919781021', nom_complet: `${query} FRANCE`, etat_administratif: 'A' }];
  },
};

function recorder() {
  const charges: Array<{ eventName: KybBillingEvent; count: number }> = [];
  const pushed: Array<Record<string, unknown>> = [];
  const billing: BillingMeter<KybBillingEvent> = {
    async charge(eventName, count = 1) {
      charges.push({ eventName, count });
    },
  };
  const pushData = async (items: unknown[]) => {
    pushed.push(...(items as Array<Record<string, unknown>>));
  };
  const charged = () => charges.reduce((n, c) => n + c.count, 0);
  return { charges, pushed, billing, pushData, charged };
}

describe('batch run with a malformed VAT number', () => {
  it('writes an invalid_format record, does not charge it and checks the rest', async () => {
    calls.length = 0;
    const r = recorder();
    const results = await runKybExtraction(
      { vatNumbers: ['FR111', '12345', 'FR333'] },
      { source: baseSource, billing: r.billing, pushData: r.pushData },
    );

    expect(results).toHaveLength(3);
    expect(results[1]).toMatchObject({
      recordType: 'eu_vat',
      recordId: 'vat:12345',
      valid: null,
      viesStatus: 'invalid_format',
      viesError: 'INVALID_FORMAT',
    });
    expect(calls).toEqual(['vies:FR111', 'vies:FR333']);
    expect(r.pushed).toHaveLength(3);
    expect(r.charged()).toBe(2);
  });

  it('accepts blank entries in vatNumbers instead of rejecting the input', async () => {
    calls.length = 0;
    const r = recorder();
    const results = await runKybExtraction(
      { vatNumbers: ['FR111', ''] },
      { source: baseSource, billing: r.billing, pushData: r.pushData },
    );
    expect(results).toHaveLength(1);
    expect(calls).toEqual(['vies:FR111']);
  });
});

describe('batch run with registry input or lookup errors', () => {
  it('reports a malformed LEI as lookup_error without calling GLEIF, then checks VAT', async () => {
    calls.length = 0;
    const r = recorder();
    const results = await runKybExtraction(
      { lei: 'not-a-lei', vatNumbers: ['FR111'] },
      { source: baseSource, billing: r.billing, pushData: r.pushData },
    );
    expect(results[0]).toMatchObject({
      recordType: 'lookup_error',
      source: 'gleif',
      input: 'not-a-lei',
      error: 'INVALID_LEI_FORMAT',
    });
    expect(calls).toEqual(['vies:FR111']);
    expect(r.pushed).toHaveLength(2);
    expect(r.charged()).toBe(1);
  });

  it('reports a too-short SIRENE query as lookup_error and keeps GLEIF + VAT results', async () => {
    calls.length = 0;
    const r = recorder();
    const results = await runKybExtraction(
      { query: 'AB', includeFrenchRegistry: true, vatNumbers: ['FR111'] },
      { source: baseSource, billing: r.billing, pushData: r.pushData },
    );
    expect(results.map((x) => x.recordType)).toEqual(['gleif_entity', 'lookup_error', 'eu_vat']);
    expect(results[1]).toMatchObject({ source: 'sirene', error: 'QUERY_TOO_SHORT', input: 'AB' });
    expect(calls).toEqual(['gleif-search:AB', 'vies:FR111']);
    expect(r.charged()).toBe(2);
  });

  it('turns a registry exception into lookup_error and still checks VAT', async () => {
    calls.length = 0;
    const r = recorder();
    const failing: KybSource = {
      ...baseSource,
      async searchGleifEntities() {
        throw new Error('HTTP 500 from gleif');
      },
    };
    const results = await runKybExtraction(
      { query: 'Apple', vatNumbers: ['FR111'] },
      { source: failing, billing: r.billing, pushData: r.pushData },
    );
    expect(results[0]).toMatchObject({
      recordType: 'lookup_error',
      source: 'gleif',
      error: 'LOOKUP_FAILED',
      message: 'HTTP 500 from gleif',
    });
    expect(results[1]).toMatchObject({ recordType: 'eu_vat', valid: true });
    expect(r.charged()).toBe(1);
  });
});

describe('batch run against the real HTTP client (msw)', () => {
  const server = setupServer();
  beforeAll(() => server.listen());
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it('survives a SIRENE HTTP 400 and a malformed VAT, and checks the valid VAT', async () => {
    server.use(
      http.get('https://api.gleif.org/api/v1/lei-records', () =>
        HttpResponse.json({ data: [{ id: 'LEI1', attributes: { lei: 'LEI1' } }] }),
      ),
      http.get('https://recherche-entreprises.api.gouv.fr/search', () =>
        HttpResponse.json({ erreur: 'bad request' }, { status: 400 }),
      ),
      http.post('https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number', () =>
        HttpResponse.json({ countryCode: 'IE', vatNumber: '6388047V', valid: true }),
      ),
    );
    const r = recorder();
    const results = await runKybExtraction(
      { query: 'Acme', includeFrenchRegistry: true, vatNumbers: ['X', 'IE6388047V'] },
      {
        source: new KybHttpClient({ vies: { retryDelaysMs: [], jitter: 0 } }),
        billing: r.billing,
        pushData: r.pushData,
      },
    );
    expect(results.map((x) => x.recordType)).toEqual([
      'gleif_entity',
      'lookup_error',
      'eu_vat',
      'eu_vat',
    ]);
    expect(results[1]).toMatchObject({ source: 'sirene', error: 'LOOKUP_FAILED' });
    expect(results[2]).toMatchObject({ viesStatus: 'invalid_format', valid: null });
    expect(results[3]).toMatchObject({ viesStatus: 'ok', valid: true });
    expect(r.charged()).toBe(2);
  });
});

describe('MCP verify_eu_vat with malformed numbers', () => {
  async function withClient(
    billing: BillingMeter<KybBillingEvent>,
    fn: (client: Client) => Promise<void>,
  ) {
    const server = createKybMcpHttpServer({ source: baseSource, billing });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const transport = new StreamableHTTPClientTransport(new URL(url));
    const client = new Client({ name: 'input-errors-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      await fn(client);
    } finally {
      await transport.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('returns a per-item invalid_format result and checks the other numbers', async () => {
    calls.length = 0;
    const r = recorder();
    await withClient(r.billing, async (client) => {
      const res = await client.callTool({
        name: 'verify_eu_vat',
        arguments: { vatNumbers: ['IE6388047V', 'X'] },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '{}');
      expect(body.count).toBe(2);
      expect(body.invalidFormatCount).toBe(1);
      expect(body.unavailableCount).toBe(0);
      expect(body.results[0]).toMatchObject({ viesStatus: 'ok', valid: true });
      expect(body.results[1]).toMatchObject({
        recordId: 'vat:X',
        viesStatus: 'invalid_format',
        viesError: 'INVALID_FORMAT',
        valid: null,
      });
    });
    expect(calls).toEqual(['vies:IE6388047V']);
    expect(r.charges).toEqual([{ eventName: 'mcp-query', count: 1 }]);
  });

  it('does not charge a call where every number is malformed', async () => {
    calls.length = 0;
    const r = recorder();
    await withClient(r.billing, async (client) => {
      const res = await client.callTool({
        name: 'verify_eu_vat',
        arguments: { vatNumbers: ['12', 'IE1'] },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '{}');
      expect(body.invalidFormatCount).toBe(2);
    });
    expect(calls).toEqual([]);
    expect(r.charges).toEqual([]);
  });
});
