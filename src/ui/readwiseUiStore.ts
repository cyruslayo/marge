/**
 * Readwise account refresh — tab/browser storage for the import sheet.
 *
 * Privacy contract (deliberate, and tested):
 * - The access token lives ONLY in sessionStorage ("remember in this
 *   tab": closing the tab forgets it), with a module-memory fallback
 *   used only when sessionStorage is unavailable or rejects writes
 *   (e.g. quota/private-mode). It is never written to localStorage,
 *   backups, exports, logs, URLs, or import provenance — nothing in
 *   this module returns the token except getStoredReadwiseToken()
 *   for the sheet's own fetch, and no helper embeds it in a cursor.
 *   Disconnecting locally only forgets the token here; revoking it in
 *   Readwise itself is a Readwise-side action this app cannot do.
 * - The refresh cursor ({ updatedAfter, lastFullSyncAt, version },
 *   normalised via the worker client's normalizeReadwiseCursor) and
 *   the commit handoff below are non-sensitive sync metadata, so they
 *   live in localStorage and survive tab restarts. They never
 *   contain the token.
 * - Cursor commit handoff: after a successful import commit the sheet
 *   saves the new cursor AND a handoff { batchId, previousCursor,
 *   nextCursor }. If the reader then clicks Undo for that batch, the
 *   previous cursor is restored so the next incremental check offers
 *   those highlights again instead of skipping them. Only the latest
 *   handoff is kept — the sheet only ever offers Undo for the batch it
 *   just committed, so one slot is enough. A handoff whose batch has
 *   been superseded (or already restored) is a no-op.
 *
 * Relay base URL: when VITE_READWISE_RELAY_URL is configured at build
 * time, refreshes go to that same-origin relay instead of
 * https://readwise.io/api/v2. No relay is shipped with the app; the
 * variable is read through getReadwiseRelayBaseUrl().
 */

import {
  READWISE_DEFAULT_BASE_URL,
  normalizeReadwiseCursor,
  type ReadwiseCursorState,
} from '../workers/readwiseClient';

export const READWISE_TOKEN_SESSION_STORAGE_KEY = 'marge:readwise:token';
export const READWISE_CURSOR_LOCAL_STORAGE_KEY = 'marge:readwise:cursor';
export const READWISE_CURSOR_HANDOFF_LOCAL_STORAGE_KEY = 'marge:readwise:cursor-handoff';

export type { ReadwiseCursorState };

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Batch -> cursor handoff kept until the undo window for that batch passes. */
export interface ReadwiseCursorHandoff {
  batchId: string;
  /** Cursor in effect before the committed refresh (null = none stored). */
  previousCursor: ReadwiseCursorState | null;
  /** Cursor persisted after the import commit succeeded. */
  nextCursor: ReadwiseCursorState;
}

// In-memory fallbacks, used only when Web Storage is unavailable or a
// write is rejected. They intentionally do NOT mirror a successful
// Web Storage write, so removing the stored value really forgets it.
let memoryToken = '';
let memoryTokenIsFallback = false;
let memoryCursor: ReadwiseCursorState | null = null;
let memoryCursorIsFallback = false;
let memoryHandoff: ReadwiseCursorHandoff | null = null;
let memoryHandoffIsFallback = false;

