/**
 * Book files for library sync, inside the media worker: packing a book for upload, keeping the
 * parts of an unfinished download, and unpacking a finished one.
 */
import type { CanonicalDocument } from '../core/types';
import {
  assetPathFor,
  buildBookPackage,
  docPathFor,
  hashPackageParts,
  openBookPackage,
  packagedAssetIds,
  sha256Hex,
} from '../core/librarySync/bookPackage';

export interface FileStore {
  /** Null when there is no such file. */
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** Removes a folder and everything in it. Does nothing when it is absent. */
  removeFolder(path: string): Promise<void>;
}

const PARTS_FOLDER = '/library-parts';
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function checkId(id: string): string {
  if (!SAFE_ID.test(id)) throw new Error('Invalid book id');
  return id;
}

function partPath(packageId: string, index: number): string {
  return `${PARTS_FOLDER}/${checkId(packageId)}/${index}`;
}

export async function packBook(
  files: FileStore,
  input: { cts_hash: string; opfs_cts_path: string }
): Promise<{ bytes: Uint8Array; parts: string[] }> {
  const bookJson = await files.read(input.opfs_cts_path);
  if (!bookJson) throw new Error('This book’s file is missing');
  const doc = JSON.parse(new TextDecoder().decode(bookJson)) as CanonicalDocument;
  const assets: Array<{ id: string; bytes: Uint8Array }> = [];
  for (const id of packagedAssetIds(doc)) {
    const bytes = await files.read(assetPathFor(checkId(input.cts_hash), id));
    if (bytes) assets.push({ id, bytes });
  }
  const bytes = buildBookPackage(bookJson, assets);
  return { bytes, parts: await hashPackageParts(bytes) };
}

/** Which parts are already here and intact. */
export async function downloadedParts(
  files: FileStore,
  input: { package_id: string; parts: string[] }
): Promise<number[]> {
  const intact: number[] = [];
  for (const [index, hash] of input.parts.entries()) {
    const bytes = await files.read(partPath(input.package_id, index));
    if (bytes && (await sha256Hex(bytes)) === hash) intact.push(index);
  }
  return intact;
}

export async function savePart(
  files: FileStore,
  input: { package_id: string; index: number; sha256: string; bytes: Uint8Array }
): Promise<void> {
  if ((await sha256Hex(input.bytes)) !== input.sha256) {
    throw new Error('Part of the book did not arrive intact');
  }
  await files.write(partPath(input.package_id, input.index), input.bytes);
}

/**
 * Checks and unpacks a downloaded book. The text is written last, so an interruption leaves
 * images nothing points at rather than a book that opens broken.
 */
export async function unpackBook(
  files: FileStore,
  input: { package_id: string; cts_hash: string; bytes: number; parts: string[] }
): Promise<{
  opfs_cts_path: string;
  total_blocks: number;
  shingle_signature: number[];
}> {
  const ctsHash = checkId(input.cts_hash);
  const whole = new Uint8Array(input.bytes);
  let offset = 0;
  for (const [index, hash] of input.parts.entries()) {
    const bytes = await files.read(partPath(input.package_id, index));
    if (!bytes || (await sha256Hex(bytes)) !== hash || offset + bytes.byteLength > whole.byteLength) {
      throw new Error('The downloaded book is incomplete');
    }
    whole.set(bytes, offset);
    offset += bytes.byteLength;
  }
  if (offset !== whole.byteLength) throw new Error('The downloaded book is incomplete');

  const { doc, bookJson, assets } = openBookPackage(whole, ctsHash);
  for (const asset of assets) await files.write(assetPathFor(ctsHash, asset.id), asset.bytes);
  const opfs_cts_path = docPathFor(ctsHash);
  await files.write(opfs_cts_path, bookJson);
  return {
    opfs_cts_path,
    total_blocks: doc.total_blocks,
    shingle_signature: doc.shingle_signature ?? [],
  };
}

export async function forgetParts(files: FileStore, packageId?: string): Promise<void> {
  await files.removeFolder(packageId ? `${PARTS_FOLDER}/${checkId(packageId)}` : PARTS_FOLDER);
}
