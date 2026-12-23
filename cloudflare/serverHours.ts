/**
 * Keeps the server inside the hours the $5 Cloudflare plan includes. Cloudflare has no spending
 * limit for Containers, so this is the only thing that stops an overage.
 *
 * Hours are added up over a rolling window longer than any month: Cloudflare does not say which
 * day its allowance starts again, and this holds for every possible day.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW_DAYS = 32;
/** The longest the server can have run unseen: its alarm fires at least every 3 minutes. */
const MAX_UNSEEN = 5 * 60_000;
/** Once stopped, wait until this much is free, so it does not wake only to stop again. */
const WORTH_WAKING = HOUR / 2;
/** Signed payment messages may use this much more, so nobody loses what they paid for. */
const PAYMENT_RESERVE = 1.1;
/** A missing or mistyped setting must never mean "no limit". */
export const FALLBACK_HOURS = 5;

export interface HoursRecord {
  /** Milliseconds awake, by UTC day number. */
  days: Record<string, number>;
  /** Everything up to this moment is counted. Null while the server is asleep. */
  countedTo: number | null;
  resting: boolean;
}

export function hoursSetting(value: unknown): number {
  const hours = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return Number.isFinite(hours) && hours > 0 ? hours : FALLBACK_HOURS;
}

export class ServerHours {
  private readonly limit: number;
  readonly record: HoursRecord;

  constructor(limitHours: number, saved?: HoursRecord) {
    this.limit = limitHours * HOUR;
    this.record = saved ?? { days: {}, countedTo: null, resting: false };
  }

  /** Counts the time since the last call. When it is unsure, it counts too much. */
  count(now: number, running: boolean): void {
    const { record } = this;
    if (record.countedTo !== null) {
      this.add(record.countedTo, running ? now : Math.min(now, record.countedTo + MAX_UNSEEN));
    }
    record.countedTo = running ? now : null;
    const today = Math.floor(now / DAY);
    for (const day of Object.keys(record.days)) {
      if (Number(day) <= today - WINDOW_DAYS) delete record.days[day];
    }
    const used = this.used(now);
    record.resting = used >= (record.resting ? this.limit - this.worthWaking() : this.limit);
  }

  /** Called just before the server is started. */
  begin(now: number): void {
    this.record.countedTo = now;
  }

  used(now: number): number {
    const oldest = Math.floor(now / DAY) - WINDOW_DAYS;
    return Object.entries(this.record.days).reduce(
      (sum, [day, ms]) => (Number(day) > oldest ? sum + ms : sum),
      0
    );
  }

  hasPaymentReserve(now: number): boolean {
    return this.used(now) < this.limit * PAYMENT_RESERVE;
  }

  /** When enough old hours will have dropped out of the window. */
  resumesAt(now: number): number {
    const today = Math.floor(now / DAY);
    for (let ahead = 1; ahead < WINDOW_DAYS; ahead++) {
      const at = (today + ahead) * DAY;
      if (this.used(at) < this.limit - this.worthWaking()) return at;
    }
    return (today + WINDOW_DAYS) * DAY;
  }

  private worthWaking(): number {
    return Math.min(WORTH_WAKING, this.limit / 2);
  }

  private add(from: number, to: number): void {
    let at = from;
    while (at < to) {
      const day = Math.floor(at / DAY);
      const end = Math.min(to, (day + 1) * DAY);
      this.record.days[day] = (this.record.days[day] ?? 0) + end - at;
      at = end;
    }
  }
}

export const RESTING_HEADER = 'x-marge-resting';

export function restingResponse(now: number, resumesAt: number): Response {
  const day = new Date(resumesAt).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
  return Response.json(
    {
      error: `Circles and sign-in are resting until ${day}. Your books on this device still open.`,
      code: 'SERVER_RESTING',
      resumes_at: resumesAt,
    },
    {
      status: 503,
      headers: {
        [RESTING_HEADER]: '1',
        'Cache-Control': 'no-store',
        'Retry-After': String(Math.min(3600, Math.ceil((resumesAt - now) / 1000))),
      },
    }
  );
}

/** True when Paystack signed this body with our secret key. */
export async function isSignedByPaystack(
  body: ArrayBuffer,
  signature: string | null,
  secret: string | undefined
): Promise<boolean> {
  if (!secret || !signature || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['verify']
  );
  const bytes = Uint8Array.from(signature.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', key, bytes, body);
}
