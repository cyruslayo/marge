/**
 * Client-side WebCrypto AES-GCM end-to-end encryption for zero-knowledge circles.
 * Keys live exclusively in the URL fragment (#k=...) and local SQLite group_keys.
 */

export interface EncryptedEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function generateGroupKey(): Promise<{ key: CryptoKey; keyB64: string }> {
  const key = await globalThis.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', key));
  return { key, keyB64: toBase64Url(raw) };
}

export async function importGroupKey(keyB64: string): Promise<CryptoKey> {
  const raw = fromBase64Url(keyB64.trim());
  if (raw.byteLength !== 32) {
    throw new Error('Invalid E2EE group key length');
  }
  return globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(raw),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export function extractKeyFromHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const k = params.get('k');
  return k && k.length >= 32 ? k : null;
}

export function stripKeyFromHash(hash: string): string {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  params.delete('k');
  const next = params.toString();
  return next ? `#${next}` : '';
}

export function isEncryptedEnvelope(val: unknown): val is EncryptedEnvelope {
  if (!val || typeof val !== 'object') return false;
  const rec = val as Record<string, unknown>;
  return rec.v === 1 && typeof rec.iv === 'string' && typeof rec.ct === 'string';
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<EncryptedEnvelope> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const cipher = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(encoded)
  );
  return {
    v: 1,
    iv: toBase64Url(iv),
    ct: toBase64Url(new Uint8Array(cipher)),
  };
}

export async function decryptJson<T = unknown>(
  key: CryptoKey,
  envelope: EncryptedEnvelope
): Promise<T> {
  const iv = fromBase64Url(envelope.iv);
  const ct = fromBase64Url(envelope.ct);
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(ct)
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

export async function encryptBytes(key: CryptoKey, data: ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plain = data instanceof Uint8Array ? data : new Uint8Array(data);
  const cipher = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(plain)
    )
  );
  const out = new Uint8Array(12 + cipher.byteLength);
  out.set(iv, 0);
  out.set(cipher, 12);
  return out.buffer;
}

export async function decryptBytes(key: CryptoKey, data: ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 13) {
    throw new Error('Encrypted blob too short');
  }
  const iv = bytes.slice(0, 12);
  const ct = bytes.slice(12);
  return globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(ct)
  );
}
