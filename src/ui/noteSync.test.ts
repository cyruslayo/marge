import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateGroupKey, importGroupKey } from '../core/e2ee';
import type { Annotation, SyncedAnnotationAnchor } from '../core/types';
import type { SyncedAnnotationWire } from '../workers/syncClient';
import { publishNoteToCircle, retractNoteFromCircle } from './noteSync';
import { decryptAnnotationWire } from './useGroupSync';

interface Queued {
  id: string;
  group_id: string;
  annotation_id: string;
  op_type: string;
  payload_json: string;
}

const mocks = vi.hoisted(() => ({
  queue: [] as unknown[],
  getGroupKey: vi.fn(),
  push: vi.fn(async (_groupId: string, _wire: unknown) => ({ ok: true, id: 'n' })),
}));
const queue = mocks.queue as Queued[];

vi.mock('../workers/workerClient', () => ({
  mediaClient: {},
  storageClient: {
    getGroupKey: mocks.getGroupKey,
    enqueueOutbox: async (entry: unknown) => void mocks.queue.push(entry),
    listDueOutbox: async () => [...mocks.queue],
    ackOutbox: async ({ id }: { id: string }) => {
      const at = mocks.queue.findIndex((entry) => (entry as { id: string }).id === id);
      mocks.queue.splice(at, 1);
    },
    failOutbox: async () => {},
  },
}));
vi.mock('../workers/syncClient', async (original) => ({
  ...(await original<typeof import('../workers/syncClient')>()),
  pushGroupAnnotation: mocks.push,
}));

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
const NOTE: Annotation = {
  id: 'n',
  doc_hash: 'doc',
  group_id: 'circle',
  author_id: 'me',
  type: 'comment',
  anchor: anchor(1, 'SECRET-FIRST'),
  continuation: [anchor(2, 'SECRET-SECOND')],
  body_text: 'SECRET-BODY',
  created_at: 1,
  hlc: '1',
};
const pushed = () => mocks.push.mock.calls.map(([, wire]) => wire as SyncedAnnotationWire);

describe('sending notes from the notebook to a circle', () => {
  beforeEach(() => {
    queue.length = 0;
    mocks.push.mockClear();
    mocks.getGroupKey.mockReset();
  });

  it('seals an undone or deleted note in an encrypted circle', async () => {
    const { keyB64 } = await generateGroupKey();
    mocks.getGroupKey.mockResolvedValue(keyB64);
    publishNoteToCircle(NOTE);
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(1));
    retractNoteFromCircle(NOTE);
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(2));

    expect(JSON.stringify(pushed())).not.toContain('SECRET');
    const [note, deletion] = pushed();
    expect(await decryptAnnotationWire(await importGroupKey(keyB64), note)).toMatchObject({
      body_text: 'SECRET-BODY',
      continuation: NOTE.continuation,
    });
    expect(deletion.deleted_at).toEqual(expect.any(Number));
  });

  it('sends nothing and keeps the note queued when the key cannot be read', async () => {
    mocks.getGroupKey.mockRejectedValue(new Error('worker unavailable'));
    publishNoteToCircle(NOTE);
    await vi.waitFor(() => expect(mocks.getGroupKey).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.push).not.toHaveBeenCalled();
    expect(queue).toHaveLength(1);
  });

  it('sends a note as it is in a circle without encryption', async () => {
    mocks.getGroupKey.mockResolvedValue(null);
    publishNoteToCircle(NOTE);
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(1));
    expect(pushed()[0]).toMatchObject({ body_text: 'SECRET-BODY', continuation: NOTE.continuation });
    expect(pushed()[0]).not.toHaveProperty('e2ee');
  });
});
