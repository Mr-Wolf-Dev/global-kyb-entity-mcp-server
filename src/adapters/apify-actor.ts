import { Actor } from 'apify';
import {
  invalidVatFormatRecord,
  parseEuVatResponse,
  parseFrenchCompanyRecord,
  parseGleifRecord,
  toGleifParentRef,
} from '../domain/kyb-parsers.js';
import {
  createLookupError,
  isBillableRecord,
  isValidLeiFormat,
  parseActorInput,
  SIRENE_MIN_QUERY_LENGTH,
  tryNormalizeVatNumber,
  type EuVatResult,
  type KybOutputRecord,
  type LookupErrorRecord,
} from '../domain/kyb-schema.js';
import { resolvedScreeningTargets } from '../domain/sanctions-match.js';
import type { ScreeningTarget } from '../domain/sanctions-schema.js';
import type { KybSource } from '../ports/kyb-source.js';
import type { MonitorStateStore, MonitorSummary } from '../ports/monitor-state.js';
import type { SanctionsListProvider } from '../ports/sanctions-source.js';
import type { BillingMeter } from '../shared/billing-meter.js';
import { createApifyMonitorStateStore } from './apify-monitor-state.js';
import { runKybMonitor } from './monitor-run.js';
import { loadSanctions, screenTarget } from './sanctions-screening.js';

export type KybBillingEvent = 'entity-checked' | 'mcp-query' | 'sanctions-screen' | 'monitor-run';

