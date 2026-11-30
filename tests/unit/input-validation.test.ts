import { describe, expect, it } from 'vitest';
import { invalidVatFormatRecord } from '../../src/domain/kyb-parsers.js';
import {
  isBillableRecord,
  isValidLeiFormat,
  parseActorInput,
  tryNormalizeVatNumber,
} from '../../src/domain/kyb-schema.js';

describe('tryNormalizeVatNumber', () => {
  it('returns the split number for a well-formed VAT', () => {
    expect(tryNormalizeVatNumber('ie 6388047v')).toEqual({
      ok: true,
      countryCode: 'IE',
      vatNumber: '6388047V',
    });
  });

  it('returns ok:false instead of throwing on a malformed VAT', () => {
    expect(tryNormalizeVatNumber('12345')).toEqual({ ok: false });
    expect(tryNormalizeVatNumber('X')).toEqual({ ok: false });
    expect(tryNormalizeVatNumber('IE1')).toEqual({ ok: false });
  });
});

describe('invalidVatFormatRecord', () => {
  it('builds an unbilled eu_vat record with viesStatus invalid_format', () => {
    const record = invalidVatFormatRecord(' 12345 ');
    expect(record).toEqual({
      recordType: 'eu_vat',
      recordId: 'vat:12345',
      countryCode: null,
      vatNumber: '12345',
      valid: null,
      viesStatus: 'invalid_format',
      viesError: 'INVALID_FORMAT',
      name: null,
      address: null,
      requestDate: null,
    });
    expect(isBillableRecord(record)).toBe(false);
  });
});

describe('parseActorInput vatNumbers', () => {
  it('does not reject the whole input for blank or non-string entries', () => {
    const parsed = parseActorInput({ vatNumbers: ['IE6388047V', '', '   ', 12345, null] });
    expect(parsed.vatNumbers).toEqual(['IE6388047V', '12345']);
  });
});

describe('isValidLeiFormat', () => {
  it('accepts 20 alphanumeric chars (case-insensitive) and rejects anything else', () => {
    expect(isValidLeiFormat('529900B5TLUJ4PQDRN63')).toBe(true);
    expect(isValidLeiFormat(' 529900b5tluj4pqdrn63 ')).toBe(true);
    expect(isValidLeiFormat('abc')).toBe(false);
    expect(isValidLeiFormat('529900B5TLUJ4PQDRN6!')).toBe(false);
    expect(isValidLeiFormat('529900B5TLUJ4PQDRN631')).toBe(false);
  });
});
