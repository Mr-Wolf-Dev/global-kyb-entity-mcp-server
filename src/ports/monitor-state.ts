import type { MonitorState, MonitorSummary } from '../domain/monitor.js';

export type { MonitorState, MonitorSummary };

/**
 * Persistent state of monitored watchlists (a named Apify key-value store in production).
 * get() must throw when the store cannot be read: a missing state means "first run", and
 * mistaking an outage for a first run would silently reset the baseline.
 */
export interface MonitorStateStore {
  get(watchlistId: string): Promise<MonitorState | null>;
  set(watchlistId: string, state: MonitorState): Promise<void>;
}