export interface ExtractionDependencies {
  source: KybSource;
  billing: BillingMeter<KybBillingEvent>;
  pushData: (items: KybOutputRecord[]) => Promise<void>;
  /** Sanctions lists; only loaded when the input asks for screening. */
  sanctions?: SanctionsListProvider;
  /** Monitor mode only: snapshots of the previous run, per watchlist. */
  monitorState?: MonitorStateStore;
  /** Monitor mode only: run summary (the default key-value store record SUMMARY on Apify). */
  saveSummary?: (summary: MonitorSummary) => Promise<void>;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

/**
 * Checks one VAT number and never throws: a malformed value yields an "invalid_format" record
 * (VIES not called), a client exception an "unavailable" one. Shared by batch and MCP modes.
 */
export async function checkVatNumber(source: KybSource, rawVat: string): Promise<EuVatResult> {
  const parsed = tryNormalizeVatNumber(rawVat);
  if (!parsed.ok) return invalidVatFormatRecord(rawVat);
  const { countryCode, vatNumber } = parsed;
  try {
    const vatRes = await source.checkEuVat(countryCode, vatNumber);
    return parseEuVatResponse(vatRes, { countryCode, vatNumber });
  } catch {
    return parseEuVatResponse(
      { actionSucceed: false, errorWrappers: [{ error: 'CHECK_FAILED' }] },
      { countryCode, vatNumber },
    );
  }
}

/**
 * Runs batch KYB checks across GLEIF LEI, EU VIES VAT, and optional French SIRENE registry.
 */
export async function runKybExtraction(
  rawInput: unknown,
  deps: ExtractionDependencies,
): Promise<KybOutputRecord[]> {
  const input = parseActorInput(rawInput);
  if (input.mode === 'monitor') return runKybMonitor(input, deps);
  const results: KybOutputRecord[] = [];

  // A registry step that throws (bad input upstream, HTTP 4xx/5xx after retries) becomes a
  // lookup_error record: it must not stop the other steps nor the VAT checks.
  const registryStep = async (
    source: LookupErrorRecord['source'],
    stepInput: string,
    run: () => Promise<KybOutputRecord[]>,
  ): Promise<void> => {
    try {
      results.push(...(await run()));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push(createLookupError(source, stepInput, 'LOOKUP_FAILED', message));
    }
  };

  if (input.lei) {
    const lei = input.lei;
    if (!isValidLeiFormat(lei)) {
      results.push(
        createLookupError(
          'gleif',
          lei,
          'INVALID_LEI_FORMAT',
          'An LEI is exactly 20 letters or digits (ISO 17442). GLEIF was not queried.',
        ),
      );
    } else {
      await registryStep('gleif', lei, async () => {
        const record = await deps.source.getGleifEntityByLei(lei);
        if (!record) return [];
        const parents = input.includeParents
          ? await deps.source.getGleifParents(record.attributes?.lei ?? record.id)
          : undefined;
        return [
          parseGleifRecord(
            record,
            parents
              ? {
                  directParent: toGleifParentRef(parents.directParent),
                  ultimateParent: toGleifParentRef(parents.ultimateParent),
                }
              : undefined,
          ),
        ];
      });
    }
  } else if (input.query) {
    const query = input.query;
    await registryStep('gleif', query, async () =>
      (await deps.source.searchGleifEntities(query, input.country, input.maxItems)).map((raw) =>
        parseGleifRecord(raw),
      ),
    );

    if (input.includeFrenchRegistry) {
      if (query.length < SIRENE_MIN_QUERY_LENGTH) {
        results.push(
          createLookupError(
            'sirene',
            query,
            'QUERY_TOO_SHORT',
            `The French registry needs a query of at least ${SIRENE_MIN_QUERY_LENGTH} characters. SIRENE was not queried.`,
          ),
        );
      } else {
        await registryStep('sirene', query, async () =>
          (await deps.source.searchFrenchCompanies(query, input.maxItems)).map(
            parseFrenchCompanyRecord,
          ),
        );
      }
    }
  }

  // Records are pushed (and charged) as soon as they exist, so a long or interrupted run
  // still leaves a partial dataset. VAT checks run sequentially: VIES rate-limits concurrency.
  const flush = async (items: KybOutputRecord[]): Promise<void> => {
    if (items.length === 0) return;
    await deps.pushData(items);
    // Unavailable/malformed VAT numbers and lookup errors are pushed (so the caller sees them)
    // but not charged.
    const billable = items.filter(isBillableRecord).length;
    if (billable > 0) {
      await deps.billing.charge('entity-checked', billable);
    }
  };

  await flush(results);

  for (const rawVat of input.vatNumbers) {
    const record = await checkVatNumber(deps.source, rawVat);
    results.push(record);
    await flush([record]);
  }

  // Sanctions screening runs last, so it can screen what GLEIF, SIRENE and VIES resolved.
  const targets: ScreeningTarget[] = [
    ...input.sanctionsNames.map((name): ScreeningTarget => ({
      name,
      identifiers: [],
      origin: 'input',
    })),
    ...input.sanctionsIdentifiers.map((id): ScreeningTarget => ({
      identifiers: [id],
      origin: 'input',
    })),
    ...(input.screenResolvedEntities ? resolvedScreeningTargets(results) : []),
  ];
  if (targets.length > 0) {
    const sanctions = await loadSanctions(deps.sanctions, input.sanctionsLists);
    const seen = new Set<string>();
    for (const target of targets) {
      const record = screenTarget(sanctions, target, { minScore: input.sanctionsMinScore });
      if (seen.has(record.recordId)) continue;
      seen.add(record.recordId);
      results.push(record);
      // Pushed and charged one at a time; never charged when no list could be loaded.
      await deps.pushData([record]);
      if (record.recordType === 'sanctions_screen') {
        await deps.billing.charge('sanctions-screen', 1);
      }
    }
  }

  return results;
}

/**
 * Runs the standard batch Apify Actor extraction mode.
 */
export async function runActorBatch(
  source: KybSource,
  billing: BillingMeter<KybBillingEvent>,
  sanctions?: SanctionsListProvider,
): Promise<void> {
  const input = await Actor.getInput();
  await runKybExtraction(input, {
    source,
    billing,
    ...(sanctions ? { sanctions } : {}),
    pushData: async (items) => {
      await Actor.pushData(items);
    },
    // Opened lazily: lookup mode never touches the monitor state store.
    monitorState: createApifyMonitorStateStore(),
    saveSummary: async (summary) => {
      await Actor.setValue('SUMMARY', summary);
    },
  });
}
