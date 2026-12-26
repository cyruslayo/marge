import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { passageText } from '../core/passage';
import { checkAnnotationSignature } from '../core/annotationSignature';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import type { Roster } from '../workers/syncClient';
import { scrollBehavior } from './motion';
import type { ShareCardQuotePayload } from './ShareCardSheet';
import { getAuthorMeta } from './readerHelpers';
import {
  ReportSheet,
  SafetyMenu,
  blockReader,
  useBlockedUsers,
  type ReportTarget,
} from './SafetyActions';
import { VoicePill } from './VoicePill';

interface InlineThreadProps {
  annotations: VisibleAnnotation[];
  onClose: () => void;
  /** Content only, for hosts that supply their own title and close control. */
  bare?: boolean;
  /**
   * Set when the thread is open in the margin, beside its passage and under its author's name:
   * neither is repeated, and a reply can be typed straight away. Holds the notes' text classes.
   */
  marginText?: string;
}

/** Half-typed replies by note, so closing a note or turning the page does not lose one. */
const replyDrafts = new Map<string, string>();

/** Lets the reader delete, reply to, or react to entries wherever a thread is shown. */
export const ThreadActionsContext = createContext<{
  canDelete: (annotation: VisibleAnnotation) => boolean;
  onDelete: (annotation: VisibleAnnotation) => void;
  /** False for a note that is not in the open circle: an answer to it would reach nobody. */
  canAnswer?: (annotation: VisibleAnnotation) => boolean;
  /** The reader's own note from outside the open circle, and whether anyone else ever had it. */
  outsideCircle?: (annotation: VisibleAnnotation) => 'private' | 'other-circle' | null;
  /** Resolves to false when the reply was not saved, so its words stay in the field. */
  onReply?: (parent: VisibleAnnotation, bodyText: string) => Promise<boolean>;
  onToggleReaction?: (annotation: VisibleAnnotation, emoji: string) => Promise<void>;
  currentUserId?: string;
  isSealed?: (annotation: VisibleAnnotation) => boolean;
  /** Turns this note into an editorial share card. */
  onShareCard?: (payload: ShareCardQuotePayload) => void;
} | null>(null);

const QUICK_REACTIONS = ['👍', '❤️', '🤔', '🔥'] as const;

/** Display names and colours of circle members, so roster authors render with their own colour. */
export const RosterContext = createContext<Roster>({});

const KIND_LABEL: Record<VisibleAnnotation['type'], string> = {
  highlight: 'highlight',
  comment: 'note',
  voice: 'voice memo',
  scribble: 'scribble',
};

function VerifiedBadge({ annotation }: { annotation: VisibleAnnotation }) {
  const [status, setStatus] = useState<'none' | 'valid' | 'invalid'>('none');

  useEffect(() => {
    if (!annotation.signature || !annotation.signer_public_jwk) {
      setStatus('none');
      return;
    }
    let active = true;
    void checkAnnotationSignature(annotation).then((result) => {
      if (active) setStatus(result);
    });
    return () => {
      active = false;
    };
  }, [annotation]);

  if (status === 'none') return null;
  return status === 'valid' ? (
    <span
      title="Cryptographically signed by author device"
      className="inline-flex items-center rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700"
    >
      ✓ Verified
    </span>
  ) : (
    <span
      title="Signature mismatch"
      className="inline-flex items-center rounded-full bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700"
    >
      ⚠ Invalid sig
    </span>
  );
}

