import type { RpcRequest, RpcResponse } from './rpcTypes';
import type { WorkerLike } from './workerClient';

export interface LockManagerLike {
  request(name: string, callback: () => Promise<void>): Promise<void>;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener?(type: 'message', listener: (ev: MessageEvent) => void): void;
  removeEventListener?(type: 'message', listener: (ev: MessageEvent) => void): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  close(): void;
}

type ProxyWireMsg =
  | { kind: 'rpc-req'; from: string; req: RpcRequest }
  | { kind: 'rpc-res'; to: string; res: RpcResponse };

export interface MultiTabProxyOptions {
  createWorker: () => WorkerLike;
  locks: LockManagerLike;
  createChannel: (name: string) => BroadcastChannelLike;
  tabId?: string;
}

const LOCK_NAME = 'marge-storage-leader';
const CHANNEL_NAME = 'marge-storage-rpc';

/**
 * WorkerLike adapter backed by navigator.locks leader election + BroadcastChannel RPC proxy.
 * The leader tab owns the Dedicated Worker (with OPFS createSyncAccessHandle); follower tabs
 * forward RPCs over BroadcastChannel and seamlessly take over if the leader closes.
 */
export function createMultiTabStorageProxy({
  createWorker,
  locks,
  createChannel,
  tabId = globalThis.crypto?.randomUUID?.() ?? `tab-${Math.random().toString(36).slice(2)}`,
}: MultiTabProxyOptions): WorkerLike {
  const messageListeners = new Set<(event: MessageEvent<unknown>) => void>();
  const errorListeners = new Set<(event: ErrorEvent) => void>();
  const channel = createChannel(CHANNEL_NAME);

  let isLeader = false;
  let leaderWorker: WorkerLike | null = null;
  let releaseLock: (() => void) | null = null;
  let disposed = false;

  const leaderPendingToFollower = new Map<string, string>(); // req.id -> follower tabId
  const localPendingIds = new Set<string>();
  const pendingFollowerReqs = new Map<string, { message: unknown; transfer?: Transferable[] }>();

  function emitLocalMessage(res: RpcResponse): void {
    const ev = { data: res } as MessageEvent<unknown>;
    for (const listener of messageListeners) {
      listener(ev);
    }
  }

  function startLeaderWorker(): WorkerLike {
    if (leaderWorker) return leaderWorker;
    const w = createWorker();
    w.addEventListener('message', (event) => {
      const res = (event as MessageEvent<RpcResponse>).data;
      if (!res || typeof res.id !== 'string') return;
      const followerId = leaderPendingToFollower.get(res.id);
      if (followerId) {
        leaderPendingToFollower.delete(res.id);
        channel.postMessage({ kind: 'rpc-res', to: followerId, res } satisfies ProxyWireMsg);
        return;
      }
      if (localPendingIds.delete(res.id)) {
        emitLocalMessage(res);
      }
    });
    w.addEventListener('error', (event) => {
      for (const listener of errorListeners) {
        listener(event as ErrorEvent);
      }
    });
    leaderWorker = w;
    return w;
  }

  function flushPendingToLeader(): void {
    if (pendingFollowerReqs.size === 0) return;
    const worker = startLeaderWorker();
    for (const entry of pendingFollowerReqs.values()) {
      worker.postMessage(entry.message, entry.transfer);
    }
    pendingFollowerReqs.clear();
  }

  // Acquire leader lock in background; if another tab holds it, stay follower until it releases.
  void locks
    .request(
      LOCK_NAME,
      () =>
        new Promise<void>((resolve) => {
          if (disposed) {
            resolve();
            return;
          }
          isLeader = true;
          releaseLock = resolve;
          startLeaderWorker();
          flushPendingToLeader();
        })
    )
    .catch(() => {
      // Fallback to local dedicated worker if locks fail
      if (!disposed) {
        isLeader = true;
        startLeaderWorker();
        flushPendingToLeader();
      }
    });

  const handleChannelMessage = (ev: MessageEvent) => {
    const msg = ev.data as ProxyWireMsg | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'rpc-req' && isLeader && msg.from !== tabId) {
      leaderPendingToFollower.set(msg.req.id, msg.from);
      startLeaderWorker().postMessage(msg.req);
    } else if (msg.kind === 'rpc-res' && msg.to === tabId) {
      localPendingIds.delete(msg.res.id);
      pendingFollowerReqs.delete(msg.res.id);
      emitLocalMessage(msg.res);
    }
  };

  if (channel.addEventListener) {
    channel.addEventListener('message', handleChannelMessage);
  } else {
    channel.onmessage = handleChannelMessage;
  }

  return {
    postMessage(message: unknown, transfer?: Transferable[]) {
      const req = message as RpcRequest;
      if (req && typeof req.id === 'string') {
        localPendingIds.add(req.id);
      }
      if (isLeader) {
        startLeaderWorker().postMessage(message, transfer);
      } else {
        if (req && typeof req.id === 'string') {
          pendingFollowerReqs.set(req.id, { message, transfer });
        }
        channel.postMessage({ kind: 'rpc-req', from: tabId, req } satisfies ProxyWireMsg);
      }
    },
    addEventListener(type, listener) {
      if (type === 'message') {
        messageListeners.add(listener as (event: MessageEvent<unknown>) => void);
      } else {
        errorListeners.add(listener as (event: ErrorEvent) => void);
      }
    },
    removeEventListener(type, listener) {
      if (type === 'message') {
        messageListeners.delete(listener as (event: MessageEvent<unknown>) => void);
      } else {
        errorListeners.delete(listener as (event: ErrorEvent) => void);
      }
    },
    terminate() {
      disposed = true;
      isLeader = false;
      pendingFollowerReqs.clear();
      leaderWorker?.terminate?.();
      leaderWorker = null;
      releaseLock?.();
      releaseLock = null;
      channel.close();
    },
  };
}
