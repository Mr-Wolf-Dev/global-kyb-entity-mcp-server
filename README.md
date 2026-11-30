# EU VAT Validator (VIES) & GLEIF LEI Lookup — Bulk KYB + MCP

[![Glama MCP Server](https://glama.ai/mcp/servers/Mr-Wolf-Dev/global-kyb-entity-mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/Mr-Wolf-Dev/global-kyb-entity-mcp-server)

**Bulk EU VAT number validation (VIES)**, **GLEIF LEI lookup with direct and ultimate parent**, the **French SIREN/SIRET registry (SIRENE)** and optional **sanctions screening against the official OFAC, EU and UK lists** in one Know-Your-Business (KYB) dataset. It reads official, keyless public sources over plain HTTP: no API key, no proxy, no headless browser.

Available as a **batch Apify Actor** (256 MB) and as a **Standby MCP Server** for AI agents (Claude, Cursor, n8n, Make).

- **Apify Store:** `https://apify.com/mr.wolf/global-kyb-entity-mcp-server`
- **Standby MCP endpoint:** `https://mr-wolf-1--global-kyb-entity-mcp-server.apify.actor/mcp`
- **Source code:** `https://github.com/Mr-Wolf-Dev/global-kyb-entity-mcp-server`

---

## What you can do with it

- **Validate EU VAT numbers in bulk** before invoicing a B2B customer (reverse charge) or onboarding a supplier: validity, registered name and address as returned by VIES.
- **Find the LEI of a company** by legal name, optionally filtered by country, with legal address, entity status and registration status.
- **Resolve the corporate parent tree** of an exact LEI: direct parent and ultimate parent, with their LEI, name and country.
- **Check a French company** in the official SIRENE registry: SIREN, head-office SIRET, NAF/APE code, legal nature, headcount range, address, directors and active status.
- **Screen companies, vessels and aircraft against sanctions lists** downloaded from the official sources (US OFAC SDN and Consolidated, EU Financial Sanctions, UK Sanctions List), by name and alias or by identifier (IMO, LEI, registration and tax numbers), including the entities the other lookups just found.
- **Monitor a watchlist on a schedule** (daily or weekly Task): the Actor re-checks your suppliers and customers and writes **only what changed** since the last run: a VAT number invalidated, an LEI lapsed or due for renewal, a new name or address, a new sanctions match. See [Monitoring](#4-monitor-a-watchlist-on-a-schedule-daily-or-weekly).
- **Give an AI agent KYB tools** through MCP, so it can verify a counterparty during a conversation.

## Data sources

| Source                                                             | Used for                                                  | Notes                                                                                                               |
| ------------------------------------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **GLEIF LEI API** (`api.gleif.org`)                                | Name search, exact LEI lookup, direct and ultimate parent | Keyless JSON API. Retries on HTTP 429/5xx and network errors.                                                       |
| **EU Commission VIES REST API** (`ec.europa.eu`)                   | Real-time EU VAT validation                               | Keyless. Member-state errors are retried (see [VIES availability](#vies-availability-why-valid-can-be-null)).       |
| **French SIRENE search API** (`recherche-entreprises.api.gouv.fr`) | French companies by name, SIREN or SIRET                  | Keyless. Only queried when `includeFrenchRegistry` is `true` (batch) or through the `search_fr_companies` MCP tool. |

Sanctions lists (downloaded only when screening is requested, see [Sanctions screening](#sanctions-screening-sources-method-and-limits)):

| List (`sanctionsLists` value)                            | Publisher                                     | Licence and attribution                                                                                                                                                            |
| -------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OFAC SDN List** (`ofac_sdn`)                           | U.S. Department of the Treasury, OFAC         | U.S. federal government work, public domain.                                                                                                                                       |
| **OFAC Consolidated non-SDN List** (`ofac_consolidated`) | U.S. Department of the Treasury, OFAC         | U.S. federal government work, public domain.                                                                                                                                       |
| **EU Financial Sanctions Files** (`eu_fsf`)              | European Commission (FSF consolidated list)   | © European Union, reused under CC BY 4.0 (Commission reuse policy, Decision 2011/833/EU). Normalised and filtered by this Actor. Only the Official Journal of the EU is authentic. |
| **UK Sanctions List** (`uk_fcdo`)                        | UK Foreign, Commonwealth & Development Office | Contains public sector information licensed under the Open Government Licence v3.0.                                                                                                |

The **UN Security Council Consolidated List is not used**: the UN website terms allow personal, non-commercial use only. The UK Sanctions List carries almost all UN-listed entities (271 of 275 at the end of November 2026), with the UN reference number in the source. OpenSanctions is not used either (CC BY-NC).

---

## How to use it

### 1. Run the Actor (batch)

Open the Actor in Apify Console, fill the input and click **Start**, or call it from the API. The form is prefilled with a GLEIF search for `Apple` and one VAT check of `IE6388047V`; nothing runs or is charged for lookups you leave empty.

The batch run does, in this order:

1. **GLEIF**: if `lei` is set, it looks up that exact LEI (plus parents when `includeParents` is `true`). Otherwise, if `query` is set, it searches GLEIF by legal name (filtered by `country` when set).
2. **SIRENE**: when `query` is set, `lei` is empty and `includeFrenchRegistry` is `true`, it also searches the French registry.
3. **VIES**: it checks every number in `vatNumbers`, one at a time.
4. **Sanctions** (only when `sanctionsNames` or `sanctionsIdentifiers` are set, or `screenResolvedEntities` is `true`): it loads the selected lists and writes one `sanctions_screen` record per screened name, identifier or resolved entity.

Records are pushed to the dataset as soon as they exist, so an interrupted run still leaves a partial dataset.

**Bad input never fails the run.** Each item is handled on its own, and the run succeeds:

- A value in `vatNumbers` that is not shaped like a VAT number (2 letters followed by 2-20 letters or digits, after removing spaces, dots and dashes) becomes an `eu_vat` record with `viesStatus: "invalid_format"`, `viesError: "INVALID_FORMAT"` and `valid: null`. VIES is not called, the record is not charged, and the other numbers are still checked. Blank entries are ignored.
- A `lei` that is not 20 letters or digits, a `query` shorter than 3 characters when `includeFrenchRegistry` is `true` (the French registry rejects it), or a registry that still fails after retries becomes a `lookup_error` record (not charged). The VAT checks still run.
- If a sanctions list cannot be downloaded, the others are still screened and each record says so (`complete: false`, `listsUnavailable`). If no requested list can be loaded, each screened entity gets a `lookup_error` with `error: "SANCTIONS_LISTS_UNAVAILABLE"` and the failing lists, and nothing is charged.

### Input examples (copy-paste)

**Bulk VAT validation only**

```json
{
  "query": "",
  "vatNumbers": ["IE6388047V", "DE811569869"]
}
```

**LEI lookup with parent tree**

```json
{
  "lei": "529900B5TLUJ4PQDRN63",
  "includeParents": true,
  "vatNumbers": []
}
```

**Company name search in GLEIF (Italy) and the French registry**

```json
{
  "query": "Siemens",
  "country": "IT",
  "includeFrenchRegistry": true,
  "vatNumbers": [],
  "maxItems": 10
}
```

**Sanctions screening of names and a vessel IMO number**

```json
{
  "query": "",
  "vatNumbers": [],
  "sanctionsNames": ["Sovcomflot", "Bank Melli Iran", "Apple Inc."],
  "sanctionsIdentifiers": ["IMO 9562233"]
}
```

**KYB lookup plus screening of everything it finds**

```json
{
  "query": "Sovcomflot",
  "includeFrenchRegistry": true,
  "vatNumbers": ["IE6388047V"],
  "screenResolvedEntities": true,
  "sanctionsLists": ["ofac_sdn", "eu_fsf", "uk_fcdo"]
}
```

> Leave `vatNumbers` as `[]` when you only want registry data: its default contains one demo VAT number.

### 2. Use it as an MCP server (Standby)

Connect Cursor, Claude Desktop or any Streamable HTTP MCP client to:

```text
https://mr-wolf-1--global-kyb-entity-mcp-server.apify.actor/mcp
```

Authenticate with your Apify token as a Bearer header:

```json
{
  "mcpServers": {
    "global-kyb-entity-mcp-server": {
      "url": "https://mr-wolf-1--global-kyb-entity-mcp-server.apify.actor/mcp",
      "headers": { "Authorization": "Bearer YOUR_APIFY_TOKEN" }
    }
  }
}
```

More client snippets (Claude Desktop via `mcp-remote`) are in [`docs/integrations/mcp-clients.md`](./docs/integrations/mcp-clients.md). The same tools also run locally over stdio with `node dist/main.js --stdio` (or `MCP_TRANSPORT=stdio`).

#### Exposed MCP tools

| Tool                    | Arguments                                                                                                          | Returns                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `search_gleif_entities` | `query` or `lei`, optional `country` (2 letters), `includeParents` (default `true`), `maxItems` (1-50, default 10) | `{ count, entities }` with `gleif_entity` records                                                                                   |
| `verify_eu_vat`         | `vatNumbers`: 1 to 20 EU VAT numbers with country prefix                                                           | `{ count, unavailableCount, invalidFormatCount, results }` with one `eu_vat` record per number (malformed ones as `invalid_format`) |
| `search_fr_companies`   | `query` (name, SIREN or SIRET), `maxItems` (1-25, default 10)                                                      | `{ count, companies }` with `french_company` records                                                                                |
| `screen_sanctions`      | `names` and/or `identifiers` (up to 50 each), optional `lists`, `minScore` (0.5-1, default 0.85)                   | `{ count, listsScreened, listsUnavailable, results }` with one `sanctions_screen` record per name or identifier                     |

### 3. Automations

- **n8n workflow template:** [`docs/integrations/n8n-workflow.json`](./docs/integrations/n8n-workflow.json)
- **Make.com scenario blueprint:** [`docs/integrations/make-scenario.json`](./docs/integrations/make-scenario.json)

### 4. Monitor a watchlist on a schedule (daily or weekly)

KYB is not a one-off check: a supplier's VAT number gets deregistered, an LEI lapses because nobody renewed it, a counterparty is added to a sanctions list. With `mode: "monitor"` the Actor re-checks a watchlist and writes **only the changes** since the previous run of the same watchlist. Monitoring is meant for scheduled Tasks; the MCP tools stay one-off lookups.

**Set it up once:**

1. In Apify Console open the Actor and click **Create task** (or **Save as a new task** from the input page).
2. Fill the input: `mode` = `monitor`, your `vatNumbers`, `leis`, `sanctionsNames` / `sanctionsIdentifiers` (optionally `screenResolvedEntities: true` to screen the names VIES and GLEIF return), and a `watchlistId` such as `suppliers-eu`. Save.
3. Run the Task once: this first run is the **baseline**, every entity is written once with `monitorStatus: "baseline"`.
4. In the Task, open **Schedules**, create a schedule (for example `0 6 * * *`, every day at 06:00, or `0 6 * * 1` every Monday) and attach the Task.
5. Get notified (Task, **Integrations** tab):
   - **Webhook** on _Run succeeded_ to n8n, Make, Zapier or your endpoint. The payload includes `defaultKeyValueStoreId` and `defaultDatasetId`: read the `SUMMARY` record (`GET https://api.apify.com/v2/key-value-stores/<id>/records/SUMMARY`) and alert only when `changes > 0`, then fetch the changes with `GET https://api.apify.com/v2/datasets/<id>/items?view=changes`.
   - The ready-made **Slack** or **email** integrations work too, but they fire on every run; with a webhook you filter on `changes`.

```json
{
  "mode": "monitor",
  "watchlistId": "suppliers-eu",
  "vatNumbers": ["IE6388047V", "FR40303265045"],
  "leis": ["HWUPKR0MPOU8FGXBT394", "529900B5TLUJ4PQDRN63"],
  "sanctionsNames": ["Sovcomflot"],
  "screenResolvedEntities": true
}
```

**What each run writes:**

| Situation                                                  | Dataset                                                                   | Charged                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------ |
| Entity seen for the first time (first run, or added later) | its full record with `monitorStatus: "baseline"`                          | the entity's usual event                         |
| Entity changed                                             | one `monitor_change` record per change                                    | the entity's usual event                         |
| Entity unchanged                                           | nothing (its record with `monitorStatus: "unchanged"` if `emitUnchanged`) | the entity's usual event                         |
| Source did not answer (VIES busy, GLEIF error, lists down) | a `lookup_error` with `monitorStatus: "unavailable"`; previous state kept | nothing                                          |
| Malformed VAT or LEI, LEI not found at GLEIF               | an error record with `monitorStatus: "invalid"`                           | nothing                                          |
| The whole run                                              | the `SUMMARY` record in the default key-value store                       | one `monitor-run` if at least one check answered |

**Changes detected** (`change` field):

| Check     | Changes                                                                                                                                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VAT       | `vat_invalidated`, `vat_revalidated`, `vat_name_changed`, `vat_address_changed`                                                                                                                                                                                                                                           |
| LEI       | `lei_lapsed` (registration status became `LAPSED`), `lei_status_changed` (other registration status such as `RETIRED`, or entity status `ACTIVE`/`INACTIVE`), `lei_renewal_due` (renewal date within 30 days, reported once), `lei_renewal_date_changed`, `lei_name_changed`, `lei_address_changed`, `lei_parent_changed` |
| Sanctions | `new_sanctions_match` and `sanctions_match_removed`, one per list entry (`list` + `entryId`)                                                                                                                                                                                                                              |

**A source that does not answer is never a change.** When VIES returns `MS_UNAVAILABLE` or times out, GLEIF fails after retries, or no sanctions list can be loaded, the entity gets an error record and its previous state is kept as is, so the next run compares with the last answer actually received. A sanctions list that is down for one run keeps its previous matches: they are not reported as removed. The run summary counts these entities as `unavailable`.

**State.** The snapshot of each watchlist is stored in the named key-value store `global-kyb-monitor-state` of your account (key = `watchlistId`), with only the fields that matter: VAT validity, name and address; LEI registration and entity status, renewal date, legal name, address and parents; sanctions matches (list and entry id). Without a `watchlistId` the id is a hash of the inputs (`wl-` + 16 hex characters): any edit of the list then starts a new baseline. With an explicit `watchlistId` you can add or remove entries and keep the history: new entries are written as baseline, removed ones are dropped from the state.

---

## Input parameters

| Field                    | Type       | Default          | Description                                                                                                                                                                           |
| ------------------------ | ---------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`                  | `string`   | `"Apple"`        | Legal company name searched in GLEIF (and in French SIRENE when `includeFrenchRegistry` is `true`). Ignored when `lei` is set.                                                        |
| `lei`                    | `string`   | none             | Exact 20-character LEI code. When set, the Actor looks up this LEI instead of running the name search.                                                                                |
| `country`                | `string`   | none             | 2-letter ISO country code filtering the GLEIF name search by legal address country (for example `US`, `DE`, `FR`).                                                                    |
| `vatNumbers`             | `string[]` | `["IE6388047V"]` | EU VAT numbers with 2-letter country prefix, checked one by one on VIES. Spaces, dots and dashes are removed (`IE 6388047V` works).                                                   |
| `includeFrenchRegistry`  | `boolean`  | `false`          | Also search the French SIRENE registry with `query`.                                                                                                                                  |
| `includeParents`         | `boolean`  | `true`           | Fetch the direct and ultimate parent LEI records on an exact `lei` lookup.                                                                                                            |
| `maxItems`               | `integer`  | `20`             | Maximum records per registry query, 1 to 100. The French registry returns at most 25 per query.                                                                                       |
| `sanctionsNames`         | `string[]` | `[]`             | Company, vessel or aircraft names to screen, one `sanctions_screen` record each. Natural persons are not screened.                                                                    |
| `sanctionsIdentifiers`   | `string[]` | `[]`             | Identifiers to screen (IMO, LEI, registration or tax numbers), matched exactly after removing spaces and punctuation.                                                                 |
| `screenResolvedEntities` | `boolean`  | `false`          | Also screen each GLEIF entity (name + LEI), French company (name + SIREN) and valid VAT number with a disclosed name found by the run.                                                |
| `sanctionsLists`         | `string[]` | all four         | Any of `ofac_sdn`, `ofac_consolidated`, `eu_fsf`, `uk_fcdo`.                                                                                                                          |
| `sanctionsMinScore`      | `number`   | `0.85`           | Minimum score (0.5-1) of fuzzy name matches. Exact names, same words in another order and identifiers always count.                                                                   |
| `mode`                   | `string`   | `"lookup"`       | `lookup` (one-off check) or `monitor` (report only the changes since the previous run of the same watchlist; see [Monitoring](#4-monitor-a-watchlist-on-a-schedule-daily-or-weekly)). |
| `leis`                   | `string[]` | `[]`             | Monitor mode: LEIs to re-check on GLEIF. `lei` is added to this list. Ignored in lookup mode.                                                                                         |
| `watchlistId`            | `string`   | hash of inputs   | Monitor mode: key of the watchlist state (letters, digits and `! - _ . ' ( )`, up to 200). Set it to keep the history when editing the list.                                          |
| `emitUnchanged`          | `boolean`  | `false`          | Monitor mode: also write the record of each unchanged entity (`monitorStatus: "unchanged"`).                                                                                          |

In monitor mode `query`, `country` and `includeFrenchRegistry` are not used (the run summary lists them under `ignoredInputs`).

---

## Output

Every dataset item has a `recordType` (`gleif_entity`, `eu_vat`, `french_company`, `sanctions_screen`, `lookup_error`, or `monitor_change` in monitor mode) and a `recordId` (`lei:<LEI>`, `vat:<CC><number>`, `fr:<SIREN>`, `sanctions:<origin>:<label>`, `error:<source>:<input>` or `change:<entity>:<change>`). The **KYB Verification Overview** view shows `recordType`, `recordId`, `legalName`, `name`, `country`, `valid` and `viesStatus`.

### `eu_vat` record (VIES)

```json
{
  "recordType": "eu_vat",
  "recordId": "vat:IE6388047V",
  "countryCode": "IE",
  "vatNumber": "6388047V",
  "valid": true,
  "viesStatus": "ok",
  "viesError": null,
  "name": "GOOGLE IRELAND LIMITED",
  "address": "3RD FLOOR, GORDON HOUSE, BARROW STREET, DUBLIN 4",
  "requestDate": "2026-11-29T16:56:00.893Z"
}
```

| Field                      | Description                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `countryCode`, `vatNumber` | VAT number split into country prefix and number. On `invalid_format`, `countryCode` is `null` and `vatNumber` is the raw input.                             |
| `valid`                    | `true`/`false` only when VIES answered; `null` when VIES was unavailable or the input was malformed.                                                        |
| `viesStatus`               | `ok` (VIES answered), `unavailable` (service error after retries) or `invalid_format` (not a VAT number shape, VIES not called).                            |
| `viesError`                | `INVALID_FORMAT` for malformed input, otherwise the VIES error code (`MS_MAX_CONCURRENT_REQ`, `MS_UNAVAILABLE`, `TIMEOUT`, `HTTP_503`, `NETWORK_ERROR`...). |
| `name`, `address`          | Registered trader name and address as published by the member state (`null` when not disclosed).                                                            |
| `requestDate`              | Timestamp of the VIES check.                                                                                                                                |

### `gleif_entity` record (GLEIF)

```json
{
  "recordType": "gleif_entity",
  "recordId": "lei:529900B5TLUJ4PQDRN63",
  "lei": "529900B5TLUJ4PQDRN63",
  "legalName": "SIEMENS HEALTHCARE S.R.L.",
  "country": "IT",
  "city": "Milano",
  "addressLines": ["Via Vipiteno 4"],
  "postalCode": "20128",
  "entityStatus": "ACTIVE",
  "registrationStatus": "ISSUED",
  "nextRenewalDate": "2027-03-08T13:17:30Z",
  "lastUpdateDate": "2026-01-21T09:29:23Z",
  "legalFormId": "B5TO",
  "category": "GENERAL",
  "directParent": {
    "lei": "529900QBVWXMWANH7H45",
    "legalName": "Siemens Healthineers AG",
    "country": "DE"
  },
  "ultimateParent": {
    "lei": "W38RGI023J3WT1HWRP32",
    "legalName": "Siemens Aktiengesellschaft",
    "country": "DE"
  },
  "gleifUrl": "https://search.gleif.org/#/record/529900B5TLUJ4PQDRN63"
}
```

| Field                                           | Description                                                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `lei`, `legalName`                              | 20-character LEI and registered legal name.                                                              |
| `country`, `city`, `addressLines`, `postalCode` | Legal address.                                                                                           |
| `entityStatus`, `registrationStatus`            | GLEIF entity status (for example `ACTIVE`) and LEI registration status (for example `ISSUED`, `LAPSED`). |
| `nextRenewalDate`, `lastUpdateDate`             | Date by which the LEI must be renewed (otherwise it lapses) and last update of the record at GLEIF.      |
| `legalFormId`, `category`                       | ISO 20275 legal form code and GLEIF entity category.                                                     |
| `directParent`, `ultimateParent`                | `{ lei, legalName, country }` or `null`. Present only on an exact `lei` lookup with `includeParents`.    |
| `gleifUrl`                                      | Link to the record on search.gleif.org.                                                                  |

### `french_company` record (SIRENE)

```json
{
  "recordType": "french_company",
  "recordId": "fr:383474814",
  "siren": "383474814",
  "siretSiege": "38347481400100",
  "legalName": "AIRBUS",
  "nafCode": "70.10Z",
  "legalNatureCode": "5710",
  "employeeRange": "53",
  "address": "2 ROND-POINT DEWOITINE 31700 BLAGNAC",
  "postalCode": "31700",
  "city": "BLAGNAC",
  "active": true,
  "creationDate": "1991-10-18",
  "directors": ["ERNST & YOUNG ET AUTRES", "KPMG S.A"],
  "annuaireUrl": "https://annuaire-entreprises.data.gouv.fr/entreprise/383474814"
}
```

`directors` is shortened in this example: the registry lists every director, both people and companies. Other fields: `siretSiege` (head-office SIRET), `nafCode` (NAF/APE activity code), `legalNatureCode` (INSEE legal category), `employeeRange` (INSEE headcount band), `active` (`true` when the company is administratively active), `annuaireUrl` (official public page).

### `sanctions_screen` record (sanctions lists)

One per screened name, identifier or resolved entity.

```json
{
  "recordType": "sanctions_screen",
  "recordId": "sanctions:input:Sovcomflot",
  "screenedName": "Sovcomflot",
  "screenedIdentifiers": [],
  "origin": "input",
  "originRecordId": null,
  "matchCount": 3,
  "matches": [
    {
      "list": "ofac_sdn",
      "listEntryId": "34741",
      "entityName": "JOINT STOCK COMPANY SOVCOMFLOT",
      "entityType": "entity",
      "matchedName": "JOINT STOCK COMPANY SOVCOMFLOT",
      "matchedIdentifier": null,
      "score": 1,
      "matchType": "exact_name",
      "programmes": ["RUSSIA-EO14024"],
      "listedOn": null,
      "listLastUpdated": "2026-11-23"
    }
  ],
  "listsScreened": [
    {
      "list": "ofac_sdn",
      "lastUpdated": "2026-11-23",
      "entityCount": 12056,
      "fetchedAt": "2026-11-30T08:12:03.000Z",
      "fromCache": false
    }
  ],
  "listsUnavailable": [],
  "complete": true,
  "summary": "3 potential matches in OFAC SDN List (as of 2026-11-23), ... A name match is not a confirmed identity: review each one.",
  "disclaimer": "Automated name and identifier screening against the official lists named above only. This is not legal advice nor a complete compliance screening: ..."
}
```

- `matchType`: `exact_name` (score 1), `token_set` (same words in another order, 0.95), `fuzzy` (small spelling difference, below 0.95 and at least `sanctionsMinScore`) or `identifier` (score 1, `matchedIdentifier` gives the list's identifier type and value).
- `origin` is `input`, `gleif`, `sirene` or `vies`; for resolved entities `originRecordId` points to the record that was screened (for example `lei:...`).
- `listedOn` is the designation date when the list publishes it (EU, UK); OFAC's XML does not, so it is `null` there.
- With no match, `matchCount` is `0` and `summary` reads `No match found in <lists> (as of <dates>).` The record never says "clear".

### `lookup_error` record

Written when a registry step could not run or failed. It is never charged.

```json
{
  "recordType": "lookup_error",
  "recordId": "error:sirene:AB",
  "source": "sirene",
  "input": "AB",
  "error": "QUERY_TOO_SHORT",
  "message": "The French registry needs a query of at least 3 characters. SIRENE was not queried."
}
```

In monitor mode the same record also carries `watchlistId`, `entityKey` and `monitorStatus` (`unavailable` or `invalid`); `source` can be `vies` with `error: "SOURCE_UNAVAILABLE"` (VIES did not answer, the previous state is kept) and an LEI GLEIF does not know gives `error: "LEI_NOT_FOUND"`.

`source` is `gleif`, `sirene` or `sanctions`, `input` is the `lei`, `query` or screened name/identifier of that step, and `error` is `INVALID_LEI_FORMAT`, `QUERY_TOO_SHORT`, `LOOKUP_FAILED` (registry error after retries; `message` carries the cause) or `SANCTIONS_LISTS_UNAVAILABLE` (no requested sanctions list could be loaded; `listsUnavailable` names each list and its error).

### `monitor_change` record (monitor mode)

One record per detected change. The **Monitoring Changes** view (`?view=changes`) shows only these.

```json
{
  "recordType": "monitor_change",
  "recordId": "change:lei:529900CXPWDI79LCCJ32:lei_lapsed",
  "watchlistId": "suppliers-eu",
  "entityKey": "lei:529900CXPWDI79LCCJ32",
  "checkType": "lei",
  "change": "lei_lapsed",
  "field": "registrationStatus",
  "previous": "ISSUED",
  "current": "LAPSED",
  "detectedAt": "2026-11-30T06:00:12.000Z",
  "previousCheckedAt": "2026-11-29T06:00:10.000Z",
  "sourceDate": "2026-11-29T14:31:36Z",
  "summary": "LEI registration status changed from ISSUED to LAPSED."
}
```

`previous` and `current` are the values at the previous and current run; for sanctions they are the match `{ list, entryId, entityName, programmes }` (`previous: null` for a new match, `current: null` for a removed one). `sourceDate` is the date given by the source: VIES `requestDate`, GLEIF `lastUpdateDate`, or the publication date of the sanctions list.

The default key-value store record `SUMMARY` of each monitor run:

```json
{
  "mode": "monitor",
  "watchlistId": "suppliers-eu",
  "baselineRun": false,
  "checked": 5,
  "baseline": 0,
  "changed": 2,
  "changes": 2,
  "unchanged": 3,
  "unavailable": 1,
  "invalid": 0,
  "changesByType": { "lei_lapsed": 1, "new_sanctions_match": 1 },
  "ignoredInputs": [],
  "stateStore": "global-kyb-monitor-state"
}
```

---

## Pricing (Pay-Per-Event)

| Event               | When it is charged                                                                                               | FREE plan | BRONZE   | SILVER   | GOLD and above |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- | --------- | -------- | -------- | -------------- |
| `entity-checked`    | Batch mode: once per record pushed (one GLEIF entity, one French company, or one VAT number that VIES answered). | $0.004    | $0.0036  | $0.0032  | $0.0028        |
| `sanctions-screen`  | Batch mode: once per `sanctions_screen` record (one screened name, identifier or resolved entity), match or not. | $0.004    | $0.0036  | $0.0032  | $0.0028        |
| `mcp-query`         | Standby mode: once per MCP tool call, regardless of how many records it returns.                                 | $0.005    | $0.0045  | $0.004   | $0.0035        |
| `monitor-run`       | Monitor mode: once per run in which at least one check got an answer, on top of the per-entity events.           | $0.005    | $0.005   | $0.005   | $0.005         |
| `apify-actor-start` | Once per run, per GB of memory (256 MB default = 1 event).                                                       | $0.00005  | $0.00005 | $0.00005 | $0.00005       |

On the FREE plan, 1,000 checks cost $4. A daily monitor of 20 VAT numbers costs 20 × $0.004 + $0.005 = $0.085 per run, about $2.55 per month. Higher Apify subscription tiers get the Store discounts shown above automatically.

In monitor mode each entity whose source answered is charged with its usual event (`entity-checked` or `sanctions-screen`), changed or not, because it was checked; entities whose source did not answer are not charged, and a run where no check answered is not charged at all (no `monitor-run`).

**Not charged:** VAT numbers that end `viesStatus: "unavailable"` or `"invalid_format"` and `lookup_error` records are still written to the dataset but do not count as `entity-checked`, a `verify_eu_vat` MCP call where no number got a VIES answer is not charged as `mcp-query`, and a screening where no sanctions list could be loaded is not charged (neither `sanctions-screen` nor `mcp-query`). A screening with some lists unavailable is charged and says which lists were not screened.

---

## VIES availability: why `valid` can be `null`

VIES often answers with a member-state error (`MS_MAX_CONCURRENT_REQ`, `MS_UNAVAILABLE`, `TIMEOUT`...) instead of a verdict. The Actor retries each number up to 3 times with backoff (1 s, 2 s, 4 s plus random jitter) within a 30-second budget per number. If VIES still does not answer, the record has `valid: null`, `viesStatus: "unavailable"` and `viesError` set.

**`valid: false` is returned only when VIES actually answered that the number is invalid** (`viesStatus: "ok"`). Treat `null` as "retry later", never as an invalid VAT number.

---

## Sanctions screening: sources, method and limits

**Sources and freshness.** The lists are downloaded from the official exports (OFAC `sanctionslistservice.ofac.treas.gov`, EU `webgate.ec.europa.eu/fsd/fsf`, UK `sanctionslist.fcdo.gov.uk`) and parsed as a stream, keeping only entities, vessels and aircraft (about 16,600 records and 48,000 names and aliases). OFAC publishes several times a week, the EU file is regenerated daily, the UK list changes with each designation. Each record carries the publication date stated by each list (`lastUpdated`) and when it was downloaded (`fetchedAt`).

**Cache.** The parsed lists are cached (gzipped, about 0.9 MB in total) in a named key-value store, `global-kyb-sanctions-cache`, in the account that runs the Actor. Each run checks the source with a HEAD request (`ETag` / `Last-Modified`) and downloads only the lists that changed. If a source is down, a cached copy up to 7 days old is used and marked `fromCache: true`; older copies are not used. In Standby the lists stay in memory and are rechecked every 6 hours. A cold load takes a few seconds from Apify (about 80 MB of downloads), a cached one well under a second.

**Matching method.**

- Names are normalised: case, accents and punctuation folded, `&` read as `and`, and legal-form words removed at both ends (LTD, LLC, INC, CO, GMBH, AG, SA, SPA, SRL, BV, PLC, OOO, OAO, ZAO, AO, PAO, JSC, PJSC, "Joint Stock Company" and more). `PAO Sovcomflot` and `JOINT STOCK COMPANY SOVCOMFLOT` both become `sovcomflot`.
- Every name and alias on the list is compared: exact normalised name, then the same words in any order, then a conservative fuzzy score (edit distance on the sorted words, at most one word more or less, names of at least 4 characters, default threshold 0.85). Names shorter than 3 characters only match exactly.
- Identifiers are matched exactly after removing spaces and punctuation (`IMO 9562233` = `IMO9562233` = `9562233`); identifiers shorter than 5 characters are ignored. OFAC descriptive fields (gender, website, establishment date...) are not treated as identifiers.

**False negatives (a listed entity not found):** transliteration variants (Cyrillic, Arabic or Chinese names written differently), names with extra or missing words (`Sovcomflot (UK) Ltd` does not match `Sovcomflot`), trading names not on the list, subsidiaries and companies owned or controlled by a listed party (the OFAC 50% rule and its EU/UK equivalents are not applied), natural persons (not screened at all), lists not covered (UN, national lists, PEPs).

**False positives (a match that is not your counterparty):** common words and short names, unrelated companies with the same name in another country, and every fuzzy match. A match is a lead to review against the official entry (address, identifiers, programme), not a confirmed identity.

**Not legal advice.** This screening is an automated aid. It is not legal advice nor a complete compliance screening, it is not affiliated with OFAC, the European Commission or the FCDO, and it does not replace the official search tools or a licensed screening provider when you are a regulated entity.

## Limitations

- **Coverage:** VAT validation covers only the EU VAT numbers that VIES checks. The company registry part covers France only; for other countries you get GLEIF LEI data, which exists only for entities that registered an LEI.
- **One GLEIF query per run:** a lookup run processes either one `lei` or one `query`, plus any number of VAT numbers. To check many LEIs or names, start several runs, use the MCP tools, or use monitor mode, which takes a list of LEIs (`leis`).
- **Monitoring compares runs, it does not watch in real time:** a change is detected at the first scheduled run after it is published (VIES, GLEIF and the lists themselves have their own delays). Name and address changes on VIES are compared only when both runs got a disclosed value, so a member state that stops (or starts) disclosing does not raise an alert. If a run is aborted before it ends, its state is not saved and the next run reports the same changes again. Monitor mode watches exact entities (VAT numbers, LEIs, names), not name searches, and does not cover the French registry. The state lives in your account's `global-kyb-monitor-state` store: deleting it restarts every watchlist from a baseline.
- **Sequential VAT checks:** VIES limits concurrent requests, so numbers are checked one at a time. A number can take up to about 30 seconds when VIES is busy; very long lists may need a longer run timeout than the 300-second default.
- **Format check only before VIES:** a VAT number is rejected as `invalid_format` only when its shape is wrong (2 letters + 2-20 letters or digits). Country-specific rules (length, check digits) are left to VIES, which answers `valid: false`.
- **Data quality is the registry's:** VIES returns `name`/`address` only when the member state discloses them (Germany, for example, returns a valid result with no name or address). GLEIF and SIRENE data are returned as published.
- **Request timeouts:** every HTTP request has a 15-second timeout. GLEIF and SIRENE searches are retried up to 3 times on HTTP 429/5xx and network errors; a lookup of a non-existent LEI returns no record.

---

## FAQ

**Do I need an API key or a proxy?**
No. GLEIF, VIES and the French registry are public keyless APIs, and the Actor runs HTTP-only on 256 MB.

**Can I validate VAT numbers without running a company search?**
Yes. Set `query` to an empty string and leave `lei` empty, then list your numbers in `vatNumbers`.

**Why does `name` or `address` come back `null` on a valid VAT number?**
Some member states do not disclose trader details through VIES. The validity result is still reliable.

**Why do I not see parents on a name search?**
Parent resolution needs extra calls per entity, so it runs only on an exact `lei` lookup. Search by name first, then look up the LEI you need.

**Does "no match" mean the company is not sanctioned?**
No. It means that no name, alias or identifier matched in the lists screened, as published on the dates shown. See [false negatives](#sanctions-screening-sources-method-and-limits): ownership, individuals and other lists are not covered.

**How do I get alerted only when something changes?**
Create a Task with `mode: "monitor"`, schedule it, and add a webhook that reads the run's `SUMMARY` record and continues only when `changes > 0`. See [Monitoring](#4-monitor-a-watchlist-on-a-schedule-daily-or-weekly).

**Is the VIES result legal proof?**
It is the answer VIES gave at `requestDate`. Keep the record as evidence of the check; this Actor is not affiliated with the European Commission, GLEIF or INSEE.

---

## Quick REST API call

```bash
curl -X POST "https://api.apify.com/v2/acts/mr.wolf~global-kyb-entity-mcp-server/run-sync-get-dataset-items?token=YOUR_APIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query": "", "vatNumbers": ["IE6388047V"]}'
```

## Local development

```bash
npm run typecheck && npm run lint && npm test && npm run build
apify run --purge
```

## Related HTTP-Only MCP Actors by Mr. Wolf

All Actors run HTTP-only (< 512 MB RAM, zero headless browsers) with Pay-Per-Event pricing and Streamable HTTP Standby MCP endpoints:

| Actor                                       | Use Case                                                   | Apify Store                                                             | Source                                                                  |
| ------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **Shopify Store Intel, Apps & Catalog**     | Themes, 28+ apps & pixels, BNPL payments, /products.json   | [Apify Store](https://apify.com/mr.wolf/shopify-store-intel-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/shopify-store-intel-mcp-server) |
| **FDA Recalls, 510(k) & Clinical Trials**   | openFDA recalls, 510(k) clearances, ClinicalTrials.gov v2  | [Apify Store](https://apify.com/mr.wolf/pharma-regulatory-mcp-server)   | [GitHub](https://github.com/Mr-Wolf-Dev/pharma-regulatory-mcp-server)   |
| **SEC EDGAR Filings & XBRL Financials**     | 10-K, 10-Q, 8-K, Form 4 & US-GAAP XBRL metrics             | [Apify Store](https://apify.com/mr.wolf/sec-edgar-mcp-server)           | [GitHub](https://github.com/Mr-Wolf-Dev/sec-edgar-mcp-server)           |
| **Tech & Startup Jobs (4 ATS APIs)**        | Greenhouse, Lever, Ashby, SmartRecruiters + hiring signals | [Apify Store](https://apify.com/mr.wolf/ats-jobs-mcp-server)            | [GitHub](https://github.com/Mr-Wolf-Dev/ats-jobs-mcp-server)            |
| **B2B Domain Intel & Email Verifier**       | DNS/MX/SPF/DMARC deliverability, tech stack & contacts     | [Apify Store](https://apify.com/mr.wolf/domain-intel-mcp-server)        | [GitHub](https://github.com/Mr-Wolf-Dev/domain-intel-mcp-server)        |
| **EU Public Tenders & Grants (TED Europa)** | European procurement notices by CPV, country & budget      | [Apify Store](https://apify.com/mr.wolf/eu-tenders-mcp-server)          | [GitHub](https://github.com/Mr-Wolf-Dev/eu-tenders-mcp-server)          |
| **SAM.gov US Federal Contracts**            | Keyless US federal RFPs, NAICS & contracting officers      | [Apify Store](https://apify.com/mr.wolf/us-sam-tenders-mcp-server)      | [GitHub](https://github.com/Mr-Wolf-Dev/us-sam-tenders-mcp-server)      |
