/** Small cover pictures, so a book shows its cover before it has been downloaded. */
import { assetPathFor } from '../core/librarySync/bookPackage';
import type { CoverRecord } from '../core/librarySync/records';
import type { CanonicalDocument } from '../core/types';
import type { FileStore } from './libraryFiles';

const COVER_WIDTH = 480;
/** Small enough to send as it is. */
const KEEP_BYTES = 120 * 1024;
/** Covers the reader picked are files of their own; see writeCoverImage. */
const CHOSEN_COVER = /^cover-[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i;
const PICTURE = /^image\/(jpeg|png|webp)$/;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function mimeFromName(name: string): string {
  if (/\.png$/i.test(name)) return 'image/png';
  return /\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg';
}

async function shrink(bytes: Uint8Array, mime: string): Promise<Uint8Array | null> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function') return null;
  const image = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
  try {
    const scale = Math.min(1, COVER_WIDTH / image.width);
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale))
    );
    const context = canvas.getContext('2d');
    if (!context) return null;
    // JPEG has no transparency; without this, clear areas turn black.
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    image.close();
  }
}

export async function shrinkCover(
  files: FileStore,
  input: { cts_hash: string; opfs_cts_path: string; asset_id: string }
): Promise<CoverRecord | null> {
  let mime = mimeFromName(input.asset_id);
  if (!CHOSEN_COVER.test(input.asset_id)) {
    const text = await files.read(input.opfs_cts_path);
    if (!text) return null;
    const doc = JSON.parse(new TextDecoder().decode(text)) as CanonicalDocument;
    const asset = doc.assets?.[input.asset_id];
    if (!asset) return null;
    mime = asset.mime_type;
  }
  const bytes = await files.read(assetPathFor(input.cts_hash, input.asset_id));
  if (!bytes) return null;
  if (bytes.byteLength <= KEEP_BYTES && PICTURE.test(mime)) {
    return { asset_id: input.asset_id, mime_type: mime, data_b64: toBase64(bytes) };
  }
  const small = await shrink(bytes, mime);
  return (
    small && { asset_id: input.asset_id, mime_type: 'image/jpeg', data_b64: toBase64(small) }
  );
}

/** Only a cover the reader chose needs saving: the book brings its own. */
export async function saveSyncedCover(
  files: FileStore,
  input: { cts_hash: string; cover: CoverRecord }
): Promise<void> {
  const { cts_hash, cover } = input;
  if (!CHOSEN_COVER.test(cover.asset_id) || !/^[A-Za-z0-9_-]+$/.test(cts_hash)) return;
  const path = assetPathFor(cts_hash, cover.asset_id);
  if (await files.read(path)) return;
  await files.write(path, fromBase64(cover.data_b64));
}
