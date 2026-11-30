import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const storageDir = mkdtempSync(join(tmpdir(), 'kyb-sanctions-cache-'));
process.env.CRAWLEE_STORAGE_DIR = storageDir;

afterAll(() => rmSync(storageDir, { recursive: true, force: true }));

describe('createApifySanctionsCache', () => {
  it('stores a parsed list gzipped and reads it back', async () => {
    const { createApifySanctionsCache } =
      await import('../../src/adapters/apify-sanctions-cache.js');
    const cache = createApifySanctionsCache('test-sanctions-cache');
    expect(await cache.get('uk_fcdo')).toBeNull();
    const entry = {
      validator: '"etag-1"',
      storedAt: '2026-11-30T08:00:00.000Z',
      data: {
        list: 'uk_fcdo' as const,
        lastUpdated: '2026-11-26',
        sourceUrl: 'https://uk.test/list.xml',
        fetchedAt: '2026-11-30T08:00:00.000Z',
        fromCache: false,
        entries: [
          {
            list: 'uk_fcdo' as const,
            entryId: 'DPR0075',
            entityType: 'vessel' as const,
            primaryName: 'Petrel 8',
            aliases: ['Jal Vahini'],
            identifiers: [{ type: 'IMONumber', value: 'IMO9562233' }],
            programmes: ['DPRK'],
            listedOn: '2017-10-03',
          },
        ],
      },
    };
    await cache.set('uk_fcdo', entry);
    expect(await cache.get('uk_fcdo')).toEqual(entry);
  });
});
