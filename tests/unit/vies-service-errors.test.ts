import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KybHttpClient } from '../../src/adapters/kyb-http-client.js';
import { parseEuVatResponse } from '../../src/domain/kyb-parsers.js';

const VIES_URL = 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number';
const fallback = { countryCode: 'FR', vatNumber: '27552032534' };

const busyPayload = {
  actionSucceed: false,
  errorWrappers: [{ error: 'MS_MAX_CONCURRENT_REQ' }],
};
const okPayload = {
  countryCode: 'FR',
  vatNumber: '27552032534',
  requestDate: '2026-11-29T10:01:41.574Z',
  valid: true,
  name: 'DANONE',
  address: '.\n59 RUE LA FAYETTE\n75009 PARIS',
};
const invalidPayload = {
  countryCode: 'FR',
  vatNumber: '00000000000',
  requestDate: '2026-11-29T10:01:45.755Z',
  valid: false,
  name: '---',
  address: '---',
};

describe('parseEuVatResponse VIES service errors', () => {
  it('maps an error payload to valid null + unavailable + error code', () => {
    const res = parseEuVatResponse(busyPayload, fallback);
    expect(res.valid).toBeNull();
    expect(res.viesStatus).toBe('unavailable');
    expect(res.viesError).toBe('MS_MAX_CONCURRENT_REQ');
    expect(res.requestDate).toBeNull();
  });

  it('treats actionSucceed:false without wrappers and non-boolean valid as unavailable', () => {
    expect(parseEuVatResponse({ actionSucceed: false }, fallback).valid).toBeNull();
    expect(parseEuVatResponse({}, fallback).valid).toBeNull();
  });

  it('keeps genuine answers: valid true and valid false with requestDate', () => {
    const ok = parseEuVatResponse(okPayload, fallback);
    expect(ok).toMatchObject({ valid: true, viesStatus: 'ok', viesError: null });
    const bad = parseEuVatResponse(invalidPayload, fallback);
    expect(bad).toMatchObject({ valid: false, viesStatus: 'ok', viesError: null });
  });
});

describe('KybHttpClient.checkEuVat retry', () => {
  const server = setupServer();
  beforeAll(() => server.listen());
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  const client = () => new KybHttpClient({ vies: { retryDelaysMs: [1, 1, 1], jitter: 0 } });

  it('retries on a service error then returns the success', async () => {
    let calls = 0;
    server.use(
      http.post(VIES_URL, () => {
        calls += 1;
        return calls < 3 ? HttpResponse.json(busyPayload) : HttpResponse.json(okPayload);
      }),
    );
    const raw = await client().checkEuVat('FR', '27552032534');
    expect(calls).toBe(3);
    expect(parseEuVatResponse(raw, fallback)).toMatchObject({ valid: true, viesStatus: 'ok' });
  });

  it('returns valid null + unavailable when every attempt fails', async () => {
    let calls = 0;
    server.use(
      http.post(VIES_URL, () => {
        calls += 1;
        return HttpResponse.json(busyPayload);
      }),
    );
    const raw = await client().checkEuVat('FR', '27552032534');
    expect(calls).toBe(4);
    expect(parseEuVatResponse(raw, fallback)).toMatchObject({
      valid: null,
      viesStatus: 'unavailable',
      viesError: 'MS_MAX_CONCURRENT_REQ',
    });
  });

  it('treats HTTP 5xx and network errors as unavailable without throwing', async () => {
    server.use(http.post(VIES_URL, () => new HttpResponse('boom', { status: 503 })));
    const r503 = parseEuVatResponse(await client().checkEuVat('FR', '1'), fallback);
    expect(r503).toMatchObject({ valid: null, viesStatus: 'unavailable', viesError: 'HTTP_503' });

    server.use(http.post(VIES_URL, () => HttpResponse.error()));
    const rNet = parseEuVatResponse(await client().checkEuVat('FR', '1'), fallback);
    expect(rNet).toMatchObject({ valid: null, viesStatus: 'unavailable' });
  });

  it('does not retry a genuine invalid answer', async () => {
    let calls = 0;
    server.use(
      http.post(VIES_URL, () => {
        calls += 1;
        return HttpResponse.json(invalidPayload);
      }),
    );
    const raw = await client().checkEuVat('FR', '00000000000');
    expect(calls).toBe(1);
    expect(parseEuVatResponse(raw, fallback)).toMatchObject({ valid: false, viesStatus: 'ok' });
  });

  it('stops retrying when the total time budget is exhausted', async () => {
    let calls = 0;
    server.use(
      http.post(VIES_URL, () => {
        calls += 1;
        return HttpResponse.json(busyPayload);
      }),
    );
    const c = new KybHttpClient({
      vies: { retryDelaysMs: [50, 50, 50], jitter: 0, maxTotalMs: 60 },
    });
    await c.checkEuVat('FR', '1');
    expect(calls).toBeLessThan(4);
  });
});

describe('KybHttpClient.checkEuVat with a server that never answers', () => {
  let hangServer: Server;
  let url = '';
  let hits = 0;
  beforeAll(async () => {
    hangServer = createServer(() => {
      hits += 1; // never respond
    });
    await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(hangServer.address() as AddressInfo).port}/vies`;
  });
  afterAll(async () => {
    hangServer.closeAllConnections();
    await new Promise((resolve) => hangServer.close(resolve));
  });

  it('aborts a hanging request and keeps the whole call within the total budget', async () => {
    hits = 0;
    const c = new KybHttpClient({
      viesUrl: url,
      vies: { retryDelaysMs: [20, 20, 20], jitter: 0, maxTotalMs: 400, requestTimeoutMs: 150 },
    });
    const started = Date.now();
    const raw = await c.checkEuVat('FR', '27552032534');
    expect(Date.now() - started).toBeLessThan(900);
    expect(hits).toBeGreaterThanOrEqual(1);
    expect(parseEuVatResponse(raw, fallback)).toMatchObject({
      valid: null,
      viesStatus: 'unavailable',
      viesError: 'NETWORK_ERROR',
    });
  });

  it('caps the last attempt to the remaining budget (budget includes attempt time)', async () => {
    const c = new KybHttpClient({
      viesUrl: url,
      vies: { retryDelaysMs: [10, 10, 10], jitter: 0, maxTotalMs: 250, requestTimeoutMs: 10000 },
    });
    const started = Date.now();
    await c.checkEuVat('FR', '1');
    expect(Date.now() - started).toBeLessThan(800);
  });
});
