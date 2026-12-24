import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKUP_FOLDER,
  clearExpiredBackups,
  expiredBackups,
  KEEP_DAYS,
  listBackups,
  newestBackup,
  type BackupFile,
} from './backups';

const OLD = '1111111111111111';
const NEW = '2222222222222222';

type Item = [key: string, date: string];
const OLD_ITEMS: Item[] = [
  [`${OLD}/snapshots/00000000.snapshot.lz4`, '2026-12-20T10:00:00.000Z'],
  [`${OLD}/wal/00000000_00000000.wal.lz4`, '2026-12-20T10:05:00.000Z'],
];
const NEW_ITEMS: Item[] = [
  [`${NEW}/snapshots/00000000.snapshot.lz4`, '2026-12-21T10:00:00.000Z'],
  [`${NEW}/wal/00000000_00000000.wal.lz4`, '2026-12-21T10:00:01.500Z'],
];

function page(items: Item[], next?: string): string {
  const contents = items.map(
    ([key, date]) =>
      `<Contents><Key>${BACKUP_FOLDER}${key}</Key><Size>9</Size><LastModified>${date}</LastModified></Contents>`
  );
  return (
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${contents.join('')}` +
    `<IsTruncated>${Boolean(next)}</IsTruncated>` +
    `${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}</ListBucketResult>`
  );
}

/** Stands in for R2. Each request takes the next answer. */
let answers: Array<{ status?: number; body: string }>;
let asked: URL[];
let deletions: Array<{ keys: string[]; md5Matches: boolean }>;
let r2: http.Server;
let endpoint: string;

beforeAll(async () => {
  r2 = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '', endpoint);
      asked.push(url);
      if (req.method === 'POST' && url.searchParams.has('delete')) {
        deletions.push({
          keys: [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map(([, key]) => key),
          md5Matches:
            req.headers['content-md5'] === crypto.createHash('md5').update(body).digest('base64'),
        });
      }
      const answer = answers.shift() ?? { status: 500, body: '' };
      res.writeHead(req.headers.authorization ? (answer.status ?? 200) : 403).end(answer.body);
    });
  });
  await new Promise<void>((resolve) => r2.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(r2.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => r2.close(resolve)));
beforeEach(() => {
  answers = [];
  asked = [];
  deletions = [];
});

const store = () => ({ endpoint, bucket: 'books', accessKeyId: 'id', secretAccessKey: 'secret' });
const find = async () => newestBackup(await listBackups(store()));

describe('finding the newest backup', () => {
  it('picks the one saved to last, in one request, whatever the order', async () => {
    answers = [{ body: page([...NEW_ITEMS, ...OLD_ITEMS]) }];
    expect(await find()).toBe(NEW);
    expect(asked).toHaveLength(1);
    expect(asked[0].pathname).toBe('/books');
    expect(asked[0].searchParams.get('prefix')).toBe(BACKUP_FOLDER);
  });

  it('counts later changes to an older backup, as Litestream does', async () => {
    const late: Item = [`${OLD}/wal/00000001_00000000.wal.lz4`, '2026-12-22T10:00:00.000Z'];
    answers = [{ body: page([...OLD_ITEMS, late, ...NEW_ITEMS]) }];
    expect(await find()).toBe(OLD);
  });

  it('reads every page of a long list', async () => {
    answers = [{ body: page(OLD_ITEMS, 'a+b/c=&amp;d') }, { body: page(NEW_ITEMS) }];
    expect(await find()).toBe(NEW);
    expect(asked[1].searchParams.get('continuation-token')).toBe('a+b/c=&d');
  });

  it('says there is none on the very first start', async () => {
    answers = [{ body: page([]) }];
    expect(await find()).toBeNull();
  });

  it.each([
    ['storage refuses', [{ status: 403, body: '' }]],
    ['a later page fails', [{ body: page(OLD_ITEMS, 'more') }, { status: 500, body: '' }]],
    ['the answer is something else', [{ body: '<html>Sorry</html>' }]],
    ['a date is unreadable', [{ body: page([[OLD_ITEMS[0][0], 'soon']]) }]],
    ['the list stops early', [{ body: page(OLD_ITEMS, ' ').replace(/<Next.*Token>/, '') }]],
  ])('fails rather than guess when %s', async (_name, given) => {
    answers = given;
    await expect(find()).rejects.toThrow();
  });

  it('looks where litestream.yml saves', () => {
    const folder = BACKUP_FOLDER.replace(/generations\/$/, '');
    expect(`${/url: s3:\/\/\$\{R2_BUCKET\}\/(\S+)/.exec(readFileSync('litestream.yml', 'utf8'))?.[1]}/`).toBe(folder);
  });
});

const DAY = 24 * 3_600_000;
const TODAY = Date.parse('2026-12-24T12:00:00.000Z');

/** A backup last written this many days ago. */
function backup(letter: string, daysAgo: number, parts = ['snapshots', 'wal']): BackupFile[] {
  const generation = letter.repeat(16);
  return parts.map((part) => ({
    key: `${BACKUP_FOLDER}${generation}/${part}/00000000.${part === 'wal' ? 'wal' : 'snapshot'}.lz4`,
    generation,
    isSnapshot: part === 'snapshots',
    savedAt: TODAY - daysAgo * DAY,
  }));
}
const asItems = (files: BackupFile[]): Item[] =>
  files.map((file) => [
    file.key.slice(BACKUP_FOLDER.length),
    new Date(file.savedAt).toISOString(),
  ]);

describe('clearing expired backups', () => {
  it('picks whole backups past their time and no others', () => {
    const old = [...backup('a', 7.01), ...backup('b', 30)];
    expect(expiredBackups([...backup('c', 0), ...old, ...backup('d', 6.99)])).toEqual(old);
  });

  it('keeps the newest however old it is, and those of the days before it', () => {
    expect(expiredBackups(backup('a', 400))).toEqual([]);
    expect(expiredBackups([...backup('a', 400), ...backup('b', 405)])).toEqual([]);
  });

  it('keeps all of a backup that was still being written in the last days', () => {
    const [snapshot] = backup('a', 20);
    const [, changes] = backup('a', 2);
    expect(expiredBackups([snapshot, changes, ...backup('b', 0)])).toEqual([]);
  });

  it('clears nothing while the newest has no snapshot to restore from', () => {
    expect(expiredBackups([...backup('a', 20), ...backup('b', 0, ['wal'])])).toEqual([]);
  });

  it('has nothing to do without backups', () => {
    expect(expiredBackups([])).toEqual([]);
  });

  it('deletes exactly those, with the checksum storage asks for', async () => {
    const old = backup('a', 9);
    answers = [{ body: page(asItems([...old, ...backup('b', 0)])) }, { body: '<DeleteResult/>' }];
    expect(await clearExpiredBackups(store())).toBe(1);
    expect(deletions).toEqual([{ keys: old.map((file) => file.key), md5Matches: true }]);
  });

  it('asks to delete at most 1000 files at once', async () => {
    const old = Array.from({ length: 1001 }, (_, i) => ({
      ...backup('a', 9)[1],
      key: `${BACKUP_FOLDER}${'a'.repeat(16)}/wal/${i.toString(16).padStart(8, '0')}_00000000.wal.lz4`,
    }));
    answers = [
      { body: page(asItems([...old, ...backup('b', 0)])) },
      { body: '<DeleteResult/>' },
      { body: '<DeleteResult/>' },
    ];
    expect(await clearExpiredBackups(store())).toBe(1);
    expect(deletions.map(({ keys }) => keys.length)).toEqual([1000, 1]);
  });

  it('sends no delete when nothing has expired', async () => {
    answers = [{ body: page(asItems([...backup('a', 3), ...backup('b', 0)])) }];
    expect(await clearExpiredBackups(store())).toBe(0);
    expect(deletions).toEqual([]);
  });

  it('deletes nothing from half a list', async () => {
    answers = [{ body: page(asItems(backup('a', 9)), 'more') }, { status: 500, body: '' }];
    await expect(clearExpiredBackups(store())).rejects.toThrow();
    expect(deletions).toEqual([]);
  });

  it('never names a file that is not a backup', async () => {
    const strange: Item = [`${'a'.repeat(16)}/notes.txt`, '2026-12-01T00:00:00.000Z'];
    answers = [
      { body: page([strange, ...asItems([...backup('a', 9), ...backup('b', 0)])]) },
      { body: '<DeleteResult/>' },
    ];
    await clearExpiredBackups(store());
    expect(deletions[0].keys).toEqual(backup('a', 9).map((file) => file.key));
  });

  it('says so when storage keeps some of them', async () => {
    const refused = '<DeleteResult><Error><Code>AccessDenied</Code></Error></DeleteResult>';
    answers = [
      { body: page(asItems([...backup('a', 9), ...backup('b', 0)])) },
      { body: refused },
    ];
    await expect(clearExpiredBackups(store())).rejects.toThrow('AccessDenied');
  });

  it('keeps them as long as litestream.yml and the privacy page say', () => {
    expect(readFileSync('litestream.yml', 'utf8')).toContain(`retention: ${KEEP_DAYS * 24}h`);
    expect(readFileSync('public/privacy.html', 'utf8')).toContain(
      `We keep backups of our database for ${KEEP_DAYS} days`
    );
  });
});

const hasShell = spawnSync('sh', ['-c', 'exit 0']).status === 0;

// The real script and the real lookup, with a stand-in for Litestream.
describe.skipIf(!hasShell)('restoring the database', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'marge-restore-test-'));
    mkdirSync(path.join(dir, 'bin'));
    copyFileSync('scripts/restore-database.sh', path.join(dir, 'restore-database.sh'));
    buildSync({
      entryPoints: ['server/backupsMain.ts'],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      outfile: path.join(dir, 'backups.mjs'),
    });
    writeFileSync(
      path.join(dir, 'bin', 'litestream'),
      `#!/bin/sh
echo "$*" >> calls.txt
case "$*" in *-generation*) how=$DIRECT ;; *) how=$SEARCH ;; esac
case "$how" in
  works) echo "$*" > db.sqlite ;;
  finds-nothing) ;;
  *) echo half > db.sqlite.tmp; exit 1 ;;
