/**
 * Identifier normalization and comparison keys for edition candidates.
 *
 * Normalization is deliberately boring and deterministic:
 * - kind: trimmed, lower-cased, punctuation removed (`ISBN-13` -> `isbn13`);
 * - value: upper-cased; for ISBN/ASIN/OCLC-like kinds hyphens and spaces are
 *   removed (they are presentation only), other kinds keep their characters
 *   except whitespace/control characters, which are dropped;
 * - empties are dropped, duplicates removed, output sorted by (kind, value)
 *   in code-point order.
 *
 * Comparison keys additionally cross-link ISBN-10 / ISBN-13 / book ASIN
 * forms of the same number, so a record carrying an ISBN-13 matches a
 * candidate carrying the equivalent ISBN-10 (or vice versa).
 */
import {
  MAX_CATALOG_QUERY_IDENTIFIERS,
  MAX_IDENTIFIER_KIND_LENGTH,
  MAX_IDENTIFIER_VALUE_LENGTH,
} from './types';
import type { EditionIdentifier } from './types';

/** Locale-independent code-point comparison (never `localeCompare`). */
export function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function cleanIdentifierKind(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, MAX_IDENTIFIER_KIND_LENGTH);
}

export function cleanIdentifierValue(kind: string, raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const text = String(raw).trim().toUpperCase();
  const isbnLike =
    kind === 'isbn' ||
    kind === 'isbn10' ||
    kind === 'isbn13' ||
    kind === 'asin' ||
    kind === 'oclc';
  const cleaned = isbnLike
    ? text.replace(/[^A-Z0-9]/g, '')
    : text.replace(/[\s\u0000-\u001f\u007f]+/g, '');
  return cleaned.slice(0, MAX_IDENTIFIER_VALUE_LENGTH);
}

function identifierFromEntry(
  kindRaw: unknown,
  valueRaw: unknown
): EditionIdentifier | null {
  const kind = cleanIdentifierKind(kindRaw);
  const value = cleanIdentifierValue(kind, valueRaw);
  if (!kind || !value) return null;
  return { kind, value };
}

/**
 * Normalize any reasonable identifier collection into a sorted, deduped
 * `EditionIdentifier[]`. Accepts an array of `{kind|type|scheme, value|id|
 * identifier}` objects, or a plain `Record<string, string>` keyed by kind.
 * Anything else yields `[]`.
 */
export function normalizeEditionIdentifiers(
  input: unknown,
  maxCount: number = MAX_CATALOG_QUERY_IDENTIFIERS
): EditionIdentifier[] {
  const found = new Map<string, EditionIdentifier>();
  const add = (kindRaw: unknown, valueRaw: unknown): void => {
    const id = identifierFromEntry(kindRaw, valueRaw);
    if (!id) return;
    found.set(id.kind + ':' + id.value, id);
  };

  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      add(
        rec.kind ?? rec.type ?? rec.scheme,
        rec.value ?? rec.id ?? rec.identifier
      );
    }
  } else if (input && typeof input === 'object') {
    for (const [kind, value] of Object.entries(
      input as Record<string, unknown>
    )) {
      add(kind, value);
    }
  }

  return [...found.values()]
    .sort(
      (a, b) =>
        compareCodePoints(a.kind, b.kind) ||
        compareCodePoints(a.value, b.value)
    )
    .slice(0, Math.max(0, maxCount));
}

function isbn13CheckDigit(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const d = first12.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? d : d * 3;
  }
  return String((10 - (sum % 10)) % 10);
}

function isbn10CheckDigit(first9: string): string {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += (10 - i) * (first9.charCodeAt(i) - 48);
  }
  const check = (11 - (sum % 11)) % 11;
  return check === 10 ? 'X' : String(check);
}

/**
 * Canonical comparison keys for a set of identifiers. Two identifiers that
 * denote the same book number in different presentations share a key.
 */
export function identifierComparableKeys(input: unknown): string[] {
  const keys = new Set<string>();
  for (const id of normalizeEditionIdentifiers(input, 1000)) {
    keys.add(id.kind + ':' + id.value);
    const v = id.value;
    const isIsbnLike =
      id.kind === 'isbn' ||
      id.kind === 'isbn10' ||
      id.kind === 'isbn13' ||
      id.kind === 'asin';
    if (isIsbnLike && /^[0-9]{9}[0-9X]$/.test(v)) {
      const core = v.slice(0, 9);
      keys.add('isbn10:' + v);
      keys.add('isbncore:' + core);
      keys.add('isbn13:978' + core + isbn13CheckDigit('978' + core));
    } else if (isIsbnLike && /^[0-9]{13}$/.test(v)) {
      keys.add('isbn13:' + v);
      if (v.startsWith('978')) {
        const core = v.slice(3, 12);
        keys.add('isbncore:' + core);
        keys.add('isbn10:' + core + isbn10CheckDigit(core));
      }
    }
    if (id.kind === 'oclc') {
      keys.add('oclc:' + v.replace(/^0+(?=\d)/, ''));
    }
  }
  return [...keys].sort(compareCodePoints);
}

/** True iff the two identifier collections share any comparison key. */
export function identifiersOverlap(a: unknown, b: unknown): boolean {
  const bKeys = new Set(identifierComparableKeys(b));
  return identifierComparableKeys(a).some((k) => bKeys.has(k));
}

/**
 * Deterministic JSON serialization with recursively sorted object keys.
 * Used only as an order-independent tie-break / canonical ordering key.
 */
export function stableStringifyEditionValue(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringifyEditionValue).join(',') + ']';
  }
  const rec = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(rec).sort(compareCodePoints)) {
    const v = rec[key];
    if (v === undefined) continue;
    parts.push(JSON.stringify(key) + ':' + stableStringifyEditionValue(v));
  }
  return '{' + parts.join(',') + '}';
}