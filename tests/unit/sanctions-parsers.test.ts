import { describe, expect, it } from 'vitest';
import {
  createSanctionsListParser,
  parseSanctionsXml,
} from '../../src/domain/sanctions-parsers.js';
import { EU_XML, OFAC_XML, UK_XML } from '../fixtures/sanctions-xml.js';

describe('OFAC SDN / Consolidated XML', () => {
  it('keeps entities and vessels, drops individuals, reads names, aliases, ids and programmes', () => {
    const parsed = parseSanctionsXml('ofac_sdn', OFAC_XML);
    expect(parsed.lastUpdated).toBe('2026-11-23');
    expect(parsed.entries.map((e) => e.entryId)).toEqual(['36', '9002', '9003']);
    expect(parsed.entries[0]).toEqual({
      list: 'ofac_sdn',
      entryId: '36',
      entityType: 'entity',
      primaryName: 'AEROCARIBBEAN AIRLINES',
      aliases: ['AERO-CARIBBEAN'],
      identifiers: [{ type: 'Registration Number', value: '1027700043502' }],
      programmes: ['CUBA'],
      listedOn: null,
    });
    expect(parsed.entries[1]).toMatchObject({
      entityType: 'vessel',
      identifiers: [{ type: 'Vessel Registration Identification', value: 'IMO 9562233' }],
      programmes: ['DPRK3', 'DPRK4'],
    });
    expect(parsed.entries[2]).toMatchObject({ primaryName: 'BANK & TRUST', aliases: ['B TRUST'] });
  });

  it('gives the same result when the file arrives in tiny chunks', () => {
    const parser = createSanctionsListParser('ofac_consolidated');
    for (let i = 0; i < OFAC_XML.length; i += 7) parser.write(OFAC_XML.slice(i, i + 7));
    const parsed = parser.end();
    expect(parsed.list).toBe('ofac_consolidated');
    expect(parsed.entries.map((e) => e.entryId)).toEqual(['36', '9002', '9003']);
    expect(parsed.entries[0]?.list).toBe('ofac_consolidated');
  });
});

describe('EU FSF XML', () => {
  it('keeps enterprises only, with all name aliases, identifiers, programmes and designation date', () => {
    const parsed = parseSanctionsXml('eu_fsf', EU_XML);
    expect(parsed.lastUpdated).toBe('2026-11-27T12:03:46.168+01:00');
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toEqual({
      list: 'eu_fsf',
      entryId: 'EU.4198.83',
      entityType: 'entity',
      primaryName: 'Chongchongang Shipping Company',
      aliases: ['Chong Chon Gang Shipping Co. Ltd.'],
      identifiers: [{ type: 'imo', value: '5342883' }],
      programmes: ['PRK'],
      listedOn: '2016-03-02',
    });
  });

  it('falls back to logicalId and the earliest regulation date', () => {
    const parsed = parseSanctionsXml('eu_fsf', EU_XML);
    expect(parsed.entries[1]).toMatchObject({
      entryId: 'logicalId:555',
      listedOn: '2014-03-17',
      programmes: ['RUS', 'UKR'],
      primaryName: "Société Générale d'Exemple",
    });
  });
});

describe('UK Sanctions List XML', () => {
  it('keeps entities and ships, converts dd/mm/yyyy dates, reads IMO and registration numbers', () => {
    const parsed = parseSanctionsXml('uk_fcdo', UK_XML);
    expect(parsed.lastUpdated).toBe('2026-11-26');
    expect(parsed.entries.map((e) => e.entryId)).toEqual(['AFG0001', 'DPR0075']);
    expect(parsed.entries[0]).toEqual({
      list: 'uk_fcdo',
      entryId: 'AFG0001',
      entityType: 'entity',
      primaryName: 'HAJI KHAIRULLAH HAJI SATTAR MONEY EXCHANGE',
      aliases: ['Haji Alim Hawala'],
      identifiers: [{ type: 'BusinessRegistrationNumber', value: 'OGRN 1234567890' }],
      programmes: ['The Afghanistan (Sanctions) (EU Exit) Regulations 2020'],
      listedOn: '2012-06-29',
    });
    expect(parsed.entries[1]).toMatchObject({
      entityType: 'vessel',
      identifiers: [{ type: 'IMONumber', value: 'IMO9562233' }],
      listedOn: '2017-10-03',
    });
  });
});

describe('malformed input', () => {
  it('throws when the file is not the expected list (no records, no publication date)', () => {
    expect(() => parseSanctionsXml('uk_fcdo', '<html><body>Maintenance</body></html>')).toThrow(
      /uk_fcdo/,
    );
  });
});
