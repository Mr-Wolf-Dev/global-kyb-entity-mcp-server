import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { http, HttpResponse, passthrough } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SanctionsHttpProvider } from '../../src/adapters/sanctions-http-provider.js';
import type { SanctionsListId } from '../../src/domain/sanctions-schema.js';
import type { SanctionsCache, SanctionsCacheEntry } from '../../src/ports/sanctions-source.js';
import { EU_XML, OFAC_XML, UK_XML } from '../fixtures/sanctions-xml.js';

const URLS: Record<SanctionsListId, string> = {
  ofac_sdn: 'https://lists.test/SDN.XML',
  ofac_consolidated: 'https://lists.test/CONSOLIDATED.XML',
  eu_fsf: 'https://lists.test/eu.xml',
  uk_fcdo: 'https://lists.test/uk.xml',
};

const server = setupServer();
beforeAll(() => server.listen());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const gets: string[] = [];
function serve(url: string, body: string, lastModified = 'Mon, 23 Nov 2026 17:32:46 GMT') {
  return [
    http.head(
      url,
      () => new HttpResponse(null, { status: 200, headers: { 'Last-Modified': lastModified } }),
    ),
    http.get(url, () => {
      gets.push(url);
      return new HttpResponse(body, {
        headers: { 'Content-Type': 'application/xml', 'Last-Modified': lastModified },
      });
    }),
  ];
}

function memoryCache(): SanctionsCache & { store: Map<string, SanctionsCacheEntry> } {
  const store = new Map<string, SanctionsCacheEntry>();
  return {
    store,
    async get(list) {
      return store.get(list) ?? null;
    },
    async set(list, entry) {
      store.set(list, entry);
    },
  };
}

const fast = { retryBaseDelayMs: 0, sleep: async () => undefined };