export function InlineThread({ annotations, onClose, bare = false, marginText }: InlineThreadProps) {
  const asideRef = useRef<HTMLElement | null>(null);
  const actions = useContext(ThreadActionsContext);
  const roster = useContext(RosterContext);
  const { blockedSet } = useBlockedUsers();
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const draftId = marginText === undefined ? null : annotations[0]?.id;
  const [replyText, setReplyTextState] = useState(() => (draftId && replyDrafts.get(draftId)) || '');
  const setReplyText = (text: string) => {
    setReplyTextState(text);
    if (!draftId) return;
    if (text) replyDrafts.set(draftId, text);
    else replyDrafts.delete(draftId);
  };
  const [sendingReply, setSendingReply] = useState(false);
  const [reportTarget, setReportTarget] = useState<ReportTarget | null>(null);
  const [safetyNotice, setSafetyNotice] = useState<string | null>(null);

  // Hide blocked readers immediately, before the server round trip.
  const visibleAnnotations = useMemo(
    () => annotations.filter((annotation) => !blockedSet.has(annotation.author_id)),
    [annotations, blockedSet]
  );

  const { roots, repliesByParent } = useMemo(() => {
    const idSet = new Set(visibleAnnotations.map((a) => a.id));
    const rootList: VisibleAnnotation[] = [];
    const replyMap = new Map<string, VisibleAnnotation[]>();
    for (const ann of visibleAnnotations) {
      if (ann.parent_id && idSet.has(ann.parent_id)) {
        const list = replyMap.get(ann.parent_id) ?? [];
        list.push(ann);
        replyMap.set(ann.parent_id, list);
      } else {
        rootList.push(ann);
      }
    }
    for (const list of replyMap.values()) {
      list.sort((a, b) =>
        a.hlc && b.hlc ? a.hlc.localeCompare(b.hlc) : a.created_at - b.created_at
      );
    }
    return { roots: rootList, repliesByParent: replyMap };
  }, [visibleAnnotations]);

  useEffect(() => {
    const el = asideRef.current;
    if (!el || bare) return;
    el.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
  }, [visibleAnnotations, bare]);

  if (visibleAnnotations.length === 0) return null;

  async function submitReply(parent: VisibleAnnotation) {
    const text = replyText.trim();
    if (!text || !actions?.onReply || sendingReply) return;
    setSendingReply(true);
    try {
      if (!(await actions.onReply(parent, text))) return;
      setReplyText('');
      setReplyTargetId(null);
    } finally {
      setSendingReply(false);
    }
  }

  function renderEntry(ann: VisibleAnnotation, isReply: boolean) {
    const author = getAuthorMeta(ann.author_id, roster);
    const sealed = actions?.isSealed?.(ann) ?? false;
    const replies = isReply ? [] : (repliesByParent.get(ann.id) ?? []);
    const reactions = ann.reactions ?? {};
    const inMargin = marginText !== undefined;
    const marginRoot = inMargin && !isReply;
    const canAnswer = actions?.canAnswer?.(ann) ?? true;
    const outside = actions?.outsideCircle?.(ann) ?? null;
    // A card can go anywhere, so only its writer may put a note on one.
    const canShareCard = Boolean(
      ann.type === 'comment' && ann.body_text && actions?.onShareCard && actions.canDelete(ann)
    );

    const replyForm = (marginRoot ? !sealed : replyTargetId === ann.id) && canAnswer && actions?.onReply && (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitReply(ann);
        }}
        className="flex items-center gap-1.5 pt-1"
      >
        <input
          type="text"
          value={replyText}
          onChange={(e) => setReplyText(e.target.value)}
          placeholder={marginRoot ? `Reply to ${author.name}` : 'Write a reply…'}
          aria-label="Reply text"
          style={{
            backgroundColor: 'var(--reader-bg, #FAF8F5)',
            borderColor: 'var(--reader-border, #E7E5E4)',
            color: 'var(--reader-text, #1C1917)',
          }}
          className="min-h-[44px] min-w-0 flex-1 rounded-xl border px-3 text-xs"
        />
        <button
          type="submit"
          disabled={!replyText.trim() || sendingReply}
          style={{
            backgroundColor: 'var(--reader-accent, #B45309)',
            color: '#FFFFFF',
          }}
          className="min-h-[44px] rounded-xl px-3 text-xs font-medium disabled:opacity-40 cursor-pointer"
        >
          Send
        </button>
      </form>
    );

    const header = (
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {!marginRoot && <span
            style={author.badgeStyle}
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${author.badgeStyle ? '' : author.badgeBg}`}
          >
            {author.name}
          </span>}
          <VerifiedBadge annotation={ann} />
          <span
            style={{ color: 'var(--reader-muted, #A8A29E)' }}
            className="text-[11px] capitalize"
          >
            {ann.unlock_at_block != null ? 'reveal later' : isReply ? 'reply' : ann.type}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <span
            style={{ color: 'var(--reader-muted, #A8A29E)' }}
            className="text-[11px]"
          >
            {new Date(ann.created_at).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
          {!actions?.currentUserId || ann.author_id !== actions.currentUserId ? (
            <SafetyMenu
              label="Note safety actions"
              items={[
                {
                  label: 'Report',
                  onSelect: () =>
                    setReportTarget({
                      kind: 'annotation',
                      id: ann.id,
                      groupId: ann.group_id,
                      label: ann.body_text
                        ? `“${ann.body_text.slice(0, 90)}”`
                        : `Note on “${passageText(ann, ' ').slice(0, 60)}”`,
                    }),
                },
                {
                  label: 'Block user',
                  tone: 'danger',
                  onSelect: () => {
                    void blockReader(ann.author_id)
                      .then(() =>
                        setSafetyNotice(`Blocked ${author.name}. Their notes are now hidden.`)
                      )
                      .catch((err: unknown) =>
                        setSafetyNotice(
                          err instanceof Error ? err.message : 'Could not block this reader'
                        )
                      );
                  },
                },
              ]}
            />
          ) : null}
        </div>
      </div>
    );

    return (
      <div
        key={ann.id}
        className={isReply && !inMargin ? 'ml-3 border-l-2 pl-3 space-y-1.5' : 'space-y-1.5'}
        style={isReply ? { borderColor: 'var(--reader-border, #E7E5E4)' } : undefined}
      >
        {!marginRoot && header}

        {!isReply && !inMargin && (
          <p
            style={{
              borderColor: 'var(--reader-border, #E7E5E4)',
              color: 'var(--reader-muted, #78716C)',
            }}
            className="whitespace-pre-line border-l-2 pl-2.5 text-xs italic"
          >
            &ldquo;{passageText(ann)}&rdquo;
          </p>
        )}

        {sealed ? (
          <div
            style={{
              borderColor: 'var(--reader-border, #E7E5E4)',
              color: 'var(--reader-muted, #78716C)',
            }}
            className="rounded-xl border border-dashed px-3 py-2 text-xs"
          >
            <span className="font-medium">
              Hidden until {ann.unlock_chapter_title || 'a later chapter'}
            </span>
            <span className="block text-[11px] opacity-80">
              Keep reading to reveal this note.
            </span>
          </div>
        ) : (
          <>
            {ann.type === 'comment' && ann.body_text && (
              <p className={`select-text ${inMargin ? marginText : 'text-sm leading-relaxed'}`}>
                {inMargin ? <span className="marge-prose">{ann.body_text}</span> : ann.body_text}
              </p>
            )}

            {ann.type === 'highlight' && (
              <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-xs">
                Highlighted passage.
              </p>
            )}

            {ann.type === 'voice' && <VoicePill annotation={ann} />}

            {/* Drawing was removed; older records stay readable as a label. */}
            {ann.type === 'scribble' && (
              <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-xs">
                Scribble from an earlier version (no longer shown).
              </p>
            )}
          </>
        )}

        {marginRoot && header}

        {outside && (
          <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-[11px]">
            {outside === 'private'
              ? 'Only you see this. It is not in this circle.'
              : 'From another circle. It is not shared here.'}
          </p>
        )}

        {!sealed && (
          (canAnswer && (actions?.onToggleReaction || actions?.onReply)) ||
          actions?.canDelete(ann) ||
          canShareCard
        ) && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div className="flex flex-wrap items-center gap-1">
              {canAnswer &&
                actions?.onToggleReaction &&
                QUICK_REACTIONS.map((emoji) => {
                  const users = reactions[emoji] ?? [];
                  const active = actions.currentUserId ? users.includes(actions.currentUserId) : false;
                  return (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => void actions.onToggleReaction?.(ann, emoji)}
                      style={{
                        borderColor: active
                          ? 'var(--reader-accent, #B45309)'
                          : 'var(--reader-border, #E7E5E4)',
                      }}
                      className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-full border px-2.5 text-xs cursor-pointer transition-transform active:scale-95 ${
                        active ? 'font-semibold' : 'opacity-75 hover:opacity-100'
                      }`}
                    >
                      <span>{emoji}</span>
                      {users.length > 0 && <span>{users.length}</span>}
                    </button>
                  );
                })}
            </div>
            <div className="flex items-center gap-1">
              {canShareCard && (
                <button
                  type="button"
                  onClick={() =>
                    actions?.onShareCard?.({
                      quote: passageText(ann),
                      note: ann.body_text,
                      authorName: author.name,
                    })
                  }
                  aria-label="Share this margin note as a card"
                  style={{ color: 'var(--reader-muted, #78716C)' }}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-xl px-2.5 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
                >
                  <svg
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                    className="h-3.5 w-3.5 stroke-current"
                    fill="none"
                    strokeWidth="1.5"
                  >
                    <path d="M8 2.5v7.2M5.2 5.2 8 2.4l2.8 2.8" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M3.4 8.6v3.6a1.4 1.4 0 0 0 1.4 1.4h6.4a1.4 1.4 0 0 0 1.4-1.4V8.6" strokeLinecap="round" />
                  </svg>
                  Share
                </button>
              )}
              {canAnswer && !isReply && !inMargin && actions?.onReply && (
                <button
                  type="button"
                  onClick={() => {
                    setReplyTargetId((prev) => (prev === ann.id ? null : ann.id));
                    setReplyText('');
                  }}
                  style={{ color: 'var(--reader-muted, #78716C)' }}
                  className="min-h-[44px] rounded-xl px-2.5 text-xs font-medium hover:opacity-80 cursor-pointer"
                >
                  Reply
                </button>
              )}
              {actions?.canDelete(ann) && (
                <button
                  type="button"
                  onClick={() => actions.onDelete(ann)}
                  aria-label={`Delete ${KIND_LABEL[ann.type]}`}
                  style={{ color: 'var(--reader-muted, #78716C)' }}
                  className="min-h-[44px] rounded-xl px-2.5 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
                >
                  Delete
                </button>
              )}
            </div>
          </div>
        )}

        {!marginRoot && replyForm}

        {replies.length > 0 && (
          <div className="space-y-2.5 pt-1">
            {replies.map((reply) => renderEntry(reply, true))}
          </div>
        )}

        {marginRoot && replyForm}
      </div>
    );
  }

  return (
    <aside
      ref={asideRef}
      data-interactive="true"
      style={
        bare
          ? undefined
          : {
              backgroundColor: 'var(--reader-surface, #FFFFFF)',
              borderColor: 'var(--reader-border, #E7E5E4)',
              color: 'var(--reader-text, #1C1917)',
            }
      }
      aria-label="Margin thread"
      className={bare ? 'space-y-3 pb-2' : 'my-4 scroll-mb-24 rounded-2xl border p-3.5 shadow-sm space-y-3'}
    >
      <div
        hidden={bare}
        style={{ borderColor: 'var(--reader-border, #F5F5F4)' }}
        className={bare ? undefined : 'flex items-center justify-between border-b pb-2'}
      >
        <span
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="text-xs font-semibold uppercase tracking-wider"
        >
          Margin Thread ({visibleAnnotations.length})
        </span>
        <button
          type="button"
          onClick={onClose}
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="min-h-[44px] min-w-[44px] rounded-xl px-3 text-xs font-medium transition-transform duration-100 ease-out hover:opacity-80 active:scale-95 cursor-pointer"
        >
          Collapse
        </button>
      </div>

      {safetyNotice && (
        <p
          aria-live="polite"
          style={{ color: 'var(--reader-muted, #78716C)' }}
          className="text-[11px]"
        >
          {safetyNotice}
        </p>
      )}

      <div className="space-y-3">
        {roots.map((ann) => renderEntry(ann, false))}
      </div>

      <ReportSheet
        open={Boolean(reportTarget)}
        target={reportTarget}
        onClose={() => setReportTarget(null)}
      />
    </aside>
  );
}
