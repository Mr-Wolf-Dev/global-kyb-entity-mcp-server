import { Parser } from 'htmlparser2';
import type {
  ParsedSanctionsList,
  SanctionsEntry,
  SanctionsIdentifier,
  SanctionsListId,
} from './sanctions-schema.js';

/** A light XML element kept only for the record being parsed (dropped once it is converted). */
interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/**
 * Copies a string so it no longer points into the (large) chunk it was sliced from. Without
 * this, every name kept in the index pins its 64 KB source chunk and memory doubles.
 */
function own(value: string): string {
  return value.length === 0 ? '' : (JSON.parse(JSON.stringify(value)) as string);
}

const children = (node: XmlNode, name: string) => node.children.filter((c) => c.name === name);
const child = (node: XmlNode, name: string) => node.children.find((c) => c.name === name);
const textOf = (node: XmlNode | undefined) => node?.text.replace(/\s+/g, ' ').trim() ?? '';
const childText = (node: XmlNode, name: string) => textOf(child(node, name));

function descendants(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))];
}

/** "11/23/2026" (US) -> "2026-11-23". */
function usDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1]?.padStart(2, '0')}-${m[2]?.padStart(2, '0')}` : null;
}

/** "26/11/2026" (UK) -> "2026-11-26". */
function ukDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]?.padStart(2, '0')}-${m[1]?.padStart(2, '0')}` : null;
}

function makeEntry(
  list: SanctionsListId,
  entry: Omit<SanctionsEntry, 'list' | 'aliases'> & { aliases: string[] },
): SanctionsEntry {
  const primaryName = own(entry.primaryName);
  return {
    list,
    entryId: own(entry.entryId),
    entityType: entry.entityType,
    primaryName,
    aliases: unique(entry.aliases.map(own)).filter((a) => a !== primaryName),
    identifiers: entry.identifiers
      .filter((i) => i.value.length > 0)
      .map((i) => ({ type: own(i.type), value: own(i.value) })),
    programmes: unique(entry.programmes.map(own)),
    listedOn: entry.listedOn ? own(entry.listedOn) : null,
  };
}

/** OFAC idList types that describe the entity rather than identify it. */
const OFAC_NON_IDENTIFIER_TYPES =
  /gender|secondary sanctions|additional sanctions|organization (established|type)|target type|website|email|transactions prohibited|executive order|year of build|aircraft (model|manufacture date|operator)|phone|vessel (type|flag|tonnage|owner)|date|caatsa|nationality|citizen|place of/i;

interface ListFormat {
  root: string;
  record: string;
  /** Reads list-level metadata from a non-record element (root attributes or header text). */
  onMeta(node: XmlNode, meta: { lastUpdated: string | null }): void;
  metaTags: string[];
  toEntry(list: SanctionsListId, node: XmlNode): SanctionsEntry | null;
}

const OFAC: ListFormat = {
  root: 'sdnList',
  record: 'sdnEntry',
  metaTags: ['Publish_Date'],
  onMeta(node, meta) {
    meta.lastUpdated = usDate(textOf(node)) ?? meta.lastUpdated;
  },
  toEntry(list, node) {
    const type = childText(node, 'sdnType');
    const entityType =
      type === 'Entity'
        ? 'entity'
        : type === 'Vessel'
          ? 'vessel'
          : type === 'Aircraft'
            ? 'aircraft'
            : null;
    if (!entityType) return null;
    const fullName = (n: XmlNode) =>
      [childText(n, 'firstName'), childText(n, 'lastName')].filter(Boolean).join(' ');
    return makeEntry(list, {
      entryId: childText(node, 'uid'),
      entityType,
      primaryName: fullName(node),
      aliases: descendants(node, 'aka').map(fullName),
      identifiers: descendants(node, 'id')
        .map((id) => ({ type: childText(id, 'idType'), value: childText(id, 'idNumber') }))
        .filter((id) => id.type && !OFAC_NON_IDENTIFIER_TYPES.test(id.type)),
      programmes: descendants(node, 'program').map(textOf),
      listedOn: null,
    });
  },
};

