/** Wide screens: friends' notes resting beside the text, level with the line they are about. */
import {
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { getOwnUserIds } from '../workers/syncClient';
import { InlineThread, RosterContext, ThreadActionsContext } from './InlineThread';
import { MARGIN_GAP_PX, marginNoteWidth, placeNotes } from './marginLayout';
import type { ActiveThreadState } from './ReaderCanvas';
import { authorInk, CURRENT_USER_ID, getAuthorMeta } from './readerHelpers';
import { type ReaderPrefs, READER_FONTS } from './readerPrefs';
import { useBlockedUsers } from './SafetyActions';
import { isOwnAnnotation } from './useAnnotationUndo';

/** Between one note and the next. */
const NOTE_GAP_PX = 12;
/** Notes pushed further than this from their lines are shortened instead. */
const MAX_DRIFT_PX = 48;
/** The line height of a note's name, which lines up with the marked line. */
const NAME_LINE_PX = 20;

/** The width notes can have beside the text, or 0 when the margin is too narrow for them. */
export function useMarginRoom(column: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!column) {
      setWidth(0);
      return;
    }
    const measure = () => {
      const page = document.documentElement.clientWidth || window.innerWidth;
      setWidth(marginNoteWidth(page - column.getBoundingClientRect().right));
    };
    measure();
    // A centred column at its maximum width can move without changing size.
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(column);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [column]);
  return width;
}

interface MarginThread {
  root: VisibleAnnotation;
  annotations: VisibleAnnotation[];
  /** Rests in the margin. The rest are only shown while they are open. */
  resting: boolean;
}

function threadsOf(
  annotationsByBlock: Map<number, VisibleAnnotation[]>,
  blocked: Set<string>,
  isOwn: (annotation: VisibleAnnotation) => boolean
): MarginThread[] {
  const all = [...annotationsByBlock.values()].flat().filter((a) => !blocked.has(a.author_id));
  const ids = new Set(all.map((a) => a.id));
  const threads = new Map<string, MarginThread>();
  for (const a of all) {
    if (!a.parent_id || !ids.has(a.parent_id)) {
      threads.set(a.id, { root: a, annotations: [a], resting: false });
    }
  }
  for (const a of all) if (a.parent_id) threads.get(a.parent_id)?.annotations.push(a);
  for (const thread of threads.values()) {
    thread.resting = thread.annotations.some(
      (a) => (a.type === 'comment' || a.type === 'voice') && !isOwn(a)
    );
  }
  return [...threads.values()];
}

function marksIn(article: HTMLElement): Array<{ el: HTMLElement; ids: string[] }> {
  return Array.from(article.querySelectorAll<HTMLElement>('mark[data-annotation-ids]')).map(
    (el) => ({ el, ids: el.dataset.annotationIds!.split(' ') })
  );
}

interface MarginNotesProps {
  articleRef: RefObject<HTMLElement | null>;
  /** The page the text is clipped to, in Pages view. */
  viewportRef: RefObject<HTMLElement | null>;
  isPaginated: boolean;
  currentPage: number;
  /** From the start of one page to the start of the next. */
  stride: number;
  /** Changes when the text is laid out again. */
  layoutTick: number;
  width: number;
  prefs: ReaderPrefs;
  annotationsByBlock: Map<number, VisibleAnnotation[]>;
  activeThread: ActiveThreadState | null;
  onToggleThread: (next: ActiveThreadState | null) => void;
}