describe('SanctionsHttpProvider', () => {
  it('downloads and parses each requested list, with source URL and publication date', async () => {
    gets.length = 0;
    server.use(
      ...serve(URLS.ofac_sdn, OFAC_XML),
      ...serve(URLS.eu_fsf, EU_XML),
      ...serve(URLS.uk_fcdo, UK_XML),
    );
    const provider = new SanctionsHttpProvider({ urls: URLS, ...fast });
    const result = await provider.load(['ofac_sdn', 'eu_fsf', 'uk_fcdo']);
    expect(result.failed).toEqual([]);
    expect(
      result.loaded.map((l) => [l.list, l.lastUpdated, l.entries.length, l.fromCache]),
    ).toEqual([
      ['ofac_sdn', '2026-11-23', 3, false],
      ['eu_fsf', '2026-11-27T12:03:46.168+01:00', 2, false],
      ['uk_fcdo', '2026-11-26', 2, false],
    ]);
    expect(result.loaded[0]?.sourceUrl).toBe(URLS.ofac_sdn);
  });

  it('reports a list that fails without failing the others', async () => {
    server.use(
      ...serve(URLS.ofac_sdn, OFAC_XML),
      http.head(URLS.eu_fsf, () => new HttpResponse(null, { status: 500 })),
      http.get(URLS.eu_fsf, () => new HttpResponse('down', { status: 500 })),
    );
    const provider = new SanctionsHttpProvider({ urls: URLS, ...fast });
    const result = await provider.load(['ofac_sdn', 'eu_fsf']);
    expect(result.loaded.map((l) => l.list)).toEqual(['ofac_sdn']);
    expect(result.failed).toEqual([{ list: 'eu_fsf', error: expect.stringContaining('HTTP 500') }]);
  });

  it('reports a body that is not the expected list as a failure', async () => {
    server.use(...serve(URLS.uk_fcdo, '<html><body>Service unavailable</body></html>'));
    const provider = new SanctionsHttpProvider({ urls: URLS, ...fast });
    const result = await provider.load(['uk_fcdo']);
    expect(result.loaded).toEqual([]);
    expect(result.failed[0]?.error).toMatch(/unrecognised file/);
  });

  it('honours Retry-After on 429 and then succeeds', async () => {
    let attempts = 0;
    const waits: number[] = [];
    server.use(
      http.head(URLS.uk_fcdo, () => new HttpResponse(null, { status: 200 })),
      http.get(URLS.uk_fcdo, () => {
        attempts += 1;
        if (attempts === 1)
          return new HttpResponse(null, { status: 429, headers: { 'Retry-After': '2' } });
        return new HttpResponse(UK_XML);
      }),
    );
    const provider = new SanctionsHttpProvider({
      urls: URLS,
      retryBaseDelayMs: 0,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const result = await provider.load(['uk_fcdo']);
    expect(attempts).toBe(2);
    expect(waits).toEqual([2000]);
    expect(result.loaded).toHaveLength(1);
  });

  it('caps a huge Retry-After and gives up after maxAttempts', async () => {
    let attempts = 0;
    const waits: number[] = [];
    server.use(
      http.head(URLS.uk_fcdo, () => new HttpResponse(null, { status: 200 })),
      http.get(URLS.uk_fcdo, () => {
        attempts += 1;
        return new HttpResponse(null, { status: 503, headers: { 'Retry-After': '86400' } });
      }),
    );
    const provider = new SanctionsHttpProvider({
      urls: URLS,
      maxAttempts: 3,
      maxRetryAfterMs: 5000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const result = await provider.load(['uk_fcdo']);
    expect(attempts).toBe(3);
    expect(waits).toEqual([5000, 5000]);
    expect(result.failed[0]?.error).toMatch(/HTTP 503/);
  });

  it('times out a stalled download instead of hanging', async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/uk.xml`;
    server.use(http.all(url, () => passthrough()));
    const provider = new SanctionsHttpProvider({
      urls: { ...URLS, uk_fcdo: url },
      timeoutMs: 150,
      headTimeoutMs: 100,
      maxAttempts: 1,
      ...fast,
    });
    const started = Date.now();
    try {
      const result = await provider.load(['uk_fcdo']);
      expect(result.failed).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      hang.closeAllConnections();
      await new Promise((resolve) => hang.close(resolve));
    }
  });

  it('serves the key-value store cache when the source validator is unchanged', async () => {
    gets.length = 0;
    const cache = memoryCache();
    server.use(...serve(URLS.ofac_sdn, OFAC_XML));
    await new SanctionsHttpProvider({ urls: URLS, cache, ...fast }).load(['ofac_sdn']);
    expect(gets).toHaveLength(1);
    expect(cache.store.get('ofac_sdn')?.validator).toBe('Mon, 23 Nov 2026 17:32:46 GMT');

    const second = await new SanctionsHttpProvider({ urls: URLS, cache, ...fast }).load([
      'ofac_sdn',
    ]);
    expect(gets).toHaveLength(1);
    expect(second.loaded[0]).toMatchObject({
      list: 'ofac_sdn',
      fromCache: true,
      lastUpdated: '2026-11-23',
    });
  });

  it('downloads again when the source changed', async () => {
    gets.length = 0;
    const cache = memoryCache();
    server.use(...serve(URLS.ofac_sdn, OFAC_XML));
    await new SanctionsHttpProvider({ urls: URLS, cache, ...fast }).load(['ofac_sdn']);
    server.use(...serve(URLS.ofac_sdn, OFAC_XML, 'Tue, 24 Nov 2026 10:00:00 GMT'));
    const second = await new SanctionsHttpProvider({ urls: URLS, cache, ...fast }).load([
      'ofac_sdn',
    ]);
    expect(gets).toHaveLength(2);
    expect(second.loaded[0]?.fromCache).toBe(false);
  });

  it('falls back to a recent cache when the source is down, and says so', async () => {
    const cache = memoryCache();
    server.use(...serve(URLS.ofac_sdn, OFAC_XML));
    await new SanctionsHttpProvider({ urls: URLS, cache, ...fast }).load(['ofac_sdn']);
    server.use(
      http.head(URLS.ofac_sdn, () => new HttpResponse(null, { status: 503 })),
      http.get(URLS.ofac_sdn, () => new HttpResponse(null, { status: 503 })),
    );
    const result = await new SanctionsHttpProvider({
      urls: URLS,
      cache,
      maxAttempts: 1,
      ...fast,
    }).load(['ofac_sdn']);
    expect(result.failed).toEqual([]);
    expect(result.loaded[0]?.fromCache).toBe(true);
  });

  it('does not use a cache older than the stale limit when the source is down', async () => {
    const cache = memoryCache();
    let now = Date.parse('2026-11-01T00:00:00Z');
    server.use(...serve(URLS.ofac_sdn, OFAC_XML));
    await new SanctionsHttpProvider({ urls: URLS, cache, now: () => now, ...fast }).load([
      'ofac_sdn',
    ]);
    now += 8 * 24 * 3600 * 1000;
    server.use(
      http.head(URLS.ofac_sdn, () => new HttpResponse(null, { status: 503 })),
      http.get(URLS.ofac_sdn, () => new HttpResponse(null, { status: 503 })),
    );
    const result = await new SanctionsHttpProvider({
      urls: URLS,
      cache,
      now: () => now,
      maxAttempts: 1,
      ...fast,
    }).load(['ofac_sdn']);
    expect(result.loaded).toEqual([]);
    expect(result.failed).toHaveLength(1);
  });

  it('keeps lists in memory between calls (Standby) within the TTL', async () => {
    gets.length = 0;
    server.use(...serve(URLS.ofac_sdn, OFAC_XML));
    const provider = new SanctionsHttpProvider({ urls: URLS, ...fast });
    await provider.load(['ofac_sdn']);
    await provider.load(['ofac_sdn']);
    expect(gets).toHaveLength(1);
  });
});
