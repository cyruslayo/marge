/**
 * Text cleanup and stable fingerprinting for imported highlights.
 *
 * `cleanImportedText` is a display-safe cleanup: it preserves paragraph
 * breaks, removes zero-width space / BOM characters, and collapses
 * runs of horizontal whitespace. It deliberately keeps ZWJ/ZWNJ (they
 * are meaningful in emoji sequences and in Persian/Arabic text).
 *
 * Fingerprints are synchronous (no WebCrypto) so they behave identically
 * in browser workers and Node: a 64-bit FNV-1a over the normalized text.
 * Two texts that differ only in case, curly-vs-straight quotes, or
 * whitespace therefore share a fingerprint, because fingerprint input
 * goes through the shared `normalizeText`.
 */

import { normalizeText } from '../textNormalize';
import type { ParsedHighlight, ParsedHighlightKind, SourceKind } from './types';

/** Display-safe cleanup of imported text (quote or note). */
export function cleanImportedText(input: string): string {
  if (!input) return '';
  return input
    .normalize('NFC')
    .replace(/[﻿​]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The normalized form used for all fingerprint / comparison work. */
export function normalizedFingerprintText(input: string): string {
  return normalizeText(cleanImportedText(input));
}

function fnv1a64(str: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < str.length; i++) {
    hash ^= BigInt(str.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Stable fingerprint of a piece of text under normalization:
 * case, quote style, and whitespace differences do not change it.
 */
export function textFingerprint(input: string): string {
  return fnv1a64(normalizedFingerprintText(input));
}

/** Alias for cleanImportedText, named for the quote-cleaning use case. */
export const normalizeQuoteText = cleanImportedText;

/** Fingerprint of a quote alone (kind/location independent). */
export function quoteFingerprint(quote: string | undefined | null): string {
  return textFingerprint(quote ?? '');
}

function locationKeyOf(h: {
  location?: string;
  locationStart?: number;
  locationEnd?: number;
}): string {
  if (typeof h.locationStart === 'number') {
    return typeof h.locationEnd === 'number' ? `${h.locationStart}-${h.locationEnd}` : `${h.locationStart}`;
  }
  return normalizeText(h.location ?? '');
}

/**
 * Fingerprint identifying one highlight *within* a source: kind, the
 * normalized quote and note, and the location. Including location keeps
 * a reader's deliberate repeat-highlight of the same passage at two
 * positions distinct, while normalization-equivalent rewrites collide.
 */
export function highlightFingerprint(h: {
  kind?: ParsedHighlightKind;
  quote?: string;
  note?: string;
  location?: string;
  locationStart?: number;
  locationEnd?: number;
}): string {
  const parts = [
    h.kind ?? 'highlight',
    normalizedFingerprintText(h.quote ?? ''),
    normalizedFingerprintText(h.note ?? ''),
    locationKeyOf(h),
  ];
  return fnv1a64(parts.join('\u0000'));
}

/**
 * The key used to collapse duplicates *within one source* (and to match
 * against same-source local records): the source-scoped external id when
 * present, otherwise the highlight fingerprint.
 */
export function dedupeKey(sourceKind: SourceKind, h: ParsedHighlight): string {
  if (h.externalKey && h.externalKey.trim()) {
    return `${sourceKind}:${h.externalKey.trim()}`;
  }
  return `${sourceKind}:fp:${highlightFingerprint(h)}`;
}

/**
 * Deterministic id for one imported highlight, namespaced by its reading
 * record so identical passages (same quote, note and location) highlighted
 * in two different books never share an id. The dedupe key remains scoped
 * to the record by storage's (record_id, dedupe_key) uniqueness, so
 * re-imports within one book still match while two books can both store
 * the same passage.
 */
export function importedHighlightId(
  recordId: string,
  sourceKind: SourceKind,
  h: ParsedHighlight
): string {
  return `imported:${recordId}:${sourceKind}:${dedupeKey(sourceKind, h)}`;
}

const KNOWN_COLORS = new Set([
  'yellow',
  'blue',
  'pink',
  'orange',
  'green',
  'purple',
  'amber',
  'sage',
  'sky',
  'rose',
  'lavender',
  'red',
  'gray',
  'grey',
  'white',
  'black',
]);

/**
 * Normalize a source colour value: lower-case and trim. Recognizable
 * colour names are kept as-is; anything else is preserved verbatim
 * (trimmed) so no information is lost, unless it is empty.
 */
export function normalizeColor(raw: string | undefined | null): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (KNOWN_COLORS.has(lower)) return lower;
  // Kindle sometimes encodes colour as e.g. "Highlight (Yellow)".
  const parenthesized = /\(([a-z]+)\)/i.exec(trimmed);
  if (parenthesized && KNOWN_COLORS.has(parenthesized[1].toLowerCase())) {
    return parenthesized[1].toLowerCase();
  }
  return trimmed;
}

const WEEKDAYS = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+/i;

/**
 * Parse a source timestamp tolerantly.
 *
 * Returns an ISO-8601 string when the value parses as a date (weekday
 * prefixes such as "Tuesday, " are stripped first; this covers the
 * Kindle "Added on Tuesday, January 2, 2024 10:11:12 AM" shape).
 * Otherwise returns the trimmed raw string, or undefined for empty input.
 * Never throws.
 */
export function parseImportedDate(raw: string | undefined | null): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim().replace(WEEKDAYS, '').trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) {
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return trimmed;
}

export interface ParsedLocation {
  location?: string;
  locationStart?: number;
  locationEnd?: number;
}

/**
 * Parse "Location 100-102", "100-102", "Location 354", "123" style
 * values. The raw phrase (when a "Location ..." form was given) is
 * preserved in `location`; a bare range keeps the range text.
 */
export function parseLocation(raw: string | undefined | null): ParsedLocation {
  if (raw == null) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const m = /(\d[\d,]*)(?:\s*[-–—]\s*(\d[\d,]*))?/.exec(trimmed);
  if (!m) return { location: trimmed };
  const start = Number.parseInt(m[1].replace(/,/g, ''), 10);
  const end = m[2] ? Number.parseInt(m[2].replace(/,/g, ''), 10) : undefined;
  const out: ParsedLocation = { location: trimmed };
  if (Number.isFinite(start)) out.locationStart = start;
  if (end !== undefined && Number.isFinite(end)) out.locationEnd = end;
  return out;
}