/**
 * Tolerant types for the Readwise v2 API payloads Marge consumes.
 *
 * Readwise documents paginated list responses in the Django REST
 * framework envelope (`count`, `next`, `previous`, `results`). Some
 * clients/relays also surface a `nextPage` / `nextPageCursor` spelling,
 * so those fields are typed here and understood by the client cursor
 * logic in `src/workers/readwiseClient.ts`. Every payload field is
 * optional: real responses vary by `source`/`category`, relays may trim
 * fields, and the mapper in `./mapping` must never throw on a shape it
 * does not recognise.
 */

export interface ReadwiseTag {
  id?: number | string | null;
  name?: string | null;
  [key: string]: unknown;
}

/** One `GET /api/v2/books/` result. Only `id`/`title` are load-bearing. */
export interface ReadwiseBook {
  id?: number | string | null;
  title?: string | null;
  author?: string | null;
  /** e.g. "kindle", "oreilly" — where the highlights came from. */
  source?: string | null;
  /** e.g. "books", "articles", "tweets". Only books are mapped. */
  category?: string | null;
  asin?: string | null;
  isbn?: string | null;
  isbn13?: string | null;
  summary?: string | null;
  url?: string | null;
  cover_image_url?: string | null;
  highlights_url?: string | null;
  source_url?: string | null;
  tags?: ReadwiseTag[] | null;
  /** ISO-8601 when present; drives incremental `updated_after` fetches. */
  updated_at?: string | null;
  created_at?: string | null;
  /** Tolerated when a relay/source supplies reading progress. */
  progress?: number | string | null;
  [key: string]: unknown;
}

/** One `GET /api/v2/highlights/` result. */
export interface ReadwiseHighlight {
  id?: number | string | null;
  text?: string | null;
  note?: string | null;
  /** Kindle location (number or "100-102" string) or a page number when `location_type` is "page". */
  location?: number | string | null;
  location_start?: number | string | null;
  location_end?: number | string | null;
  /** e.g. "location", "page". */
  location_type?: string | null;
  /** ISO-8601 instant the passage was highlighted; preferred `createdAt`. */
  highlighted_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  url?: string | null;
  color?: string | null;
  book_id?: number | string | null;
  /**
   * Not part of the classic public payload, tolerated when a relay or a
   * newer API version supplies it.
   */
  chapter?: string | null;
  tags?: ReadwiseTag[] | null;
  is_favorite?: boolean | null;
  /** Discarded highlights are skipped by the mapper. */
  is_discard?: boolean | null;
  [key: string]: unknown;
}

/** DRF-style paginated envelope, with tolerated cursor-policy spellings. */
export interface ReadwisePage<T> {
  count?: number | null;
  /** Absolute (or relative) URL of the next page, or null on the last page. */
  next?: string | null;
  previous?: string | null;
  /** Tolerated alternative spellings for the next page/cursor. */
  nextPage?: number | string | null;
  nextPageCursor?: string | null;
  next_page_cursor?: string | null;
  results?: T[] | null;
  [key: string]: unknown;
}

export type ReadwiseBooksPage = ReadwisePage<ReadwiseBook>;
export type ReadwiseHighlightsPage = ReadwisePage<ReadwiseHighlight>;