/**
 * Keeps stored files inside what the $5 Cloudflare plan includes. R2 has no spending limit of its
 * own. The whole bucket counts, database backups included, because Cloudflare bills them alike.
 */
const GB = 1e9;
/** A missing or mistyped setting must never mean "no limit". */
const FALLBACK_GB = 2;

export function storageLimitBytes(setting: string | undefined): number {
  const gb = Number(setting);
  return (setting && Number.isFinite(gb) && gb > 0 ? gb : FALLBACK_GB) * GB;
}

export interface StorageLimit {
  /** Sets room aside for new bytes. False when there is none. */
  reserve(bytes: number): Promise<boolean>;
}

export function createStorageLimit(config: {
  limitBytes: number;
  /** Bytes the database knows about. */
  recorded(): number;
  /** Bytes in the bucket. Null without a bucket. */
  measure: (() => Promise<number>) | null;
}): StorageLimit {
  const { limitBytes, recorded, measure } = config;
  let measured: Promise<number | null> | null = null;
  // Never given back when a file is deleted. The next start measures again.
  let added = 0;

  function measureOnce(): Promise<number | null> {
    measured ??= (measure ? measure() : Promise.resolve(null)).catch((err: unknown) => {
      console.warn('[marge-server] Could not measure stored files:', err);
      measured = null;
      return null;
    });
    return measured;
  }

  return {
    async reserve(bytes) {
      const stored = await measureOnce();
      const used = Math.max(recorded(), (stored ?? 0) + added);
      if (used + bytes > limitBytes) return false;
      added += bytes;
      return true;
    },
  };
}

/** Adds up every object in a bucket, 1,000 to a request. */
export async function measureBucket(
  bucketUrl: string,
  headers: (url: string) => Record<string, string>
): Promise<number> {
  let total = 0;
  let next: string | null = null;
  do {
    const url = new URL(bucketUrl);
    url.searchParams.set('list-type', '2');
    if (next) url.searchParams.set('continuation-token', next);
    const res = await fetch(url, { headers: headers(url.toString()) });
    if (!res.ok) throw new Error(`Listing the bucket failed (${res.status})`);
    const xml = await res.text();
    for (const match of xml.matchAll(/<Size>(\d+)<\/Size>/g)) total += Number(match[1]);
    const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
    next = token ? token.replace(/&amp;/g, '&') : null;
  } while (next);
  return total;
}
