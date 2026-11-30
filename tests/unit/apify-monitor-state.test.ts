import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const storageDir = mkdtempSync(join(tmpdir(), 'kyb-monitor-state-'));
process.env.CRAWLEE_STORAGE_DIR = storageDir;

afterAll(() => rmSync(storageDir, { recursive: true, force: true }));

describe('createApifyMonitorStateStore', () => {
  it('returns null for an unknown watchlist and reads back what it stored', async () => {
    const { createApifyMonitorStateStore } =
      await import('../../src/adapters/apify-monitor-state.js');
    const store = createApifyMonitorStateStore('test-monitor-state');
    expect(await store.get('suppliers-eu')).toBeNull();
    const state = {
      version: 1 as const,
      watchlistId: 'suppliers-eu',
      updatedAt: '2026-11-30T06:00:00.000Z',
      entities: {
        'vat:IE6388047V': {
          checkType: 'vat' as const,
          valid: true,
          name: 'GOOGLE IRELAND LIMITED',
          address: null,
          sourceDate: '2026-11-30+01:00',
          checkedAt: '2026-11-30T06:00:00.000Z',
        },
      },
    };
    await store.set('suppliers-eu', state);
    expect(await store.get('suppliers-eu')).toEqual(state);
  });
});
