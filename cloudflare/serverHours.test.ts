import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FALLBACK_HOURS,
  hoursSetting,
  isSignedByPaystack,
  restingResponse,
  ServerHours,
} from './serverHours';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2027, 0, 10, 9);

/** Runs the server from `from` for `ms`, counted every 3 minutes as its alarm does. */
function run(hours: ServerHours, from: number, ms: number): void {
  hours.begin(from);
  for (let at = from + 3 * MINUTE; at < from + ms; at += 3 * MINUTE) hours.count(at, true);
  hours.count(from + ms, false);
}

describe('ServerHours', () => {
  it('counts only the time the server is awake', () => {
    const hours = new ServerHours(10);
    run(hours, START, 2 * HOUR);
    hours.count(START + 9 * HOUR, false);
    run(hours, START + 10 * HOUR, HOUR);
    expect(hours.used(START + 11 * HOUR)).toBe(3 * HOUR);
  });

  it('carries on after losing its memory, from what was saved', () => {
    const before = new ServerHours(10);
    before.begin(START);
    before.count(START + HOUR, true);
    const saved = structuredClone(before.record);
    before.count(START + HOUR + 20_000, true);
    const after = new ServerHours(10, saved);
    after.count(START + 2 * HOUR, true);
    expect(after.used(START + 2 * HOUR)).toBe(2 * HOUR);
  });

  it('does not count a whole night when the server stopped unseen', () => {
    const hours = new ServerHours(10);
    hours.begin(START);
    hours.count(START + 12 * HOUR, false);
    expect(hours.used(START + 12 * HOUR)).toBe(5 * MINUTE);
  });

  it('rests at the limit and says when it will be back', () => {
    const hours = new ServerHours(4);
    run(hours, START, 3 * HOUR);
    expect(hours.record.resting).toBe(false);
    run(hours, START + 5 * HOUR, HOUR);
    const now = START + 6 * HOUR;
    expect(hours.record.resting).toBe(true);
    const back = hours.resumesAt(now);
    hours.count(back - 1, false);
    expect(hours.record.resting).toBe(true);
    hours.count(back, false);
    expect(hours.record.resting).toBe(false);
  });

  it('never passes the limit in any 31 days, however it is used', () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const hours = new ServerHours(20);
    const awake: Array<[number, number]> = [];
    let at = START;
    while (at < START + 150 * DAY) {
      hours.count(at, false);
      if (!hours.record.resting) {
        const from = at;
        hours.begin(at);
        const want = random() * 6 * HOUR;
        do {
          at += 3 * MINUTE;
          hours.count(at, true);
        } while (at - from < want && !hours.record.resting);
        hours.count(at, false);
        awake.push([from, at]);
      }
      at += random() * 8 * HOUR;
    }
    for (const [from] of awake) {
      const to = from + 31 * DAY;
      const used = awake.reduce(
        (sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)),
        0
      );
      expect(used).toBeLessThanOrEqual(20 * HOUR + 3 * MINUTE);
    }
    // It must not be stingy either: over five months it hands out most of what it may.
    expect(awake.reduce((sum, [a, b]) => sum + b - a, 0)).toBeGreaterThan(80 * HOUR);
  });

  it('keeps a little for payments, and no more', () => {
    const hours = new ServerHours(10);
    run(hours, START, 10 * HOUR);
    expect(hours.hasPaymentReserve(START + 10 * HOUR)).toBe(true);
    run(hours, START + 11 * HOUR, HOUR);
    expect(hours.hasPaymentReserve(START + 12 * HOUR)).toBe(false);
  });
});

it('treats a missing or mistyped setting as a small limit, never as none', () => {
  expect(hoursSetting('20')).toBe(20);
  for (const bad of [undefined, null, '', 'lots', '-1', '0', 'Infinity']) {
    expect(hoursSetting(bad)).toBe(FALLBACK_HOURS);
  }
});

it('tells the reader when Marge is back and that their books still open', async () => {
  const response = restingResponse(START, Date.UTC(2027, 1, 3));
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('3600');
  expect(await response.json()).toMatchObject({
    code: 'SERVER_RESTING',
    error: 'Circles and sign-in are resting until 3 February. Your books on this device still open.',
  });
});

it('accepts only messages signed with the Paystack secret', async () => {
  const body = new TextEncoder().encode('{"event":"charge.success"}');
  const sign = (secret: string) => crypto.createHmac('sha512', secret).update(body).digest('hex');
  expect(await isSignedByPaystack(body.buffer, sign('test-secret'), 'test-secret')).toBe(true);
  expect(await isSignedByPaystack(body.buffer, sign('other'), 'test-secret')).toBe(false);
  expect(await isSignedByPaystack(body.buffer, 'nonsense', 'test-secret')).toBe(false);
  expect(await isSignedByPaystack(body.buffer, null, 'test-secret')).toBe(false);
  expect(await isSignedByPaystack(body.buffer, sign(''), undefined)).toBe(false);
});
