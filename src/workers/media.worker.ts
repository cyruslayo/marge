import { compileEpubPackage, type ExtractedAsset } from '../core/epubCompiler';
import {
  compileDocxDocument,
  compilePdfDocument,
  compileTextDocument,
} from '../core/documentCompilers';
import type { CanonicalDocument } from '../core/types';
import type {
  DocumentFormat,
  IngestEpubResult,
  MediaRpcMap,
  RpcRequest,
  RpcResponse,
} from './rpcTypes';
import {
  downloadedParts,
  forgetParts,
  packBook,
  savePart,
  unpackBook,
  type FileStore,
} from './libraryFiles';
import { saveSyncedCover, shrinkCover } from './libraryCover';
import { splitOpfsPath } from './opfsPath';

interface SyncAccessHandleLike {
  getSize(): number;
  truncate(newSize: number): void;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

interface WorkerFileHandleLike extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandleLike>;
}

interface DirHandleWithValues extends FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

const textEncoder = new TextEncoder();
const writeLocks = new Map<string, Promise<unknown>>();

async function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(path) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  writeLocks.set(path, next);
  try {
    return await next;
  } finally {
    if (writeLocks.get(path) === next) {
      writeLocks.delete(path);
    }
  }
}

function postRpcResponse(response: RpcResponse, transfer: Transferable[] = []): void {
  (
    globalThis as unknown as {
      postMessage(data: unknown, transfer?: Transferable[]): void;
    }
  ).postMessage(response, transfer);
}

async function getDirectory(
  dirs: string[],
  create: boolean
): Promise<FileSystemDirectoryHandle> {
  if (!navigator?.storage?.getDirectory) {
    throw new Error('OPFS (navigator.storage.getDirectory) is unavailable in this environment');
  }
  let dir = await navigator.storage.getDirectory();
  for (const segment of dirs) {
    dir = await dir.getDirectoryHandle(segment, { create });
  }
  return dir;
}

async function writeOpfsBytes(opfsPath: string, data: Uint8Array): Promise<void> {
  return withFileLock(opfsPath, async () => {
    const { dirs, fileName } = splitOpfsPath(opfsPath);
    const dir = await getDirectory(dirs, true);
    const fileHandle = (await dir.getFileHandle(fileName, {
      create: true,
    })) as WorkerFileHandleLike;
    const accessHandle = await fileHandle.createSyncAccessHandle();
    try {
      accessHandle.truncate(0);
      if (data.byteLength > 0) {
        accessHandle.write(data, { at: 0 });
      }
      accessHandle.flush();
    } finally {
      accessHandle.close();
    }
  });
}

function isNotFound(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'NotFoundError';
}

/** Removes a file, or a whole directory when `recursive`. Rejects NotFoundError when absent. */
async function removeOpfsEntry(opfsPath: string, recursive: boolean): Promise<void> {
  const { dirs, fileName } = splitOpfsPath(opfsPath);
  await withFileLock(opfsPath, async () => {
    const dir = await getDirectory(dirs, false);
    await dir.removeEntry(fileName, { recursive });
  });
}

async function getOpfsFile(opfsPath: string): Promise<File> {
  const { dirs, fileName } = splitOpfsPath(opfsPath);
  const dir = await getDirectory(dirs, false);
  const fileHandle = await dir.getFileHandle(fileName, {
    create: false,
  });
  return fileHandle.getFile();
}