esac
`,
      { mode: 0o755 }
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function restore(direct: string, search: string) {
    const env = {
      ...process.env,
      PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`,
      DB_PATH: 'db.sqlite',
      DIRECT: direct,
      SEARCH: search,
      R2_ENDPOINT: endpoint,
      R2_BUCKET: 'books',
      R2_ACCESS_KEY_ID: 'id',
      R2_SECRET_ACCESS_KEY: 'secret',
    };
    const ok = await new Promise<boolean>((resolve) =>
      execFile('sh', ['restore-database.sh'], { cwd: dir, env }, (error) => resolve(!error))
    );
    const calls = existsSync(path.join(dir, 'calls.txt'))
      ? readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim().split('\n')
      : [];
    return {
      ok,
      restored: existsSync(path.join(dir, 'db.sqlite')),
      calls: calls.map((call) => (call.includes(`-generation ${NEW}`) ? 'newest' : 'search')),
    };
  }

  it('goes straight to the newest backup', async () => {
    answers = [{ body: page([...OLD_ITEMS, ...NEW_ITEMS]) }];
    expect(await restore('works', 'works')).toEqual({ ok: true, restored: true, calls: ['newest'] });
  });

  it.each(['fails', 'finds-nothing'])('searches them all when the newest %s', async (direct) => {
    answers = [{ body: page(NEW_ITEMS) }];
    expect(await restore(direct, 'works')).toEqual({
      ok: true,
      restored: true,
      calls: ['newest', 'search'],
    });
    expect(existsSync(path.join(dir, 'db.sqlite.tmp'))).toBe(false);
  });

  it('searches them all when the list cannot be read', async () => {
    answers = [{ status: 500, body: '' }];
    expect(await restore('works', 'works')).toEqual({ ok: true, restored: true, calls: ['search'] });
  });

  it.each(['fails', 'finds-nothing'])(
    'does not start empty when backups exist and the search %s',
    async (search) => {
      answers = [{ body: page(NEW_ITEMS) }];
      expect(await restore('fails', search)).toMatchObject({ ok: false, restored: false });
    }
  );

  it('does not start empty when storage cannot be reached at all', async () => {
    answers = [{ status: 500, body: '' }];
    expect(await restore('fails', 'fails')).toMatchObject({ ok: false, restored: false });
  });

  it('starts empty the first time, when there is no backup yet', async () => {
    answers = [{ body: page([]) }];
    expect(await restore('works', 'finds-nothing')).toEqual({
      ok: true,
      restored: false,
      calls: ['search'],
    });
  });

  it('leaves a database that is already there alone', async () => {
    writeFileSync(path.join(dir, 'db.sqlite'), 'mine');
    expect(await restore('works', 'works')).toEqual({ ok: true, restored: true, calls: [] });
    expect(readFileSync(path.join(dir, 'db.sqlite'), 'utf8')).toBe('mine');
  });
});
