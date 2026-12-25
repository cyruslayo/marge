/** The page after a book's last one: a place for last words, and the way back to what was marked. */
import { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { RosterContext } from './InlineThread';
import type { BookMark } from './lastWords';
import { authorInk, getAuthorMeta } from './readerHelpers';
import { type ReaderPrefs, READER_FONTS } from './readerPrefs';
import { blockReader, ReportSheet, type ReportTarget, SafetyMenu } from './SafetyActions';

export interface BookEndingProps {
  /** Closed, the page is still there to be uncovered as the last one turns. */
  view: 'closed' | 'last' | 'marks';
  prefs: ReaderPrefs;
  bookTitle: string;
  finished: string;
  mine: VisibleAnnotation | null;
  friends: VisibleAnnotation[];
  /** Where the friends are who have nothing here yet, and how many of them are still reading. */
  elsewhere: { lines: string[]; waiting: number };
  /** Friends will see the words, not only the reader. */
  shared: boolean;
  draft: string | null;
  onDraft: (text: string | null) => void;
  onLeave: (text: string) => Promise<'saved' | 'failed' | 'later'>;
  /** Null until they have been read from storage. */
  marks: BookMark[] | null;
  chapters: Array<{ start_block: number; title: string }>;
  isOwn: (note: VisibleAnnotation) => boolean;
  isSealed: (note: VisibleAnnotation) => boolean;
  onOpenMark: (mark: BookMark) => void;
  onView: (view: 'closed' | 'last' | 'marks') => void;
  onShare: () => void;
  onShelf: () => void;
  extra?: ReactNode;
}

const COUNT = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

function noteText(note: VisibleAnnotation, sealed: boolean): string {
  if (sealed) return 'Hidden until you reach its chapter';
  if (note.type === 'voice') return note.transcript_text || 'Voice note';
  if (note.type === 'scribble') return note.body_text || 'Scribble';
  return note.body_text ?? '';
}

function FriendsNote({ note, text, onReport }: {
  note: VisibleAnnotation;
  text: string;
  onReport?: (target: ReportTarget) => void;
}) {
  const author = getAuthorMeta(note.author_id, useContext(RosterContext));
  return (
    <div className="marge-ending-note" style={{ '--author': authorInk(author) } as React.CSSProperties}>
      <div className="flex items-start justify-between gap-2">
        <p className="marge-margin-name">{author.name}</p>
        {onReport && (
          <SafetyMenu
            label={`More about ${author.name}’s words`}
            className="marge-ending-more"
            items={[
              {
                label: 'Report',
                onSelect: () =>
                  onReport({
                    kind: 'annotation',
                    id: note.id,
                    groupId: note.group_id,
                    label: `“${text.slice(0, 90)}”`,
                  }),
              },
              {
                label: 'Block user',
                tone: 'danger',
                onSelect: () => void blockReader(note.author_id).catch(() => {}),
              },
            ]}
          />
        )}
      </div>
      <p className="marge-ending-words">{text}</p>
    </div>
  );
}

export function BookEnding(props: BookEndingProps) {
  const { view, prefs, onView, onShare, onShelf } = props;
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [report, setReport] = useState<ReportTarget | null>(null);

  // A new page starts at its top, for the eye and for a screen reader.
  useEffect(() => {
    if (view === 'closed') return;
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    headingRef.current?.focus({ preventScroll: true });
  }, [view]);

  const fontClass = READER_FONTS.find((f) => f.id === prefs.fontFamily)?.className ?? '';
  const marksOpen = view === 'marks';
  return (
    <div
      ref={scrollerRef}
      data-wheel-scroll="true"
      className={`marge-ending ${fontClass}`}
      style={{ fontSize: `${prefs.fontSize}px` }}
    >
      <div className="marge-ending-page">
        <button
          type="button"
          onClick={() => onView(marksOpen ? 'last' : 'closed')}
          className="marge-ending-back"
        >
          {marksOpen ? '← Back to the last page' : '← Back to the book'}
        </button>
        {marksOpen ? (
          <Marks {...props} headingRef={headingRef} />
        ) : (
          <LastPage {...props} headingRef={headingRef} onReport={setReport} />
        )}
        <nav aria-label="After the book" className="marge-ending-links">
          {!marksOpen && props.marks?.length !== 0 && (
            <button type="button" onClick={() => onView('marks')}>
              Look back at your marks
            </button>
          )}
          <button type="button" onClick={onShare}>
            Share a card
          </button>
          {props.extra}
          <button type="button" onClick={onShelf}>
            Back to your shelf
          </button>
        </nav>
      </div>
      <ReportSheet open={Boolean(report)} target={report} onClose={() => setReport(null)} />
    </div>
  );
}

type Heading = { headingRef: React.RefObject<HTMLHeadingElement | null> };

function LastPage({
  bookTitle,
  finished,
  mine,
  friends,
  elsewhere,
  shared,
  draft,
  onDraft,
  onLeave,
  headingRef,
  onReport,
}: BookEndingProps & Heading & { onReport: (target: ReportTarget) => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const changeRef = useRef<HTMLButtonElement | null>(null);
  const writing = draft !== null || !mine;
  const text = draft ?? '';
  const removing = Boolean(mine) && !text.trim();

  const leave = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    const outcome = await onLeave(text.trim());
    setBusy(false);
    setFailed(outcome === 'failed');
    // The field goes away once its words are left, and focus must not go with it.
    if (outcome === 'saved') window.setTimeout(() => (changeRef.current ?? fieldRef.current)?.focus(), 0);
  };

  return (
    <>
      <header className="text-center">
        <p className="marge-ending-end">The end</p>
        <h1 ref={headingRef} tabIndex={-1} className="marge-ending-title">
          {bookTitle}
        </h1>
        <p className="marge-ending-date">{finished}</p>
        <div aria-hidden="true" className="marge-ending-rule" />
      </header>
      <div className="marge-ending-row">
        {writing ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void leave();
            }}
          >
            <label htmlFor="marge-last-words" className="marge-ending-question">
              What will you remember?
            </label>
            <textarea
              ref={fieldRef}
              id="marge-last-words"
              rows={2}
              maxLength={2000}
              placeholder="A line is plenty"
              value={text}
              onChange={(e) => onDraft(e.target.value)}
              className="marge-ending-field"
            />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <p role="status" className="marge-ending-aside min-w-0 flex-[1_1_12rem]">
                {failed
                  ? 'That did not save. Your words are still here, so you can try again.'
                  : shared
                    ? 'Friends see this when they finish the book too.'
                    : 'Kept with your marks. Only you see it.'}
              </p>
              <div className="ml-auto flex items-center gap-4">
                {mine && (
                  <button
                    type="button"
                    onClick={() => {
                      setFailed(false);
                      onDraft(null);
                    }}
                    className="marge-ending-quiet"
                  >
                    Keep the old ones
                  </button>
                )}
                <button
                  type="submit"
                  disabled={busy || (!mine && !text.trim())}
                  className="marge-ending-leave"
                >
                  {removing ? 'Take them away' : 'Leave it here'}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div>
            <p className="marge-ending-you">You</p>
            <p className="marge-ending-mine">{mine?.body_text}</p>
            <button
              ref={changeRef}
              type="button"
              onClick={() => {
                onDraft(mine?.body_text ?? '');
                window.setTimeout(() => {
                  const field = fieldRef.current;
                  field?.focus();
                  field?.setSelectionRange(field.value.length, field.value.length);
                }, 0);
              }}
              className="marge-ending-quiet"
            >
              Change your words
            </button>
          </div>
        )}
        {(friends.length > 0 || elsewhere.lines.length > 0) && (
          <section aria-label="Friends’ last words" className="marge-ending-friends">
            {friends.map((note) => (
              <FriendsNote key={note.id} note={note} text={note.body_text ?? ''} onReport={onReport} />
            ))}
            {elsewhere.lines.length > 0 && (
              <div className="marge-ending-aside pl-[30px]">
                {elsewhere.lines.map((line) => (
                  <p key={line}>{line}</p>
                ))}
                {mine && !writing && elsewhere.waiting > 0 && (
                  <p>Your words will be waiting for {elsewhere.waiting === 1 ? 'them' : 'them all'}.</p>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </>
  );
}

function Marks({ bookTitle, marks, chapters, isOwn, isSealed, onOpenMark, headingRef }: BookEndingProps & Heading) {
  const list = marks ?? [];
  const count = COUNT[list.length] ?? String(list.length);
  const sections: Array<{ title: string; start: number; marks: BookMark[] }> = [];
  for (const mark of list) {
    const chapter = chapters.filter((c) => c.start_block <= mark.blockIndex).at(-1);
    const start = chapter?.start_block ?? 0;
    const last = sections.at(-1);
    if (last?.start === start) last.marks.push(mark);
    else sections.push({ title: chapter?.title ?? bookTitle, start, marks: [mark] });
  }
  return (
    <div className="marge-ending-marks">
      <h1 ref={headingRef} tabIndex={-1} className="marge-ending-title">
        What you stopped for
      </h1>
      {marks && (
        <p className="marge-ending-intro">
          {list.length === 1
            ? `One place in ${bookTitle}. Choose it to go back to its page.`
            : `${count} places in ${bookTitle}, from first to last. Choose one to go back to its page.`}
        </p>
      )}
      {sections.map((section) => (
        <section key={section.start}>
          <h2 className="marge-ending-chapter">{section.title}</h2>
          <ul>
            {section.marks.map((mark) => {
              const said = (own: boolean) =>
                mark.entries.filter((n) => isOwn(n) === own && noteText(n, isSealed(n)));
              return (
                <li key={mark.id} className="marge-ending-row">
                  <div>
                    <button type="button" onClick={() => onOpenMark(mark)} className="marge-ending-quote">
                      <span>{mark.quote || 'A passage in this chapter'}</span>
                    </button>
                    {said(true).map((note) => (
                      <p key={note.id} className="marge-ending-words mt-1.5">
                        <span className="marge-ending-you mr-2.5">You</span>
                        {noteText(note, false)}
                      </p>
                    ))}
                  </div>
                  {said(false).length > 0 && (
                    <div className="marge-ending-friends">
                      {said(false).map((note) => (
                        <FriendsNote key={note.id} note={note} text={noteText(note, isSealed(note))} />
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
