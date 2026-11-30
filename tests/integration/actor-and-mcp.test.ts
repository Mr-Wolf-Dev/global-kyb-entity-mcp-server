import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runKybExtraction, type KybBillingEvent } from '../../src/adapters/apify-actor.js';
import { createKybMcpHttpServer } from '../../src/adapters/mcp-server.js';
import type { KybSource } from '../../src/ports/kyb-source.js';
import type { BillingMeter } from '../../src/shared/billing-meter.js';

const fakeSource: KybSource = {
  async searchGleifEntities(query) {
    return [
      {
        id: 'LEI-APPLE',
        attributes: {
          lei: 'LEI-APPLE',
          entity: {
            legalName: { name: `${query} Inc.` },
            legalAddress: { country: 'US', city: 'Cupertino' },
            status: 'ACTIVE',
          },
        },
      },
    ];
  },
  async getGleifEntityByLei(lei) {
    return {
      id: lei,
      attributes: {
        lei,
        entity: { legalName: { name: 'Exact Entity Ltd' }, legalAddress: { country: 'GB' } },
      },
    };
  },
  async getGleifParents() {
    return { directParent: null, ultimateParent: null };
  },
  async checkEuVat(countryCode, vatNumber) {
    return { countryCode, vatNumber, valid: true, name: 'TEST TRADER LTD', address: 'DUBLIN' };
  },
  async searchFrenchCompanies(query) {
    return [
      {
        siren: '919781021',
        nom_complet: `${query} FRANCE`,
        etat_administratif: 'A',
        siege: { siret: '91978102100010', activite_principale: '68.20B' },
      },
    ];
  },
};

