import { describe, expect, it } from 'vitest';
import type { RpcRequest, RpcResponse } from './rpcTypes';
import {
  createMultiTabStorageProxy,
  type BroadcastChannelLike,
  type LockManagerLike,
} from './multiTabRpc';
import type { WorkerLike } from './workerClient';

function createMemoryBus() {
  const channels = new Set<InMemoryChannel>();
  class InMemoryChannel implements BroadcastChannelLike {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    private listeners = new Set<(ev: MessageEvent) => void>();
    constructor() {
      channels.add(this);
    }
    postMessage(message: unknown): void {
      for (const ch of channels) {
        if (ch === this) continue;
        const ev = { data: message } as MessageEvent;
        ch.onmessage?.(ev);
        for (const l of ch.listeners) l(ev);
      }
    }
    addEventListener(_type: 'message', listener: (ev: MessageEvent) => void): void {
      this.listeners.add(listener);
    }
    removeEventListener(_type: 'message', listener: (ev: MessageEvent) => void): void {
      this.listeners.delete(listener);
    }
    close(): void {
      channels.delete(this);
    }
  }
  return () => new InMemoryChannel();
}

function createMemoryLocks(): LockManagerLike {
  let held = false;
  const waiters: Array<() => void> = [];
  return {
    async request(_name: string, callback: () => Promise<void>): Promise<void> {
      while (held) {
        await new Promise<void>((r) => waiters.push(r));
      }
      held = true;
      try {
        await callback();
      } finally {
        held = false;
        const next = waiters.shift();
        next?.();
      }
    },
  };
}

function createEchoWorker(): WorkerLike {
  const listeners = new Set<(ev: MessageEvent<unknown>) => void>();
  return {
    postMessage(msg: unknown) {
      const req = msg as RpcRequest;
      const res: RpcResponse = { id: req.id, ok: true, result: { method: req.method, ok: true } };
      queueMicrotask(() => {
        for (const l of listeners) l({ data: res } as MessageEvent<unknown>);
      });
    },
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener as (ev: MessageEvent<unknown>) => void);
    },
    terminate() {},
  };
}

describe('multiTabRpc leader election & proxy', () => {
  it('routes follower RPCs through leader and promotes follower when leader closes', async () => {
    const createChannel = createMemoryBus();
    const locks = createMemoryLocks();
    let workerSpawns = 0;

    const tab1 = createMultiTabStorageProxy({
      createWorker: () => {
        workerSpawns++;
        return createEchoWorker();
      },
      locks,
      createChannel,
      tabId: 'tab-1',
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(workerSpawns).toBe(1);

    const tab2 = createMultiTabStorageProxy({
      createWorker: () => {
        workerSpawns++;
        return createEchoWorker();
      },
      locks,
      createChannel,
      tabId: 'tab-2',
    });

    await new Promise((r) => setTimeout(r, 10));
    // Follower did NOT spawn a second worker
    expect(workerSpawns).toBe(1);

    // Follower sends RPC and receives response from leader
    const res = await new Promise<RpcResponse>((resolve) => {
      tab2.addEventListener('message', (ev) => resolve((ev as MessageEvent<RpcResponse>).data));
      tab2.postMessage({ id: 'req-1', method: 'listDocuments', params: undefined });
    });
    expect(res.ok).toBe(true);

    // Leader closes -> follower acquires lock and spawns worker
    tab1.terminate?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(workerSpawns).toBe(2);
    tab2.terminate?.();
  });

  it('replays RPCs sent before async navigator.locks grants leadership on cold boot', async () => {
    const createChannel = createMemoryBus();
    const delayedLocks: LockManagerLike = {
      async request(_name, callback) {
        await new Promise((r) => setTimeout(r, 15));
        await callback();
      },
    };

    const tab = createMultiTabStorageProxy({
      createWorker: () => createEchoWorker(),
      locks: delayedLocks,
      createChannel,
      tabId: 'cold-boot-tab',
    });

    const res = await new Promise<RpcResponse>((resolve) => {
      tab.addEventListener('message', (ev) => resolve((ev as MessageEvent<RpcResponse>).data));
      // Sent synchronously before delayedLocks grants leadership
      tab.postMessage({ id: 'boot-req', method: 'init', params: undefined });
    });

    expect(res.id).toBe('boot-req');
    expect(res.ok).toBe(true);
    tab.terminate?.();
  });
});
