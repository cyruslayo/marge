/// <reference types="vite/client" />
import type { LibraryInput, LibraryOperation, LibraryOutput } from './librarySyncStorage';
import { createMultiTabStorageProxy } from './multiTabRpc';
import {
  BEFORE_STORAGE_RELEASE,
  type MediaRpcMap,
  type RpcRequest,
  type RpcResponse,
  type StorageRpcMap,
  type StorageStatus,
} from './rpcTypes';

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate?(): void;
  addEventListener(
    type: 'message' | 'error',
    listener: (event: MessageEvent<unknown> | ErrorEvent) => void
  ): void;
  removeEventListener?(
    type: 'message' | 'error',
    listener: (event: MessageEvent<unknown> | ErrorEvent) => void
  ): void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export class WorkerRpcClient<
  TMap extends { [K in keyof TMap]: { params: unknown; result: unknown } },
> {
  private readonly pending = new Map<string, PendingCall>();
  private worker: WorkerLike | null = null;
  private disposed = false;
  private readonly createWorker: () => WorkerLike;

  constructor(createWorker: () => WorkerLike) {
    this.createWorker = createWorker;
  }

  get started(): boolean {
    return this.worker !== null;
  }

  /** Terminates the worker for good; a replacement needs a new client. */
  dispose(): void {
    this.disposed = true;
    this.worker?.terminate?.();
    this.worker = null;
    for (const entry of this.pending.values()) entry.reject(new Error('Worker was shut down'));
    this.pending.clear();
  }

  private getWorker(): WorkerLike {
    if (this.disposed) throw new Error('Worker was shut down');
    if (this.worker) return this.worker;
    const w = this.createWorker();
    w.addEventListener('message', (event) => {
      const msgEvent = event as MessageEvent<RpcResponse>;
      const data = msgEvent.data;
      if (!data || typeof data.id !== 'string') return;
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);

      if (data.ok) {
        entry.resolve(data.result);
      } else {
        const err = new Error(data.error?.message || 'Worker RPC error');
        if (data.error?.stack) {
          err.stack = data.error.stack;
        }
        entry.reject(err);
      }
    });

    w.addEventListener('error', (event) => {
      const errEvent = event as ErrorEvent;
      const err = new Error(errEvent.message || 'Uncaught worker error');
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        entry.reject(err);
      }
    });

    this.worker = w;
    return w;
  }

  call<M extends keyof TMap & string>(
    method: M,
    params: TMap[M]['params'],
    transfer: Transferable[] = []
  ): Promise<TMap[M]['result']> {
    const id = globalThis.crypto.randomUUID();
    const request: RpcRequest<M, TMap[M]['params']> = { id, method, params };

    return new Promise<TMap[M]['result']>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        const worker = this.getWorker();
        if (transfer.length > 0) {
          worker.postMessage(request, transfer);
        } else {
          worker.postMessage(request);
        }
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

export function createStorageClient(
  storageRpc = new WorkerRpcClient<StorageRpcMap>(() => {
    const spawnDedicated = () =>
      // OPFS createSyncAccessHandle() is only available in Dedicated Workers, not SharedWorkers.
      new Worker(new URL('./storage.worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as WorkerLike;

    if (
      typeof navigator !== 'undefined' &&
      'locks' in navigator &&
      typeof BroadcastChannel !== 'undefined' &&
      import.meta.env.MODE !== 'test'
    ) {
      return createMultiTabStorageProxy({
        createWorker: spawnDedicated,
        locks: navigator.locks,
        createChannel: (name) => new BroadcastChannel(name),
      });
    }
    return spawnDedicated();
  })
) {
  const listeners = new Set<(status: StorageStatus) => void>();
  let lastStatus: StorageStatus | null = null;

  async function report(method: 'init' | 'getStorageStatus' | 'retryStorage') {
    const status = await storageRpc.call(method, undefined);
    lastStatus = status;
    listeners.forEach((listener) => listener(status));
    return status;
  }

  return {
    init: () => report('init'),
    getStorageStatus: () => report('getStorageStatus'),
    retryStorage: () => report('retryStorage'),
    lastStatus: () => lastStatus,
    onStatusChange: (listener: (status: StorageStatus) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    releaseStorage: async () => {
      // No worker means nothing is held, and starting one just to say so would be wasteful.
      if (storageRpc.started) await storageRpc.call('releaseStorage', undefined);
    },
    dispose: () => storageRpc.dispose(),
    upsertDocument: (docMeta: StorageRpcMap['upsertDocument']['params']) =>
      storageRpc.call('upsertDocument', docMeta),
    deleteDocument: (ctsHash: string) => storageRpc.call('deleteDocument', { cts_hash: ctsHash }),
    restoreDocument: (ctsHash: string) => storageRpc.call('restoreDocument', { cts_hash: ctsHash }),
    purgeDocument: (ctsHash: string) => storageRpc.call('purgeDocument', { cts_hash: ctsHash }),
    listDeletedDocuments: () => storageRpc.call('listDeletedDocuments', undefined),
    upsertDocumentMeta: (input: StorageRpcMap['upsertDocumentMeta']['params']) =>
      storageRpc.call('upsertDocumentMeta', input),
    updateDocumentTitle: (input: StorageRpcMap['updateDocumentTitle']['params']) =>
      storageRpc.call('updateDocumentTitle', input),
    updateReadingStats: (input: StorageRpcMap['updateReadingStats']['params']) =>
      storageRpc.call('updateReadingStats', input),
    recordReadingActivity: (input: StorageRpcMap['recordReadingActivity']['params']) =>
      storageRpc.call('recordReadingActivity', input),
    getReadingStats: () => storageRpc.call('getReadingStats', undefined),
    touchOpened: (input: StorageRpcMap['touchOpened']['params']) =>
      storageRpc.call('touchOpened', input),
    listDocumentsMissingMeta: () => storageRpc.call('listDocumentsMissingMeta', undefined),
    listDocuments: () => storageRpc.call('listDocuments', undefined),
    updateProgress: (input: StorageRpcMap['updateProgress']['params']) =>
      storageRpc.call('updateProgress', input),
    savePosition: (input: StorageRpcMap['savePosition']['params']) =>
      storageRpc.call('savePosition', input),
    getPosition: (input: StorageRpcMap['getPosition']['params']) =>
      storageRpc.call('getPosition', input),
    saveAnnotation: (annotation: StorageRpcMap['saveAnnotation']['params']) =>
      storageRpc.call('saveAnnotation', annotation),
    deleteAnnotation: (id: string) => storageRpc.call('deleteAnnotation', { id }),
    restoreAnnotation: (id: string) => storageRpc.call('restoreAnnotation', { id }),
    purgeAnnotation: (id: string) => storageRpc.call('purgeAnnotation', { id }),
    getVisibleAnnotations: (input: StorageRpcMap['getVisibleAnnotations']['params']) =>
      storageRpc.call('getVisibleAnnotations', input),
    getBookNotebook: (input: StorageRpcMap['getBookNotebook']['params']) =>
      storageRpc.call('getBookNotebook', input),
    listAllNotes: (input: StorageRpcMap['listAllNotes']['params']) =>
      storageRpc.call('listAllNotes', input),
    countHiddenAnnotations: (input: StorageRpcMap['countHiddenAnnotations']['params']) =>
      storageRpc.call('countHiddenAnnotations', input),
    countVisibleAnnotationsByDoc: (input: StorageRpcMap['countVisibleAnnotationsByDoc']['params']) =>
      storageRpc.call('countVisibleAnnotationsByDoc', input),
    getUpcomingVoicePrefetch: (input: StorageRpcMap['getUpcomingVoicePrefetch']['params']) =>
      storageRpc.call('getUpcomingVoicePrefetch', input),
    markAudioCached: (input: StorageRpcMap['markAudioCached']['params']) =>
      storageRpc.call('markAudioCached', input),
    getChapterHotspots: (input: StorageRpcMap['getChapterHotspots']['params']) =>
      storageRpc.call('getChapterHotspots', input),
    enqueueOutbox: (input: StorageRpcMap['enqueueOutbox']['params']) =>
      storageRpc.call('enqueueOutbox', input),
    listDueOutbox: (input: StorageRpcMap['listDueOutbox']['params']) =>
      storageRpc.call('listDueOutbox', input),
    ackOutbox: (input: StorageRpcMap['ackOutbox']['params']) =>
      storageRpc.call('ackOutbox', input),
    failOutbox: (input: StorageRpcMap['failOutbox']['params']) =>
      storageRpc.call('failOutbox', input),
    hasPendingDelete: (input: StorageRpcMap['hasPendingDelete']['params']) =>
      storageRpc.call('hasPendingDelete', input),
    getSyncCursor: (input: StorageRpcMap['getSyncCursor']['params']) =>
      storageRpc.call('getSyncCursor', input),
    setSyncCursor: (input: StorageRpcMap['setSyncCursor']['params']) =>
      storageRpc.call('setSyncCursor', input),
    resetSyncCursors: () => storageRpc.call('resetSyncCursors', {}),
    indexDocumentBlocks: (input: StorageRpcMap['indexDocumentBlocks']['params']) =>
      storageRpc.call('indexDocumentBlocks', input),
    isDocumentIndexed: (input: StorageRpcMap['isDocumentIndexed']['params']) =>
      storageRpc.call('isDocumentIndexed', input),
    searchLibrary: (input: StorageRpcMap['searchLibrary']['params']) =>
      storageRpc.call('searchLibrary', input),
    toggleReaction: (input: StorageRpcMap['toggleReaction']['params']) =>
      storageRpc.call('toggleReaction', input),
    getNewlyUnsealedPredictions: (
      input: StorageRpcMap['getNewlyUnsealedPredictions']['params']
    ) => storageRpc.call('getNewlyUnsealedPredictions', input),
    upsertTelemetry: (input: StorageRpcMap['upsertTelemetry']['params']) =>
      storageRpc.call('upsertTelemetry', input),
    listTelemetry: (input: StorageRpcMap['listTelemetry']['params']) =>
      storageRpc.call('listTelemetry', input),
    saveGroupKey: (input: StorageRpcMap['saveGroupKey']['params']) =>
      storageRpc.call('saveGroupKey', input),
    getGroupKey: (input: StorageRpcMap['getGroupKey']['params']) =>
      storageRpc.call('getGroupKey', input),
    mergeReactionOps: (input: StorageRpcMap['mergeReactionOps']['params']) =>
      storageRpc.call('mergeReactionOps', input),
    getDeviceIdentity: () => storageRpc.call('getDeviceIdentity', undefined),
    saveDeviceIdentity: (input: StorageRpcMap['saveDeviceIdentity']['params']) =>
      storageRpc.call('saveDeviceIdentity', input),
    createPassageLink: (input: StorageRpcMap['createPassageLink']['params']) =>
      storageRpc.call('createPassageLink', input),
    listPassageLinks: (input: StorageRpcMap['listPassageLinks']['params']) =>
      storageRpc.call('listPassageLinks', input),
    deletePassageLink: (input: StorageRpcMap['deletePassageLink']['params']) =>
      storageRpc.call('deletePassageLink', input),
    getVaultConfig: () => storageRpc.call('getVaultConfig', undefined),
    saveVaultConfig: (input: StorageRpcMap['saveVaultConfig']['params']) =>
      storageRpc.call('saveVaultConfig', input),
    setVaultCursor: (input: StorageRpcMap['setVaultCursor']['params']) =>
      storageRpc.call('setVaultCursor', input),
    listBookmarks: (input: StorageRpcMap['listBookmarks']['params']) =>
      storageRpc.call('listBookmarks', input),
    listAllBookmarks: () => storageRpc.call('listAllBookmarks', undefined),
    toggleBookmark: (input: StorageRpcMap['toggleBookmark']['params']) =>
      storageRpc.call('toggleBookmark', input),
    deleteBookmark: (input: StorageRpcMap['deleteBookmark']['params']) =>
      storageRpc.call('deleteBookmark', input),
    listShelves: () => storageRpc.call('listShelves', undefined),
    createShelf: (input: StorageRpcMap['createShelf']['params']) =>
      storageRpc.call('createShelf', input),
    deleteShelf: (input: StorageRpcMap['deleteShelf']['params']) =>
      storageRpc.call('deleteShelf', input),
    setBookShelves: (input: StorageRpcMap['setBookShelves']['params']) =>
      storageRpc.call('setBookShelves', input),
    listBookShelfMap: () => storageRpc.call('listBookShelfMap', undefined),
    listReadingRecords: (input: StorageRpcMap['listReadingRecords']['params'] = {}) =>
      storageRpc.call('listReadingRecords', input),
    getReadingRecord: (input: StorageRpcMap['getReadingRecord']['params']) =>
      storageRpc.call('getReadingRecord', input),
    upsertReadingRecord: (input: StorageRpcMap['upsertReadingRecord']['params']) =>
      storageRpc.call('upsertReadingRecord', input),
    deleteReadingRecord: (id: string) =>
      storageRpc.call('deleteReadingRecord', { id }),
    restoreReadingRecord: (id: string) =>
      storageRpc.call('restoreReadingRecord', { id }),
    getReadingRecordByDocumentHash: (linkedDocHash: string) =>
      storageRpc.call('getReadingRecordByDocumentHash', { linked_doc_hash: linkedDocHash }),
    linkReadingRecordToDocument: (recordId: string, linkedDocHash: string) =>
      storageRpc.call('linkReadingRecordToDocument', {
        record_id: recordId,
        linked_doc_hash: linkedDocHash,
      }),
    unlinkReadingRecordFromDocument: (recordId: string) =>
      storageRpc.call('unlinkReadingRecordFromDocument', { record_id: recordId }),
    listImportedHighlights: (recordId: string) =>
      storageRpc.call('listImportedHighlights', { record_id: recordId }),
    getImportedHighlight: (id: string) =>
      storageRpc.call('getImportedHighlight', { id }),
    upsertImportedHighlight: (input: StorageRpcMap['upsertImportedHighlight']['params']) =>
      storageRpc.call('upsertImportedHighlight', input),
    listImportSources: () => storageRpc.call('listImportSources', undefined),
    listImportBatches: (sourceId?: string) =>
      storageRpc.call('listImportBatches', { source_id: sourceId }),
    getImportBatch: (id: string) => storageRpc.call('getImportBatch', { id }),
    commitReadingImport: (input: StorageRpcMap['commitReadingImport']['params']) =>
      storageRpc.call('commitReadingImport', input),
    undoReadingImport: (batchId: string) =>
      storageRpc.call('undoReadingImport', { batch_id: batchId }),
    library: <K extends LibraryOperation>(op: K, input: LibraryInput<K>) =>
      storageRpc.call('library', { op, input }) as Promise<LibraryOutput<K>>,
  };
}

function createMediaClient() {
  const mediaRpc = new WorkerRpcClient<MediaRpcMap>(
    () =>
      new Worker(new URL('./media.worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as WorkerLike
  );
  return {
    ingestDocument: (bytes: Uint8Array, filename: string) => {
      const transferable =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? [bytes.buffer as ArrayBuffer]
          : [];
      return mediaRpc.call('ingestDocument', { bytes, filename }, transferable);
    },
    ingestEpub: (epubBytes: Uint8Array) =>
      mediaRpc.call('ingestEpub', { epubBytes }, [epubBytes.buffer]),
    readCanonicalDocument: (opfs_cts_path: string) =>
      mediaRpc.call('readCanonicalDocument', { opfs_cts_path }),
    writeAudioBlob: (annotation_id: string, buffer: ArrayBuffer) =>
      mediaRpc.call('writeAudioBlob', { annotation_id, buffer }, [buffer]),
    readAudioBlob: (audio_opfs_path: string) =>
      mediaRpc.call('readAudioBlob', { audio_opfs_path }),
    deleteAudioBlob: (audio_opfs_path: string) =>
      mediaRpc.call('deleteAudioBlob', { audio_opfs_path }),
    readAssetBlob: (opfs_path: string, mime_type: string) =>
      mediaRpc.call('readAssetBlob', { opfs_path, mime_type }),
    writeCoverImage: (cts_hash: string, bytes: Uint8Array, mime_type: string) => {
      const transferable =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? [bytes.buffer as ArrayBuffer]
          : [];
      return mediaRpc.call('writeCoverImage', { cts_hash, bytes, mime_type }, transferable);
    },
    evictOldAudio: (maxBytes?: number) =>
      mediaRpc.call('evictOldAudio', { maxBytes }),
    deleteDocumentFiles: (input: MediaRpcMap['deleteDocumentFiles']['params']) =>
      mediaRpc.call('deleteDocumentFiles', input),
    packBook: (input: MediaRpcMap['packBook']['params']) => mediaRpc.call('packBook', input),
    makeCover: (input: MediaRpcMap['makeCover']['params']) => mediaRpc.call('makeCover', input),
    saveCover: async (input: MediaRpcMap['saveCover']['params']) => {
      await mediaRpc.call('saveCover', input);
    },
    downloadedParts: (input: MediaRpcMap['downloadedParts']['params']) =>
      mediaRpc.call('downloadedParts', input),
    savePart: async (input: MediaRpcMap['savePart']['params']) => {
      await mediaRpc.call('savePart', input, [input.bytes.buffer as ArrayBuffer]);
    },
    unpackBook: (input: MediaRpcMap['unpackBook']['params']) => mediaRpc.call('unpackBook', input),
    forgetParts: async (packageId?: string) => {
      await mediaRpc.call('forgetParts', { package_id: packageId });
    },
  };
}

const LIBRARY_CHANNEL_NAME = 'marge-library';
type BookDeletedListener = (ctsHash: string) => void;
const bookDeletedListeners = new Set<BookDeletedListener>();
let libraryChannel: BroadcastChannel | null = null;

/** Opened on first use, so a page that never removes or watches a book never opens it. */
function getLibraryChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!libraryChannel) {
    libraryChannel = new BroadcastChannel(LIBRARY_CHANNEL_NAME);
    libraryChannel.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; cts_hash?: unknown } | null;
      if (data?.type !== 'book-deleted' || typeof data.cts_hash !== 'string') return;
      for (const listener of bookDeletedListeners) listener(data.cts_hash);
    };
  }
  return libraryChannel;
}

/** Tells the other tabs that a book was removed here. A tab never hears its own message. */
export function broadcastBookDeleted(ctsHash: string): void {
  getLibraryChannel()?.postMessage({ type: 'book-deleted', cts_hash: ctsHash });
}

/** Calls `listener` with the hash of each book removed in another tab. Returns an unsubscribe. */
export function onBookDeleted(listener: BookDeletedListener): () => void {
  bookDeletedListeners.add(listener);
  getLibraryChannel();
  return () => {
    bookDeletedListeners.delete(listener);
  };
}

const CHANNEL_NAME = 'marge:storage-lifecycle';
/** Gives a tab that is only reloading the chance to take its own storage back. */
const TAKEOVER_DELAY_MS = 1500;

type LifecycleClient = Pick<
  ReturnType<typeof createStorageClient>,
  'init' | 'retryStorage' | 'releaseStorage' | 'dispose' | 'lastStatus'
>;

export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
  close(): void;
}

/**
 * Releases storage as the page goes away and takes it back when the page returns
 * or another tab lets go. Lives outside React so StrictMode cannot tear it down.
 */
export function attachStorageLifecycle(
  client: LifecycleClient,
  page: EventTarget,
  channel: ChannelLike | null
): () => void {
  let takeover: ReturnType<typeof setTimeout> | undefined;

  const handlePageHide = (event: Event) => {
    page.dispatchEvent(new Event(BEFORE_STORAGE_RELEASE));
    const owned = client.lastStatus()?.storageMode === 'opfs';
    const { persisted } = event as PageTransitionEvent;
    // A page kept for Back/Forward keeps its worker, ready to reopen.
    client.releaseStorage().then(
      () => {
        if (!persisted) client.dispose();
      },
      () => {}
    );
    if (owned) channel?.postMessage('released');
  };

  const handlePageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) void client.init().catch(() => {});
  };

  if (channel) {
    channel.onmessage = () => {
      if (client.lastStatus()?.storageReason !== 'locked_by_another_tab') return;
      clearTimeout(takeover);
      takeover = setTimeout(() => void client.retryStorage().catch(() => {}), TAKEOVER_DELAY_MS);
    };
  }
  page.addEventListener('pagehide', handlePageHide);
  page.addEventListener('pageshow', handlePageShow);

  return () => {
    clearTimeout(takeover);
    page.removeEventListener('pagehide', handlePageHide);
    page.removeEventListener('pageshow', handlePageShow);
    channel?.close();
  };
}

interface GlobalWithMargeClients {
  __margeStorageClient?: ReturnType<typeof createStorageClient>;
  __margeDetachStorage?: () => void;
  __margeMediaClient?: ReturnType<typeof createMediaClient>;
}

const globalClients = globalThis as unknown as GlobalWithMargeClients;

function startStorageClient() {
  const client = createStorageClient();
  if (typeof window !== 'undefined') {
    globalClients.__margeDetachStorage = attachStorageLifecycle(
      client,
      window,
      typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL_NAME)
    );
  }
  return client;
}

export const storageClient =
  globalClients.__margeStorageClient ??
  (globalClients.__margeStorageClient = startStorageClient());

if (import.meta.hot) {
  // The replacement module needs its own worker, so this one must let go of the files.
  import.meta.hot.dispose(async () => {
    globalClients.__margeDetachStorage?.();
    await Promise.race([
      storageClient.releaseStorage().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
    storageClient.dispose();
    delete globalClients.__margeStorageClient;
  });
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}

export const mediaClient =
  globalClients.__margeMediaClient ??
  (globalClients.__margeMediaClient = createMediaClient());