export function MarginNotes({
  articleRef,
  viewportRef,
  isPaginated,
  currentPage,
  stride,
  layoutTick,
  width,
  prefs,
  annotationsByBlock,
  activeThread,
  onToggleThread,
}: MarginNotesProps) {
  const roster = useContext(RosterContext);
  const actions = useContext(ThreadActionsContext);
  const { blockedSet } = useBlockedUsers();
  const layerRef = useRef<HTMLElement | null>(null);
  const moreRef = useRef<HTMLParagraphElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const userId = actions?.currentUserId ?? CURRENT_USER_ID;

  const threads = useMemo(() => {
    const ownIds = getOwnUserIds();
    return threadsOf(annotationsByBlock, blockedSet, (a) => isOwnAnnotation(a, userId, ownIds));
  }, [annotationsByBlock, blockedSet, userId]);
  // Where passages overlap, one tap asks for several. The first opens and the rest wait below it.
  const asked = threads.filter((thread) =>
    thread.annotations.some((a) => activeThread?.annotationIds.includes(a.id))
  );
  const openThread = asked[0];
  const shown = threads.filter((thread) => thread.resting || asked.includes(thread));

  // Positions are written straight to the notes: they depend on how the text and the notes
  // themselves were laid out, and rendering again for each would show them moving.
  const levelRef = useRef(0);
  const place = () => {
    const layer = layerRef.current;
    const article = articleRef.current;
    const more = moreRef.current;
    if (!layer || !article || !more) return;
    const origin = layer.getBoundingClientRect();
    const text = article.getBoundingClientRect();
    const page = isPaginated ? viewportRef.current?.getBoundingClientRect() : text;
    if (!page) return;
    layer.style.setProperty('--margin-left', `${page.right - origin.left + MARGIN_GAP_PX}px`);

    // A passage that runs over the page has its note on both pages.
    const lines = new Map<string, DOMRect>();
    for (const { el, ids } of marksIn(article)) {
      const rect = Array.from(el.getClientRects()).find(
        (r) => !isPaginated || Math.floor((r.left - text.left + 1) / stride) === currentPage
      );
      if (!rect) continue;
      for (const id of ids) if (!lines.has(id)) lines.set(id, rect);
    }
    const onPage: Array<{ el: HTMLElement; wanted: number }> = [];
    for (const el of layer.querySelectorAll<HTMLElement>('[data-margin-note]')) {
      const rect = lines.get(el.dataset.marginNote!);
      el.style.display = rect ? '' : 'none';
      if (rect) {
        onPage.push({ el, wanted: rect.top - origin.top + (rect.height - NAME_LINE_PX) / 2 });
      }
    }
    onPage.sort((a, b) => a.wanted - b.wanted);

    const top = page.top - origin.top;
    const bottom = isPaginated ? page.bottom - origin.top : Infinity;
    layer.style.setProperty('--margin-height', isPaginated ? `${page.height}px` : 'none');
    const open = onPage.findIndex(({ el }) => el.hasAttribute('data-open'));
    const attempt = (level: number) => {
      layer.dataset.level = String(level);
      return placeNotes(
        onPage.map(({ el, wanted }) => ({ wanted, height: el.offsetHeight })),
        { top, bottom, gap: NOTE_GAP_PX, open }
      );
    };
    // Whole notes, then two lines of each, then names. Opening one leaves the others as they were.
    let level = open >= 0 ? levelRef.current : 0;
    let placed = attempt(level);
    while (level < 2 && (!placed.fits || (open < 0 && level === 0 && placed.drift > MAX_DRIFT_PX))) {
      level += 1;
      placed = attempt(level);
    }
    if (open < 0) levelRef.current = level;
    // Even names can run out of page. Say so, rather than let any go missing.
    let hidden = 0;
    more.style.display = 'none';
    while (!placed.fits && onPage.length > 1) {
      let last = onPage.length - 1;
      if (onPage[last].el.hasAttribute('data-open')) last -= 1;
      onPage[last].el.style.display = 'none';
      onPage.splice(last, 1);
      hidden += 1;
      placed = placeNotes(
        onPage.map(({ el, wanted }) => ({ wanted, height: el.offsetHeight })),
        {
          top,
          bottom: bottom - NAME_LINE_PX - NOTE_GAP_PX,
          gap: NOTE_GAP_PX,
          open: onPage.findIndex(({ el }) => el.hasAttribute('data-open')),
        }
      );
    }
    if (hidden > 0) {
      more.textContent = `${hidden} more on this page. Tap an underlined passage to read its note.`;
      more.style.display = '';
      more.style.top = `${bottom - more.offsetHeight}px`;
    }
    onPage.forEach(({ el }, i) => {
      el.style.top = `${placed.tops[i]}px`;
    });
  };
  const placeRef = useRef(place);
  placeRef.current = place;

  useLayoutEffect(() => {
    placeRef.current();
  }, [threads, activeThread, currentPage, stride, layoutTick, width, prefs, isPaginated, actions]);

  // Pictures and fonts arrive late, and an open thread grows as it is used.
  const shownKey = shown.map((thread) => thread.root.id).join(' ');
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => placeRef.current());
    if (articleRef.current) observer.observe(articleRef.current);
    layerRef.current
      ?.querySelectorAll('[data-margin-note]')
      .forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [shownKey, articleRef]);

  // Pointing at a passage or its note picks out both.
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const onOver = (e: MouseEvent) => {
      const mark =
        e.target instanceof Element ? e.target.closest<HTMLElement>('mark[data-annotation-ids]') : null;
      const ids = mark?.dataset.annotationIds?.split(' ') ?? [];
      setHovered(threads.find((t) => ids.includes(t.root.id))?.root.id ?? null);
    };
    const onLeave = () => setHovered(null);
    article.addEventListener('mouseover', onOver);
    article.addEventListener('mouseleave', onLeave);
    return () => {
      article.removeEventListener('mouseover', onOver);
      article.removeEventListener('mouseleave', onLeave);
    };
  }, [articleRef, threads]);
  useEffect(() => {
    if (!activeThread) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // One press closes one thing: a sheet or a menu first, then the note.
      if (document.querySelector('[role="dialog"]')) return;
      const menu = layerRef.current?.querySelector<HTMLDetailsElement>('details[open]');
      if (menu) {
        menu.open = false;
        return;
      }
      const note = layerRef.current?.contains(document.activeElement)
        ? document.activeElement?.closest('[data-margin-note]')
        : null;
      onToggleThread(null);
      note?.querySelector<HTMLElement>('button')?.focus();
    };
    // Ahead of the sheet's own listener, while the sheet can still be seen to be open.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeThread, onToggleThread]);

  const fontClass = READER_FONTS.find((f) => f.id === prefs.fontFamily)?.className ?? '';
  return (
    <aside
      ref={layerRef}
      aria-label="Notes beside the text"
      className="marge-margin-layer"
      style={{ '--margin-width': `${width}px`, '--margin-text': `${Math.max(14, Math.round(prefs.fontSize * 0.84))}px` } as React.CSSProperties}
    >
      {hovered && (
        // A rule, not an attribute on the marks: changing the page has it copied again for turning.
        <style>{`[data-margins] mark[data-threaded][data-annotation-ids~="${CSS.escape(hovered)}"] { background-color: color-mix(in srgb, var(--author) 20%, transparent); }`}</style>
      )}
      {shown.map((thread) => {
        const { root, annotations } = thread;
        const open = thread === openThread;
        const author = getAuthorMeta(root.author_id, roster);
        const replies = annotations.length - 1;
        return (
          <div
            key={root.id}
            data-margin-note={root.id}
            data-open={open ? 'true' : undefined}
            data-lit={hovered === root.id ? 'true' : undefined}
            data-interactive="true"
            onMouseEnter={() => setHovered(root.id)}
            onMouseLeave={() => setHovered(null)}
            onFocus={() => setHovered(root.id)}
            onBlur={() => setHovered(null)}
            className="marge-margin-note"
            style={{ '--author': authorInk(author) } as React.CSSProperties}
          >
            <button
              type="button"
              aria-expanded={open}
              onClick={() =>
                onToggleThread(
                  open
                    ? null
                    : {
                        blockIndex: root.local_block_index,
                        annotationIds: annotations.map((a) => a.id),
                      }
                )
              }
              className="marge-margin-head"
            >
              <span className="marge-margin-name">
                {author.name}
                {replies > 0 && ` · ${replies} ${replies === 1 ? 'reply' : 'replies'}`}
              </span>
              {!open && (
                <span className={`marge-margin-body ${fontClass}`}>
                  <span className="marge-prose">
                    {actions?.isSealed?.(root)
                      ? `Hidden until ${root.unlock_chapter_title || 'a later chapter'}`
                      : root.type === 'voice'
                        ? 'Voice note'
                        : root.type === 'comment'
                          ? root.body_text
                          : 'Highlighted this'}
                  </span>
                </span>
              )}
            </button>
            {open && (
              <div className="marge-margin-thread" data-wheel-scroll="true">
                <InlineThread
                  annotations={annotations}
                  onClose={() => onToggleThread(null)}
                  bare
                  marginText={`marge-margin-body ${fontClass}`}
                />
              </div>
            )}
          </div>
        );
      })}
      <p ref={moreRef} className="marge-margin-more" style={{ display: 'none' }} />
    </aside>
  );
}
