// @vitest-environment happy-dom
/** Friends' notes resting beside the text on wide screens. */
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { ThreadActionsContext } from './InlineThread';
import { MarginNotes } from './MarginNotes';
import { marginNoteWidth, placeNotes } from './marginLayout';
import type { ActiveThreadState } from './ReaderCanvas';
import { DEFAULT_READER_PREFS, loadReaderPrefs, saveReaderPrefs } from './readerPrefs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const blocked = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('./SafetyActions', async (original) => ({
  ...(await original<typeof import('./SafetyActions')>()),
  useBlockedUsers: () => ({ blockedIds: [...blocked.ids], blockedSet: blocked.ids }),
}));

const page = { top: 0, bottom: 500, gap: 10 };
const notes = (...pairs: Array<[number, number]>) =>
  pairs.map(([wanted, height]) => ({ wanted, height }));

describe('where notes rest', () => {
  it('sits each note level with its line when there is room', () => {
    expect(placeNotes(notes([40, 60], [200, 60]), page)).toEqual({
      tops: [40, 200],
      fits: true,
      drift: 0,
    });
  });

  it('moves a note down to clear the one above', () => {
    expect(placeNotes(notes([40, 60], [50, 60]), page).tops).toEqual([40, 110]);
  });

  it('moves notes up to stay on the page', () => {
    expect(placeNotes(notes([400, 60], [480, 60]), page).tops).toEqual([370, 440]);
  });

  it('keeps an open note at its line and moves the others out of its way', () => {
    expect(placeNotes(notes([100, 60], [130, 200], [180, 60]), { ...page, open: 1 }).tops).toEqual([
      60, 130, 340,
    ]);
  });

  it('leaves room above an open note for the notes before it', () => {
    expect(placeNotes(notes([0, 60], [10, 200], [400, 60]), { ...page, open: 1 })).toMatchObject({
      tops: [0, 70, 400],
      fits: true,
    });
  });

  it('says when notes cannot all be on the page', () => {
    expect(placeNotes(notes([0, 300], [10, 300]), page).fits).toBe(false);
  });

  it('gives notes no width at all rather than a sliver', () => {
    expect(marginNoteWidth(420)).toBe(300);
    expect(marginNoteWidth(340)).toBe(288);
    expect(marginNoteWidth(271)).toBe(0);
  });
});

