import type { MediaRpcMap, RpcRequest, RpcResponse, StorageRpcMap } from './rpcTypes';

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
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
  private readonly createWorker: () => WorkerLike;

  constructor(createWorker: () => WorkerLike) {
    this.createWorker = createWorker;
  }

  private getWorker(): WorkerLike {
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

function createStorageClient() {
  const storageRpc = new WorkerRpcClient<StorageRpcMap>(
    () =>
      new Worker(new URL('./storage.worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as WorkerLike
  );
  return {
    init: () => storageRpc.call('init', undefined),
    upsertDocument: (docMeta: StorageRpcMap['upsertDocument']['params']) =>
      storageRpc.call('upsertDocument', docMeta),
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
    getUpcomingVoicePrefetch: (input: StorageRpcMap['getUpcomingVoicePrefetch']['params']) =>
      storageRpc.call('getUpcomingVoicePrefetch', input),
    markAudioCached: (input: StorageRpcMap['markAudioCached']['params']) =>
      storageRpc.call('markAudioCached', input),
    getChapterHotspots: (input: StorageRpcMap['getChapterHotspots']['params']) =>
      storageRpc.call('getChapterHotspots', input),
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
    evictOldAudio: (maxBytes?: number) =>
      mediaRpc.call('evictOldAudio', { maxBytes }),
  };
}

interface GlobalWithMargeClients {
  __margeStorageClient?: ReturnType<typeof createStorageClient>;
  __margeMediaClient?: ReturnType<typeof createMediaClient>;
}

const globalClients = globalThis as unknown as GlobalWithMargeClients;

export const storageClient =
  globalClients.__margeStorageClient ??
  (globalClients.__margeStorageClient = createStorageClient());

export const mediaClient =
  globalClients.__margeMediaClient ??
  (globalClients.__margeMediaClient = createMediaClient());
