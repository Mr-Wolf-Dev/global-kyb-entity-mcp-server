import type {
  EuVatResult,
  FrenchCompanyRecord,
  GleifEntity,
  GleifParentRef,
} from './kyb-schema.js';

export interface RawGleifRecord {
  id: string;
  attributes?: {
    lei?: string;
    entity?: {
      legalName?: { name?: string };
      legalAddress?: {
        addressLines?: string[];
        city?: string;
        country?: string;
        postalCode?: string;
      };
      status?: string;
      legalForm?: { id?: string };
      category?: string;
    };
    registration?: {
      status?: string;
      nextRenewalDate?: string;
      lastUpdateDate?: string;
    };
  };
}

/**
 * Normalizes a single GLEIF JSON:API LEI record.
 */
export function parseGleifRecord(
  raw: RawGleifRecord,
  parents?: { directParent?: GleifParentRef | null; ultimateParent?: GleifParentRef | null },
): GleifEntity {
  const lei = raw.attributes?.lei ?? raw.id;
  const entity = raw.attributes?.entity;
  const addr = entity?.legalAddress;

  return {
    recordType: 'gleif_entity',
    recordId: `lei:${lei}`,
    lei,
    legalName: entity?.legalName?.name?.trim() || lei,
    country: addr?.country ?? null,
    city: addr?.city ?? null,
    addressLines: Array.isArray(addr?.addressLines) ? addr.addressLines : [],
    postalCode: addr?.postalCode ?? null,
    entityStatus: entity?.status ?? null,
    registrationStatus: raw.attributes?.registration?.status ?? null,
    nextRenewalDate: raw.attributes?.registration?.nextRenewalDate ?? null,
    lastUpdateDate: raw.attributes?.registration?.lastUpdateDate ?? null,
    legalFormId: entity?.legalForm?.id ?? null,
    category: entity?.category ?? null,
    ...(parents?.directParent !== undefined ? { directParent: parents.directParent } : {}),
    ...(parents?.ultimateParent !== undefined ? { ultimateParent: parents.ultimateParent } : {}),
    gleifUrl: `https://search.gleif.org/#/record/${lei}`,
  };
}

export function toGleifParentRef(raw: RawGleifRecord | null): GleifParentRef | null {
  if (!raw) return null;
  const lei = raw.attributes?.lei ?? raw.id;
  return {
    lei,
    legalName: raw.attributes?.entity?.legalName?.name?.trim() ?? null,
    country: raw.attributes?.entity?.legalAddress?.country ?? null,
  };
}

export interface RawEuVatResponse {
  countryCode?: string;
  vatNumber?: string;
  requestDate?: string;
  valid?: boolean;
  name?: string;
  address?: string;
  /** Present on VIES service-error payloads (HTTP 200, actionSucceed=false). */
  actionSucceed?: boolean;
  errorWrappers?: Array<{ error?: string; message?: string }>;
  /** Legacy/alternate error field, e.g. "MS_UNAVAILABLE". */
  userError?: string;
}

/**
 * Returns the VIES service error code when the response is NOT a validity answer
 * (member state busy/unavailable, timeout, malformed payload), otherwise null.
 * A genuine answer always carries a boolean `valid` and no error markers.
 */
export function getViesServiceError(raw: RawEuVatResponse): string | null {
  const wrapped = raw.errorWrappers?.find((w) => w?.error)?.error;
  if (wrapped) return wrapped;
  if (raw.actionSucceed === false) return 'UNKNOWN_ERROR';
  if (raw.userError && raw.userError !== 'VALID' && raw.userError !== 'INVALID') {
    return raw.userError;
  }
  if (typeof raw.valid !== 'boolean') return 'INVALID_RESPONSE';
  return null;
}

function cleanViesField(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '---') return null;
  return trimmed;
}

/**
 * Normalizes an EU Commission VIES REST VAT check response.
 */
export function parseEuVatResponse(
  raw: RawEuVatResponse,
  fallback: { countryCode: string; vatNumber: string },
): EuVatResult {
  const countryCode = raw.countryCode ?? fallback.countryCode;
  const vatNumber = raw.vatNumber ?? fallback.vatNumber;
  const viesError = getViesServiceError(raw);

  if (viesError) {
    // VIES did not answer: never report the number as invalid.
    return {
      recordType: 'eu_vat',
      recordId: `vat:${countryCode}${vatNumber}`,
      countryCode,
      vatNumber,
      valid: null,
      viesStatus: 'unavailable',
      viesError,
      name: null,
      address: null,
      requestDate: null,
    };
  }

  return {
    recordType: 'eu_vat',
    recordId: `vat:${countryCode}${vatNumber}`,
    countryCode,
    vatNumber,
    valid: raw.valid === true,
    viesStatus: 'ok',
    viesError: null,
    name: cleanViesField(raw.name),
    address: cleanViesField(raw.address),
    requestDate: raw.requestDate ?? null,
  };
}

/**
 * Record for a value that is not shaped like an EU VAT number: VIES is not called, the number is
 * neither valid nor invalid (valid null), and the record is not billed.
 */
export function invalidVatFormatRecord(raw: string): EuVatResult {
  const input = raw.trim();
  return {
    recordType: 'eu_vat',
    recordId: `vat:${input}`,
    countryCode: null,
    vatNumber: input,
    valid: null,
    viesStatus: 'invalid_format',
    viesError: 'INVALID_FORMAT',
    name: null,
    address: null,
    requestDate: null,
  };
}

export interface RawFrenchCompany {
  siren?: string;
  nom_complet?: string;
  nom_raison_sociale?: string;
  nature_juridique?: string;
  tranche_effectif_salarie?: string | null;
  etat_administratif?: string;
  date_creation?: string | null;
  siege?: {
    siret?: string;
    activite_principale?: string;
    adresse?: string;
    code_postal?: string;
    libelle_commune?: string;
  };
  dirigeants?: Array<{
    nom?: string;
    prenoms?: string;
    denomination?: string;
  }>;
}

/**
 * Normalizes a French SIRENE (recherche-entreprises.api.gouv.fr) company record.
 */
export function parseFrenchCompanyRecord(raw: RawFrenchCompany): FrenchCompanyRecord {
  const siren = raw.siren ?? '';
  const directors = (raw.dirigeants ?? [])
    .map((d) => {
      if (d.denomination) return d.denomination.trim();
      return [d.prenoms, d.nom].filter(Boolean).join(' ').trim();
    })
    .filter(Boolean);

  return {
    recordType: 'french_company',
    recordId: `fr:${siren}`,
    siren,
    siretSiege: raw.siege?.siret ?? null,
    legalName: raw.nom_complet?.trim() || raw.nom_raison_sociale?.trim() || siren,
    nafCode: raw.siege?.activite_principale ?? null,
    legalNatureCode: raw.nature_juridique ?? null,
    employeeRange: raw.tranche_effectif_salarie ?? null,
    address: raw.siege?.adresse ?? null,
    postalCode: raw.siege?.code_postal ?? null,
    city: raw.siege?.libelle_commune ?? null,
    active: raw.etat_administratif === 'A',
    creationDate: raw.date_creation ?? null,
    directors,
    annuaireUrl: `https://annuaire-entreprises.data.gouv.fr/entreprise/${siren}`,
  };
}
