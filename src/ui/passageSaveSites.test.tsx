// @vitest-environment happy-dom
/** The continuation survives the places that rebuild a note field by field. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { SyncedAnnotationAnchor } from '../core/types';
import { VaultSyncSheet } from './VaultSyncSheet';

const anchor = (block: number, exact: string): SyncedAnnotationAnchor => ({
  source_cts_hash: 'doc',
  block_index: block,
  start_offset: 0,
  end_offset: exact.length,
  relative_progress: 0,
  exact,
  prefix: '',
  suffix: '',
});

const mocks = vi.hoisted(() => ({
  ops: [] as Array<{ op_id: string; hlc: string; ciphertext_json: string }>,
  saveAnnotation: vi.fn(async (_input: unknown) => ({ id: 'n' })),
  notes: [] as unknown[],
  key: '',
}));

vi.mock('../workers/syncClient', async (original) => ({
  ...(await original<typeof import('../workers/syncClient')>()),
  getClientUserId: () => 'reader-me',
  getOwnUserIds: () => [],
  pushVaultOp: async (_vault: string, op: (typeof mocks.ops)[number]) => void mocks.ops.push(op),
  pullVaultOps: async () => ({ ops: mocks.ops, latest_seq: 1 }),
}));

vi.mock('../workers/workerClient', () => ({
  mediaClient: {},
  storageClient: {
    getVaultConfig: async () => ({ vault_id: 'v', key_b64: mocks.key, last_seq: 0, updated_at: 0 }),
    listDocuments: async () => [{ cts_hash: 'doc', high_water_block: 0, high_water_offset: 0 }],
    listAllNotes: async () => mocks.notes,
    saveAnnotation: mocks.saveAnnotation,
    updateProgress: async () => {},
    setVaultCursor: async () => {},
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('vault sync', () => {
  it('round-trips a multi-block note', async () => {
    const { generateGroupKey } = await import('../core/e2ee');
    mocks.key = (await generateGroupKey()).keyB64;
    const continuation = [anchor(1, 'Second.')];
    mocks.notes = [
      {
        id: 'n',
        doc_hash: 'doc',
        group_id: 'local-circle',
        author_id: 'reader-me',
        type: 'highlight',
        anchor: anchor(0, 'First.'),
        continuation,
        continuation_signature: 'sig',
        created_at: 1,
      },
    ];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<VaultSyncSheet open onClose={() => {}} me={{ user: { id: 'u' } } as never} />));
    const button = () =>
      [...document.querySelectorAll('button')].find((b) => b.textContent === 'Sync Now');
    await vi.waitFor(() => expect(button()).toBeDefined());
    await act(async () => button()!.click());

    await vi.waitFor(() => expect(mocks.saveAnnotation).toHaveBeenCalled());
    expect(mocks.saveAnnotation.mock.calls[0][0]).toMatchObject({
      continuation,
      continuation_signature: 'sig',
      local_block_index: 0,
      local_continuation: [{ block_index: 1, start_offset: 0, end_offset: 7 }],
    });
    expect(mocks.ops[0].ciphertext_json).not.toContain('Second.');
    act(() => root.unmount());
  });
});