const EU: ListFormat = {
  root: 'export',
  record: 'sanctionEntity',
  metaTags: ['export'],
  onMeta(node, meta) {
    meta.lastUpdated = node.attrs.generationDate ?? meta.lastUpdated;
  },
  toEntry(list, node) {
    if (child(node, 'subjectType')?.attrs.code !== 'enterprise') return null;
    const names = unique(children(node, 'nameAlias').map((n) => (n.attrs.wholeName ?? '').trim()));
    const [primaryName, ...aliases] = names;
    if (!primaryName) return null;
    const regulationDates = children(node, 'regulation')
      .map((r) => r.attrs.publicationDate ?? '')
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    const reference = node.attrs.euReferenceNumber?.trim();
    return makeEntry(list, {
      entryId: reference ? reference : `logicalId:${node.attrs.logicalId ?? ''}`,
      entityType: 'entity',
      primaryName,
      aliases,
      identifiers: children(node, 'identification').map((i): SanctionsIdentifier => ({
        type: i.attrs.identificationTypeCode ?? 'other',
        value: (i.attrs.number ?? '').trim(),
      })),
      programmes: children(node, 'regulation').map((r) => r.attrs.programme ?? ''),
      listedOn: node.attrs.designationDate?.trim() || regulationDates[0] || null,
    });
  },
};

const UK: ListFormat = {
  root: 'Designations',
  record: 'Designation',
  metaTags: ['DateGenerated'],
  onMeta(node, meta) {
    meta.lastUpdated = ukDate(textOf(node)) ?? meta.lastUpdated;
  },
  toEntry(list, node) {
    const type = childText(node, 'IndividualEntityShip');
    const entityType = type === 'Entity' ? 'entity' : type === 'Ship' ? 'vessel' : null;
    if (!entityType) return null;
    const names = descendants(node, 'Name').map((n) => ({
      name: ['Name1', 'Name2', 'Name3', 'Name4', 'Name5', 'Name6']
        .map((tag) => childText(n, tag))
        .filter(Boolean)
        .join(' '),
      primary: /primary/i.test(childText(n, 'NameType')),
    }));
    const primary = names.find((n) => n.primary) ?? names[0];
    if (!primary?.name) return null;
    return makeEntry(list, {
      entryId: childText(node, 'UniqueID'),
      entityType,
      primaryName: primary.name,
      aliases: names.map((n) => n.name),
      identifiers: [
        ...descendants(node, 'IMONumber'),
        ...descendants(node, 'BusinessRegistrationNumber'),
      ].map((n) => ({ type: n.name, value: textOf(n) })),
      programmes: [childText(node, 'RegimeName')],
      listedOn: ukDate(childText(node, 'DateDesignated')),
    });
  },
};

const FORMATS: Record<SanctionsListId, ListFormat> = {
  ofac_sdn: OFAC,
  ofac_consolidated: OFAC,
  eu_fsf: EU,
  uk_fcdo: UK,
};

export interface SanctionsListParser {
  write(chunk: string): void;
  /** Finishes parsing. Throws when the document is not the expected list format. */
  end(): ParsedSanctionsList;
}

/**
 * Streaming parser for one sanctions list: feed text chunks as they arrive, only the record
 * being read is kept as a tree, so memory stays proportional to the index, not to the file.
 */
export function createSanctionsListParser(list: SanctionsListId): SanctionsListParser {
  const format = FORMATS[list];
  const meta: { lastUpdated: string | null } = { lastUpdated: null };
  const entries: SanctionsEntry[] = [];
  let sawRoot = false;
  let stack: XmlNode[] | null = null;

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name === format.root) {
          sawRoot = true;
          if (format.metaTags.includes(name)) {
            format.onMeta({ name, attrs, children: [], text: '' }, meta);
          }
        }
        if (!stack && (name === format.record || format.metaTags.includes(name))) {
          if (name === format.root) return;
          stack = [];
        }
        if (!stack) return;
        const node: XmlNode = { name, attrs, children: [], text: '' };
        stack[stack.length - 1]?.children.push(node);
        stack.push(node);
      },
      ontext(text) {
        const top = stack?.[stack.length - 1];
        if (top) top.text += text;
      },
      onclosetag() {
        if (!stack) return;
        const node = stack.pop();
        if (stack.length > 0 || !node) return;
        stack = null;
        if (node.name === format.record) {
          const entry = format.toEntry(list, node);
          if (entry) entries.push(entry);
        } else {
          format.onMeta(node, meta);
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );

  return {
    write(chunk) {
      parser.write(chunk);
    },
    end() {
      parser.end();
      if (!sawRoot) {
        throw new Error(`${list}: unrecognised file (no <${format.root}> root element)`);
      }
      return { list, lastUpdated: meta.lastUpdated, entries };
    },
  };
}

export function parseSanctionsXml(list: SanctionsListId, xml: string): ParsedSanctionsList {
  const parser = createSanctionsListParser(list);
  parser.write(xml);
  return parser.end();
}
