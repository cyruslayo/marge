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

/** Reader-chosen covers live under the book's asset folder, named `cover-*.png|jpg|webp`. */
const CUSTOM_COVER_ID = /^cover-[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i;

function customCoverSource(
  ctsHash: string,
  coverAssetId: string
): { opfs_path: string; mime_type: string } | null {
  if (!CUSTOM_COVER_ID.test(coverAssetId)) return null;
  const extension = coverAssetId.toLowerCase().split('.').pop();
  const mime_type =
    extension === 'png'
      ? 'image/png'
      : extension === 'webp'
        ? 'image/webp'
        : 'image/jpeg';
  return { opfs_path: `/assets/${ctsHash}/${coverAssetId}`, mime_type };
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
      let meta: { opfs_path: string; mime_type: string } | null = null;
      try {
        const doc = await mediaClient.readCanonicalDocument(`/docs/${ctsHash}.cts.json`);
        meta = doc.assets?.[coverAssetId] ?? null;
      } catch {
        // A custom cover may still be readable even if the compiled document is not.
        meta = null;
      }
      const source = meta ?? customCoverSource(ctsHash, coverAssetId);
      if (!source) return null;
      const { buffer, mime_type } = await mediaClient.readAssetBlob(source.opfs_path, source.mime_type);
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
