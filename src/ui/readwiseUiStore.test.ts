// @vitest-environment happy-dom
/** Readwise UI store: session-only token, local cursor + undo handoff. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { READWISE_DEFAULT_BASE_URL } from '../workers/readwiseClient';
import {
  READWISE_CURSOR_HANDOFF_LOCAL_STORAGE_KEY,
  READWISE_CURSOR_LOCAL_STORAGE_KEY,
  READWISE_TOKEN_SESSION_STORAGE_KEY,
  clearStoredReadwiseCursor,
  disconnectReadwiseUiState,
  getReadwiseRelayBaseUrl,
  getStoredReadwiseCursor,
  getStoredReadwiseCursorHandoff,
  getStoredReadwiseToken,
  hasStoredReadwiseToken,
  normalizeReadwiseTokenInput,
  resetReadwiseUiStoreMemoryForTests,
  resolveReadwiseBaseUrl,
  restoreReadwiseCursorForBatch,
  saveStoredReadwiseCursor,
  saveStoredReadwiseCursorHandoff,
  saveStoredReadwiseToken,
} from './readwiseUiStore';

const TOKEN = 'secret-token-123';
const PREV = { updatedAfter: '2024-01-15T10:00:00.000Z', lastFullSyncAt: 1700000000000, version: 1 as const };
const NEXT = { updatedAfter: '2024-05-01T12:30:00.000Z', version: 1 as const };

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  resetReadwiseUiStoreMemoryForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
  resetReadwiseUiStoreMemoryForTests();
});

function allLocalValues(): string {
  return Array.from({ length: window.localStorage.length }, (_, i) =>
    window.localStorage.getItem(window.localStorage.key(i) ?? '')
  ).join('\n');
}

describe('readwiseUiStore token', () => {
  it('starts empty and trims pasted tokens', () => {
    expect(getStoredReadwiseToken()).toBe('');
    expect(hasStoredReadwiseToken()).toBe(false);
    expect(normalizeReadwiseTokenInput('  abc  ')).toBe('abc');
    expect(normalizeReadwiseTokenInput(42)).toBe('');
    expect(saveStoredReadwiseToken('   ')).toBe(false);
    expect(getStoredReadwiseToken()).toBe('');
  });

  it('keeps the token in sessionStorage only, never localStorage', () => {
    expect(saveStoredReadwiseToken('  ' + TOKEN + '  ')).toBe(true);
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBe(TOKEN);
    expect(window.localStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    expect(allLocalValues()).not.toContain(TOKEN);
    expect(getStoredReadwiseToken()).toBe(TOKEN);
    expect(hasStoredReadwiseToken()).toBe(true);
  });

  it('clears the token completely', () => {
    saveStoredReadwiseToken(TOKEN);
    disconnectReadwiseUiState();
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    expect(getStoredReadwiseToken()).toBe('');
  });

  it('falls back to memory when sessionStorage rejects writes', () => {
    const spy = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(saveStoredReadwiseToken(TOKEN)).toBe(true);
    expect(getStoredReadwiseToken()).toBe(TOKEN);
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    spy.mockRestore();
    // Removing the stored value in a healthy session forgets the token.
    window.sessionStorage.setItem(READWISE_TOKEN_SESSION_STORAGE_KEY, TOKEN);
    expect(getStoredReadwiseToken()).toBe(TOKEN);
    disconnectReadwiseUiState();
    expect(getStoredReadwiseToken()).toBe('');
  });
});

describe('readwiseUiStore cursor', () => {
  it('normalizes and persists the cursor without the token', () => {
    saveStoredReadwiseToken(TOKEN);
    expect(getStoredReadwiseCursor()).toBeNull();
    expect(saveStoredReadwiseCursor({ updatedAfter: '2024-01-15', lastFullSyncAt: 1700000000000.9, version: 1 })).toBe(true);
    const stored = getStoredReadwiseCursor();
    expect(stored?.updatedAfter).toBe('2024-01-15T00:00:00.000Z');
    expect(stored?.lastFullSyncAt).toBe(1700000000000);
    const raw = window.localStorage.getItem(READWISE_CURSOR_LOCAL_STORAGE_KEY) ?? '';
    expect(raw).toContain('updatedAfter');
    expect(raw).not.toContain(TOKEN);
  });

  it('treats absent, empty, and malformed stored cursors as none', () => {
    expect(getStoredReadwiseCursor()).toBeNull();
    window.localStorage.setItem(READWISE_CURSOR_LOCAL_STORAGE_KEY, '{not json');
    expect(getStoredReadwiseCursor()).toBeNull();
    window.localStorage.setItem(READWISE_CURSOR_LOCAL_STORAGE_KEY, JSON.stringify({ version: 1 }));
    expect(getStoredReadwiseCursor()).toBeNull();
    window.localStorage.setItem(
      READWISE_CURSOR_LOCAL_STORAGE_KEY,
      JSON.stringify({ updatedAfter: 'not-a-date', version: 1 })
    );
    expect(getStoredReadwiseCursor()).toBeNull();
  });

  it('saving an empty cursor clears the stored one', () => {
    saveStoredReadwiseCursor(PREV);
    expect(getStoredReadwiseCursor()).not.toBeNull();
    saveStoredReadwiseCursor({ version: 1 });
    expect(getStoredReadwiseCursor()).toBeNull();
    expect(window.localStorage.getItem(READWISE_CURSOR_LOCAL_STORAGE_KEY)).toBeNull();
    saveStoredReadwiseCursor(PREV);
    clearStoredReadwiseCursor();
    expect(getStoredReadwiseCursor()).toBeNull();
  });

  it('keeps the cursor in memory when localStorage rejects writes', () => {
    const spy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(saveStoredReadwiseCursor(NEXT)).toBe(false);
    expect(getStoredReadwiseCursor()).toEqual(NEXT);
    expect(window.localStorage.getItem(READWISE_CURSOR_LOCAL_STORAGE_KEY)).toBeNull();
    spy.mockRestore();
    clearStoredReadwiseCursor();
    expect(getStoredReadwiseCursor()).toBeNull();
  });
});

describe('readwiseUiStore cursor handoff (undo)', () => {
  it('restores the previous cursor only for the matching batch', () => {
    saveStoredReadwiseCursor(PREV);
    expect(
      saveStoredReadwiseCursorHandoff({ batchId: 'batch-1', previousCursor: PREV, nextCursor: NEXT })
    ).toBe(true);
    const raw = window.localStorage.getItem(READWISE_CURSOR_HANDOFF_LOCAL_STORAGE_KEY) ?? '';
    expect(raw).not.toContain(TOKEN);
    saveStoredReadwiseCursor(NEXT);
    expect(restoreReadwiseCursorForBatch('batch-other')).toBe(false);
    expect(getStoredReadwiseCursor()).toEqual(NEXT);
    expect(restoreReadwiseCursorForBatch('batch-1')).toBe(true);
    expect(getStoredReadwiseCursor()).toEqual(PREV);
    expect(getStoredReadwiseCursorHandoff()).toBeNull();
    expect(restoreReadwiseCursorForBatch('batch-1')).toBe(false);
  });

  it('clears the cursor on undo when there was no previous cursor', () => {
    saveStoredReadwiseCursor(NEXT);
    saveStoredReadwiseCursorHandoff({ batchId: 'batch-2', previousCursor: null, nextCursor: NEXT });
    expect(restoreReadwiseCursorForBatch('batch-2')).toBe(true);
    expect(getStoredReadwiseCursor()).toBeNull();
  });

  it('disconnect clears token, cursor, and handoff together', () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor(NEXT);
    saveStoredReadwiseCursorHandoff({ batchId: 'batch-3', previousCursor: PREV, nextCursor: NEXT });
    disconnectReadwiseUiState();
    expect(getStoredReadwiseToken()).toBe('');
    expect(getStoredReadwiseCursor()).toBeNull();
    expect(getStoredReadwiseCursorHandoff()).toBeNull();
  });
});

describe('readwiseUiStore relay base URL', () => {
  it('reads, trims, and de-slashes VITE_READWISE_RELAY_URL', () => {
    expect(getReadwiseRelayBaseUrl({ VITE_READWISE_RELAY_URL: '  https://relay.example/api/ ' })).toBe(
      'https://relay.example/api'
    );
    expect(getReadwiseRelayBaseUrl({ VITE_READWISE_RELAY_URL: '   ' })).toBeUndefined();
    expect(getReadwiseRelayBaseUrl({ VITE_READWISE_RELAY_URL: 42 })).toBeUndefined();
    expect(getReadwiseRelayBaseUrl({})).toBeUndefined();
    expect(getReadwiseRelayBaseUrl(null)).toBeUndefined();
  });

  it('explicit base wins, otherwise the default Readwise API base', () => {
    expect(resolveReadwiseBaseUrl('  https://x.example/v2/ ')).toBe('https://x.example/v2');
    expect(resolveReadwiseBaseUrl('  ')).toBe(READWISE_DEFAULT_BASE_URL);
    expect(resolveReadwiseBaseUrl()).toBe(READWISE_DEFAULT_BASE_URL);
    expect(resolveReadwiseBaseUrl(null)).toBe(READWISE_DEFAULT_BASE_URL);
  });
});