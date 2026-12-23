import { execFile, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_FOLDER, newestBackup } from './newestBackup';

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
let r2: http.Server;
let endpoint: string;

beforeAll(async () => {
  r2 = http.createServer((req, res) => {
    asked.push(new URL(req.url ?? '', endpoint));
    const answer = answers.shift() ?? { status: 500, body: '' };
    res.writeHead(req.headers.authorization ? (answer.status ?? 200) : 403).end(answer.body);
  });
  await new Promise<void>((resolve) => r2.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(r2.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => r2.close(resolve)));
beforeEach(() => {
  answers = [];
  asked = [];
});

const find = () =>
  newestBackup({ endpoint, bucket: 'books', accessKeyId: 'id', secretAccessKey: 'secret' });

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

const hasShell = spawnSync('sh', ['-c', 'exit 0']).status === 0;

// The real script and the real lookup, with a stand-in for Litestream.
describe.skipIf(!hasShell)('restoring the database', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'marge-restore-test-'));
    mkdirSync(path.join(dir, 'bin'));
    copyFileSync('scripts/restore-database.sh', path.join(dir, 'restore-database.sh'));
    buildSync({
      entryPoints: ['server/newestBackupMain.ts'],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      outfile: path.join(dir, 'newest-backup.mjs'),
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
