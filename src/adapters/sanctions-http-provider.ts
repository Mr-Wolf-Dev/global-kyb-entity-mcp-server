import { createSanctionsListParser } from '../domain/sanctions-parsers.js';
import type {
  LoadedSanctionsList,
  SanctionsListId,
  SanctionsLoadResult,
} from '../domain/sanctions-schema.js';
import type { SanctionsCache, SanctionsListProvider } from '../ports/sanctions-source.js';

/**
 * Stable entry points of the official exports. OFAC answers with a 302 to a signed S3 URL that
 * expires: the stable URL is always requested again, the signed one is never stored.
 */
export const SANCTIONS_SOURCE_URLS: Record<SanctionsListId, string> = {
  ofac_sdn: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML',
  ofac_consolidated:
    'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONSOLIDATED.XML',
  eu_fsf:
    'https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw',
  uk_fcdo: 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml',
};

const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const HOUR = 3600 * 1000;

export interface SanctionsHttpProviderOptions {
  urls?: Partial<Record<SanctionsListId, string>>;
  cache?: SanctionsCache;
  /** Whole download (headers + body) timeout per attempt. Default 120 s. */
  timeoutMs?: number;
  /** HEAD request timeout (freshness check). Default 15 s. */
  headTimeoutMs?: number;
  /** Download attempts per list. Default 3. */
  maxAttempts?: number;
  /** Pause before retry n is n * this when the server sends no Retry-After. Default 1 s. */
  retryBaseDelayMs?: number;
  /** Upper bound for a Retry-After pause. Default 30 s. */
  maxRetryAfterMs?: number;
  /** In-process reuse of a loaded list (Standby). Default 6 h. */
  memoTtlMs?: number;
  /** A cached copy older than this is not used, even when the source is down. Default 7 days. */
  staleMaxAgeMs?: number;
  /** Refuse bodies larger than this. Default 250 MB. */
  maxBytes?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const USER_AGENT = 'Mozilla/5.0 (compatible; global-kyb-entity-mcp-server)';

/** Retry-After as seconds or HTTP date, in ms (null when absent or unreadable). */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * Downloads and parses the official sanctions lists over plain HTTP, streaming each body into
 * the parser so the raw file is never held in memory. Uses a persistent cache (validated with a
 * HEAD on ETag / Last-Modified) and an in-process memo for Standby.
 */
export class SanctionsHttpProvider implements SanctionsListProvider {
  private readonly urls: Record<SanctionsListId, string>;
  private readonly opts: Required<Omit<SanctionsHttpProviderOptions, 'urls' | 'cache'>>;
  private readonly cache: SanctionsCache | undefined;
  private readonly memo = new Map<SanctionsListId, { at: number; data: LoadedSanctionsList }>();
  private readonly inFlight = new Map<SanctionsListId, Promise<LoadedSanctionsList>>();

