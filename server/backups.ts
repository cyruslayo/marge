import crypto from 'node:crypto';
import { signR2Request } from './r2Signer';

/** Where litestream.yml keeps the backups of /data/marge.sqlite. */
export const BACKUP_FOLDER = 'backups/marge.sqlite/generations/';
/** The privacy page promises this. */
export const KEEP_DAYS = 7;

const TIMEOUT_MS = 15_000;
/** The most that one delete request may name. */
const DELETE_AT_ONCE = 1000;
const BACKUP_FILE = /^([0-9a-f]{16})\/(snapshots|wal)\/[0-9a-f_]+\.(?:snapshot|wal)\.lz4$/;

export interface BackupStore {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** One file of a backup. A Litestream generation is a snapshot and the changes after it. */
export interface BackupFile {
  key: string;
  generation: string;
  isSnapshot: boolean;
  savedAt: number;
}

function tag(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
}

async function ask(
  store: BackupStore,
  query: Record<string, string>,
  signal: AbortSignal,
  body?: string
): Promise<string> {
  const url = new URL(`${store.endpoint.replace(/\/$/, '')}/${encodeURIComponent(store.bucket)}`);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const method = body === undefined ? 'GET' : 'POST';
  const { Host: _host, ...headers } = signR2Request({
    method,
    url: url.href,
    accessKeyId: store.accessKeyId,
    secretAccessKey: store.secretAccessKey,
    body,
  });
  if (body !== undefined) {
    headers['Content-MD5'] = crypto.createHash('md5').update(body).digest('base64');
  }
  const response = await fetch(url, { method, headers, body, signal });
  if (!response.ok) throw new Error(`Backup storage answered ${response.status}`);
  return response.text();
}

/** Every backup file. Throws rather than return part of the list. */
export async function listBackups(store: BackupStore): Promise<BackupFile[]> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const files: BackupFile[] = [];
  let next: string | undefined;
  do {
    const xml = await ask(
      store,
      {
        'list-type': '2',
        prefix: BACKUP_FOLDER,
        ...(next ? { 'continuation-token': next } : {}),
      },
      signal
    );
    const truncated = tag(xml, 'IsTruncated');
    if (truncated !== 'true' && truncated !== 'false') throw new Error('The list is not readable');

    for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = tag(item, 'Key') ?? '';
      const file = BACKUP_FILE.exec(key.slice(BACKUP_FOLDER.length));
      if (!key.startsWith(BACKUP_FOLDER) || !file) continue;
      const savedAt = Date.parse(tag(item, 'LastModified') ?? '');
      if (Number.isNaN(savedAt)) throw new Error('A backup has no readable date');
      files.push({ key, generation: file[1], isSnapshot: file[2] === 'snapshots', savedAt });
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
  return files;
}

/**
 * The generation holding the latest data, or null when there are no backups.
 *
 * Every start of the server begins a new generation. Litestream finds the latest by asking about
 * each one in turn, about half a second apiece, so every start is slower than the last. This picks
 * the same one from a single list.
 */
export function newestBackup(files: BackupFile[]): string | null {
  let newest: BackupFile | null = null;
  for (const file of files) if (!newest || file.savedAt > newest.savedAt) newest = file;
  return newest?.generation ?? null;
}

/**
 * The files of the generations last written over KEEP_DAYS before the newest backup.
 *
 * Age is counted from the newest backup and not from this computer's clock, so a wrong clock
 * cannot make good backups look old, and the newest is never among them however old it is.
 */
export function expiredBackups(files: BackupFile[]): BackupFile[] {
  const newest = newestBackup(files);
  // Without its snapshot the newest cannot be restored, and an older one may be needed.
  if (!files.some((file) => file.generation === newest && file.isSnapshot)) return [];

  const lastSaved = new Map<string, number>();
  for (const { generation, savedAt } of files) {
    lastSaved.set(generation, Math.max(savedAt, lastSaved.get(generation) ?? 0));
  }
  const oldest = Math.max(...lastSaved.values()) - KEEP_DAYS * 24 * 3_600_000;
  return files.filter((file) => (lastSaved.get(file.generation) as number) < oldest);
}

/**
 * Deletes the expired backups and returns how many generations went. Litestream's own cleaning
 * goes through every generation in turn, and the server is asleep again before it is done.
 */
export async function clearExpiredBackups(store: BackupStore): Promise<number> {
  const expired = expiredBackups(await listBackups(store));
  for (let i = 0; i < expired.length; i += DELETE_AT_ONCE) {
    const objects = expired
      .slice(i, i + DELETE_AT_ONCE)
      .map(({ key }) => `<Object><Key>${key}</Key></Object>`);
    const answer = await ask(
      store,
      { delete: '' },
      AbortSignal.timeout(TIMEOUT_MS),
      `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objects.join('')}</Delete>`
    );
    if (answer.includes('<Error>')) {
      throw new Error(`Some backups were not deleted: ${tag(answer, 'Code') ?? 'no reason given'}`);
    }
  }
  return new Set(expired.map((file) => file.generation)).size;
}
