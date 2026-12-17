/**
 * Canonical types for the "Bring Your Reading" companion-import feature.
 *
 * This module is the pure domain layer: it knows how to read Kindle /
 * Readwise exports, normalize them, match them against a local
 * CanonicalDocument, and merge them with locally-owned records.
 * It performs no I/O, uses no DOM APIs, and is safe to run in browser
 * workers and in Node/Vitest.
 *
 * Format assumptions (real exports are not in this repo; parsers are
 * deliberately tolerant and are exercised against synthetic fixtures):
 *
 * - Kindle Notebook HTML export: one HTML file per book. Tolerates
 *   varying nesting by recognizing (in order) note containers, heading
 *   anchors ("Your Highlight on ..."), and finally bare block text.
 *   Script/style content is never emitted as text.
 * - Kindle My Clippings.txt: entries are a title line, a metadata line
 *   ("- Your Highlight on page 12 | Location 100-102 | Added on ..."),
 *   a blank line, the content, and a "==========" delimiter line.
 *   The delimiter line is only honoured when what follows looks like a
 *   new entry (or EOF), so a delimiter-like line inside a note does not
 *   corrupt parsing when that is avoidable. A content line that is
 *   exactly ten '=' followed by a plausible fake header remains
 *   inherently ambiguous and is treated as an entry boundary.
 * - Readwise CSV export: RFC-4180 quoted fields (embedded commas,
 *   newlines and doubled quotes), an optional UTF-8 BOM, and flexible
 *   header names mapped through a small alias table.
 */

import type { HighlightColor } from '../types';

/** Which upstream export produced a ParsedImport. */
export type SourceKind =
  | 'kindle-notebook-html'
  | 'kindle-clippings'
  | 'readwise-csv'
  | 'unknown';

/** What sort of reading artifact a source row/entry describes. */
export type ParsedHighlightKind = 'highlight' | 'note' | 'bookmark';

/** Capability flags describing what a given adapter can reliably supply. */
export interface AdapterCapabilities {
  sourceKind: SourceKind;
  /** Per-highlight stable ids supplied by the source. */
  hasExternalIds: boolean;
  hasLocation: boolean;
  hasChapter: boolean;
  hasColor: boolean;
  hasTimestamps: boolean;
  hasNotes: boolean;
  /** Book title/author are present in the export itself. */
  hasBookMetadata: boolean;
  hasIdentifiers: boolean;
}

export const ADAPTER_CAPABILITIES: Record<SourceKind, AdapterCapabilities> = {
  'kindle-notebook-html': {
    sourceKind: 'kindle-notebook-html',
    hasExternalIds: false,
    hasLocation: true,
    hasChapter: true,
    hasColor: true,
    hasTimestamps: true,
    hasNotes: true,
    hasBookMetadata: true,
    hasIdentifiers: true,
  },
  'kindle-clippings': {
    sourceKind: 'kindle-clippings',
    hasExternalIds: false,
    hasLocation: true,
    hasChapter: false,
    hasColor: false,
    hasTimestamps: true,
    hasNotes: true,
    hasBookMetadata: true,
    hasIdentifiers: false,
  },
  'readwise-csv': {
    sourceKind: 'readwise-csv',
    hasExternalIds: true,
    hasLocation: true,
    hasChapter: true,
    hasColor: true,
    hasTimestamps: true,
    hasNotes: true,
    hasBookMetadata: true,
    hasIdentifiers: true,
  },
  unknown: {
    sourceKind: 'unknown',
    hasExternalIds: false,
    hasLocation: false,
    hasChapter: false,
    hasColor: false,
    hasTimestamps: false,
    hasNotes: false,
    hasBookMetadata: false,
    hasIdentifiers: false,
  },
};

/**
 * One imported highlight / note / bookmark, in source-neutral form.
 *
 * Timestamps are ISO-8601 strings when the source value could be parsed;
 * otherwise the trimmed raw source string is preserved so no information
 * is silently dropped. `color` is a lower-cased colour name when the
 * source supplied a recognizable one (e.g. "yellow"), otherwise the raw
 * trimmed value; Marge's own ink names (HighlightColor) are a subset of
 * possible values.
 */
