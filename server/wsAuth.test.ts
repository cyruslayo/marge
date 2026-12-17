import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { capabilityFromProtocols, createMargeServer, WS_CLOSE_UNAUTHORIZED } from './index';

type Frame = { type: string; code?: string; userId?: string; payload?: unknown };
type Outcome = { frames: Frame[]; closeCode: number | null; opened: boolean };

const sha256Hex = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opens a socket, records frames for `ms`, and reports how it ended. */
function probe(
  url: string,
  opts: { headers?: Record<string, string>; protocols?: string[]; ms?: number; send?: object } = {}
): Promise<Outcome & { ws: WebSocket }> {
  const ws = new WebSocket(url, opts.protocols, opts.headers ? { headers: opts.headers } : undefined);
  const out: Outcome & { ws: WebSocket } = { frames: [], closeCode: null, opened: false, ws };
  ws.on('message', (d) => out.frames.push(JSON.parse(d.toString()) as Frame));
  ws.on('close', (code) => {
    out.closeCode = code;
  });
  return new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.once('open', () => {
      out.opened = true;
      if (opts.send) ws.send(JSON.stringify(opts.send));
    });
    setTimeout(() => resolve(out), opts.ms ?? 250);
  });
}

describe('capabilityFromProtocols', () => {
  it('reads a cap.<token> subprotocol and ignores everything else', () => {
    expect(capabilityFromProtocols(undefined)).toBeNull();
    expect(capabilityFromProtocols('marge.v1')).toBeNull();
    expect(capabilityFromProtocols('cap.')).toBeNull();
    expect(capabilityFromProtocols('marge.v1, cap.abc_DEF-123')).toBe('abc_DEF-123');
  });
});

describe('WebSocket access in production (requireAuth)', () => {
  let tmp: string;
  let server: ReturnType<typeof createMargeServer>;
  let wsBase: string;
  const groupId = 'ws-auth-circle';
  let host: { id: string; token: string };
  let outsider: { id: string; token: string };
  let guestCap: string;

  function account(email: string) {
    const user = server.repo.upsertUserByEmail({ email });
    const token = `tok-${crypto.randomUUID()}`;
    server.repo.createSession(user.id, sha256Hex(token));
    return { id: user.id, token };
  }

  const url = (userId: string) =>
    `${wsBase}/ws?groupId=${encodeURIComponent(groupId)}&userId=${encodeURIComponent(userId)}`;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'marge-ws-auth-'));
    server = createMargeServer({
      dbPath: ':memory:',
      blobsDir: path.join(tmp, 'blobs'),
      port: 0,
      requireAuth: true,
    });
    const port = await server.start(0);
    wsBase = `ws://127.0.0.1:${port}`;
    host = account('ws-host@example.com');
    outsider = account('ws-outsider@example.com');
    server.repo.createGroup({
      id: groupId,
      mode: 'byo_epub',
      title: 'Private Circle',
      cts_hash: 'hash-ws-auth',
      shingle_signature: [1, 2, 3],
      host_user_id: host.id,
    });
    server.repo.upsertMember(groupId, 'guest-reader', { display_name: 'Guest' });
    guestCap = server.repo.issueCapability(groupId, 'guest-reader', 'default');
  });

  afterAll(async () => {
    await server.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('refuses a signed-out stranger and does not give them a seat', async () => {
    const res = await probe(url('stranger-123'));
    expect(res.frames).toContainEqual(expect.objectContaining({ type: 'ERROR', code: 'AUTH_REQUIRED' }));
    expect(res.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
    expect(server.repo.listMembers(groupId).map((m) => m.user_id)).not.toContain('stranger-123');
  });

  it('refuses a stranger who claims to be the host by user id', async () => {
    const res = await probe(url(host.id));
    expect(res.frames).toContainEqual(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    expect(res.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
  });

  it('refuses a signed-in user who is not a member', async () => {
    const res = await probe(url(outsider.id), {
      headers: { Authorization: `Bearer ${outsider.token}` },
    });
    expect(res.frames).toContainEqual(expect.objectContaining({ code: 'NOT_A_MEMBER' }));
    expect(res.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
    expect(server.repo.listMembers(groupId).map((m) => m.user_id)).not.toContain(outsider.id);
  });

  it('refuses a capability from another Circle or a forged one', async () => {
    const res = await probe(url('guest-reader'), { protocols: ['marge.v1', 'cap.not-a-real-token'] });
    expect(res.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
  });

  it('refuses unknown Circles', async () => {
    const res = await probe(
      `${wsBase}/ws?groupId=no-such-circle&userId=${host.id}`,
      { headers: { Authorization: `Bearer ${host.token}` } }
    );
    expect(res.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
  });

  it('lets the host and a guest member in, relays between them, and keeps identities honest', async () => {
    const hostSock = await probe(url('ignored'), {
      headers: { Authorization: `Bearer ${host.token}` },
      ms: 150,
    });
    // The guest claims the host's id in the URL; the capability decides who they are.
    const guestSock = await probe(url(host.id), {
      protocols: ['marge.v1', `cap.${guestCap}`],
      ms: 150,
    });
    try {
      expect(hostSock.opened && guestSock.opened).toBe(true);
      expect(hostSock.closeCode).toBeNull();
      expect(guestSock.closeCode).toBeNull();
      expect(guestSock.ws.protocol).toBe('marge.v1');

      hostSock.ws.send(JSON.stringify({ type: 'ANNOTATION_UPSERT', payload: { id: 'n1' } }));
      guestSock.ws.send(JSON.stringify({ type: 'HOST_FOCUS', payload: { chapterIndex: 1 } }));
      await sleep(200);

      const toGuest = guestSock.frames.find((f) => f.type === 'ANNOTATION_UPSERT');
      expect(toGuest?.userId).toBe(host.id);
      const toHost = hostSock.frames.find((f) => f.type === 'HOST_FOCUS');
      expect(toHost?.userId).toBe('guest-reader');
    } finally {
      hostSock.ws.close();
      guestSock.ws.close();
    }
  });

  it('never lets a stranger read live notes', async () => {
    const hostSock = await probe(url(host.id), {
      headers: { Authorization: `Bearer ${host.token}` },
      ms: 100,
    });
    const stranger = await probe(url('eavesdropper'), { ms: 100 });
    try {
      hostSock.ws.send(JSON.stringify({ type: 'ANNOTATION_UPSERT', payload: { text: 'secret' } }));
      await sleep(150);
      expect(stranger.frames.some((f) => f.type === 'ANNOTATION_UPSERT')).toBe(false);
    } finally {
      hostSock.ws.close();
    }
  });
});
