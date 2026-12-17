/**
 * Pure domain types and policy constants for Marge's "Find a Readable Edition"
 * feature. This module performs no I/O and holds no user data beyond the
 * bibliographic metadata the caller explicitly supplies.
 *
 * License policy (the one-click download allowlist)
 * ---------------------------------------------------
 * A candidate may be offered for one-click download ONLY when its license
 * kind, after trimming and lower-casing, is one of
 * {@link DOWNLOADABLE_LICENSE_KINDS}:
 *
 * - `public-domain` — copyright has expired or was never held in the
 *   relevant jurisdiction. The caller/provider is responsible for that
 *   determination; this module only records the claim.
 * - `cc0` — the rights holder dedicated the work to the public domain.
 * - `cc-by` — Creative Commons Attribution. Download is permitted by the
 *   license; the integrating UI should surface attribution when the
 *   provider supplies it.
 * - `cc-by-sa` — Creative Commons Attribution-ShareAlike. Same as above.
 * - `author-direct` — the rights holder/author has explicitly granted
 *   permission for this download. Unlike the kinds above, an
 *   `author-direct` license additionally REQUIRES a valid https
 *   `evidenceUrl` pointing at that grant, because there is no public
 *   license text to rely on.
 *
 * Every other kind — including `copyrighted`, `all-rights-reserved`,
 * `proprietary`, `unknown`, `other`, an empty string, or a missing license
 * object — is NEVER downloadable through this feature. Such candidates are
 * external-link-only at best. An unknown license can never be upgraded by
 * ranking, dedupe, or any other merge in this module.
 */

export type ConfidenceTier = 'strong' | 'possible' | 'manual';

export interface EditionIdentifier {
  kind: string;
  value: string;
}

/**
 * The minimal bibliographic reference used to query a catalog.
 *
 * Privacy contract: `buildCatalogQuery` projects ONLY the fields declared
 * here (title, author, identifiers, language). Any additional properties a
 * caller happens to attach at runtime (notes, quotes, progress, history,
 * circle/member data, ...) are ignored by construction.
 */
export interface ReadingRecordRef {
  title: string;
  author?: string | readonly string[];
  identifiers?: readonly EditionIdentifier[];
  language?: string;
}

export interface CatalogQuery {
  title?: string;
  author?: string;
  identifiers?: EditionIdentifier[];
  language?: string;
}

export type DownloadableLicenseKind =
  | 'public-domain'
  | 'cc0'
  | 'cc-by'
  | 'cc-by-sa'
  | 'author-direct';

/** The explicit allowlist of license kinds eligible for one-click download. */
export const DOWNLOADABLE_LICENSE_KINDS: readonly DownloadableLicenseKind[] = [
  'public-domain',
  'cc0',
  'cc-by',
  'cc-by-sa',
  'author-direct',
] as const;

const DOWNLOADABLE_LICENSE_KIND_SET: ReadonlySet<string> = new Set(
  DOWNLOADABLE_LICENSE_KINDS
);

/** True iff `value` (trimmed, lower-cased) is in the downloadable allowlist. */
export function isDownloadableLicenseKind(
  value: unknown
): value is DownloadableLicenseKind {
  return (
    typeof value === 'string' &&
    DOWNLOADABLE_LICENSE_KIND_SET.has(value.trim().toLowerCase())
  );
}

export interface EditionLicense {
  /** Free-form provider claim; only allowlisted kinds can ever download. */
  kind: string;
  /** Required (valid https) for `author-direct`; checked when present. */
  evidenceUrl?: string;
  /** Provider must affirmatively allow this download. Defaults to no. */
  downloadAllowed: boolean;
}

export type EditionFileFormat = 'epub' | 'pdf' | 'txt' | 'html';

export interface EditionCandidate {
  id: string;
  title: string;
  /** Singular alias tolerated for providers that return one author. */
  author?: string;
  authors?: readonly string[];
  identifiers?: readonly EditionIdentifier[];
  /** Provider/source identifier (e.g. `gutenberg`, `openlibrary`). */
  source: string;
  /** Alias for `source`, tolerated for providers that use this name. */
  provider?: string;
  format: string;
  language?: string;
  /** Provider claim; only meaningful together with an allowlisted license. */
  downloadable: boolean;
  license: EditionLicense | null;
  providerUrl?: string;
  downloadUrl?: string;
  coverUrl?: string;
  description?: string;
  /** Provider-reported confidence. Ranking deliberately ignores this. */
  matchConfidence?: number;
}

/** Catalog-query caps: generous for metadata, useless for smuggling prose. */
export const MAX_CATALOG_QUERY_TITLE_LENGTH = 500;
export const MAX_CATALOG_QUERY_AUTHOR_LENGTH = 200;
export const MAX_CATALOG_QUERY_LANGUAGE_LENGTH = 35;
export const MAX_CATALOG_QUERY_IDENTIFIERS = 20;
export const MAX_IDENTIFIER_KIND_LENGTH = 32;
export const MAX_IDENTIFIER_VALUE_LENGTH = 64;

/** Hard cap for a structurally acceptable edition file (100 MiB). */
export const MAX_EDITION_FILE_SIZE_BYTES = 100 * 1024 * 1024;
/** Provider/evidence URLs longer than this are rejected outright. */
export const MAX_PROVIDER_URL_LENGTH = 2048;

/**
 * A strong candidate is only auto-suggested when it outscores the runner-up
 * by at least this many points (and it is the only strong candidate).
 */
export const EDITION_SUGGESTION_MARGIN_SCORE = 15;

/**
 * Preview-match acceptance threshold: at least half of the user's quotes
 * must be found in the candidate document (and at least one quote must be
 * found) before the document counts as a verified preview.
 */
export const PREVIEW_MATCH_THRESHOLD = 0.5;