const opfsFiles: FileStore = {
  async read(path) {
    try {
      return new Uint8Array(await (await getOpfsFile(path)).arrayBuffer());
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  },
  write: writeOpfsBytes,
  async removeFolder(path) {
    try {
      await removeOpfsEntry(path, true);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  },
};

function detectDocumentFormat(filename: string): DocumentFormat {
  const extension = filename.toLowerCase().split('.').pop() ?? '';
  switch (extension) {
    case 'epub':
      return 'epub';
    case 'pdf':
      return 'pdf';
    case 'docx':
      return 'docx';
    case 'md':
    case 'markdown':
      return 'md';
    case 'txt':
    case 'text':
      return 'txt';
    default:
      throw new Error(
        `Unsupported file type “.${extension}”. Import an EPUB, PDF, DOCX, Markdown, or TXT file.`
      );
  }
}

async function compileDocumentBytes(
  bytes: Uint8Array,
  filename: string
): Promise<{ doc: CanonicalDocument; assets: ExtractedAsset[] }> {
  const format = detectDocumentFormat(filename);
  if (format === 'epub') return compileEpubPackage(bytes);
  if (format === 'pdf') return { doc: await compilePdfDocument(bytes, filename), assets: [] };
  if (format === 'docx') return { doc: await compileDocxDocument(bytes, filename), assets: [] };
  return { doc: await compileTextDocument(bytes, filename, format), assets: [] };
}

/** Write a compiled document (and its assets) to OPFS exactly like an EPUB import. */
async function persistCanonicalDocument(
  doc: CanonicalDocument,
  assets: ExtractedAsset[]
): Promise<IngestEpubResult> {
  for (const asset of assets) {
    await writeOpfsBytes(asset.opfs_path, asset.bytes);
    if (
      typeof createImageBitmap === 'function' &&
      asset.mime_type !== 'image/svg+xml'
    ) {
      try {
        const copy = new Uint8Array(asset.bytes.byteLength);
        copy.set(asset.bytes);
        const bitmap = await createImageBitmap(
          new Blob([copy.buffer], { type: asset.mime_type })
        );
        const meta = doc.assets?.[asset.id];
        if (meta) {
          meta.width = bitmap.width;
          meta.height = bitmap.height;
        }
        for (const block of doc.blocks) {
          if (block.kind === 'image' && block.image?.asset_id === asset.id) {
            block.image.width = bitmap.width;
            block.image.height = bitmap.height;
          }
        }
        bitmap.close();
      } catch {
        // Ignore corrupt or unsupported image decoding
      }
    }
  }

  const opfs_cts_path = `/docs/${doc.cts_hash}.cts.json`;
  const encoded = textEncoder.encode(JSON.stringify(doc));
  await writeOpfsBytes(opfs_cts_path, encoded);

  return {
    cts_hash: doc.cts_hash,
    title: doc.title,
    total_blocks: doc.total_blocks,
    shingle_signature: doc.shingle_signature,
    opfs_cts_path,
    author: doc.author,
    language: doc.language,
    cover_asset_id: doc.cover_asset_id,
  };
}

async function handleRpc<M extends keyof MediaRpcMap>(
  method: M,
  params: MediaRpcMap[M]['params']
): Promise<{ result: MediaRpcMap[M]['result']; transfer: Transferable[] }> {
  switch (method) {
    case 'ingestDocument': {
      const { bytes, filename } = params as MediaRpcMap['ingestDocument']['params'];
      const { doc, assets } = await compileDocumentBytes(bytes, filename);
      return { result: await persistCanonicalDocument(doc, assets), transfer: [] };
    }

    case 'ingestEpub': {
      const { epubBytes } = params as MediaRpcMap['ingestEpub']['params'];
      const { doc, assets } = await compileEpubPackage(epubBytes);
      return { result: await persistCanonicalDocument(doc, assets), transfer: [] };
    }

    case 'readCanonicalDocument': {
      const { opfs_cts_path } = params as MediaRpcMap['readCanonicalDocument']['params'];
      const file = await getOpfsFile(opfs_cts_path);
      const text = await file.text();
      const doc = JSON.parse(text) as CanonicalDocument;
      return { result: doc, transfer: [] };
    }

    case 'writeAudioBlob': {
      const { annotation_id, buffer } = params as MediaRpcMap['writeAudioBlob']['params'];
      const safeId = annotation_id.replace(/[^a-zA-Z0-9_-]/g, '_');
      const audio_opfs_path = `/audio/${safeId}.opus`;
      await writeOpfsBytes(audio_opfs_path, new Uint8Array(buffer));
      return { result: { audio_opfs_path }, transfer: [] };
    }

    case 'readAudioBlob': {
      const { audio_opfs_path } = params as MediaRpcMap['readAudioBlob']['params'];
      const file = await getOpfsFile(audio_opfs_path);
      const buffer = await file.arrayBuffer();
      return { result: { buffer }, transfer: [buffer] };
    }

    case 'deleteAudioBlob': {
      const { audio_opfs_path } = params as MediaRpcMap['deleteAudioBlob']['params'];
      await withFileLock(audio_opfs_path, async () => {
        const { dirs, fileName } = splitOpfsPath(audio_opfs_path);
        const dir = await getDirectory(dirs, false);
        await dir.removeEntry(fileName);
      });
      return { result: { ok: true }, transfer: [] };
    }

    case 'deleteDocumentFiles': {
      const { cts_hash, opfs_cts_path, audio_paths } =
        params as MediaRpcMap['deleteDocumentFiles']['params'];
      if (!/^[A-Za-z0-9_-]+$/.test(cts_hash)) throw new Error('Invalid book id');
      const failed: string[] = [];
      const files = [opfs_cts_path ?? `/docs/${cts_hash}.cts.json`, ...audio_paths];
      for (const path of files) {
        try {
          await removeOpfsEntry(path, false);
        } catch (err) {
          if (!isNotFound(err)) failed.push(path);
        }
      }
      // The book's images and other assets all live under one directory.
      try {
        await removeOpfsEntry(`/assets/${cts_hash}`, true);
      } catch (err) {
        if (!isNotFound(err)) failed.push(`/assets/${cts_hash}`);
      }
      return { result: { ok: failed.length === 0, failed }, transfer: [] };
    }

    case 'readAssetBlob': {
      const { opfs_path, mime_type } = params as MediaRpcMap['readAssetBlob']['params'];
      const file = await getOpfsFile(opfs_path);
      const buffer = await file.arrayBuffer();
      return { result: { buffer, mime_type }, transfer: [buffer] };
    }

    case 'writeCoverImage': {
      const { cts_hash, bytes, mime_type } = params as MediaRpcMap['writeCoverImage']['params'];
      if (!/^[A-Za-z0-9_-]+$/.test(cts_hash)) throw new Error('Invalid book id');
      const extensions: Record<string, string> = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
      };
      const extension = extensions[mime_type];
      if (!extension) throw new Error('Covers must be a JPG, PNG, or WebP image.');
      const asset_id = `cover-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extension}`;
      const opfs_path = `/assets/${cts_hash}/${asset_id}`;
      await writeOpfsBytes(opfs_path, bytes);
      return { result: { asset_id, opfs_path, mime_type }, transfer: [] };
    }

    case 'evictOldAudio': {
      const { maxBytes = 150 * 1024 * 1024 } =
        (params as MediaRpcMap['evictOldAudio']['params']) ?? {};

      let audioDir: DirHandleWithValues;
      try {
        audioDir = (await getDirectory(['audio'], false)) as DirHandleWithValues;
      } catch {
        return { result: { deletedFiles: [], remainingBytes: 0 }, transfer: [] };
      }

      const entries: Array<{ name: string; size: number; lastModified: number }> = [];
      for await (const [name, handle] of audioDir.entries()) {
        if (handle.kind !== 'file') continue;
        const file = await (handle as FileSystemFileHandle).getFile();
        entries.push({
          name,
          size: file.size,
          lastModified: file.lastModified,
        });
      }

      let totalBytes = entries.reduce((acc, item) => acc + item.size, 0);
      if (totalBytes <= maxBytes) {
        return { result: { deletedFiles: [], remainingBytes: totalBytes }, transfer: [] };
      }

      // Evict oldest files first until totalBytes <= maxBytes
      entries.sort((a, b) => a.lastModified - b.lastModified);
      const deletedFiles: string[] = [];

      for (const entry of entries) {
        if (totalBytes <= maxBytes) break;
        await audioDir.removeEntry(entry.name);
        deletedFiles.push(`/audio/${entry.name}`);
        totalBytes -= entry.size;
      }

      return {
        result: { deletedFiles, remainingBytes: totalBytes },
        transfer: [],
      };
    }

    case 'packBook': {
      const packed = await packBook(opfsFiles, params as MediaRpcMap['packBook']['params']);
      return { result: packed, transfer: [packed.bytes.buffer as ArrayBuffer] };
    }

    case 'makeCover':
      return {
        result: await shrinkCover(opfsFiles, params as MediaRpcMap['makeCover']['params']),
        transfer: [],
      };

    case 'saveCover': {
      await saveSyncedCover(opfsFiles, params as MediaRpcMap['saveCover']['params']);
      return { result: undefined, transfer: [] };
    }

    case 'downloadedParts':
      return {
        result: await downloadedParts(opfsFiles, params as MediaRpcMap['downloadedParts']['params']),
        transfer: [],
      };

    case 'savePart': {
      await savePart(opfsFiles, params as MediaRpcMap['savePart']['params']);
      return { result: undefined, transfer: [] };
    }

    case 'unpackBook':
      return {
        result: await unpackBook(opfsFiles, params as MediaRpcMap['unpackBook']['params']),
        transfer: [],
      };

    case 'forgetParts': {
      const { package_id } = params as MediaRpcMap['forgetParts']['params'];
      await forgetParts(opfsFiles, package_id);
      return { result: undefined, transfer: [] };
    }

    default:
      throw new Error(`Unknown media RPC method: ${String(method)}`);
  }
}

addEventListener('message', async (event: MessageEvent<RpcRequest>) => {
  const req = event.data;
  if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') {
    return;
  }

  try {
    const { result, transfer } = await handleRpc(
      req.method as keyof MediaRpcMap,
      req.params as never
    );
    postRpcResponse({ id: req.id, ok: true, result }, transfer);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    postRpcResponse({
      id: req.id,
      ok: false,
      error: { message: error.message, stack: error.stack },
    });
  }
});
