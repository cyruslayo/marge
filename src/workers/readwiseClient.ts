/**
 * Privacy-conscious Readwise v2 client with a resumable cursor.
 *
 * Token handling: the token lives only in this client's closure, is sent
 * as `Authorization: Token <token>`, and is never logged, stored by this
 * module, returned, or embedded in errors (server/network error text is
 * redacted before it reaches an error message). `disconnect()` drops the
 * in-memory copy; the caller owns any durable token storage and should
 * keep it out of logs/backups.
 *
 * Relay/CORS: `baseUrl` defaults to `https://readwise.io/api/v2`. A
 * hosted same-origin relay may be configured instead (e.g.
 * `https://app.example/api/readwise/v2`); the wire protocol is unchanged.
 * Pagination `next` URLs are never followed verbatim: only their query
 * string (page/cursor parameters) is carried onto
 * `{baseUrl}/{endpoint}`, so a malicious or stale absolute `next` can
 * neither redirect the request nor leak the Authorization header to
 * another origin.
 *
 * Cursor/commit contract (the important part):
 * `refresh()` fetches every page of books and then highlights, maps them
 * to a `ParsedImport`, and only then proposes a `nextCursor`. The
 * watermark advances only from server-observed item timestamps, never the
 * local clock: incremental refreshes use the newest `updated_at` observed
 * (keeping the input `updatedAfter` unchanged when nothing was observed,
 * and never regressing), while full refreshes prefer observed timestamps
 * and fall back to the server's HTTP Date header when available. Overlapping
 * items are deduped by the mapper.
 *
 * - If the caller passes `commit(cursor)`, it is awaited exactly once,
 *   after all pages succeed; the result then has `committed: true`. If
 *   `commit` throws, `refresh()` rejects with `ReadwiseCommitError` and
 *   the caller must keep its previous cursor unchanged.
 * - Without `commit`, the result has `committed: false`: `nextCursor`
 *   (alias `proposedNextCursor`) is a *proposal*. The caller must durably
 *   commit the returned `parsed` import first and only then persist
 *   `nextCursor`.
 * - Any fetch/protocol/auth failure rejects before `commit` is called,
 *   so a failed or partial sync never advances the cursor. `onPage` /
 *   `onBatch` are progress notifications only; persisting progress from
 *   them must not advance the durable cursor.
 *
 * Incremental refreshes send the input `updatedAfter` as `updated_after`
 * to both endpoints. `full: true` ignores it, fetches everything, and
 * stamps `lastFullSyncAt` (local epoch-ms, for display/diagnostics only).
 * Retry/replay is safe: the mapper dedupes by Readwise id, so overlapping
 * pages or a repeated refresh converge to the same `ParsedImport`.
 */

import {
  mapReadwiseApiToParsedImport,
  type ReadwiseBook,
  type ReadwiseHighlight,
} from '../core/readwiseApi';
import type { ParsedImport } from '../core/readingImport/types';

/** Default Readwise v2 API root. */
export const READWISE_DEFAULT_BASE_URL = 'https://readwise.io/api/v2';
export const READWISE_DEFAULT_PAGE_LIMIT = 100;
export const READWISE_DEFAULT_MAX_RETRIES = 3;
export const READWISE_DEFAULT_MAX_PAGES = 1000;
export const READWISE_DEFAULT_BASE_DELAY_MS = 250;
export const READWISE_DEFAULT_MAX_DELAY_MS = 8000;

export type ReadwiseClientErrorCode =
  | 'not-configured'
  | 'auth-failed'
  | 'http-error'
  | 'network-error'
  | 'invalid-json'
  | 'malformed-response'
  | 'too-many-pages'
  | 'pagination-loop'
  | 'aborted'
  | 'commit-failed';

export class ReadwiseClientError extends Error {
  readonly code: ReadwiseClientErrorCode;
  readonly status?: number;