function sessionStorageOrNull(): StorageLike | null {
  try {
    const storage = (globalThis as { sessionStorage?: StorageLike }).sessionStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

function localStorageOrNull(): StorageLike | null {
  try {
    const storage = (globalThis as { localStorage?: StorageLike }).localStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

function readStorage(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(storage: StorageLike | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorage(storage: StorageLike | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Best effort: the in-memory copy is cleared regardless.
  }
}

/** Trim a pasted token; non-strings and blanks become ''. */
export function normalizeReadwiseTokenInput(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The configured same-origin relay root, if any. Reads
 * VITE_READWISE_RELAY_URL from Vite env unless an env-like record is
 * passed (tests). Returns undefined for blank/non-string values so the
 * caller falls back to the default Readwise API base.
 */
export function getReadwiseRelayBaseUrl(
  env?: Readonly<Record<string, unknown>> | null
): string | undefined {
  const source =
    env ?? ((import.meta.env ?? undefined) as Readonly<Record<string, unknown>> | undefined);
  const raw = source?.VITE_READWISE_RELAY_URL;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed === '' ? undefined : trimmed;
}

/**
 * API root for refreshes: an explicit override wins, then the
 * configured relay, then the default Readwise v2 base URL.
 */
export function resolveReadwiseBaseUrl(explicitBaseUrl?: string | null): string {
  if (typeof explicitBaseUrl === 'string' && explicitBaseUrl.trim() !== '') {
    return explicitBaseUrl.trim().replace(/\/+$/, '');
  }
  return getReadwiseRelayBaseUrl() ?? READWISE_DEFAULT_BASE_URL;
}

export function getStoredReadwiseToken(): string {
  const stored = normalizeReadwiseTokenInput(
    readStorage(sessionStorageOrNull(), READWISE_TOKEN_SESSION_STORAGE_KEY)
  );
  if (stored) return stored;
  return memoryTokenIsFallback ? memoryToken : '';
}

export function hasStoredReadwiseToken(): boolean {
  return getStoredReadwiseToken() !== '';
}

/**
 * Keep the token for this tab only (sessionStorage, memory fallback if
 * that throws). Returns true when a copy is held for the tab. An empty
 * token clears instead of storing.
 */
export function saveStoredReadwiseToken(token: string): boolean {
  const clean = normalizeReadwiseTokenInput(token);
  if (!clean) {
    clearStoredReadwiseToken();
    return false;
  }
  if (writeStorage(sessionStorageOrNull(), READWISE_TOKEN_SESSION_STORAGE_KEY, clean)) {
    memoryToken = '';
    memoryTokenIsFallback = false;
    return true;
  }
  memoryToken = clean;
  memoryTokenIsFallback = true;
  return true;
}

export function clearStoredReadwiseToken(): void {
  removeStorage(sessionStorageOrNull(), READWISE_TOKEN_SESSION_STORAGE_KEY);
  memoryToken = '';
  memoryTokenIsFallback = false;
}

function cursorHasWatermark(cursor: ReadwiseCursorState): boolean {
  return cursor.updatedAfter !== undefined || cursor.lastFullSyncAt !== undefined;
}

function parseStoredCursor(raw: string | null): ReadwiseCursorState | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const normalized = normalizeReadwiseCursor(JSON.parse(raw) as unknown);
    return cursorHasWatermark(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * The durable refresh cursor, or null when none/only an empty one is
 * stored. Never throws on malformed stored JSON.
 */
export function getStoredReadwiseCursor(): ReadwiseCursorState | null {
  const stored = parseStoredCursor(
    readStorage(localStorageOrNull(), READWISE_CURSOR_LOCAL_STORAGE_KEY)
  );
  if (stored) return stored;
  return memoryCursorIsFallback ? memoryCursor : null;
}

/**
 * Persist a cursor (normalised). Saving an empty cursor clears the
 * stored one. Returns true when written to localStorage; false means
 * localStorage rejected/unavailable and the cursor is held only in
 * memory for this tab (still returned by getStoredReadwiseCursor).
 */
export function saveStoredReadwiseCursor(cursor: unknown): boolean {
  const normalized = normalizeReadwiseCursor(cursor);
  if (!cursorHasWatermark(normalized)) {
    clearStoredReadwiseCursor();
    return true;
  }
  if (
    writeStorage(
      localStorageOrNull(),
      READWISE_CURSOR_LOCAL_STORAGE_KEY,
      JSON.stringify(normalized)
    )
  ) {
    memoryCursor = null;
    memoryCursorIsFallback = false;
    return true;
  }
  memoryCursor = normalized;
  memoryCursorIsFallback = true;
  return false;
}

export function clearStoredReadwiseCursor(): void {
  removeStorage(localStorageOrNull(), READWISE_CURSOR_LOCAL_STORAGE_KEY);
  memoryCursor = null;
  memoryCursorIsFallback = false;
}

function parseStoredHandoff(raw: string | null): ReadwiseCursorHandoff | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const batchId = typeof record.batchId === 'string' ? record.batchId.trim() : '';
    if (!batchId) return null;
    const nextCursor = normalizeReadwiseCursor(record.nextCursor);
    if (!cursorHasWatermark(nextCursor)) return null;
    const previousParsed =
      record.previousCursor === null || record.previousCursor === undefined
        ? null
        : normalizeReadwiseCursor(record.previousCursor);
    return {
      batchId,
      previousCursor:
        previousParsed && cursorHasWatermark(previousParsed) ? previousParsed : null,
      nextCursor,
    };
  } catch {
    return null;
  }
}

export function getStoredReadwiseCursorHandoff(): ReadwiseCursorHandoff | null {
  const stored = parseStoredHandoff(
    readStorage(localStorageOrNull(), READWISE_CURSOR_HANDOFF_LOCAL_STORAGE_KEY)
  );
  if (stored) return stored;
  return memoryHandoffIsFallback ? memoryHandoff : null;
}

/**
 * Record the batch -> cursor handoff after an import commit succeeds,
 * so Undo can roll the cursor back. Returns false when only the
 * in-memory copy could be kept (localStorage unavailable/quota).
 */
export function saveStoredReadwiseCursorHandoff(handoff: ReadwiseCursorHandoff): boolean {
  const clean: ReadwiseCursorHandoff = {
    batchId: handoff.batchId.trim(),
    previousCursor: handoff.previousCursor ? normalizeReadwiseCursor(handoff.previousCursor) : null,
    nextCursor: normalizeReadwiseCursor(handoff.nextCursor),
  };
  if (clean.previousCursor && !cursorHasWatermark(clean.previousCursor)) {
    clean.previousCursor = null;
  }
  if (!clean.batchId || !cursorHasWatermark(clean.nextCursor)) return false;
  if (
    writeStorage(
      localStorageOrNull(),
      READWISE_CURSOR_HANDOFF_LOCAL_STORAGE_KEY,
      JSON.stringify(clean)
    )
  ) {
    memoryHandoff = null;
    memoryHandoffIsFallback = false;
    return true;
  }
  memoryHandoff = clean;
  memoryHandoffIsFallback = true;
  return false;
}

export function clearStoredReadwiseCursorHandoff(): void {
  removeStorage(localStorageOrNull(), READWISE_CURSOR_HANDOFF_LOCAL_STORAGE_KEY);
  memoryHandoff = null;
  memoryHandoffIsFallback = false;
}

/**
 * Undo semantics: when batchId matches the stored handoff, restore
 * the pre-refresh cursor (or clear it when there was none) and drop
 * the handoff, so the next incremental check re-offers those
 * highlights. Returns false — changing nothing — for any other batch.
 */
export function restoreReadwiseCursorForBatch(batchId: string): boolean {
  const handoff = getStoredReadwiseCursorHandoff();
  if (!handoff || handoff.batchId !== batchId.trim()) return false;
  if (handoff.previousCursor && cursorHasWatermark(handoff.previousCursor)) {
    saveStoredReadwiseCursor(handoff.previousCursor);
  } else {
    clearStoredReadwiseCursor();
  }
  clearStoredReadwiseCursorHandoff();
  return true;
}

/** Disconnect: forget the token, the refresh cursor, and any handoff. */
export function disconnectReadwiseUiState(): void {
  clearStoredReadwiseToken();
  clearStoredReadwiseCursor();
  clearStoredReadwiseCursorHandoff();
}

/** Test helper: drop module-memory fallbacks without touching storage. */
export function resetReadwiseUiStoreMemoryForTests(): void {
  memoryToken = '';
  memoryTokenIsFallback = false;
  memoryCursor = null;
  memoryCursorIsFallback = false;
  memoryHandoff = null;
  memoryHandoffIsFallback = false;
}