export interface ParsedHighlight {
  /** Source-scoped stable id (e.g. Readwise Highlight ID), when supplied. */
  externalKey?: string;
  kind: ParsedHighlightKind;
  /** Highlighted passage. Absent for pure notes and bookmarks. */
  quote?: string;
  /** The reader's own margin note. */
  note?: string;
  /** Raw location text as exported, e.g. "Location 100-102" or "100-102". */
  location?: string;
  /** Numeric start of a location range, when parseable. */
  locationStart?: number;
  /** Numeric end of a location range, when a range was given. */
  locationEnd?: number;
  /** Page label as exported (kept as a string; books paginate differently). */
  page?: string;
  chapter?: string;
  color?: string;
  createdAt?: string;
  updatedAt?: string;
  /**
   * 1-based occurrence ordinal among highlights in the same book sharing
   * the same normalized quote, ranked by numeric `locationStart`.
   * Parsers assign this only when every occurrence of that quote has a
   * numeric locationStart and those starts are distinct; raw export
   * order alone is never used, because export order is not guaranteed
   * to be document order. Absent otherwise.
   */
  ordinal?: number;
}

/** One book grouping inside a ParsedImport. */
export interface ParsedBook {
  /** Source-scoped book key (e.g. Readwise Book ID / ASIN), when known. */
  sourceKey?: string;
  title: string;
  author?: string;
  /** Other identifiers keyed by scheme, e.g. { asin: "...", isbn: "..." }. */
  identifiers?: Record<string, string>;
  /** Reading progress in [0, 1], when the source supplied one. */
  progress?: number;
  highlights: ParsedHighlight[];
}

export interface ParsedImport {
  sourceKind: SourceKind;
  /** ISO timestamp of the export, when the file itself carried one. */
  exportedAt?: string;
  books: ParsedBook[];
  capabilities: AdapterCapabilities;
}

/** Fields of a highlight that a user may have edited locally. */
export type OverridableField =
  | 'quote'
  | 'note'
  | 'kind'
  | 'location'
  | 'chapter'
  | 'color'
  | 'createdAt'
  | 'updatedAt';

/**
 * A locally-owned highlight record, as the merge layer sees it.
 *
 * This is intentionally decoupled from storage/CRDT Annotation types:
 * the UI/storage layer maps records to/from its own schema. `fingerprint`
 * may be omitted, in which case it is recomputed from the text fields.
 * `overriddenFields` lists fields the user edited locally; imported
 * values never overwrite those fields.
 */
export interface LocalHighlightRecord {
  id: string;
  /** Originating import source, or 'local' for hand-created records. */
  sourceKind?: SourceKind | 'local';
  externalKey?: string;
  fingerprint?: string;
  quoteFingerprint?: string;
  kind?: ParsedHighlightKind;
  quote?: string;
  note?: string;
  location?: string;
  locationStart?: number;
  locationEnd?: number;
  chapter?: string;
  color?: string;
  createdAt?: string;
  updatedAt?: string;
  overriddenFields?: readonly string[];
  /** True when the record is no longer present in its source export. The record itself is always retained. */
  sourceRemoved?: boolean;
}

export type CrossSourceDuplicatePolicy = 'propose' | 'add';

export interface MergeOptions {
  /** Source the incoming highlights came from. Required for same-source matching. */
  sourceKind: SourceKind;
  /**
   * When true, `incoming` is the complete current contents of that source:
   * same-source local records absent from it are flagged `sourceRemoved`
   * (never deleted) and reported in `missingFromSource`.
   */
  completeSnapshot?: boolean;
  /**
   * 'propose' (default): an incoming item matching a different source's
   * record on quote text is withheld and reported as a proposal.
   * 'add': it is added as its own record (still never merged into the
   * other source's record).
   */
  onCrossSourceDuplicate?: CrossSourceDuplicatePolicy;
}

export interface CrossSourceDuplicateProposal {
  existingId: string;
  existingSourceKind?: string;
  /** Dedupe key of the withheld incoming item within its own source. */
  incomingKey: string;
  quoteFingerprint: string;
  incoming: ParsedHighlight;
  reason: 'same_quote' | 'same_note';
  confidence: number;
}

export interface MergeResult {
  /** Existing records (updated in place by copy) followed by added records sorted by id. */
  records: LocalHighlightRecord[];
  added: LocalHighlightRecord[];
  updated: LocalHighlightRecord[];
  /** Ids of records that matched an incoming item but needed no change. */
  unchangedIds: string[];
  /** Incoming items withheld as likely duplicates of another source's record. */
  proposedCrossSourceDuplicates: CrossSourceDuplicateProposal[];
  /** Same-source records absent from a complete snapshot; retained, flagged removed. */
  missingFromSource: LocalHighlightRecord[];
  /** Number of incoming items collapsed away as same-source duplicates. */
  duplicatesCollapsed: number;
}

// Re-exported for callers that map imported colours onto Marge inks.
export type { HighlightColor };