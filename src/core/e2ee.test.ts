import { describe, expect, it } from 'vitest';
import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
  extractKeyFromHash,
  generateGroupKey,
  importGroupKey,
  isEncryptedEnvelope,
  stripKeyFromHash,
} from './e2ee';

describe('WebCrypto E2EE', () => {
  it('round-trips JSON payloads and rejects a wrong key', async () => {
    const { key, keyB64 } = await generateGroupKey();
    const reimported = await importGroupKey(keyB64);
    const { key: wrongKey } = await generateGroupKey();

    const secret = { body_text: 'Spoiler: he was a ghost all along', author_id: 'ada' };
    const env = await encryptJson(key, secret);
    expect(isEncryptedEnvelope(env)).toBe(true);
    expect(JSON.stringify(env)).not.toContain('Spoiler');

    const decrypted = await decryptJson<typeof secret>(reimported, env);
    expect(decrypted).toEqual(secret);

    await expect(decryptJson(wrongKey, env)).rejects.toThrow();
  });

  it('round-trips binary audio blobs with 12-byte IV prefix', async () => {
    const { key } = await generateGroupKey();
    const plain = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 99, 88, 77, 66]);
    const enc = await encryptBytes(key, plain);
    expect(enc.byteLength).toBeGreaterThan(plain.byteLength + 12);

    const dec = new Uint8Array(await decryptBytes(key, enc));
    expect(Array.from(dec)).toEqual(Array.from(plain));
  });

  it('extracts and strips #k= from URL hashes cleanly', () => {
    const sampleKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    expect(extractKeyFromHash(`#k=${sampleKey}`)).toBe(sampleKey);
    expect(stripKeyFromHash(`#k=${sampleKey}&foo=bar`)).toBe('#foo=bar');
    expect(stripKeyFromHash(`#k=${sampleKey}`)).toBe('');
    expect(extractKeyFromHash('#read/abc')).toBeNull();
  });
});
