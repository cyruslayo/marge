import { describe, expect, it } from 'vitest';
import { generateSigningKeyPair, signPayload, verifyPayload } from './signing';

describe('ECDSA P-256 signing', () => {
  it('signs and verifies payloads, and rejects tampered data or wrong keys', async () => {
    const alice = await generateSigningKeyPair();
    const bob = await generateSigningKeyPair();
    expect(alice.fingerprint).toHaveLength(16);

    const payload = { id: 'ann-1', body_text: 'Authentic margin note', created_at: 1700000000000 };
    const sig = await signPayload(alice.privateJwk, payload);

    expect(await verifyPayload(alice.publicJwk, payload, sig)).toBe(true);
    expect(
      await verifyPayload(alice.publicJwk, { ...payload, body_text: 'Tampered note' }, sig)
    ).toBe(false);
    expect(await verifyPayload(bob.publicJwk, payload, sig)).toBe(false);
  });
});