describe('Global KYB Actor & Streamable HTTP MCP Server', () => {
  const charges: Array<{ eventName: KybBillingEvent; count: number }> = [];
  const billing: BillingMeter<KybBillingEvent> = {
    async charge(eventName, count = 1) {
      charges.push({ eventName, count });
    },
  };

  let baseUrl = '';
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const server = createKybMcpHttpServer({ source: fakeSource, billing });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  afterAll(async () => {
    await closeServer();
  });

  it('runs batch KYB extraction and charges entity-checked', async () => {
    charges.length = 0;
    const pushed: unknown[] = [];

    const results = await runKybExtraction(
      { query: 'Apple', vatNumbers: ['IE6388047V'], includeFrenchRegistry: true },
      {
        source: fakeSource,
        billing,
        pushData: async (items) => {
          pushed.push(...items);
        },
      },
    );

    expect(results).toHaveLength(3);
    expect(pushed).toHaveLength(3);
    expect(charges.reduce((n, c) => n + c.count, 0)).toBe(3);
    expect(charges.every((c) => c.eventName === 'entity-checked')).toBe(true);
  });

  it('serves /mcp/.well-known/glama.json and all 4 KYB MCP tools', async () => {
    charges.length = 0;
    delete process.env.GLAMA_CLAIM_TOKEN;
    const glamaMissing = await fetch(`${baseUrl}/mcp/.well-known/glama.json`);
    expect(glamaMissing.status).toBe(404);
    process.env.GLAMA_CLAIM_TOKEN = 'glama_claim_test';
    const glamaRes = await fetch(`${baseUrl}/mcp/.well-known/glama.json`);
    delete process.env.GLAMA_CLAIM_TOKEN;
    expect(glamaRes.status).toBe(200);
    expect(await glamaRes.json()).toMatchObject({ claim: 'glama_claim_test' });

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    await client.connect(transport);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'search_gleif_entities',
      'verify_eu_vat',
      'search_fr_companies',
      'screen_sanctions',
    ]);

    const gleifRes = await client.callTool({
      name: 'search_gleif_entities',
      arguments: { lei: 'LEI-EXACT' },
    });
    expect(
      JSON.parse((gleifRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}')
        .count,
    ).toBe(1);

    const vatRes = await client.callTool({
      name: 'verify_eu_vat',
      arguments: { vatNumbers: ['IE6388047V'] },
    });
    expect(
      JSON.parse((vatRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}')
        .results[0]?.valid,
    ).toBe(true);

    const frRes = await client.callTool({
      name: 'search_fr_companies',
      arguments: { query: 'LVMH' },
    });
    expect(
      JSON.parse((frRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}').count,
    ).toBe(1);

    expect(charges).toEqual([
      { eventName: 'mcp-query', count: 1 },
      { eventName: 'mcp-query', count: 1 },
      { eventName: 'mcp-query', count: 1 },
    ]);

    await transport.close();
  });

  it('does not charge VAT checks that ended unavailable (batch and MCP)', async () => {
    const busySource: KybSource = {
      ...fakeSource,
      async checkEuVat() {
        return { actionSucceed: false, errorWrappers: [{ error: 'MS_UNAVAILABLE' }] };
      },
    };

    const batchCharges: Array<{ eventName: KybBillingEvent; count: number }> = [];
    const batchBilling: BillingMeter<KybBillingEvent> = {
      async charge(eventName, count = 1) {
        batchCharges.push({ eventName, count });
      },
    };
    const pushed: Array<Record<string, unknown>> = [];
    const results = await runKybExtraction(
      { vatNumbers: ['IE6388047V'] },
      {
        source: busySource,
        billing: batchBilling,
        pushData: async (items) => {
          pushed.push(...(items as unknown as Array<Record<string, unknown>>));
        },
      },
    );
    expect(results[0]).toMatchObject({
      valid: null,
      viesStatus: 'unavailable',
      viesError: 'MS_UNAVAILABLE',
    });
    expect(pushed).toHaveLength(1);
    expect(batchCharges).toEqual([]);

    const mcpCharges: Array<{ eventName: KybBillingEvent; count: number }> = [];
    const mcpServer = createKybMcpHttpServer({
      source: busySource,
      billing: {
        async charge(eventName, count = 1) {
          mcpCharges.push({ eventName, count });
        },
      },
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}`;
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    const client = new Client({ name: 'vies-test', version: '1.0.0' });
    await client.connect(transport);
    const res = await client.callTool({
      name: 'verify_eu_vat',
      arguments: { vatNumbers: ['IE6388047V'] },
    });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '{}');
    expect(body.results[0]).toMatchObject({ valid: null, viesStatus: 'unavailable' });
    expect(body.unavailableCount).toBe(1);
    expect(mcpCharges).toEqual([]);
    await transport.close();
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  });
});

describe('runKybExtraction progressive output', () => {
  it('pushes and charges each VAT record as soon as it is checked', async () => {
    const events: string[] = [];
    const source: KybSource = {
      ...fakeSource,
      async checkEuVat(countryCode, vatNumber) {
        events.push(`check:${vatNumber}`);
        if (vatNumber === '222') {
          return { actionSucceed: false, errorWrappers: [{ error: 'MS_UNAVAILABLE' }] };
        }
        return { countryCode, vatNumber, valid: true, name: 'X', address: 'Y' };
      },
    };
    const billing: BillingMeter<KybBillingEvent> = {
      async charge(eventName, count = 1) {
        events.push(`charge:${eventName}:${count}`);
      },
    };
    const results = await runKybExtraction(
      { vatNumbers: ['FR111', 'FR222', 'FR333'] },
      {
        source,
        billing,
        pushData: async (items) => {
          events.push(`push:${items.length}`);
        },
      },
    );
    expect(results).toHaveLength(3);
    expect(events).toEqual([
      'check:111',
      'push:1',
      'charge:entity-checked:1',
      'check:222',
      'push:1',
      'check:333',
      'push:1',
      'charge:entity-checked:1',
    ]);
  });

  it('keeps already pushed records when a later check throws', async () => {
    const pushed: number[] = [];
    const source: KybSource = {
      ...fakeSource,
      async checkEuVat(countryCode, vatNumber) {
        if (vatNumber === '222') throw new Error('boom');
        return { countryCode, vatNumber, valid: true, name: 'X', address: 'Y' };
      },
    };
    const results = await runKybExtraction(
      { vatNumbers: ['FR111', 'FR222'] },
      {
        source,
        billing: { async charge() {} },
        pushData: async (items) => {
          pushed.push(items.length);
        },
      },
    );
    expect(pushed).toEqual([1, 1]);
    expect(results[1]).toMatchObject({
      recordType: 'eu_vat',
      valid: null,
      viesStatus: 'unavailable',
    });
  });
});
