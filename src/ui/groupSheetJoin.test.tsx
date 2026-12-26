// @vitest-environment happy-dom
/** Joining matches the book before it takes a seat, and every invite link carries its key. */
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { GroupSheet } from './GroupSheet';

const mocks = vi.hoisted(() => ({
  getGroupKey: vi.fn(),
  putMember: vi.fn(),
  archiveGroup: vi.fn(),
  signature: [] as number[],
  group: {} as Record<string, unknown>,
}));
vi.mock('../workers/workerClient', () => ({
  storageClient: {
    getGroupKey: mocks.getGroupKey,
    upsertDocument: vi.fn(async () => {}),
    upsertDocumentMeta: vi.fn(async () => {}),
    listDocuments: vi.fn(async () => []),
  },
  mediaClient: {
    ingestDocument: vi.fn(async () => ({
      cts_hash: 'other-edition',
      title: 'Jane Eyre',
      opfs_cts_path: '/docs/o',
      total_blocks: 4,
      shingle_signature: mocks.signature,
    })),
    readCanonicalDocument: vi.fn(async () => Promise.reject(new Error('not needed'))),
  },
}));
vi.mock('../workers/syncClient', async (original) => ({
  ...(await original<typeof import('../workers/syncClient')>()),
  getGroup: vi.fn(async () => mocks.group),
  fetchGroupMembers: vi.fn(async () => [
    { user_id: 'ada', display_name: 'Ada', color: '#B45309', joined_at: 1 },
  ]),
  putMember: mocks.putMember,
  archiveGroup: mocks.archiveGroup,
}));
vi.mock('./circleRhythmClient', async (original) => ({
  ...(await original<typeof import('./circleRhythmClient')>()),
  circleRhythmClient: { getReadingPlan: vi.fn(async () => ({ plan: null })) },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIGNATURE = Array.from({ length: 20 }, (_, i) => i);
let root: Root;
let joined: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
async function show(props: Partial<ComponentProps<typeof GroupSheet>>) {
  await act(async () =>
    root.render(
      <GroupSheet
        open
        onClose={() => {}}
        userId="me"
        documents={[]}
        storageMode="opfs"
        onJoinedBook={joined}
        {...props}
      />
    )
  );
  await settle();
}
async function drop() {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'book.epub')] });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
  await settle();
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(
    'marge:profile',
    JSON.stringify({ display_name: 'Tunde', color: '#B45309' })
  );
  mocks.getGroupKey.mockReset().mockResolvedValue(null);
  mocks.putMember.mockReset().mockResolvedValue(undefined);
  mocks.archiveGroup.mockReset().mockResolvedValue({ ok: true, archived_at: 1 });
  mocks.group = {
    id: 'circle-1',
    title: 'Jane Eyre',
    mode: 'byo_epub',
    cts_hash: 'host-edition',
    shingle_signature: SIGNATURE,
    host_user_id: 'me',
    invite_token: 'tok',
    blocked_join_requests: [],
  };
  joined = vi.fn<(...args: unknown[]) => void>();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

it('lets a friend join with a different edition of the same book on the first try', async () => {
  mocks.signature = SIGNATURE.map((n, i) => (i === 0 ? 99 : n));
  await show({ joinGroupId: 'circle-1' });
  await drop();
  expect(mocks.putMember).toHaveBeenCalledTimes(1);
  expect(joined).toHaveBeenCalledWith(expect.objectContaining({ cts_hash: 'other-edition' }), 'circle-1');
});

it('takes no seat for a book that does not match, and says so', async () => {
  mocks.signature = SIGNATURE.map((n) => n + 100);
  await show({ joinGroupId: 'circle-1' });
  await drop();
  expect(mocks.putMember).not.toHaveBeenCalled();
  expect(joined).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Your seat is still free');
});

const link = () =>
  [...document.querySelectorAll<HTMLInputElement>('input[readonly]')].map((i) => i.value)[0];

it('puts the key of an encrypted circle in the link however late it is copied', async () => {
  mocks.getGroupKey.mockResolvedValue('SECRETKEY');
  await show({ activeGroupId: 'circle-1' });
  expect(mocks.getGroupKey).toHaveBeenCalledWith({ group_id: 'circle-1' });
  expect(link()).toMatch(/\/\?join=circle-1&t=tok#k=SECRETKEY$/);
});

it('shows no link, rather than one without its key, when the key cannot be read', async () => {
  mocks.getGroupKey.mockRejectedValue(new Error('busy'));
  await show({ activeGroupId: 'circle-1' });
  expect(link()).toBe('');
  expect(document.body.textContent).toContain('Could not prepare the invite link');
});

it('keeps the margin and the names when the host archives the circle', async () => {
  window.localStorage.setItem('marge:doc-group:book', 'circle-1');
  await show({
    activeGroupId: 'circle-1',
    targetDoc: { cts_hash: 'book', title: 'Jane Eyre' } as StoredDocumentWithProgress,
  });
  for (let i = 0; i < 2; i++) {
    const archive = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Archive Circle')!;
    await act(async () => archive.click());
    await settle();
  }
  const { keptCircles, keptRoster } = await import('./circleMemory');
  expect(mocks.archiveGroup).toHaveBeenCalledTimes(1);
  expect(keptCircles('book')).toEqual(['circle-1']);
  expect(keptRoster('book').ada.display_name).toBe('Ada');
});
