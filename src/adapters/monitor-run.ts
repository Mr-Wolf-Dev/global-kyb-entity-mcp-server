import { parseGleifRecord, toGleifParentRef } from '../domain/kyb-parsers.js';
import {
  createLookupError,
  isValidLeiFormat,
  tryNormalizeVatNumber,
  type ActorInput,
  type KybOutputRecord,
  type LookupErrorRecord,
  type MonitorChangeType,
} from '../domain/kyb-schema.js';
import {
  computeWatchlistId,
  diffEntity,
  mergeSanctionsSnapshot,
  snapshotFromRecord,
  type EntitySnapshot,
  type MonitorState,
  type MonitorSummary,
} from '../domain/monitor.js';
import { resolvedScreeningTargets, sanctionsRecordId } from '../domain/sanctions-match.js';
import type { ScreeningTarget } from '../domain/sanctions-schema.js';
import { MONITOR_STATE_STORE } from './apify-monitor-state.js';
import {
  checkVatNumber,
  type ExtractionDependencies,
  type KybBillingEvent,
} from './apify-actor.js';
import { loadSanctions, screenTarget } from './sanctions-screening.js';

type MonitorStatus = 'baseline' | 'unchanged' | 'unavailable' | 'invalid';

/**
 * Monitor mode. Re-checks every watched entity, compares it with the snapshot stored by the
 * previous run and writes only: baseline records (first check of an entity), monitor_change
 * records, and error records. A source that did not answer never produces a change: the
 * previous snapshot of that entity is kept as is.
 *
 * Billing: the usual per-entity events for each entity whose source answered, plus one
 * monitor-run at the end when at least one check succeeded. Nothing for unavailable checks.
 */
