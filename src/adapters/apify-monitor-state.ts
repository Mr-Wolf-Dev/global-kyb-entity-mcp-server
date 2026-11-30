import { Actor } from 'apify';
import type { MonitorState } from '../domain/monitor.js';
import type { MonitorStateStore } from '../ports/monitor-state.js';

/** Named store: it outlives single runs, so each scheduled run compares with the previous one. */
export const MONITOR_STATE_STORE = 'global-kyb-monitor-state';

/** Watchlist snapshots as JSON records (key = watchlistId) in a named key-value store. */
export function createApifyMonitorStateStore(storeName = MONITOR_STATE_STORE): MonitorStateStore {
  let store: ReturnType<typeof Actor.openKeyValueStore> | undefined;
  const open = () => (store ??= Actor.openKeyValueStore(storeName));
  return {
    async get(watchlistId) {
      const value = await (await open()).getValue<MonitorState>(watchlistId);
      return value && value.version === 1 && value.entities ? value : null;
    },
    async set(watchlistId, state) {
      await (await open()).setValue(watchlistId, state);
    },
  };
}
