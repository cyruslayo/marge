import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStorageLimit, measureBucket, storageLimitBytes } from './storageLimit';

let server: http.Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
  vi.restoreAllMocks();
});

describe('storage limit', () => {
  it('counts what is in the bucket, backups too, and everything added since', async () => {
    const limit = createStorageLimit({ limitBytes: 100, recorded: () => 10, measure: async () => 60 });
    expect(await limit.reserve(30)).toBe(true);
    expect(await limit.reserve(11)).toBe(false);
    expect(await limit.reserve(10)).toBe(true);
    expect(await limit.reserve(1)).toBe(false);
  });

  it('does not let uploads that arrive together pass the limit', async () => {
    const limit = createStorageLimit({ limitBytes: 100, recorded: () => 0, measure: async () => 0 });
    const answers = await Promise.all(Array.from({ length: 10 }, () => limit.reserve(30)));
    expect(answers.filter(Boolean)).toHaveLength(3);
  });

  it('falls back to its own records, and measures again, when the bucket cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const measure = vi.fn<() => Promise<number>>().mockRejectedValueOnce(new Error('down'));
    measure.mockResolvedValue(95);
    const limit = createStorageLimit({ limitBytes: 100, recorded: () => 80, measure });
    expect(await limit.reserve(30)).toBe(false);
    expect(await limit.reserve(5)).toBe(true);
    expect(await limit.reserve(5)).toBe(false);
  });

  it('treats a missing or mistyped setting as a small limit', () => {
    expect(storageLimitBytes('6')).toBe(6e9);
    for (const bad of [undefined, '', 'lots', '-1', '0']) expect(storageLimitBytes(bad)).toBe(2e9);
  });

  it('adds up a bucket that takes several requests to list', async () => {
    const asked: string[] = [];
    server = http.createServer((req, res) => {
      const token = new URL(req.url!, 'http://x').searchParams.get('continuation-token');
      asked.push(token ?? '');
      res.end(
        token
          ? '<ListBucketResult><Contents><Size>5</Size></Contents></ListBucketResult>'
          : '<ListBucketResult><Contents><Size>10</Size></Contents><Contents><Size>20</Size></Contents><NextContinuationToken>a+b/c=</NextContinuationToken></ListBucketResult>'
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    expect(await measureBucket(`http://127.0.0.1:${port}/bucket`, () => ({}))).toBe(35);
    expect(asked).toEqual(['', 'a+b/c=']);
  });
});
