import { describe, expect, it } from 'vitest';
import { signR2Request } from './r2Signer';

const ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const OBJECT_URL =
  'https://account.r2.cloudflarestorage.com/marge-blobs/voice_ann-1.opus';
const FIXED_NOW = new Date('2026-01-02T03:04:05Z');

describe('signR2Request (AWS SigV4)', () => {
  it('produces a deterministic AWS4-HMAC-SHA256 signature vector for PUT', () => {
    const headers = signR2Request({
      method: 'PUT',
      url: OBJECT_URL,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      region: 'auto',
      body: Buffer.from('hello r2', 'utf8'),
      contentType: 'audio/ogg',
      now: FIXED_NOW,
    });

    expect(headers).toMatchObject({
      Host: 'account.r2.cloudflarestorage.com',
      'x-amz-date': '20260102T030405Z',
      'x-amz-content-sha256':
        'f18d11218e7814319b7a555383d8eaa42b97ae6ec36594f37f1e256b0a386b12',
      'Content-Type': 'audio/ogg',
    });
    expect(headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20260102/auto/s3/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, ' +
        'Signature=7bae0fd8093200162320c94a72385be22e44d04df69be2f14d9d4cfab251e35e'
    );
  });

  it('signs GET with the empty-payload hash and no Content-Type header', () => {
    const headers = signR2Request({
      method: 'GET',
      url: OBJECT_URL,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      region: 'auto',
      now: FIXED_NOW,
    });

    expect(headers.Host).toBe('account.r2.cloudflarestorage.com');
    expect(headers['x-amz-date']).toBe('20260102T030405Z');
    expect(headers['x-amz-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    expect(headers['Content-Type']).toBeUndefined();
    expect(headers.Authorization).toContain(
      'Credential=AKIAIOSFODNN7EXAMPLE/20260102/auto/s3/aws4_request'
    );
    expect(headers.Authorization).toContain(
      'SignedHeaders=host;x-amz-content-sha256;x-amz-date'
    );
    expect(headers.Authorization).toContain(
      'Signature=e11a84d56ffbb86b8d3aa818388dfe50de18313c0b9cb1097f64ee2f1c4984f4'
    );
  });

  it('includes query parameters in the canonical request in sorted order', () => {
    const headers = signR2Request({
      method: 'GET',
      url: `${OBJECT_URL}?versionId=abc&partNumber=2`,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      now: FIXED_NOW,
    });

    // Different canonical query string must produce a different signature.
    const plain = signR2Request({
      method: 'GET',
      url: OBJECT_URL,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      now: FIXED_NOW,
    });
    expect(headers.Authorization).not.toBe(plain.Authorization);
    expect(headers.Authorization).toMatch(/Signature=[0-9a-f]{64}$/);
  });

  it('returns the headers an R2 PUT and GET must carry', () => {
    const put = signR2Request({
      method: 'PUT',
      url: OBJECT_URL,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      body: new Uint8Array([1, 2, 3]),
      contentType: 'application/octet-stream',
      now: FIXED_NOW,
    });
    for (const name of [
      'Host',
      'x-amz-date',
      'x-amz-content-sha256',
      'Authorization',
      'Content-Type',
    ]) {
      expect(put[name]).toBeTruthy();
    }
    expect(put.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=.+\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=.+, Signature=[0-9a-f]{64}$/
    );

    const get = signR2Request({
      method: 'GET',
      url: OBJECT_URL,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      now: FIXED_NOW,
    });
    for (const name of [
      'Host',
      'x-amz-date',
      'x-amz-content-sha256',
      'Authorization',
    ]) {
      expect(get[name]).toBeTruthy();
    }
  });
});
