import { gotScraping } from 'got-scraping';
import { getViesServiceError } from '../domain/kyb-parsers.js';
import type { RawEuVatResponse, RawFrenchCompany, RawGleifRecord } from '../domain/kyb-parsers.js';
import type { KybSource } from '../ports/kyb-source.js';
import { fetchJsonWithRetry, withHardTimeout } from '../shared/http-client.js';

async function fetchOptionalJson<T>(url: string): Promise<T | null> {
  const response = await withHardTimeout(
    gotScraping({
      url,
      http2: false,
      retry: { limit: 0 },
      timeout: { request: 15000 },
      throwHttpErrors: false,
      headers: { Accept: 'application/json' },
    }),
    15000,
    url,
  );

  if (response.statusCode === 404) {
    return null;
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`HTTP ${response.statusCode} from ${url}`);
  }
  return JSON.parse(response.body) as T;
}

export interface ViesRetryOptions {
  /** Delays before each retry (so attempts = length + 1). Default 1s, 2s, 4s. */
  retryDelaysMs?: number[];
  /** Random extra delay as a fraction of each delay (0..1). Default 0.25. */
  jitter?: number;
  /** Stop retrying when this much time has elapsed overall. Default 30s. */
  maxTotalMs?: number;
  /** Hard timeout of a single VIES request (also capped to the remaining budget). Default 15s. */
  requestTimeoutMs?: number;
}

export interface KybHttpClientOptions {
  /** Override the VIES endpoint (tests). */
  viesUrl?: string;
  vies?: ViesRetryOptions;
}

const VIES_URL = 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number';

function serviceError(code: string): RawEuVatResponse {
  return { actionSucceed: false, errorWrappers: [{ error: code }] };
}

async function viesAttempt(
  countryCode: string,
  vatNumber: string,
  timeoutMs: number,
  url: string,
): Promise<RawEuVatResponse> {
  try {
    const response = await withHardTimeout(
      gotScraping({
        url,
        method: 'POST',
        json: { countryCode: countryCode.toUpperCase(), vatNumber },
        headers: { Accept: 'application/json' },
        http2: false,
        retry: { limit: 0 },
        timeout: { request: timeoutMs },
        throwHttpErrors: false,
      }),
      timeoutMs,
      'VIES',
    );
    let body: RawEuVatResponse | null = null;
    try {
      body = JSON.parse(response.body) as RawEuVatResponse;
    } catch {
      body = null;
    }
    if (response.statusCode >= 200 && response.statusCode < 300 && body) {
      return body;
    }
    // Non-2xx: keep VIES' own error code when present, otherwise the HTTP status.
    if (body && getViesServiceError(body) && body.errorWrappers?.length) {
      return body;
    }
    return serviceError(`HTTP_${response.statusCode}`);
  } catch {
    return serviceError('NETWORK_ERROR');
  }
}

/**
 * HTTP-only KYB client querying official keyless GLEIF, EU VIES, and French SIRENE APIs.
 */
export class KybHttpClient implements KybSource {
  private readonly vies: Required<ViesRetryOptions>;
  private readonly viesUrl: string;

  constructor(options: KybHttpClientOptions = {}) {
    this.viesUrl = options.viesUrl ?? VIES_URL;
    this.vies = {
      retryDelaysMs: options.vies?.retryDelaysMs ?? [1000, 2000, 4000],
      jitter: options.vies?.jitter ?? 0.25,
      maxTotalMs: options.vies?.maxTotalMs ?? 30000,
      requestTimeoutMs: options.vies?.requestTimeoutMs ?? 15000,
    };
  }

  async searchGleifEntities(
    query: string,
    country?: string,
    limit = 20,
  ): Promise<RawGleifRecord[]> {
    const params = new URLSearchParams({
      'filter[entity.legalName]': query,
      'page[size]': String(Math.max(1, Math.min(100, limit))),
    });
    if (country) {
      params.set('filter[entity.legalAddress.country]', country.toUpperCase());
    }
    const url = `https://api.gleif.org/api/v1/lei-records?${params.toString()}`;
    const res = await fetchJsonWithRetry<{ data?: RawGleifRecord[] }>(url);
    return Array.isArray(res.data) ? res.data : [];
  }

  async getGleifEntityByLei(lei: string): Promise<RawGleifRecord | null> {
    const cleanLei = encodeURIComponent(lei.trim().toUpperCase());
    const url = `https://api.gleif.org/api/v1/lei-records/${cleanLei}`;
    const res = await fetchOptionalJson<{ data?: RawGleifRecord }>(url);
    return res?.data ?? null;
  }

  async getGleifParents(lei: string): Promise<{
    directParent: RawGleifRecord | null;
    ultimateParent: RawGleifRecord | null;
  }> {
    const cleanLei = encodeURIComponent(lei.trim().toUpperCase());
    const [directRes, ultimateRes] = await Promise.all([
      fetchOptionalJson<{ data?: RawGleifRecord }>(
        `https://api.gleif.org/api/v1/lei-records/${cleanLei}/direct-parent`,
      ),
      fetchOptionalJson<{ data?: RawGleifRecord }>(
        `https://api.gleif.org/api/v1/lei-records/${cleanLei}/ultimate-parent`,
      ),
    ]);

    return {
      directParent: directRes?.data ?? null,
      ultimateParent: ultimateRes?.data ?? null,
    };
  }

  /**
   * Checks a VAT number on VIES. VIES often answers HTTP 200 with a service error
   * (MS_MAX_CONCURRENT_REQ, MS_UNAVAILABLE, TIMEOUT...) instead of a validity result:
   * those are retried with backoff + jitter within a bounded time budget. Never throws;
   * if every attempt fails the last error payload is returned (parsed as "unavailable").
   */
  async checkEuVat(countryCode: string, vatNumber: string): Promise<RawEuVatResponse> {
    const started = Date.now();
    const { maxTotalMs, requestTimeoutMs } = this.vies;
    const attemptTimeout = () =>
      Math.max(1, Math.min(requestTimeoutMs, maxTotalMs - (Date.now() - started)));
    let result = await viesAttempt(countryCode, vatNumber, attemptTimeout(), this.viesUrl);
    for (const base of this.vies.retryDelaysMs) {
      if (!getViesServiceError(result)) break;
      const delay = Math.round(base * (1 + Math.random() * this.vies.jitter));
      // The budget covers attempt time too: retry only if time is left after the pause.
      if (Date.now() - started + delay >= maxTotalMs) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      result = await viesAttempt(countryCode, vatNumber, attemptTimeout(), this.viesUrl);
    }
    return result;
  }

  async searchFrenchCompanies(query: string, limit = 10): Promise<RawFrenchCompany[]> {
    const params = new URLSearchParams({
      q: query,
      per_page: String(Math.max(1, Math.min(25, limit))),
    });
    const url = `https://recherche-entreprises.api.gouv.fr/search?${params.toString()}`;
    const res = await fetchJsonWithRetry<{ results?: RawFrenchCompany[] }>(url);
    return Array.isArray(res.results) ? res.results : [];
  }
}
