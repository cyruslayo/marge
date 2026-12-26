// @vitest-environment happy-dom
/** Opening the app must not wake the server just to hear that nothing changed. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getMe, isAccountCheckDue, refreshBlockedUsers } from './syncClient';

let user: { id: string } | null;
let blocksUp: boolean;
const asked = vi.fn((_url: string) => {});

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  user = null;
  blocksUp = true;
  asked.mockClear();
  vi.stubGlobal('fetch', async (url: string) => {
    asked(String(url));
    if (String(url).endsWith('/me')) return Response.json({ user, entitlements: { tier: 'free' } });
    if (!blocksUp) throw new TypeError('Failed to fetch');
    return Response.json({ blocked_user_ids: ['pest'] });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const later = (hours: number) => vi.advanceTimersByTime(hours * 3_600_000);

it.each([null, { id: 'ada' }])('checks the account twice a day at most (%o)', async (who) => {
  user = who;
  expect(isAccountCheckDue()).toBe(true);
  await getMe();
  expect(isAccountCheckDue()).toBe(false);
  later(12);
  expect(isAccountCheckDue()).toBe(true);
});

it('never asks for a guest’s block list', async () => {
  window.localStorage.setItem('marge:blocked-user-ids', '["kept"]');
  await getMe();
  asked.mockClear();
  expect(await refreshBlockedUsers()).toEqual(['kept']);
  expect(asked).not.toHaveBeenCalled();
});

it('asks once for every thread on the page, then again after half a day or for another account', async () => {
  user = { id: 'ada' };
  await getMe();
  asked.mockClear();
  await Promise.all([refreshBlockedUsers(), refreshBlockedUsers()]);
  expect(await refreshBlockedUsers()).toEqual(['pest']);
  expect(asked).toHaveBeenCalledTimes(1);
  later(12);
  await refreshBlockedUsers();
  expect(asked).toHaveBeenCalledTimes(2);
  user = { id: 'ben' };
  await getMe();
  asked.mockClear();
  await refreshBlockedUsers();
  expect(asked).toHaveBeenCalledTimes(1);
});

it('asks again soon when the list could not be fetched', async () => {
  user = { id: 'ada' };
  await getMe();
  blocksUp = false;
  await expect(refreshBlockedUsers()).rejects.toThrow();
  blocksUp = true;
  expect(await refreshBlockedUsers()).toEqual(['pest']);
});
