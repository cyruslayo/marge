import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultServerDbPath } from './db';

describe('defaultServerDbPath', () => {
  it('uses DB_PATH so the container database is the one Litestream replicates', () => {
    expect(defaultServerDbPath({ DB_PATH: '/data/marge.sqlite' })).toBe(
      path.resolve('/data/marge.sqlite')
    );
  });

  it('falls back to the local dev file when DB_PATH is unset or blank', () => {
    const local = path.resolve(process.cwd(), 'server/marge-server.db');
    expect(defaultServerDbPath({})).toBe(local);
    expect(defaultServerDbPath({ DB_PATH: '   ' })).toBe(local);
  });
});
