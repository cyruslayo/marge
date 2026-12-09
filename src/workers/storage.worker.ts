import type { RpcRequest, RpcResponse, StorageRpcMap } from './rpcTypes';
import { handleStorageRpc } from './storageHandler';

function postRpcResponse(response: RpcResponse): void {
  (globalThis as unknown as { postMessage(data: unknown): void }).postMessage(response);
}

addEventListener('message', async (event: MessageEvent<RpcRequest>) => {
  const req = event.data;
  if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') {
    return;
  }

  try {
    const result = await handleStorageRpc(req.method as keyof StorageRpcMap, req.params as never);
    postRpcResponse({ id: req.id, ok: true, result });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    postRpcResponse({
      id: req.id,
      ok: false,
      error: { message: error.message, stack: error.stack },
    });
  }
});
