/**
 * Share-inbox item model: plain-text snippets (and optional links) that
 * arrive via the OS share sheet or a web share target, before they become
 * capture drafts.
 *
 * This module only normalizes and validates. It never fetches a URL,
 * never renders HTML, and treats every snippet as untrusted plain text:
 * markup is stripped (script/style blocks are removed whole, content
 * included), and only `http:`/`https:` URLs survive — `javascript:`,
 * `data:`, `file:`, protocol-relative URLs, and URLs with embedded
 * whitespace/backslashes are rejected outright.
 *
 * Identity is content-based. `contentHash` is a deterministic FNV-1a
 * 64-bit hash over the normalized text + normalized URL (title excluded —
 * re-sharing the same snippet under a different page title is still the
 * same share). It is for dedupe within a window only; it is not a
 * cryptographic digest and must not be used as one. Because creation
 * normalizes first, items that differ only in whitespace runs, line
 * wraps, curly quotes, or trailing URL fragments hash identically.
 * `dedupeInboxItems` keeps the first occurrence inside the window and is
 * idempotent.
 */

import { repairCapturedText } from './textCleanup';

export const MAX_INBOX_TEXT_CHARS = 5_000;
export const MAX_INBOX_URL_CHARS = 2_048;
export const MAX_INBOX_TITLE_CHARS = 200;
/** Default window during which an identical re-share is a duplicate. */
export const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export interface ShareInboxItem {
  /** Caller-supplied id, or the deterministic `inbox-<contentHash>`. */
  id: string;
  /** Sanitized, repaired plain text ('' when the share was URL-only). */
  text: string;
  /** Normalized http/https URL without fragment, or null. */
  url: string | null;
  /** Sanitized plain-text title, or null. */
  title: string | null;
  /** Deterministic content hash (see module docstring). */
  contentHash: string;
  /** Caller-supplied receive time (epoch ms); null when not supplied. */
  receivedAt: number | null;
}

export interface CreateInboxItemInput {
  id?: string;
  text?: string;
  url?: string | null;
  title?: string | null;
  receivedAt?: number | null;
}

export type InboxValidationErrorCode =
  | 'empty'
  | 'text_too_large'
  | 'url_too_large'
  | 'title_too_large'
  | 'invalid_url'
  | 'unsupported_url_scheme'
  | 'invalid_id';

export interface InboxValidationError {
  code: InboxValidationErrorCode;
  message: string;
}

export type CreateInboxItemResult =
  | { ok: true; item: ShareInboxItem }
  | { ok: false; error: InboxValidationError };

/**
 * Deterministic FNV-1a 64-bit hash over the UTF-8 bytes of `input`,
 * rendered as 16 lowercase hex characters. Synchronous and identical in
 * browsers and Node (no SubtleCrypto), which is exactly what a dedupe
 * key needs — and all it is.
 */
export function computeContentHash(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Remove markup from an untrusted snippet, leaving plain text. Script and
 * style blocks are removed with their contents; HTML comments go; other
 * tags are replaced with a space so adjacent words are not glued. Runs
 * until stable so nested/overlapping tags cannot resurrect a tag, and a
 * trailing unterminated tag is dropped. The result is then run through
 * `repairCapturedText` (whitespace, quotes, dashes, soft hyphens).
 * Entities such as `&lt;` are left as literal text — they are inert when
 * the snippet is rendered as text, which is the only rendering allowed.
 */
export function sanitizeSharedText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let text = raw;
  // Whole-block removals first (content included), repeated for nesting.
  for (let i = 0; i < 8; i++) {
    const before = text;
    text = text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' ')
      .replace(/<(script|style)\b[^>]*>[\s\S]*$/gi, ' ');
    if (text === before) break;
  }
  // Generic tags until stable (overlapping input like "<<b>x</b>>"). A tag
  // must start with a letter (or "/letter"), so a lone comparison such as
  // "a < b" in genuine text is preserved.
  for (let i = 0; i < 8; i++) {
    const next = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
    if (next === text) break;
    text = next;
  }
  // Drop a trailing unterminated tag ("... <script" with no '>').
  text = text.replace(/<\/?[a-zA-Z][^>]*$/, ' ');
  return repairCapturedText(text);
}

/**
 * Validate and normalize a shared URL. Returns the canonical href
 * (scheme/host lowercased by the URL parser, fragment dropped) for
 * http/https URLs only, or an error describing the rejection. Oversized,
 * credential-bearing (userinfo), or whitespace/backslash-bearing strings
 * are rejected rather than
 * "cleaned up" into a different destination than the user shared.
 */
