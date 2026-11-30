import type { Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  parseFrenchCompanyRecord,
  parseGleifRecord,
  toGleifParentRef,
} from '../domain/kyb-parsers.js';
import { DEFAULT_SANCTIONS_MIN_SCORE } from '../domain/kyb-schema.js';
import { SANCTIONS_LIST_IDS, type ScreeningTarget } from '../domain/sanctions-schema.js';
import type { KybSource } from '../ports/kyb-source.js';
import type { SanctionsListProvider } from '../ports/sanctions-source.js';
import type { BillingMeter } from '../shared/billing-meter.js';
import { createMcpHttpServer } from '../shared/mcp-http-server.js';
import { checkVatNumber, type KybBillingEvent } from './apify-actor.js';
import { loadSanctions, screenTarget } from './sanctions-screening.js';

export interface McpServerDependencies {
  source: KybSource;
  billing: BillingMeter<KybBillingEvent>;
  sanctions?: SanctionsListProvider;
}

export function createConfiguredMcpServer(deps: McpServerDependencies): McpServer {
  const server = new McpServer({
    name: 'global-kyb-entity-mcp-server',
    version: '0.1.0',
  });

  server.registerTool(
    'search_gleif_entities',
    {
      description:
        'Search global legal entities in the official GLEIF LEI registry by company name or exact 20-char LEI (with optional direct/ultimate parent lookup).',
      inputSchema: {
        query: z.string().optional().describe('Company legal name search query'),
        lei: z.string().optional().describe('Exact 20-character LEI code'),
        country: z.string().length(2).optional().describe('Optional 2-letter ISO country code'),
        includeParents: z
          .boolean()
          .optional()
          .describe('Fetch direct & ultimate parent LEI for exact LEI lookup'),
        maxItems: z.number().int().min(1).max(50).optional().describe('Max results (default 10)'),
      },
    },
    async ({ query, lei, country, includeParents, maxItems }) => {
      const entities = [];
      if (lei) {
        const record = await deps.source.getGleifEntityByLei(lei);
        if (record) {
          const parents =
            includeParents !== false
              ? await deps.source.getGleifParents(record.attributes?.lei ?? record.id)
              : undefined;
          entities.push(
            parseGleifRecord(
              record,
              parents
                ? {
                    directParent: toGleifParentRef(parents.directParent),
                    ultimateParent: toGleifParentRef(parents.ultimateParent),
                  }
                : undefined,
            ),
          );
        }
      } else if (query) {
        const records = await deps.source.searchGleifEntities(query, country, maxItems ?? 10);
        for (const r of records) {
          entities.push(parseGleifRecord(r));
        }
      }

      await deps.billing.charge('mcp-query', 1);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: entities.length, entities }, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'verify_eu_vat',
    {
      description:
        'Verify one or more European Union VAT numbers in real time via the official EU Commission VIES REST API. valid is true/false only when VIES answered; if the member-state service is busy or down (e.g. MS_MAX_CONCURRENT_REQ) after retries, valid is null with viesStatus "unavailable" and viesError set: retry later, do NOT treat it as an invalid VAT number. A value that is not shaped like a VAT number (2-letter prefix + 2-20 letters/digits) is returned as its own item with viesStatus "invalid_format" and viesError "INVALID_FORMAT" (VIES not called); the other numbers are still checked. Calls where no number got a VIES answer are not charged.',
      inputSchema: {
        vatNumbers: z
          .array(z.string())
          .min(1)
          .max(20)
          .describe(
            'List of EU VAT numbers including 2-letter country prefix (e.g. ["IE6388047V"])',
          ),
      },
    },
    async ({ vatNumbers }) => {
      const results = [];
      for (const raw of vatNumbers) {
        results.push(await checkVatNumber(deps.source, raw));
      }
      const unavailableCount = results.filter((r) => r.viesStatus === 'unavailable').length;
      const invalidFormatCount = results.filter((r) => r.viesStatus === 'invalid_format').length;
      // Charge only if VIES answered at least one number; a call with no VIES answer is free.
      if (results.some((r) => r.viesStatus === 'ok')) {
        await deps.billing.charge('mcp-query', 1);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { count: results.length, unavailableCount, invalidFormatCount, results },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'search_fr_companies',
    {
      description:
        'Search the official French SIRENE business registry (SIREN, SIRET, NAF/APE code, HQ address, directors, active status).',
      inputSchema: {
        query: z.string().min(1).describe('Company name, SIREN, or SIRET'),
        maxItems: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe('Max companies to return (default 10)'),
      },
    },
    async ({ query, maxItems }) => {
      const rawCompanies = await deps.source.searchFrenchCompanies(query, maxItems ?? 10);
      const companies = rawCompanies.map(parseFrenchCompanyRecord);
      await deps.billing.charge('mcp-query', 1);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: companies.length, companies }, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'screen_sanctions',
    {
      description:
        'Screen company, vessel or aircraft names and identifiers (IMO, LEI, registration or tax numbers) against official sanctions lists downloaded from the source: OFAC SDN and Consolidated (US Treasury), EU Financial Sanctions (FSF) and the UK Sanctions List (FCDO). Entities only: natural persons are not screened. Matching: exact normalised name (legal forms like LTD, LLC, GMBH, SPA, OOO, AO removed), same tokens in any order, a conservative fuzzy score, and exact identifiers. Each match gives list, entry id, matched name or alias, score, match type, programmes/regimes, listing date and the list publication date. An empty result means "no match found in <lists> as of <dates>", never "clear": this is not legal advice nor a complete compliance screening. Not charged when no list could be loaded.',
      inputSchema: {
        names: z
          .array(z.string())
          .max(50)
          .optional()
          .describe('Entity names to screen (e.g. ["Sovcomflot"]). One result per name.'),
        identifiers: z
          .array(z.string())
          .max(50)
          .optional()
          .describe('Identifiers to screen (e.g. ["IMO 9562233"]). One result per identifier.'),
        lists: z
          .array(z.enum(SANCTIONS_LIST_IDS))
          .min(1)
          .optional()
          .describe('Lists to screen (default all): ofac_sdn, ofac_consolidated, eu_fsf, uk_fcdo.'),
        minScore: z
          .number()
          .min(0.5)
          .max(1)
          .optional()
          .describe(`Minimum fuzzy score 0.5-1 (default ${DEFAULT_SANCTIONS_MIN_SCORE}).`),
      },
    },
    async ({ names, identifiers, lists, minScore }) => {
      const targets: ScreeningTarget[] = [
        ...(names ?? [])
          .map((n) => n.trim())
          .filter(Boolean)
          .map((name): ScreeningTarget => ({ name, identifiers: [], origin: 'input' })),
        ...(identifiers ?? [])
          .map((i) => i.trim())
          .filter(Boolean)
          .map((id): ScreeningTarget => ({ identifiers: [id], origin: 'input' })),
      ];
      const sanctions = await loadSanctions(deps.sanctions, lists ?? SANCTIONS_LIST_IDS);
      const results = targets.map((target) =>
        screenTarget(sanctions, target, { minScore: minScore ?? DEFAULT_SANCTIONS_MIN_SCORE }),
      );
      if (results.some((r) => r.recordType === 'sanctions_screen')) {
        await deps.billing.charge('mcp-query', 1);
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                count: results.length,
                listsScreened: sanctions.load.loaded.map((l) => ({
                  list: l.list,
                  lastUpdated: l.lastUpdated,
                })),
                listsUnavailable: sanctions.load.failed,
                results,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}

/**
 * Creates a stateless Streamable HTTP MCP server compatible with Apify Standby mode.
 */
export function createKybMcpHttpServer(deps: McpServerDependencies): Server {
  return createMcpHttpServer({
    serviceName: 'global-kyb-entity-mcp-server',
    createServer: () => createConfiguredMcpServer(deps),
  });
}