export async function runKybMonitor(
  input: ActorInput,
  deps: ExtractionDependencies,
): Promise<KybOutputRecord[]> {
  if (!deps.monitorState) throw new Error('Monitor mode needs a state store.');
  const now = () => (deps.now ? deps.now() : new Date()).toISOString();
  const startedAt = now();
  const watchlistId = input.watchlistId ?? computeWatchlistId(input);

  // Read before any check or charge: an unreadable state must fail the run, not reset it.
  const previousState = await deps.monitorState.get(watchlistId);
  const prev = previousState?.entities ?? {};
  const next: Record<string, EntitySnapshot> = {};

  const results: KybOutputRecord[] = [];
  const counts = {
    checked: 0,
    baseline: 0,
    changed: 0,
    changes: 0,
    unchanged: 0,
    unavailable: 0,
    invalid: 0,
  };
  const changesByType: Partial<Record<MonitorChangeType, number>> = {};

  const push = async (items: KybOutputRecord[]) => {
    if (items.length === 0) return;
    results.push(...items);
    await deps.pushData(items);
  };
  const tag = <T extends KybOutputRecord>(record: T, monitorStatus: MonitorStatus): T => ({
    ...record,
    watchlistId,
    monitorStatus,
  });

  /** An entity whose source answered: diff, write what is needed, charge, update the state. */
  const checked = async (entityKey: string, record: KybOutputRecord, event: KybBillingEvent) => {
    const at = now();
    const current = snapshotFromRecord(record, at);
    if (!current) return;
    const previous = prev[entityKey];
    const changes = diffEntity({ watchlistId, entityKey, previous, current, detectedAt: at });
    counts.checked++;
    if (!previous) {
      counts.baseline++;
      await push([tag(record, 'baseline'), ...changes]);
    } else if (changes.length > 0) {
      counts.changed++;
      await push(changes);
    } else {
      counts.unchanged++;
      if (input.emitUnchanged) await push([tag(record, 'unchanged')]);
    }
    counts.changes += changes.length;
    for (const c of changes) changesByType[c.change] = (changesByType[c.change] ?? 0) + 1;
    await deps.billing.charge(event, 1);
    next[entityKey] =
      current.checkType === 'sanctions'
        ? mergeSanctionsSnapshot(
            previous?.checkType === 'sanctions' ? previous : undefined,
            current,
          )
        : current;
  };

  /** A source that did not answer: error record, previous snapshot kept, nothing charged. */
  const unavailable = async (entityKey: string, error: LookupErrorRecord) => {
    counts.unavailable++;
    if (prev[entityKey]) next[entityKey] = prev[entityKey];
    await push([{ ...tag(error, 'unavailable'), entityKey } as LookupErrorRecord]);
  };

  const invalid = async (record: KybOutputRecord) => {
    counts.invalid++;
    await push([tag(record, 'invalid')]);
  };

  // Keys this watchlist expects: a snapshot of an entity not checked this run (its source, or
  // the source it was resolved from, was down) is carried forward only if it is still watched.
  const expected = new Set<string>();

  // 1. VAT numbers (sequential: VIES rate-limits concurrency).
  const resolved: KybOutputRecord[] = [];
  for (const rawVat of [...new Set(input.vatNumbers)]) {
    const parsed = tryNormalizeVatNumber(rawVat);
    if (parsed.ok) expected.add(`vat:${parsed.countryCode}${parsed.vatNumber}`);
    const record = await checkVatNumber(deps.source, rawVat);
    if (record.viesStatus === 'invalid_format') {
      await invalid(record);
    } else if (record.viesStatus === 'unavailable') {
      await unavailable(
        record.recordId,
        createLookupError(
          'vies',
          `${record.countryCode ?? ''}${record.vatNumber}`,
          'SOURCE_UNAVAILABLE',
          `VIES did not answer (${record.viesError ?? 'unknown error'}). Previous state kept, not charged.`,
        ),
      );
    } else {
      resolved.push(record);
      await checked(record.recordId, record, 'entity-checked');
    }
  }

  // 2. LEIs.
  const leis = [
    ...new Set(
      [...input.leis, ...(input.lei ? [input.lei] : [])].map((l) => l.trim().toUpperCase()),
    ),
  ];
  for (const lei of leis) {
    if (!isValidLeiFormat(lei)) {
      await invalid(
        createLookupError(
          'gleif',
          lei,
          'INVALID_LEI_FORMAT',
          'An LEI is exactly 20 letters or digits (ISO 17442). GLEIF was not queried.',
        ),
      );
      continue;
    }
    const entityKey = `lei:${lei}`;
    expected.add(entityKey);
    try {
      const raw = await deps.source.getGleifEntityByLei(lei);
      if (!raw) {
        await invalid(
          createLookupError('gleif', lei, 'LEI_NOT_FOUND', 'GLEIF has no record for this LEI.'),
        );
        continue;
      }
      const parents = input.includeParents ? await deps.source.getGleifParents(lei) : undefined;
      const record = parseGleifRecord(
        raw,
        parents
          ? {
              directParent: toGleifParentRef(parents.directParent),
              ultimateParent: toGleifParentRef(parents.ultimateParent),
            }
          : undefined,
      );
      resolved.push(record);
      await checked(entityKey, record, 'entity-checked');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await unavailable(
        entityKey,
        createLookupError(
          'gleif',
          lei,
          'LOOKUP_FAILED',
          `${message}. Previous state kept, not charged.`,
        ),
      );
    }
  }

  // 3. Sanctions screening of the input names/identifiers and, optionally, of the entities
  //    resolved above (only those whose source answered this run).
  const inputTargets: ScreeningTarget[] = [
    ...input.sanctionsNames.map((name): ScreeningTarget => ({
      name,
      identifiers: [],
      origin: 'input',
    })),
    ...input.sanctionsIdentifiers.map((id): ScreeningTarget => ({
      identifiers: [id],
      origin: 'input',
    })),
  ];
  for (const t of inputTargets) expected.add(sanctionsRecordId(t));
  const targets = [
    ...inputTargets,
    ...(input.screenResolvedEntities ? resolvedScreeningTargets(resolved) : []),
  ];
  if (targets.length > 0) {
    const sanctions = await loadSanctions(deps.sanctions, input.sanctionsLists);
    const seen = new Set<string>();
    for (const target of targets) {
      const entityKey = sanctionsRecordId(target);
      if (seen.has(entityKey)) continue;
      seen.add(entityKey);
      expected.add(entityKey);
      const record = screenTarget(sanctions, target, { minScore: input.sanctionsMinScore });
      if (record.recordType === 'sanctions_screen') {
        await checked(entityKey, record, 'sanctions-screen');
      } else {
        await unavailable(entityKey, {
          ...record,
          message: `${record.message} Previous state kept.`,
        });
      }
    }
  }

  // Carry forward still-watched entities that could not be checked this run (e.g. the
  // resolved-entity screening of a VAT number VIES did not answer for).
  for (const [key, snapshot] of Object.entries(prev)) {
    if (next[key]) continue;
    const watched =
      expected.has(key) ||
      (input.screenResolvedEntities &&
        snapshot.checkType === 'sanctions' &&
        snapshot.originRecordId !== null &&
        expected.has(snapshot.originRecordId));
    if (watched) next[key] = snapshot;
  }

  if (counts.checked > 0) {
    await deps.billing.charge('monitor-run', 1);
    const state: MonitorState = { version: 1, watchlistId, updatedAt: now(), entities: next };
    await deps.monitorState.set(watchlistId, state);
  }

  const ignoredInputs = [
    ...(input.query ? ['query'] : []),
    ...(input.country ? ['country'] : []),
    ...(input.includeFrenchRegistry ? ['includeFrenchRegistry'] : []),
  ];
  const summary: MonitorSummary = {
    mode: 'monitor',
    watchlistId,
    baselineRun: previousState === null,
    startedAt,
    finishedAt: now(),
    ...counts,
    changesByType,
    ignoredInputs,
    stateStore: MONITOR_STATE_STORE,
  };
  await deps.saveSummary?.(summary);
  return results;
}
