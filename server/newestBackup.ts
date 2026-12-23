import { signR2Request } from './r2Signer';

/** Where litestream.yml keeps the backups of /data/marge.sqlite. */
export const BACKUP_FOLDER = 'backups/marge.sqlite/generations/';

const TIMEOUT_MS = 15_000;

export interface BackupStore {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

function tag(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
}

/**
 * The Litestream generation holding the latest data, or null when there are no backups.
 *
 * Every start of the server begins a new generation. Litestream finds the latest by asking about
 * each one in turn, about half a second apiece, so every start is slower than the last. This picks
 * the same one from a single list. It throws rather than guess from part of the list.
 */
export async function newestBackup(
  store: BackupStore,
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let newest: { generation: string; savedAt: number } | null = null;
  let next: string | undefined;
  do {
    const url = new URL(
      `${store.endpoint.replace(/\/$/, '')}/${encodeURIComponent(store.bucket)}`
    );
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', BACKUP_FOLDER);
    if (next) url.searchParams.set('continuation-token', next);
    const { Host: _host, ...headers } = signR2Request({
      method: 'GET',
      url: url.href,
      accessKeyId: store.accessKeyId,
      secretAccessKey: store.secretAccessKey,
    });
    const response = await fetcher(url, { headers, signal });
    if (!response.ok) throw new Error(`Listing the backups failed with ${response.status}`);
    const xml = await response.text();
    const truncated = tag(xml, 'IsTruncated');
    if (truncated !== 'true' && truncated !== 'false') throw new Error('The list is not readable');

    for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = tag(item, 'Key') ?? '';
      const generation = /^([0-9a-f]{16})\//.exec(key.slice(BACKUP_FOLDER.length))?.[1];
      if (!key.startsWith(BACKUP_FOLDER) || !generation) continue;
      const savedAt = Date.parse(tag(item, 'LastModified') ?? '');
      if (Number.isNaN(savedAt)) throw new Error('A backup has no readable date');
      if (!newest || savedAt > newest.savedAt) newest = { generation, savedAt };
    }

    next = tag(xml, 'NextContinuationToken')
      ?.replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/&amp;/g, '&');
    if (truncated === 'true' && !next) throw new Error('The list stops before its end');
    if (truncated === 'false') next = undefined;
  } while (next);
  return newest?.generation ?? null;
}
