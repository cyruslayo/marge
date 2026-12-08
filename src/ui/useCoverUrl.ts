import { useEffect, useState } from 'react';
import { mediaClient } from '../workers/workerClient';

/**
 * Object URLs for cover images, keyed by book and asset. Kept for the page's lifetime: a
 * library is small, and revoking would blank cards that are still on screen.
 */
const urlCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

function cacheKey(ctsHash: string, coverAssetId: string): string {
  return `${ctsHash}\u0000${coverAssetId}`;
}

/** Failures resolve to null and are not cached, so a later render retries. */
export function loadCoverUrl(ctsHash: string, coverAssetId: string): Promise<string | null> {
  const key = cacheKey(ctsHash, coverAssetId);
  const cached = urlCache.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = inflight.get(key);
  if (pending) return pending;

  const request = (async () => {
    try {
      // ingestEpub writes the compiled document (with its asset table) to this path.
      const doc = await mediaClient.readCanonicalDocument(`/docs/${ctsHash}.cts.json`);
      const meta = doc.assets?.[coverAssetId];
      if (!meta) return null;
      const { buffer, mime_type } = await mediaClient.readAssetBlob(meta.opfs_path, meta.mime_type);
      const url = URL.createObjectURL(new Blob([buffer], { type: mime_type }));
      urlCache.set(key, url);
      return url;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, request);
  return request;
}

/** The cover as an object URL, or null while loading, when there is none, or if unreadable. */
export function useCoverUrl(ctsHash: string, coverAssetId: string | null | undefined): string | null {
  const key = coverAssetId ? cacheKey(ctsHash, coverAssetId) : null;
  const [loaded, setLoaded] = useState<{ key: string; url: string | null } | null>(null);

  useEffect(() => {
    if (!coverAssetId) return;
    let cancelled = false;
    void loadCoverUrl(ctsHash, coverAssetId).then((url) => {
      if (!cancelled) setLoaded({ key: cacheKey(ctsHash, coverAssetId), url });
    });
    return () => {
      cancelled = true;
    };
  }, [ctsHash, coverAssetId]);

  if (!key) return null;
  const cached = urlCache.get(key);
  if (cached) return cached;
  return loaded?.key === key ? loaded.url : null;
}