  constructor(options: SanctionsHttpProviderOptions = {}) {
    this.urls = { ...SANCTIONS_SOURCE_URLS, ...options.urls };
    this.cache = options.cache;
    this.opts = {
      timeoutMs: options.timeoutMs ?? 120_000,
      headTimeoutMs: options.headTimeoutMs ?? 15_000,
      maxAttempts: options.maxAttempts ?? 3,
      retryBaseDelayMs: options.retryBaseDelayMs ?? 1000,
      maxRetryAfterMs: options.maxRetryAfterMs ?? 30_000,
      memoTtlMs: options.memoTtlMs ?? 6 * HOUR,
      staleMaxAgeMs: options.staleMaxAgeMs ?? 7 * 24 * HOUR,
      maxBytes: options.maxBytes ?? 250 * 1024 * 1024,
      now: options.now ?? (() => Date.now()),
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
  }

  async load(lists: readonly SanctionsListId[]): Promise<SanctionsLoadResult> {
    const settled = await Promise.allSettled(lists.map((list) => this.loadOnce(list)));
    const result: SanctionsLoadResult = { loaded: [], failed: [] };
    settled.forEach((outcome, i) => {
      const list = lists[i] as SanctionsListId;
      if (outcome.status === 'fulfilled') result.loaded.push(outcome.value);
      else {
        const reason: unknown = outcome.reason;
        result.failed.push({
          list,
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    });
    return result;
  }

  /** Concurrent callers (parallel MCP requests) share one download per list. */
  private loadOnce(list: SanctionsListId): Promise<LoadedSanctionsList> {
    const pending = this.inFlight.get(list);
    if (pending) return pending;
    const promise = this.loadList(list).finally(() => this.inFlight.delete(list));
    this.inFlight.set(list, promise);
    return promise;
  }

  private async loadList(list: SanctionsListId): Promise<LoadedSanctionsList> {
    const now = this.opts.now();
    const memo = this.memo.get(list);
    if (memo && now - memo.at < this.opts.memoTtlMs) return memo.data;

    const cached = this.cache ? await this.cache.get(list).catch(() => null) : null;
    const validator = await this.headValidator(this.urls[list]);
    if (cached && validator && cached.validator === validator) {
      const data = { ...cached.data, fromCache: true };
      this.memo.set(list, { at: now, data });
      return data;
    }

    try {
      const { data, validator: bodyValidator } = await this.download(list);
      if (this.cache) {
        await this.cache
          .set(list, {
            validator: validator ?? bodyValidator,
            storedAt: new Date(this.opts.now()).toISOString(),
            data,
          })
          .catch(() => undefined);
      }
      this.memo.set(list, { at: this.opts.now(), data });
      return data;
    } catch (error) {
      if (cached && now - Date.parse(cached.storedAt) < this.opts.staleMaxAgeMs) {
        const data = { ...cached.data, fromCache: true };
        this.memo.set(list, { at: now, data });
        return data;
      }
      throw error;
    }
  }

  private async headValidator(url: string): Promise<string | null> {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(this.opts.headTimeoutMs),
      });
      if (!res.ok) return null;
      return res.headers.get('etag') ?? res.headers.get('last-modified');
    } catch {
      return null;
    }
  }

  private async download(
    list: SanctionsListId,
  ): Promise<{ data: LoadedSanctionsList; validator: string | null }> {
    const url = this.urls[list];
    let lastError: Error = new Error(`${list}: download failed`);
    for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt += 1) {
      let retryAfterMs: number | null = null;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/xml, text/xml' },
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          lastError = new Error(`${list}: HTTP ${res.status} from ${new URL(url).host}`);
          if (!RETRYABLE.has(res.status)) throw lastError;
          retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), this.opts.now());
        } else {
          const parser = createSanctionsListParser(list);
          const decoder = new TextDecoder();
          let bytes = 0;
          if (res.body) {
            for await (const chunk of res.body) {
              bytes += chunk.byteLength;
              if (bytes > this.opts.maxBytes) {
                throw new Error(`${list}: body larger than ${this.opts.maxBytes} bytes`);
              }
              parser.write(decoder.decode(chunk, { stream: true }));
            }
          }
          parser.write(decoder.decode());
          const parsed = parser.end();
          return {
            data: {
              ...parsed,
              sourceUrl: url,
              fetchedAt: new Date(this.opts.now()).toISOString(),
              fromCache: false,
            },
            validator: res.headers.get('etag') ?? res.headers.get('last-modified'),
          };
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // Parse errors and non-retryable statuses are final; network errors and timeouts retry.
        if (
          /unrecognised file|HTTP 4\d\d|larger than/.test(lastError.message) &&
          !/HTTP 429/.test(lastError.message)
        ) {
          throw lastError;
        }
        if (lastError.name === 'TimeoutError') {
          lastError = new Error(`${list}: timeout after ${this.opts.timeoutMs} ms`);
        }
      }
      if (attempt < this.opts.maxAttempts) {
        const wait =
          retryAfterMs !== null
            ? Math.min(retryAfterMs, this.opts.maxRetryAfterMs)
            : this.opts.retryBaseDelayMs * attempt;
        await this.opts.sleep(wait);
      }
    }
    throw lastError;
  }
}