export function normalizeInboxUrl(
  raw: string | null | undefined
): { ok: true; url: string | null } | { ok: false; error: InboxValidationError } {
  if (raw === null || raw === undefined) return { ok: true, url: null };
  if (typeof raw !== 'string') {
    return { ok: false, error: { code: 'invalid_url', message: 'URL must be a string' } };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, url: null };
  if (trimmed.length > MAX_INBOX_URL_CHARS) {
    return { ok: false, error: { code: 'url_too_large', message: `URL exceeds ${MAX_INBOX_URL_CHARS} characters` } };
  }
  // No embedded whitespace, controls, or backslashes: URL parsers quietly
  // reinterpret some of these ("java\tscript:", "http:\\evil"), so refuse.
  if (/[\s\\\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: { code: 'invalid_url', message: 'URL contains whitespace or control characters' } };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: { code: 'invalid_url', message: 'URL could not be parsed' } };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: { code: 'unsupported_url_scheme', message: `Unsupported URL scheme: ${parsed.protocol}` },
    };
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, error: { code: 'invalid_url', message: 'URL has no host' } };
  }
  // Embedded userinfo (credentials) is rejected, matching the edition
  // finder's URL sanitizer: a shared link must never smuggle a username
  // or password into the inbox, its hash, or downstream storage.
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: { code: 'invalid_url', message: 'URL must not contain credentials' } };
  }
  parsed.hash = '';
  return { ok: true, url: parsed.href };
}

function fail(code: InboxValidationErrorCode, message: string): CreateInboxItemResult {
  return { ok: false, error: { code, message } };
}

/**
 * Non-throwing inbox item creation. On success the item is fully
 * normalized (sanitized text/title, canonical URL, content hash,
 * deterministic id when the caller did not supply one); on any
 * validation problem nothing is created — rejection is atomic.
 */
export function tryCreateInboxItem(input: CreateInboxItemInput): CreateInboxItemResult {
  if (!input || typeof input !== 'object') return fail('empty', 'Inbox item input is required');

  const text = sanitizeSharedText(typeof input.text === 'string' ? input.text : '');
  if (text.length > MAX_INBOX_TEXT_CHARS) {
    return fail('text_too_large', `Text exceeds ${MAX_INBOX_TEXT_CHARS} characters`);
  }

  const urlResult = normalizeInboxUrl(input.url ?? null);
  if (!urlResult.ok) return urlResult;

  const title = sanitizeSharedText(typeof input.title === 'string' ? input.title : '');
  if (title.length > MAX_INBOX_TITLE_CHARS) {
    return fail('title_too_large', `Title exceeds ${MAX_INBOX_TITLE_CHARS} characters`);
  }

  if (text.length === 0 && urlResult.url === null) {
    return fail('empty', 'Inbox item needs text or a valid http/https URL');
  }

  let id: string;
  if (input.id === undefined || input.id === null || (typeof input.id === 'string' && input.id.trim().length === 0)) {
    id = '';
  } else if (typeof input.id !== 'string') {
    return fail('invalid_id', 'Inbox item id must be a string');
  } else {
    id = input.id.trim();
  }

  const contentHash = computeContentHash(`v1\n${text}\n${urlResult.url ?? ''}`);
  if (id.length === 0) id = `inbox-${contentHash}`;

  const receivedAt =
    typeof input.receivedAt === 'number' && Number.isFinite(input.receivedAt) ? input.receivedAt : null;

  return {
    ok: true,
    item: {
      id,
      text,
      url: urlResult.url,
      title: title.length > 0 ? title : null,
      contentHash,
      receivedAt,
    },
  };
}

/**
 * Throwing variant of `tryCreateInboxItem` for callers that treat an
 * invalid share as a programming/hand-off error. The thrown Error carries
 * the validation `code` on its `code` property.
 */
export function createInboxItem(input: CreateInboxItemInput): ShareInboxItem {
  const result = tryCreateInboxItem(input);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & { code: InboxValidationErrorCode };
    error.code = result.error.code;
    throw error;
  }
  return result.item;
}

/** Dedupe key for an inbox item: its content hash. */
export function inboxItemKey(item: ShareInboxItem): string {
  return item.contentHash;
}

export interface DedupeInboxOptions {
  /**
   * Two items with the same content hash count as duplicates when their
   * `receivedAt` times are within this many ms of the kept item. Items
   * outside the window are kept as fresh shares. When either timestamp
   * is missing, the items dedupe regardless of time.
   * Default: `DEFAULT_DEDUPE_WINDOW_MS`.
   */
  windowMs?: number;
}

/**
 * Drop duplicate shares (same content hash inside the window), keeping
 * the first occurrence and the original order. Pure and idempotent:
 * `dedupeInboxItems(dedupeInboxItems(x))` deep-equals
 * `dedupeInboxItems(x)`, and the input array/items are not mutated.
 */
export function dedupeInboxItems(
  items: readonly ShareInboxItem[],
  options: DedupeInboxOptions = {}
): ShareInboxItem[] {
  const windowMs = options.windowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  const kept: ShareInboxItem[] = [];
  for (const item of items) {
    const isDuplicate = kept.some((existing) => {
      if (existing.contentHash !== item.contentHash) return false;
      if (existing.receivedAt === null || item.receivedAt === null) return true;
      return Math.abs(item.receivedAt - existing.receivedAt) <= windowMs;
    });
    if (!isDuplicate) kept.push(item);
  }
  return kept;
}