  constructor(message: string, code: ReadwiseClientErrorCode, status?: number) {
    super(message);
    this.name = 'ReadwiseClientError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** 401/403 from Readwise. Never retried: only a corrected token helps. */
export class ReadwiseAuthError extends ReadwiseClientError {
  constructor(status: number) {
    super('Readwise authentication failed (check the access token)', 'auth-failed', status);
    this.name = 'ReadwiseAuthError';
  }
}

/** The caller's durable commit of a proposed cursor failed. */
export class ReadwiseCommitError extends ReadwiseClientError {
  constructor(message = 'Failed to durably commit the Readwise refresh cursor') {
    super(message, 'commit-failed');
    this.name = 'ReadwiseCommitError';
  }
}

/** Durable refresh state. `updatedAfter` is an ISO-8601 watermark. */
export interface ReadwiseCursorState {
  updatedAfter?: string;
  lastFullSyncAt?: number;
  version: 1;
}

/** Structural fetch response so tests can inject a tiny fake. */
export interface ReadwiseResponseLike {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type ReadwiseFetch = (
  input: string,
  init?: {
    method?: string;
    headers: Record<string, string>;
    signal?: AbortSignal;
  }
) => Promise<ReadwiseResponseLike>;

export type ReadwiseQueryParams = Record<
  string,
  string | number | boolean | null | undefined
>;

export interface ReadwisePageInfo {
  /** Normalised endpoint name for refresh pages ("books"/"highlights"). */
  endpoint: string;
  pageIndex: number;
  url: string;
  items: unknown[];
  page: unknown;
}

export type ReadwisePageHandler = (info: ReadwisePageInfo) => void | Promise<void>;

export interface ReadwiseFetchAllPagesOptions {
  signal?: AbortSignal;
  onPage?: ReadwisePageHandler;
}

export interface ReadwiseRefreshOptions {
  /** Previous durable cursor; never mutated. */
  cursor?: ReadwiseCursorState | null;
  /** Fetch everything (ignores `cursor.updatedAfter`) and reset the cursor. */
  full?: boolean;
  signal?: AbortSignal;
  onPage?: ReadwisePageHandler;
  /** Alias invoked with the same page info as `onPage`. */
  onBatch?: ReadwisePageHandler;
  /**
   * Durable-commit callback (e.g. write the parsed import, then persist
   * the cursor). Awaited once after all pages succeed; if it throws, the
   * refresh rejects and the input cursor must be retained.
   */
  commit?: (cursor: ReadwiseCursorState) => void | Promise<void>;
}

export interface ReadwiseRefreshResult {
  parsed: ParsedImport;
  /**
   * Proposed cursor after fetch (and, when `committed` is true, after the
   * `commit` callback accepted it). Do not persist before the parsed
   * import is durably committed.
   */
  nextCursor: ReadwiseCursorState;
  /** Same value as `nextCursor`, named to make the proposal explicit. */
  proposedNextCursor: ReadwiseCursorState;
  committed: boolean;
  full: boolean;
  pagesFetched: number;
}

export interface ReadwiseClientOptions {
  token: string;
  fetchImpl?: ReadwiseFetch;
  /** API root; a same-origin relay may replace the default host. */
  baseUrl?: string;
  /** Retries after the first attempt for 429/5xx/network failures. */
  maxRetries?: number;
  /** Epoch-ms clock, injectable for deterministic tests. */
  now?: () => number;
  /** Sleep between retries, injectable; receives the abort signal. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Requested `page_size` (1..1000). */
  pageLimit?: number;
  /** Safety cap on pages per `fetchAllPages` call. */
  maxPages?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface ReadwiseClient {
  /**
   * Fetch every page of `endpoint` ("books", "highlights", …) following
   * `next` URLs/cursor fields, with bounded retries. Returns the raw
   * `results` entries concatenated in page order.
   */
  fetchAllPages<T = unknown>(
    endpoint: string,
    params?: ReadwiseQueryParams,
    options?: ReadwiseFetchAllPagesOptions
  ): Promise<T[]>;
  /**
   * Incremental (or, with `full: true`, complete) refresh. See the
   * module doc for the cursor/commit contract.
   */
  refresh(options?: ReadwiseRefreshOptions): Promise<ReadwiseRefreshResult>;
  /** Forget the in-memory token. Later calls fail as not-configured. */
  disconnect(): void;
  isConfigured(): boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function isAbortError(error: unknown): boolean {
  if (!isRecord(error) && !(error instanceof Error)) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ReadwiseClientError('Readwise request aborted', 'aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ReadwiseClientError('Readwise request aborted', 'aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Normalise an untrusted/stored cursor: invalid fields are dropped
 * instead of throwing. `updatedAfter` is re-emitted as canonical ISO.
 */
export function normalizeReadwiseCursor(input: unknown): ReadwiseCursorState {
  const cursor: ReadwiseCursorState = { version: 1 };
  if (!isRecord(input)) return cursor;
  const updatedAfter = input.updatedAfter;
  if (typeof updatedAfter === 'string' && updatedAfter.trim() !== '') {
    const ms = Date.parse(updatedAfter.trim());
    if (Number.isFinite(ms)) cursor.updatedAfter = new Date(ms).toISOString();
  }
  const lastFullSyncAt = input.lastFullSyncAt;
  if (typeof lastFullSyncAt === 'number' && Number.isFinite(lastFullSyncAt) && lastFullSyncAt >= 0) {
    cursor.lastFullSyncAt = Math.floor(lastFullSyncAt);
  }
  return cursor;
}

/** True when a token string is non-blank, or a client still holds one. */
export function isReadwiseConfigured(
  value?: string | { isConfigured(): boolean } | null
): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (value && typeof value.isConfigured === 'function') {
    try {
      return value.isConfigured();
    } catch {
      return false;
    }
  }
  return false;
}

export function createReadwiseClient(options: ReadwiseClientOptions): ReadwiseClient {
  let token = typeof options.token === 'string' ? options.token.trim() : '';
  const baseUrl = (
    typeof options.baseUrl === 'string' && options.baseUrl.trim() !== ''
      ? options.baseUrl.trim()
      : READWISE_DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const fetchImpl: ReadwiseFetch =
    options.fetchImpl ??
    ((input, init) => {
      const globalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
      if (!globalFetch) {
        return Promise.reject(new ReadwiseClientError('No fetch implementation available', 'network-error'));
      }
      return globalFetch.call(globalThis, input, init) as unknown as Promise<ReadwiseResponseLike>;
    });
  const maxRetries = clampInt(options.maxRetries, READWISE_DEFAULT_MAX_RETRIES, 0, 10);
  const pageLimit = clampInt(options.pageLimit, READWISE_DEFAULT_PAGE_LIMIT, 1, 1000);
  const maxPages = clampInt(options.maxPages, READWISE_DEFAULT_MAX_PAGES, 1, 100000);
  const baseDelayMs = clampInt(options.baseDelayMs, READWISE_DEFAULT_BASE_DELAY_MS, 0, 60000);
  const maxDelayMs = Math.max(
    baseDelayMs,
    clampInt(options.maxDelayMs, READWISE_DEFAULT_MAX_DELAY_MS, 0, 300000)
  );
  const now = options.now ?? ((): number => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  /** Latest parseable HTTP Date header seen from the server (not local clock). */
  let latestServerDateMs: number | undefined;
  const captureServerDate = (response: ReadwiseResponseLike): void => {
    try {
      const raw = response.headers.get('Date');
      if (typeof raw !== 'string' || raw.trim() === '') return;
      const ms = Date.parse(raw.trim());
      if (Number.isFinite(ms)) latestServerDateMs = ms;
    } catch {
      // Ignore missing/malformed headers; callers fall back safely.
    }
  };

  const nowMs = (): number => {
    try {
      const value = now();
      return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  const redact = (text: string, secret: string): string => {
    if (!secret) return text;
    return text.split(secret).join('[redacted]');
  };

  const throwIfAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted) throw new ReadwiseClientError('Readwise request aborted', 'aborted');
  };

  const requireToken = (secretAtCall?: string): string => {
    const secret = secretAtCall ?? token;
    if (!secret) {
      throw new ReadwiseClientError(
        'Readwise client is not configured (missing or disconnected token)',
        'not-configured'
      );
    }
    return secret;
  };

  const buildUrl = (pathWithMaybeQuery: string, params: ReadwiseQueryParams): string => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === null || value === undefined) continue;
      query.append(key, String(value));
    }
    const qs = query.toString();
    return qs ? `${pathWithMaybeQuery}?${qs}` : pathWithMaybeQuery;
  };

  /**
   * Split an endpoint argument into a path (relative to `baseUrl`, or the
   * absolute URL itself) and any query already present on it.
   */
  const splitEndpoint = (
    endpoint: string
  ): { path: string; absolute: boolean; query: URLSearchParams } => {
    const trimmed = endpoint.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const url = new URL(trimmed);
        return { path: trimmed, absolute: true, query: url.searchParams };
      } catch {
        return { path: trimmed, absolute: true, query: new URLSearchParams() };
      }
    }
    const qIndex = trimmed.indexOf('?');
    const rawPath = qIndex >= 0 ? trimmed.slice(0, qIndex) : trimmed;
    const rawQuery = qIndex >= 0 ? trimmed.slice(qIndex + 1) : '';
    const path = rawPath.replace(/^\/+/, '');
    return {
      path: `${baseUrl}/${path}`,
      absolute: false,
      query: new URLSearchParams(rawQuery),
    };
  };

  const paramsFromSearch = (search: URLSearchParams): ReadwiseQueryParams => {
    const out: ReadwiseQueryParams = {};
    search.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  };

  const retryDelayMs = (attempt: number, response?: ReadwiseResponseLike): number => {
    const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    let retryAfterMs = 0;
    const header = response
      ? (() => {
          try {
            return response.headers.get('Retry-After');
          } catch {
            return null;
          }
        })()
      : null;
    if (header && header.trim() !== '') {
      const seconds = Number(header.trim());
      if (Number.isFinite(seconds) && seconds >= 0) {
        retryAfterMs = seconds * 1000;
      } else {
        const when = Date.parse(header.trim());
        if (Number.isFinite(when)) retryAfterMs = Math.max(0, when - nowMs());
      }
    }
    return Math.min(maxDelayMs, Math.max(exponential, retryAfterMs));
  };

  const sleepBeforeRetry = async (
    delay: number,
    signal: AbortSignal | undefined,
    secret: string
  ): Promise<void> => {
    throwIfAborted(signal);
    try {
      await sleep(delay, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new ReadwiseClientError('Readwise request aborted', 'aborted');
      }
      throw new ReadwiseClientError(
        redact(`Readwise retry delay failed: ${errorMessage(error).slice(0, 200)}`, secret),
        'network-error'
      );
    }
    throwIfAborted(signal);
  };

  const readErrorExcerpt = async (response: ReadwiseResponseLike, secret: string): Promise<string> => {
    try {
      const data: unknown = await response.json();
      const text = typeof data === 'string' ? data : JSON.stringify(data);
      return text ? ` ${redact(text, secret).slice(0, 200)}` : '';
    } catch {
      return '';
    }
  };

  const fetchPageWithRetry = async (url: string, signal?: AbortSignal): Promise<unknown> => {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      throwIfAborted(signal);
      const secret = requireToken();
      let response: ReadwiseResponseLike;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: {
            Authorization: `Token ${secret}`,
            Accept: 'application/json',
          },
          signal,
        });
        captureServerDate(response);
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          throw new ReadwiseClientError('Readwise request aborted', 'aborted');
        }
        if (attempt < maxRetries) {
          await sleepBeforeRetry(retryDelayMs(attempt), signal, secret);
          continue;
        }
        throw new ReadwiseClientError(
          redact(`Readwise network error: ${errorMessage(error).slice(0, 200)}`, secret),
          'network-error'
        );
      }