describe('notes in the margin', () => {
  let host: HTMLDivElement;
  let root: Root;
  const note = (id: string, over: Partial<VisibleAnnotation> = {}) =>
    ({
      id,
      type: 'comment',
      author_id: 'friend-clara',
      body_text: `${id} says`,
      anchor: { exact: 'Text' },
      created_at: 0,
      group_id: 'circle',
      local_block_index: 1,
      ...over,
    }) as unknown as VisibleAnnotation;
  const onToggle = vi.fn<(next: ActiveThreadState | null) => void>();
  const sealed = vi.fn((_: VisibleAnnotation) => false);
  const onReply = vi.fn(async () => true);

  /** Marks at the given heights, on pages 600px apart. */
  function Page({
    list,
    active = null,
    current = 0,
    tick = 0,
  }: {
    list: VisibleAnnotation[];
    active?: ActiveThreadState | null;
    current?: number;
    tick?: number;
  }) {
    const articleRef = useRef<HTMLElement | null>(null);
    const viewportRef = useRef<HTMLDivElement | null>(null);
    return (
      <ThreadActionsContext.Provider
        value={{
          canDelete: () => false,
          onDelete: () => {},
          onReply,
          currentUserId: 'me',
          isSealed: sealed,
        }}
      >
        <div ref={viewportRef} data-viewport="">
          <article ref={articleRef}>
            {list.map((a) => (
              <mark key={a.id} data-annotation-ids={a.id} />
            ))}
          </article>
        </div>
        <MarginNotes
          articleRef={articleRef}
          viewportRef={viewportRef}
          isPaginated
          currentPage={current}
          stride={600}
          layoutTick={tick}
          width={300}
          prefs={DEFAULT_READER_PREFS}
          annotationsByBlock={new Map([[1, list]])}
          activeThread={active}
          onToggleThread={onToggle}
        />
      </ThreadActionsContext.Provider>
    );
  }
  let lines: Record<string, Array<{ left: number; top: number }>>;
  const render = (props: React.ComponentProps<typeof Page>) =>
    act(async () => root.render(<Page {...props} />));
  const shown = () =>
    [...host.querySelectorAll<HTMLElement>('[data-margin-note]')]
      .filter((el) => el.style.display !== 'none')
      .map((el) => el.dataset.marginNote);
  const open = (...ids: string[]) => ({ blockIndex: 1, annotationIds: ids });

  beforeEach(() => {
    lines = {};
    blocked.ids = new Set();
    sealed.mockReset().mockReturnValue(false);
    onToggle.mockClear();
    onReply.mockClear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 800, left: 0, right: 600, width: 600, height: 800 }) as DOMRect
    );
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement
    ) {
      const at = lines[this.dataset.annotationIds ?? ''] ?? [{ left: 0, top: 100 }];
      return at.map(({ left, top }) => ({ left, top, height: 20 })) as unknown as DOMRectList;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it("shows friends' notes, with replies counted, and not the reader's own highlights", async () => {
    await render({
      list: [
        note('a'),
        note('b', { parent_id: 'a', author_id: 'friend-marcus' }),
        note('c', { type: 'highlight', body_text: undefined }),
      ],
    });
    expect(shown()).toEqual(['a']);
    expect(host.textContent).toContain('Clara · 1 reply');
    expect(host.textContent).toContain('a says');
  });

  it('keeps hidden and blocked words out of the margin', async () => {
    sealed.mockImplementation((a) => a.id === 'secret');
    blocked.ids = new Set(['friend-marcus']);
    await render({
      list: [note('secret', { unlock_chapter_title: 'Chapter Nine' } as never), note('b', { author_id: 'friend-marcus' })],
    });
    expect(shown()).toEqual(['secret']);
    expect(host.innerHTML).not.toContain('secret says');
    expect(host.innerHTML).not.toContain('b says');
    expect(host.textContent).toContain('Hidden until Chapter Nine');
  });

  it('shows a note on every page its passage runs across, and no other', async () => {
    lines = { a: [{ left: 0, top: 700 }, { left: 600, top: 20 }] };
    const list = [note('a')];
    await render({ list });
    expect(shown()).toEqual(['a']);
    await render({ list, current: 1 });
    expect(shown()).toEqual(['a']);
    expect(host.querySelector<HTMLElement>('[data-margin-note]')!.style.top).toBe('20px');
    await render({ list, current: 2 });
    expect(shown()).toEqual([]);
  });

  it('says how many notes a very busy page leaves out', async () => {
    await render({ list: Array.from({ length: 15 }, (_, i) => note(`n${i}`)) });
    const count = shown().length;
    expect(count).toBeGreaterThan(5);
    expect(count).toBeLessThan(15);
    expect(host.textContent).toContain(`${15 - count} more on this page`);
  });

  it('opens on a click with everyone in the thread, and closes on Escape', async () => {
    const list = [note('a'), note('b', { parent_id: 'a' })];
    await render({ list });
    act(() => host.querySelector<HTMLElement>('[data-margin-note] button')!.click());
    expect(onToggle).toHaveBeenLastCalledWith(open('a', 'b'));
    await render({ list, active: open('a', 'b') });
    expect(host.textContent).toContain('b says');
    const escape = () =>
      act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    onToggle.mockClear();
    const menu = host.querySelector<HTMLDetailsElement>('details')!;
    menu.open = true;
    escape();
    expect(menu.open).toBe(false);
    const sheet = document.body.appendChild(document.createElement('div'));
    sheet.setAttribute('role', 'dialog');
    escape();
    sheet.remove();
    expect(onToggle).not.toHaveBeenCalled();
    escape();
    expect(onToggle).toHaveBeenLastCalledWith(null);
  });

  it('opens one note at a time where passages overlap, with the others ready to click', async () => {
    const list = [note('a'), note('b'), note('c')];
    await render({ list, active: open('b', 'c') });
    expect(shown()).toEqual(['a', 'b', 'c']);
    expect(
      [...host.querySelectorAll<HTMLElement>('[data-open]')].map((el) => el.dataset.marginNote)
    ).toEqual(['b']);
  });

  it('lights the passage for a reader using the keyboard', async () => {
    await render({ list: [note('a')] });
    await act(async () => host.querySelector<HTMLElement>('[data-margin-note] button')!.focus());
    expect(host.querySelector('style')!.textContent).toContain('[data-annotation-ids~="a"]');
    expect(host.querySelector('[data-lit]')).not.toBeNull();
  });

  it("opens a friend's plain highlight, which has no resting note", async () => {
    const list = [note('h', { type: 'highlight', body_text: undefined })];
    await render({ list });
    expect(shown()).toEqual([]);
    await render({ list, active: open('h') });
    expect(shown()).toEqual(['h']);
  });

  it('keeps a half-typed reply when the text is laid out again, and when the note is closed', async () => {
    const list = [note('draft')];
    await render({ list, active: open('draft') });
    const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Reply text"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(field(), 'I thought so');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await render({ list, active: open('draft'), tick: 1 });
    expect(field().value).toBe('I thought so');
    await render({ list });
    await render({ list, active: open('draft') });
    expect(field().value).toBe('I thought so');
    const send = () =>
      act(async () => {
        field().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    // Asked to sign in first: the words are still there afterwards.
    onReply.mockResolvedValueOnce(false);
    await send();
    expect(field().value).toBe('I thought so');
    await send();
    expect(onReply).toHaveBeenCalledWith(list[0], 'I thought so');
    expect(field().value).toBe('');
  });
});

describe('just the book', () => {
  it('is remembered, and is off for readers who never chose it', () => {
    localStorage.clear();
    expect(loadReaderPrefs().justTheBook).toBe(false);
    saveReaderPrefs({ ...DEFAULT_READER_PREFS, justTheBook: true });
    expect(loadReaderPrefs().justTheBook).toBe(true);
    localStorage.clear();
  });
});
