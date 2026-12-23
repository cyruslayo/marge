// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GroupSyncSocket,
  storeCapability,
  type SocketStatus,
  WS_CLOSE_UNAUTHORIZED,
  type WsMessage,
} from './syncClient';

type Listener = (event: { data?: string; code?: number }) => void;

/**
 * Minimal stand-in for the browser WebSocket. It records every connection and
 * lets the test drive open/message/close explicitly, so reconnect timing is
 * deterministic under fake timers.
 */
class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    readonly url: string,
    readonly protocols?: string[]
  ) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open', {});
  }

  message(payload: unknown): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  emit(type: string, event: { data?: string; code?: number }): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function frame(id: string): WsMessage {
  return {
    type: 'ANNOTATION_UPSERT',
    groupId: 'g1',
    userId: 'u1',
    payload: { id },
    timestamp: 1,
  };
}

describe('GroupSyncSocket reconnect and backoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends only while open, reconnects after close, and resets backoff on open', () => {
    const statuses: SocketStatus[] = [];
    const messages: WsMessage[] = [];
    const socket = new GroupSyncSocket(
      'g1',
      'u1',
      (message) => messages.push(message),
      (status) => statuses.push(status)
    );

    expect(FakeWebSocket.instances).toHaveLength(1);
    const first = FakeWebSocket.instances[0];
    expect(first?.url).toContain('groupId=g1');
    expect(first?.url).toContain('userId=u1');
    expect(statuses).toEqual(['connecting']);
    expect(socket.send('ANNOTATION_UPSERT', { id: 'a' })).toBe(false);

    first?.open();
    expect(statuses).toEqual(['connecting', 'connected']);
    expect(socket.send('ANNOTATION_UPSERT', { id: 'a' })).toBe(true);
    expect(JSON.parse(first?.sent[0] ?? '')).toEqual({
      type: 'ANNOTATION_UPSERT',
      payload: { id: 'a' },
    });

    first?.message(frame('b'));
    expect(messages).toHaveLength(1);
    first?.emit('message', { data: 'not-json' });
    expect(messages).toHaveLength(1);

    first?.close();
    expect(statuses.at(-1)).toBe('offline');
    expect(socket.send('ANNOTATION_UPSERT', { id: 'c' })).toBe(false);

    vi.advanceTimersByTime(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    const second = FakeWebSocket.instances[1];
    second?.open();
    expect(statuses.at(-1)).toBe('connected');
  });

  it('offers the app subprotocol, and a guest capability without putting it in the URL', () => {
    const plain = new GroupSyncSocket('g-plain', 'u1', () => undefined);
    expect(FakeWebSocket.instances[0]?.protocols).toEqual(['marge.v1']);
    plain.close();

    storeCapability('g-guest', 'cap-token-123');
    const guest = new GroupSyncSocket('g-guest', 'u1', () => undefined);
    const ws = FakeWebSocket.instances[1];
    expect(ws?.protocols).toEqual(['marge.v1', 'cap.cap-token-123']);
    expect(ws?.url).not.toContain('cap-token-123');
    guest.close();
  });

  it('stays away while paused, and ignores the old connection closing late', () => {
    const statuses: SocketStatus[] = [];
    const socket = new GroupSyncSocket('g1', 'u1', () => undefined, (s) => statuses.push(s));
    const first = FakeWebSocket.instances[0];
    first?.open();
    // A real browser reports the close some time after it was asked for.
    const closed = vi.spyOn(first!, 'close').mockImplementation(() => {});
    socket.pause();
    expect(closed).toHaveBeenCalled();
    vi.advanceTimersByTime(3_600_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    socket.resume();
    const second = FakeWebSocket.instances[1];
    second?.open();
    first?.emit('close', {});
    expect(statuses.at(-1)).toBe('connected');
    expect(socket.send('ANNOTATION_UPSERT', { id: 'a' })).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    socket.close();
  });

  it('waits a minute before retrying after the server refuses access', () => {
    const socket = new GroupSyncSocket('g1', 'u1', () => undefined);
    FakeWebSocket.instances[0]?.close(WS_CLOSE_UNAUTHORIZED);

    vi.advanceTimersByTime(59_999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    socket.close();
  });

  it('doubles the delay when a reconnect attempt closes before opening', () => {
    const socket = new GroupSyncSocket('g1', 'u1', () => undefined);
    const first = FakeWebSocket.instances[0];
    first?.close();

    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The reconnect never opened: the next delay is 2s, not 1s.
    FakeWebSocket.instances[1]?.close();
    vi.advanceTimersByTime(1_999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // close() is final: no further reconnects, even after the old timer window.
    socket.close();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });
});
