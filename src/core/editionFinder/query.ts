/**
 * Privacy-preserving catalog query construction.
 *
 * `buildCatalogQuery` is an explicit allowlist projection: it reads ONLY
 * `title`, `author`, `identifiers`, and `language` from the input record
 * (see {@link CATALOG_QUERY_ALLOWED_FIELDS}) and returns a fresh object
 * containing nothing else. It never spreads the input, so arbitrary extra
 * runtime fields — notes, quotes, highlights, reading progress/history,
 * circle or member data, doc hashes — cannot leak into a catalog query.
 *
 * Values are trimmed, whitespace-collapsed, control-character-stripped and
 * length-capped; empty values are dropped; identifiers are normalized,
 * deduped and count-capped via `normalizeEditionIdentifiers`.
 *
 * Case is preserved for title/author (catalogs may be case-sensitive);
 * matching-folded forms are a ranking concern, not a query concern.
 */
import { normalizeEditionIdentifiers } from './identifiers';
import {
  MAX_CATALOG_QUERY_AUTHOR_LENGTH,
  MAX_CATALOG_QUERY_IDENTIFIERS,
  MAX_CATALOG_QUERY_LANGUAGE_LENGTH,
  MAX_CATALOG_QUERY_TITLE_LENGTH,
} from './types';
import type { CatalogQuery, ReadingRecordRef } from './types';

/** The complete allowlist of fields a catalog query may contain. */
export const CATALOG_QUERY_ALLOWED_FIELDS = [
  'title',
  'author',
  'identifiers',
  'language',
] as const;

export type CatalogQueryField =
  (typeof CATALOG_QUERY_ALLOWED_FIELDS)[number];

/** Alias kept for callers that prefer "field allowlist" wording. */
export const CATALOG_QUERY_FIELD_ALLOWLIST = CATALOG_QUERY_ALLOWED_FIELDS;

function cleanQueryText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function cleanAuthor(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    // A record's author is singular for query purposes: use the first.
    for (const entry of value) {
      const cleaned = cleanQueryText(entry, MAX_CATALOG_QUERY_AUTHOR_LENGTH);
      if (cleaned) return cleaned;
    }
    return undefined;
  }
  return cleanQueryText(value, MAX_CATALOG_QUERY_AUTHOR_LENGTH);
}

function cleanLanguage(value: unknown): string | undefined {
  const cleaned = cleanQueryText(value, MAX_CATALOG_QUERY_LANGUAGE_LENGTH);
  if (!cleaned) return undefined;
  const normalized = cleaned.replace(/_/g, '-').toLowerCase();
  // BCP-47-shaped tags only (`en`, `en-us`, `zh-hans-cn`, ...).
  if (!/^[a-z]{2,8}(-[a-z0-9]{1,8})*$/.test(normalized)) return undefined;
  return normalized;
}

/**
 * Project a reading record into a catalog query containing ONLY allowlisted
 * bibliographic metadata. Runtime-defensive: non-object input yields `{}`.
 */
export function buildCatalogQuery(recordRef: ReadingRecordRef): CatalogQuery {
  const source: Record<string, unknown> =
    recordRef && typeof recordRef === 'object' && !Array.isArray(recordRef)
      ? (recordRef as unknown as Record<string, unknown>)
      : {};

  const query: CatalogQuery = {};

  const title = cleanQueryText(
    source.title,
    MAX_CATALOG_QUERY_TITLE_LENGTH
  );
  if (title) query.title = title;

  const author = cleanAuthor(source.author);
  if (author) query.author = author;

  const identifiers = normalizeEditionIdentifiers(
    source.identifiers,
    MAX_CATALOG_QUERY_IDENTIFIERS
  );
  if (identifiers.length > 0) query.identifiers = identifiers;

  const language = cleanLanguage(source.language);
  if (language) query.language = language;

  return query;
}

/**
 * The runtime projection behind {@link buildCatalogQuery}, exposed under a
 * projection name for integrators that think in allowlist terms. Identical
 * behavior: only {@link CATALOG_QUERY_ALLOWED_FIELDS} survive.
 */
export function projectReadingRecordForCatalogQuery(
  recordRef: ReadingRecordRef
): CatalogQuery {
  return buildCatalogQuery(recordRef);
}