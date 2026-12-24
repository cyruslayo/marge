import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HOUR = 3_600_000;
const START = Date.UTC(2027, 0, 10, 9);

/** Stands in for Cloudflare's library: starts on a request, stops when told. */
vi.mock('@cloudflare/containers', () => ({
  Container: class {
    env: unknown;
    ctx: FakeContext;
    constructor(ctx: FakeContext, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
    async fetch(request: Request) {
      this.ctx.container.running = true;
      this.ctx.requests.push(request);
      return new Response('from the server', { status: this.ctx.status });
    }
    async alarm() {}
    async stop() {
      this.ctx.container.running = false;
      this.ctx.stops += 1;
      await (this as unknown as { onStop(): Promise<void> }).onStop();
    }
  },
  getContainer: (namespace: unknown) => namespace,
}));

import worker, { MargeContainer } from './worker';

class FakeContext {
  container = { running: false };
  requests: Request[] = [];
  stops = 0;
  status = 200;
  saved = new Map<string, unknown>();
  ready: Promise<unknown> = Promise.resolve();
  storage = {
    get: async (key: string) => structuredClone(this.saved.get(key)),
    put: async (key: string, value: unknown) => void this.saved.set(key, structuredClone(value)),
  };
  blockConcurrencyWhile(work: () => Promise<unknown>) {
    this.ready = work();
    return this.ready;
  }
}

async function boot(ctx = new FakeContext()) {
  const env = {
    SERVER_HOURS_PER_MONTH: '2',
    PAYSTACK_SECRET_KEY: 'test-secret',
    ASSETS: { fetch: async (request: Request) => new Response(`page ${new URL(request.url).pathname}`) },
  } as Record<string, unknown>;
  const server = new MargeContainer(ctx as never, env as never);
  await ctx.ready;
  env.MARGE_CONTAINER = server;
  const visit = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://marge.example${path}`, init), env as never);
  return { ctx, server, visit };
}

/** Leaves the server busy for `hours`, with its alarm every 3 minutes. */
async function busyFor(server: MargeContainer, hours: number) {
  for (let minutes = 0; minutes < hours * 60; minutes += 3) {
    vi.setSystemTime(Date.now() + 3 * 60_000);
    await server.alarm();
  }
}

const signedIn = { headers: { cookie: 'marge_session=abc' } };

describe('the server-hours limit', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ['Date'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops a server that an open circle would keep awake, then refuses to start it', async () => {
    const { ctx, server, visit } = await boot();
    expect((await visit('/ws')).status).toBe(200);
    await busyFor(server, 1.9);
    expect(ctx.container.running).toBe(true);
    await busyFor(server, 0.2);
    expect(ctx.container.running).toBe(false);
    expect(ctx.stops).toBe(1);

    for (const path of ['/ws', '/api/groups/summary?ids=a', '/assets/ort-wasm-x.wasm']) {
      expect((await visit(path, signedIn)).status).toBe(503);
    }
    expect(ctx.container.running).toBe(false);
  });

  it('still opens the app from a shared link while resting', async () => {
    const { ctx, server, visit } = await boot();
    await visit('/ws');
    await busyFor(server, 2.1);
    const response = await visit('/?join=circle-1');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('page /');
    expect(ctx.container.running).toBe(false);
  });

  it('remembers its hours when Cloudflare restarts it', async () => {
    const first = await boot();
    await first.visit('/ws');
    await busyFor(first.server, 1.5);
    const second = await boot(first.ctx);
    await busyFor(second.server, 0.6);
    expect(second.ctx.container.running).toBe(false);
    expect((await second.visit('/ws')).status).toBe(503);
  });

  it('lets a signed payment message through while resting, and nothing unsigned', async () => {
    const { ctx, server, visit } = await boot();
    await visit('/ws');
    await busyFor(server, 2.05);
    ctx.requests.length = 0;
    const body = '{"event":"charge.success"}';
    const post = (signature: string) =>
      visit('/api/paystack/webhook', {
        method: 'POST',
        body,
        headers: { 'x-paystack-signature': signature, 'content-length': String(body.length) },
      });
    expect((await post('0'.repeat(128))).status).toBe(503);
    expect(ctx.requests).toHaveLength(0);

    const real = crypto.createHmac('sha512', 'test-secret').update(body).digest('hex');
    expect((await post(real)).status).toBe(200);
    expect(await ctx.requests[0].text()).toBe(body);
    // The alarm that follows at once must not cut the payment off, but the next one stops it.
    await server.alarm();
    expect(ctx.container.running).toBe(true);
    await busyFor(server, 0.05);
    expect(ctx.container.running).toBe(false);
  });

  it('answers a visitor with no session without waking the server', async () => {
    const { ctx, visit } = await boot();
    const response = await visit('/api/auth/me');
    expect(await response.json()).toMatchObject({ user: null, entitlements: { tier: 'guest' } });
    expect(ctx.container.running).toBe(false);
    await visit('/api/auth/me', signedIn);
    expect(ctx.container.running).toBe(true);
  });

  it('tells a Circle that something is new, without waking the server', async () => {
    const { ctx, server, visit } = await boot();
    const marker = async (circle: string) =>
      ((await (await visit(`/api/groups/${circle}/news`)).json()) as { marker: string }).marker;
    const note = { method: 'POST', body: '{}' };
    expect(await marker('a')).toBe('');
    expect(ctx.container.running).toBe(false);

    await visit('/api/groups/a/annotations', note);
    const first = await marker('a');
    expect(first).not.toBe('');
    await visit('/api/groups/a/annotations');
    await visit('/api/groups/a/progress', note);
    expect(await marker('a')).toBe(first);
    ctx.status = 403;
    await visit('/api/groups/a/annotations', note);
    expect(await marker('a')).toBe(first);
    ctx.status = 200;
    await visit('/api/groups/a/annotations', note);
    expect(await marker('a')).not.toBe(first);
    expect(await marker('b')).toBe('');

    await server.stop();
    const last = await marker('a');
    expect(await (await boot(ctx)).server.newsMarker('a')).toBe(last);
    expect(ctx.container.running).toBe(false);
  });

  it('stops a server that a cancelled request would keep awake', async () => {
    const { ctx, server, visit } = await boot();
    await visit('/api/notifications', signedIn);
    await busyFor(server, 0.15);
    expect(ctx.container.running).toBe(true);
    await visit('/api/notifications', signedIn);
    await busyFor(server, 0.15);
    expect(ctx.container.running).toBe(true);
    await busyFor(server, 0.05);
    expect(ctx.container.running).toBe(false);
    expect(ctx.stops).toBe(1);

    expect((await visit('/api/notifications', signedIn)).status).toBe(200);
    expect(ctx.container.running).toBe(true);
  });

  it('reports its hours without waking the server', async () => {
    const { ctx, server, visit } = await boot();
    await visit('/ws');
    await busyFor(server, 1);
    await server.stop();
    vi.setSystemTime(START + 5 * HOUR);
    expect(await (await visit('/api/server-hours')).json()).toEqual({
      used_hours: 1,
      limit_hours: 2,
      resting: false,
    });
    expect(ctx.container.running).toBe(false);
  });
});
