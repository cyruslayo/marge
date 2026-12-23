/**
 * One book as a single file for syncing: the converted text and its images.
 *
 * Building the same book twice gives the same bytes. An interrupted upload depends on it: the
 * device rebuilds the package and carries on with the parts the server does not have yet.
 */
import { strFromU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type { CanonicalDocument } from '../types';
import { LIBRARY_PART_BYTES, partCountFor } from './protocol';

const BOOK_ENTRY = 'book.json';
const ASSET_FOLDER = 'assets/';
/** Zip files store a time. A fixed one keeps the bytes the same. */
const FIXED_TIME = new Date(2020, 0, 1);
const MAX_UNPACKED_BYTES = 600 * 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/;

export function docPathFor(ctsHash: string): string {
  return `/docs/${ctsHash}.cts.json`;
}

export function assetPathFor(ctsHash: string, assetId: string): string {
  return `/assets/${ctsHash}/${assetId}`;
}

/** Ids of the images the text refers to. An id that could not be a file name is left out. */
export function packagedAssetIds(doc: Pick<CanonicalDocument, 'assets'>): string[] {
  return Object.keys(doc.assets ?? {})
    .filter((id) => SAFE_NAME.test(id))
    .sort();
}

export function buildBookPackage(
  bookJson: Uint8Array,
  assets: ReadonlyArray<{ id: string; bytes: Uint8Array }>
): Uint8Array {
  const entries: Zippable = { [BOOK_ENTRY]: [bookJson, { level: 6, mtime: FIXED_TIME }] };
  for (const asset of [...assets].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    // Images are compressed already.
    entries[`${ASSET_FOLDER}${asset.id}`] = [asset.bytes, { level: 0, mtime: FIXED_TIME }];
  }
  return zipSync(entries);
}

export interface OpenedBookPackage {
  doc: CanonicalDocument;
  bookJson: Uint8Array;
  assets: Array<{ id: string; bytes: Uint8Array }>;
}

/** Throws unless the package holds exactly the expected book. */
export function openBookPackage(bytes: Uint8Array, ctsHash: string): OpenedBookPackage {
  let unpacked = 0;
  const entries = unzipSync(bytes, {
    filter(file) {
      unpacked += file.originalSize;
      if (unpacked > MAX_UNPACKED_BYTES) throw new Error('The downloaded book is too large');
      return true;
    },
  });
  const bookJson = entries[BOOK_ENTRY];
  if (!bookJson) throw new Error('The downloaded book is incomplete');
  const doc = JSON.parse(strFromU8(bookJson)) as CanonicalDocument;
  if (doc.cts_hash !== ctsHash || !Array.isArray(doc.blocks)) {
    throw new Error('The downloaded file is a different book');
  }
  // Names come from the book itself and are checked, so an entry cannot choose where it lands.
  const assets = packagedAssetIds(doc).flatMap((id) => {
    const data = entries[`${ASSET_FOLDER}${id}`];
    return data ? [{ id, bytes: data }] : [];
  });
  return { doc, bookJson, assets };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function packagePart(bytes: Uint8Array, index: number): Uint8Array {
  return bytes.subarray(index * LIBRARY_PART_BYTES, (index + 1) * LIBRARY_PART_BYTES);
}

export async function hashPackageParts(bytes: Uint8Array): Promise<string[]> {
  const hashes: string[] = [];
  for (let i = 0; i < partCountFor(bytes.byteLength); i++) {
    hashes.push(await sha256Hex(packagePart(bytes, i)));
  }
  return hashes;
}
