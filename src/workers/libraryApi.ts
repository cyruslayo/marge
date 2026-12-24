/** Requests to /api/library. Every one names the library it is meant for. */
import {
  LIBRARY_HEADER,
  LIBRARY_PLACES_PATH,
  type LibraryChangesResponse,
  type LibraryManifestResponse,
  type LibraryPlace,
  type LibraryPlacesResponse,
  type LibraryPushRecord,
  type LibraryPushResult,
  type LibraryStatusResponse,
  type LibraryUploadRequest,
  type LibraryUploadResponse,
} from '../core/librarySync/protocol';

export class LibraryApiError extends Error {
  status: number;
  code: string | null;
  /** Seconds the server asked us to wait. */
  retryAfter: number | null;

  constructor(status: number, code: string | null, message: string, retryAfter: number | null) {
    super(message);
    this.name = 'LibraryApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createLibraryApi(request: typeof fetch = (input, init) => fetch(input, init)) {
  async function send(
    path: string,
    init: { method?: string; library?: string; json?: unknown; bytes?: Uint8Array; keepalive?: boolean } = {}
  ): Promise<Response> {
    const res = await request(`/api/library${path}`, {
      method: init.method ?? 'GET',
      credentials: 'include',
      cache: 'no-store',
      ...(init.keepalive ? { keepalive: true } : {}),
      headers: {
        ...(init.library ? { [LIBRARY_HEADER]: init.library } : {}),
        ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.bytes ? { 'Content-Type': 'application/octet-stream' } : {}),
      },
      body: init.bytes
        ? (init.bytes as Uint8Array<ArrayBuffer>)
        : init.json !== undefined
          ? JSON.stringify(init.json)
          : undefined,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      const wait = Number(res.headers.get('retry-after'));
      throw new LibraryApiError(
        res.status,
        body.code ?? null,
        body.error ?? `Request failed (${res.status})`,
        Number.isFinite(wait) && wait > 0 ? wait : null
      );
    }
    return res;
  }
  const json = async <T>(res: Promise<Response>) => (await (await res).json()) as T;

  return {
    status: () => json<LibraryStatusResponse>(send('')),
    enable: (userId: string) =>
      json<{ library_id: string }>(send('', { method: 'POST', json: { user_id: userId } })),
    deleteLibrary: async (library: string) => {
      await send('', { method: 'DELETE', library });
    },
    changes: (library: string, since: number) =>
      json<LibraryChangesResponse>(send(`/changes?since=${since}`, { library })),
    push: async (library: string, records: LibraryPushRecord[]) =>
      (
        await json<{ results: LibraryPushResult[] }>(
          send('/changes', { method: 'POST', library, json: { records } })
        )
      ).results,
    /** Never starts the server. `keepalive` lets it finish after the page is left. */
    places: (library: string, since: number, places: LibraryPlace[]) =>
      json<LibraryPlacesResponse>(
        send(LIBRARY_PLACES_PATH.slice('/api/library'.length), {
          method: 'POST',
          library,
          json: { since, places },
          keepalive: true,
        })
      ),
    startUpload: (library: string, input: LibraryUploadRequest) =>
      json<LibraryUploadResponse>(send('/books', { method: 'POST', library, json: input })),
    putPart: async (library: string, packageId: string, index: number, bytes: Uint8Array) => {
      await send(`/books/${packageId}/parts/${index}`, { method: 'PUT', library, bytes });
    },
    finishUpload: async (library: string, packageId: string) => {
      await send(`/books/${packageId}/complete`, { method: 'POST', library });
    },
    manifest: (library: string, packageId: string) =>
      json<LibraryManifestResponse>(send(`/books/${packageId}`, { library })),
    getPart: async (library: string, packageId: string, index: number) =>
      new Uint8Array(await (await send(`/books/${packageId}/parts/${index}`, { library })).arrayBuffer()),
  };
}

export type LibraryApi = ReturnType<typeof createLibraryApi>;
