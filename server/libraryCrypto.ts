/**
 * Encryption for synced libraries.
 *
 * Each reader has a random 256-bit key. It is stored only wrapped by the master key, which is a
 * deployment secret and never reaches the database or its backups. Records and book parts are
 * sealed with the reader's key, and each is bound to the place it belongs, so a stored value
 * copied into another row or another reader's library does not open.
 */
import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export class LibraryKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryKeyError';
  }
}

/** Reads the master key (32 bytes, base64 or hex). Null when unset. Throws when it is malformed. */
export function parseMasterKey(raw: string | null | undefined): Buffer | null {
  const text = raw?.trim();
  if (!text) return null;
  const key = /^[0-9a-f]{64}$/i.test(text)
    ? Buffer.from(text, 'hex')
    : Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (key.byteLength !== KEY_BYTES) {
    throw new LibraryKeyError('LIBRARY_MASTER_KEY must be 32 bytes, as base64 or hex');
  }
  return key;
}

/** iv | tag | ciphertext */
export function seal(key: Buffer, plain: Uint8Array, context: string): Buffer {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Throws when the key, the context or a single byte is wrong. */
export function unseal(key: Buffer, sealed: Uint8Array, context: string): Buffer {
  const data = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  if (data.byteLength < IV_BYTES + TAG_BYTES) throw new Error('Sealed value is too short');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, data.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(data.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

export function createReaderKey(): Buffer {
  return crypto.randomBytes(KEY_BYTES);
}

function wrapContext(userId: string): string {
  return `marge-library-key|${userId}`;
}

export function wrapReaderKey(master: Buffer, readerKey: Buffer, userId: string): Buffer {
  return seal(master, readerKey, wrapContext(userId));
}

/**
 * Opens a reader's key. A failure means the master key is not the one that wrapped it. The caller
 * must report that and stop: writing a new key over it would lose the reader's library for good.
 */
export function unwrapReaderKey(master: Buffer, wrapped: Uint8Array, userId: string): Buffer {
  try {
    return unseal(master, wrapped, wrapContext(userId));
  } catch {
    throw new LibraryKeyError('This library key cannot be opened with the current master key');
  }
}

/** A stable name for a record that does not reveal which book it is about. */
export function recordName(readerKey: Buffer, kind: string, id: string): string {
  const nameKey = crypto.createHmac('sha256', readerKey).update('marge-library-names').digest();
  return crypto.createHmac('sha256', nameKey).update(`${kind}\n${id}`).digest('base64url');
}