      if (response.ok) {
        try {
          return await response.json();
        } catch {
          throw new ReadwiseClientError(
            'Readwise response was not valid JSON',
            'invalid-json',
            response.status
          );
        }
      }

      const status = response.status;
      if (status === 401 || status === 403) throw new ReadwiseAuthError(status);

      const retryable = status === 408 || status === 429 || (status >= 500 && status <= 599);
      if (retryable && attempt < maxRetries) {
        await sleepBeforeRetry(retryDelayMs(attempt, response), signal, secret);
        continue;
      }
      const excerpt = await readErrorExcerpt(response, secret);
      throw new ReadwiseClientError(
        redact(`Readwise request failed with status ${status}.${excerpt}`, secret),
        'http-error',
        status
      );
    }
    // Unreachable: the loop always returns or throws.
    throw new ReadwiseClientError('Readwise request failed', 'network-error');
  };


  const nextPageUrl = (
    body: Record<string, unknown>,
    currentUrl: string,
    endpointPath: string,
    initialParams: ReadwiseQueryParams
  ): string | null => {
    const nextRaw = body.next;
    if (typeof nextRaw === 'string' && nextRaw.trim() !== '') {
      let search: URLSearchParams;
      try {
        search = new URL(nextRaw.trim(), 'http://readwise-relay.invalid/').searchParams;
      } catch {
        return null;
      }
      const params = paramsFromSearch(search);
      if (Object.keys(params).length === 0) {
        // A `next` without a query carries no cursor we can follow safely.
        return null;
      }
      // Carry the cursor/page from `next` onto the configured base, while
      // preserving established params (e.g. page_size) it omits.
      const carried: ReadwiseQueryParams = {};
      for (const [key, value] of Object.entries(initialParams)) {
        if (key !== 'page' && key !== 'cursor') carried[key] = value;
      }
      return buildUrl(endpointPath, { ...carried, ...params });
    }
    const cursor =
      (typeof body.nextPageCursor === 'string' && body.nextPageCursor.trim() !== ''
        ? body.nextPageCursor.trim()
        : undefined) ??
      (typeof body.next_page_cursor === 'string' && body.next_page_cursor.trim() !== ''
        ? body.next_page_cursor.trim()
        : undefined) ??
      (typeof body.nextCursor === 'string' && body.nextCursor.trim() !== ''
        ? body.nextCursor.trim()
        : undefined);
    if (cursor !== undefined) {
      const params: ReadwiseQueryParams = { ...initialParams, cursor };
      delete params.page;
      return buildUrl(endpointPath, params);
    }
    const nextPage = body.nextPage;
    const pageValue =
      typeof nextPage === 'number' && Number.isFinite(nextPage)
        ? Math.floor(nextPage)
        : typeof nextPage === 'string' && nextPage.trim() !== '' && Number.isFinite(Number(nextPage))
          ? Math.floor(Number(nextPage))
          : undefined;
    if (pageValue !== undefined && pageValue >= 1) {
      return buildUrl(endpointPath, { ...initialParams, page: pageValue });
    }
    void currentUrl;
    return null;
  };

  const fetchAllPages = async <T = unknown>(
    endpoint: string,
    paramsInput?: ReadwiseQueryParams,
    fetchOptions?: ReadwiseFetchAllPagesOptions
  ): Promise<T[]> => {
    requireToken();
    throwIfAborted(fetchOptions?.signal);
    const split = splitEndpoint(endpoint);
    const merged: ReadwiseQueryParams = { ...paramsFromSearch(split.query) };
    for (const [key, value] of Object.entries(paramsInput ?? {})) {
      if (value !== null && value !== undefined) merged[key] = value;
    }
    if (merged.page === undefined && merged.cursor === undefined) merged.page = 1;
    // Pagination always targets the configured base + endpoint path. For
    // an absolute initial endpoint, following pages rebuild from its
    // path-only form stored in `split.path` stripping scheme+host when
    // possible; ordinary callers pass "books"/"highlights".
    let endpointPath = split.path;
    if (split.absolute) {
      try {
        const url = new URL(split.path);
        const segments = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
        const wanted = ['books', 'highlights'];
        const idx = segments.findIndex((s) => wanted.includes(s));
        endpointPath =
          idx >= 0 ? `${baseUrl}/${segments.slice(idx).join('/')}` : `${baseUrl}/${segments.join('/')}`;
      } catch {
        endpointPath = split.path;
      }
    }

    const collected: T[] = [];
    const visited = new Set<string>();
    let url = buildUrl(
      split.absolute && endpointPath === split.path ? split.path : endpointPath,
      merged
    );
    // When the endpoint was absolute and in-domain we rebuilt onto baseUrl;
    // otherwise the first request uses the endpoint exactly as given.
    if (split.absolute && endpointPath !== split.path) url = buildUrl(endpointPath, merged);

    let pageIndex = 0;
    for (;;) {
      throwIfAborted(fetchOptions?.signal);
      if (visited.has(url)) {
        throw new ReadwiseClientError('Readwise pagination loop detected', 'pagination-loop');
      }
      if (pageIndex >= maxPages) {
        throw new ReadwiseClientError(
          `Readwise pagination exceeded the safety cap of ${maxPages} pages`,
          'too-many-pages'
        );
      }
      visited.add(url);
      const body: unknown = await fetchPageWithRetry(url, fetchOptions?.signal);

      let items: unknown[];
      let count: number | undefined;
      let bodyRecord: Record<string, unknown> | null = null;
      if (Array.isArray(body)) {
        items = body;
        count = body.length;
      } else if (isRecord(body)) {
        bodyRecord = body;
        if (Array.isArray(body.results)) items = body.results;
        else if (Array.isArray(body.items)) items = body.items;
        else {
          throw new ReadwiseClientError(
            'Readwise response did not contain a results array',
            'malformed-response'
          );
        }
        count =
          typeof body.count === 'number' && Number.isFinite(body.count)
            ? body.count
            : undefined;
      } else {
        throw new ReadwiseClientError(
          'Readwise response did not contain a results array',
          'malformed-response'
        );
      }

      for (const item of items) collected.push(item as T);
      await fetchOptions?.onPage?.({
        endpoint: endpoint.trim(),
        pageIndex,
        url,
        items: [...items],
        page: body,
      });
      pageIndex += 1;

      if (count !== undefined && collected.length >= count) break;
      if (!bodyRecord) break;
      const nextUrl = nextPageUrl(bodyRecord, url, endpointPath, merged);
      if (!nextUrl) break;
      url = nextUrl;
    }
    return collected;
  };

  const latestObservedMs = (items: readonly unknown[]): number => {
    let latest = Number.NEGATIVE_INFINITY;
    for (const item of items) {
      if (!isRecord(item)) continue;
      const candidates = [item.updated_at, item.updatedAt, item.highlighted_at, item.created_at];
      for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const ms = Date.parse(candidate);
        if (Number.isFinite(ms) && ms > latest) latest = ms;
        break;
      }
    }
    return latest;
  };

  const refresh = async (refreshOptions: ReadwiseRefreshOptions = {}): Promise<ReadwiseRefreshResult> => {
    requireToken();
    throwIfAborted(refreshOptions.signal);
    latestServerDateMs = undefined;
    const inputCursor = normalizeReadwiseCursor(refreshOptions.cursor ?? null);
    const full = refreshOptions.full === true;
    const syncStartMs = nowMs();
    const updatedAfter = full ? undefined : inputCursor.updatedAfter;

    const rawBooks: unknown[] = [];
    const rawHighlights: unknown[] = [];
    let pagesFetched = 0;

    const fetchEndpoint = async (
      name: 'books' | 'highlights',
      sink: unknown[]
    ): Promise<void> => {
      const params: ReadwiseQueryParams = { page_size: pageLimit };
      if (updatedAfter !== undefined) params.updated_after = updatedAfter;
      await fetchAllPages<unknown>(name, params, {
        signal: refreshOptions.signal,
        onPage: async (info) => {
          pagesFetched += 1;
          for (const item of info.items) sink.push(item);
          const pageInfo: ReadwisePageInfo = { ...info, endpoint: name };
          await refreshOptions.onPage?.(pageInfo);
          await refreshOptions.onBatch?.(pageInfo);
        },
      });
    };

    // Books first, then highlights. Any failure rejects the whole refresh
    // before a cursor is proposed or committed.
    await fetchEndpoint('books', rawBooks);
    await fetchEndpoint('highlights', rawHighlights);

    const parsed = mapReadwiseApiToParsedImport(
      rawBooks as ReadwiseBook[],
      rawHighlights as ReadwiseHighlight[]
    );
    const observedMs = Math.max(latestObservedMs(rawBooks), latestObservedMs(rawHighlights));
    const inputMs = inputCursor.updatedAfter
      ? Date.parse(inputCursor.updatedAfter)
      : Number.NEGATIVE_INFINITY;
    let proposedUpdatedAfter: string | undefined;
    if (full) {
      if (Number.isFinite(observedMs)) {
        proposedUpdatedAfter = new Date(observedMs).toISOString();
      } else if (latestServerDateMs !== undefined && Number.isFinite(latestServerDateMs)) {
        proposedUpdatedAfter = new Date(latestServerDateMs).toISOString();
      }
    } else if (Number.isFinite(observedMs)) {
      const base = Number.isFinite(inputMs) ? Math.max(inputMs, observedMs) : observedMs;
      proposedUpdatedAfter = new Date(base).toISOString();
    } else if (inputCursor.updatedAfter !== undefined) {
      // Empty incremental refresh: keep the existing watermark verbatim.
      proposedUpdatedAfter = inputCursor.updatedAfter;
    }

    const proposedNextCursor: ReadwiseCursorState = {
      ...(proposedUpdatedAfter !== undefined ? { updatedAfter: proposedUpdatedAfter } : {}),
      version: 1,
    };
    if (full) proposedNextCursor.lastFullSyncAt = syncStartMs;
    else if (inputCursor.lastFullSyncAt !== undefined) {
      proposedNextCursor.lastFullSyncAt = inputCursor.lastFullSyncAt;
    }

    let committed = false;
    if (refreshOptions.commit) {
      const secret = token;
      try {
        await refreshOptions.commit({ ...proposedNextCursor });
      } catch (error) {
        if (error instanceof ReadwiseCommitError) throw error;
        throw new ReadwiseCommitError(
          redact(
            `Failed to durably commit the Readwise refresh cursor: ${errorMessage(error).slice(0, 200)}`,
            secret
          )
        );
      }
      committed = true;
    }

    return {
      parsed,
      nextCursor: { ...proposedNextCursor },
      proposedNextCursor: { ...proposedNextCursor },
      committed,
      full,
      pagesFetched,
    };
  };

  return {
    fetchAllPages,
    refresh,
    disconnect(): void {
      token = '';
    },
    isConfigured(): boolean {
      return token.trim() !== '';
    },
  };
}