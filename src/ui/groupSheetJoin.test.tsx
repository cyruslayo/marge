// @vitest-environment happy-dom
/** Joining matches the book before it takes a seat, and every invite link carries its key. */
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { ApiError, getGroup, setSavedGroupForDoc } from '../workers/syncClient';
import { GroupSheet } from './GroupSheet';

const mocks = vi.hoisted(() => ({
  getGroupKey: vi.fn(),
  putMember: vi.fn(),
  archiveGroup: vi.fn(),
  createGroup: vi.fn(),
  setGroupDown: vi.fn(),
  askIntoNextBook: vi.fn(),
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
  createGroup: mocks.createGroup,
  setGroupDown: mocks.setGroupDown,
  askIntoNextBook: mocks.askIntoNextBook,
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

const press = async (label: string) => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
  await act(async () => found.click());
  await settle();
};

it('greets a friend by who asked them, and asks the server nothing until they answer', async () => {
  vi.mocked(getGroup).mockClear();
  window.history.replaceState(null, '', '/?join=circle-1#from=Ada&book=Jane+Eyre&line=Read+it+with+me.');
  try {
    await show({ joinGroupId: 'circle-1' });
    const said = document.body.textContent;
    expect(said).toContain('Ada saved you a seat');
    expect(said).toContain('“Read it with me.”');
    expect(getGroup).not.toHaveBeenCalled();
    expect(document.querySelector('input[type="file"]')).toBeNull();

    await press('Bring my copy');
    expect(getGroup).toHaveBeenCalledTimes(1);
    expect(mocks.putMember).not.toHaveBeenCalled();
    mocks.signature = SIGNATURE;
    await drop();
    expect(mocks.putMember).toHaveBeenCalledTimes(1);
    expect(joined).toHaveBeenCalledTimes(1);
  } finally {
    window.history.replaceState(null, '', '/');
  }
});

it('keeps the welcome when the server cannot be reached, so the friend can try again', async () => {
  window.history.replaceState(null, '', '/?join=circle-1#from=Ada&book=Jane+Eyre');
  try {
    vi.mocked(getGroup).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await show({ joinGroupId: 'circle-1' });
    await press('Bring my copy');
    expect(document.body.textContent).toContain('Ada saved you a seat');
    expect(document.body.textContent).toContain('Check your connection');
    await press('Bring my copy');
    expect(document.body.textContent).not.toContain('Check your connection');
    expect(document.querySelector('input[type="file"]')).not.toBeNull();
  } finally {
    window.history.replaceState(null, '', '/');
  }
});

it('opens the book for a reader who already has a seat, without asking the server', async () => {
  vi.mocked(getGroup).mockClear();
  const doc = { cts_hash: 'mine', title: 'Jane Eyre' } as never;
  setSavedGroupForDoc('mine', 'circle-1');
  window.history.replaceState(null, '', '/?join=circle-1&t=tok#from=Ada&book=Jane+Eyre&line=Hi');
  await show({ joinGroupId: 'circle-1', documents: [doc] });
  expect(document.body.textContent).toContain('Welcome back');
  expect(document.body.textContent).not.toContain('saved you a seat');
  await press('Open my copy');
  expect(joined).toHaveBeenCalledWith(doc, 'circle-1');
  expect(getGroup).not.toHaveBeenCalled();
  expect(mocks.putMember).not.toHaveBeenCalled();
  expect(window.location.search + window.location.hash).toBe('');
});

it('clears the invite and what the friend wrote before the book opens', async () => {
  mocks.signature = SIGNATURE;
  window.history.replaceState(null, '', '/?join=circle-1&t=tok#from=Ada&book=Jane+Eyre&line=Hi');
  let address = 'not opened';
  joined.mockImplementation(() => void (address = window.location.search + window.location.hash));
  await show({ joinGroupId: 'circle-1' });
  await press('Bring my copy');
  await drop();
  expect(address).toBe('');
});

it('gives an older link a way to try again, and says when its circle has closed', async () => {
  vi.mocked(getGroup).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  mocks.group = { ...mocks.group, archived_at: 1 };
  await show({ joinGroupId: 'circle-1' });
  await press('Try again');
  expect(document.body.textContent).toContain('not taking new readers');
  expect(document.body.textContent).toContain('This invite has ended');
  expect(document.body.textContent).not.toContain('Try again');
});

it('says where to get a new link when this one was replaced', async () => {
  mocks.signature = SIGNATURE;
  mocks.putMember.mockRejectedValue(new ApiError('no', 403, 'INVALID_INVITE_TOKEN'));
  await show({ joinGroupId: 'circle-1' });
  await drop();
  expect(document.body.textContent).toContain('Ask your friend for the new one');
  expect(joined).not.toHaveBeenCalled();
});

it('promises no seat in a circle that has closed', async () => {
  window.history.replaceState(null, '', '/?join=circle-1#from=Ada&book=Jane+Eyre');
  try {
    mocks.group = { ...mocks.group, archived_at: 1 };
    await show({ joinGroupId: 'circle-1' });
    await press('Bring my copy');
    expect(document.body.textContent).toContain('not taking new readers');
    expect(document.body.textContent).not.toContain('saved you a seat');
    expect(document.querySelector('input[type="file"]')).toBeNull();
  } finally {
    window.history.replaceState(null, '', '/');
  }
});

it('puts the sender’s line in the link, and keeps it for the next friend', async () => {
  const typeLine = async (line: string) => {
    const box = document.querySelector<HTMLTextAreaElement>('#invite-line')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, line);
    await act(async () => void box.dispatchEvent(new Event('input', { bubbles: true })));
  };
  await show({ activeGroupId: 'circle-1' });
  await typeLine('You will love Jane.');
  expect(link()).toMatch(/#from=Tunde&book=Jane\+Eyre&line=You\+will\+love\+Jane%2E$/);
  await act(async () => root.render(null));
  await show({ activeGroupId: 'circle-1' });
  expect(link()).toContain('&line=You+will+love+Jane');
});

const link = () =>
  [...document.querySelectorAll<HTMLInputElement>('input[readonly]')].map((i) => i.value)[0];

it('puts the key of an encrypted circle in the link however late it is copied', async () => {
  mocks.getGroupKey.mockResolvedValue('SECRETKEY');
  await show({ activeGroupId: 'circle-1' });
  expect(mocks.getGroupKey).toHaveBeenCalledWith({ group_id: 'circle-1' });
  expect(link()).toMatch(/\/\?join=circle-1&t=tok#k=SECRETKEY&from=Tunde&book=Jane\+Eyre$/);
});

it('shows no link, rather than one without its key, when the key cannot be read', async () => {
  mocks.getGroupKey.mockRejectedValue(new Error('busy'));
  await show({ activeGroupId: 'circle-1' });
  expect(link()).toBe('');
  expect(document.body.textContent).toContain('Could not prepare the invite link');
});

it('keeps the margin and the names when an author archives their circle', async () => {
  mocks.group = { ...mocks.group, mode: 'author_beta' };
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

/** A circle this device is in, as it was last remembered. */
function remember(id: string, book: string, roster: Record<string, string>, meta = {}) {
  window.localStorage.setItem(`marge:doc-group:${book}`, id);
  window.localStorage.setItem(
    `marge:circle-visit:${id}`,
    JSON.stringify({
      at: 5,
      roster: Object.fromEntries(
        Object.entries(roster).map(([who, name]) => [who, { display_name: name, color: '#B45309' }])
      ),
      meta: { id, title: book, mode: 'byo_epub', created_at: 1, ...meta },
    })
  );
}
const next = { cts_hash: 'next', title: 'Persuasion', shingle_signature: [] } as unknown as StoredDocumentWithProgress;
const host = { user: { id: 'me' }, entitlements: { max_circle_members: 3 } } as never;
const tick = async (name: string) => {
  const label = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes(name))!;
  await act(async () => label.querySelector('input')!.click());
};

it('sets a book down without taking anyone’s seat or margin, and picks it back up', async () => {
  window.localStorage.setItem('marge:doc-group:book', 'circle-1');
  mocks.setGroupDown.mockResolvedValueOnce({ ok: true, set_down_at: 9 });
  await show({ activeGroupId: 'circle-1', targetDoc: { cts_hash: 'book', title: 'Jane Eyre' } as never });
  await press('Set this book down');
  expect(mocks.setGroupDown).not.toHaveBeenCalled();
  await press('Yes, set it down');
  expect(document.body.textContent).toContain('This book is set down');
  expect(link()).toBeUndefined();
  const { friendsBetweenBooks } = await import('./circleMemory');
  expect(friendsBetweenBooks('me')?.friends.map((f) => f.name)).toEqual(['Ada']);
  expect(window.localStorage.getItem('marge:doc-group:book')).toBe('circle-1');
  expect(document.body.textContent).not.toContain('Archive');

  mocks.setGroupDown.mockRejectedValueOnce(
    new ApiError('no', 403, 'FREE_CIRCLE_LIMIT', { open_circles: [{ id: 'x', title: 'Emma' }] })
  );
  await press('Pick it back up');
  expect(document.body.textContent).toContain('You’re hosting Emma now');
  mocks.setGroupDown.mockResolvedValueOnce({ ok: true, set_down_at: null });
  await press('Pick it back up');
  expect(link()).toContain('join=circle-1');
});

it('asks only the friends who were chosen, and says who needs the link', async () => {
  remember('old', 'Emma', { ada: 'Ada', bola: 'Bola', chika: 'Chika', me: 'Tunde' });
  mocks.createGroup.mockReset().mockResolvedValue({ ...mocks.group, created_at: 2 });
  mocks.askIntoNextBook.mockReset().mockResolvedValue(['ada']);
  await show({ targetDoc: next, me: host });
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('fieldset input')];
  expect(boxes().map((b) => b.checked)).toEqual([false, false, false]);
  await tick('Ada');
  await tick('Bola');
  expect(boxes().map((b) => b.disabled)).toEqual([false, false, true]);
  await press('Start, and ask Ada and Bola');
  expect(mocks.askIntoNextBook).toHaveBeenCalledWith('old', 'circle-1', ['ada', 'bola']);
  expect(document.body.textContent).toContain('Ada will find your invite on their shelf.');
  expect(document.body.textContent).toContain('could not reach Bola');
});

it('never asks anyone into an encrypted circle, whose key only the link carries', async () => {
  remember('old', 'Emma', { ada: 'Ada' });
  mocks.createGroup.mockReset().mockResolvedValue({ ...mocks.group, created_at: 2 });
  mocks.askIntoNextBook.mockReset();
  await show({ targetDoc: next, me: host });
  await tick('Ada');
  await tick('End-to-end encrypted');
  await press('Create Circle & Get Invite Link');
  expect(mocks.createGroup).toHaveBeenCalledTimes(1);
  expect(mocks.askIntoNextBook).not.toHaveBeenCalled();
});

it('offers a free host to set the last book down, in one step', async () => {
  remember('old', 'Emma', { ada: 'Ada' });
  mocks.createGroup
    .mockReset()
    .mockRejectedValueOnce(
      new ApiError('no', 403, 'FREE_CIRCLE_LIMIT', { open_circles: [{ id: 'old', title: 'Emma' }] })
    )
    .mockResolvedValue({ ...mocks.group, created_at: 2 });
  mocks.askIntoNextBook.mockReset().mockResolvedValue(['ada']);
  await show({ targetDoc: next, me: host });
  await tick('Ada');
  await press('Start, and ask Ada');
  expect(document.body.textContent).toContain('You’re still hosting Emma.');
  await press('Set it down and start this one');
  expect(mocks.createGroup).toHaveBeenLastCalledWith(expect.objectContaining({ set_down: ['old'] }));
  expect(mocks.askIntoNextBook).toHaveBeenCalledTimes(1);
  expect(window.localStorage.getItem('marge:doc-group:Emma')).toBe('old');
});

it('lets a seated reader back into a circle whose book is set down, and no one new', async () => {
  mocks.group = { ...mocks.group, set_down_at: 1, has_seat: false };
  await show({ joinGroupId: 'circle-1' });
  expect(document.body.textContent).toContain('not taking new readers');
  await act(async () => root.render(null));
  mocks.group = { ...mocks.group, has_seat: true };
  await show({ joinGroupId: 'circle-1' });
  expect(document.querySelector('input[type="file"]')).not.toBeNull();
});

it('asks the last circle’s friends once the reader has said yes to them', async () => {
  remember('old', 'Emma', { ada: 'Ada' }, { set_down_at: 5 });
  mocks.createGroup.mockReset().mockResolvedValue({ ...mocks.group, created_at: 2 });
  mocks.askIntoNextBook.mockReset().mockResolvedValue(['ada']);
  await show({ targetDoc: next, me: host, askAlong: true });
  await press('Start, and ask Ada');
  expect(mocks.askIntoNextBook).toHaveBeenCalledWith('old', 'circle-1', ['ada']);
});
