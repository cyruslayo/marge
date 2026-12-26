import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { CanonicalDocument } from '../core/types';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import {
  getGroupProgress,
  type ProgressSnapshot,
  type Roster,
  type SocketStatus,
} from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';
import { buildProgressRows, excerptOf } from './chapterPulse';
import { circleRhythmClient, formatFinishByLabel } from './circleRhythmClient';
import { CircleProgressList } from './CircleProgressList';
import { circleChapterNotes, mostAnnotatedBlock } from './circleNotes';

interface CircleSheetProps {
  open: boolean;
  onClose: () => void;
  doc: CanonicalDocument | null;
  groupId: string;
  isSyncedGroup: boolean;
  connectionStatus: SocketStatus;
  chapterTitle: string;
  chapterStartBlock: number;
  chapterEndBlock: number;
  highWaterBlock: number;
  annotationsByBlock: ReadonlyMap<number, readonly VisibleAnnotation[]>;
  isSealed: (ann: VisibleAnnotation) => boolean;
  roster: Roster;
  /** Opens the circle settings sheet, which holds the invite link. */
  onInvite: () => void;
  /** Jumps to a note's passage. The caller closes this sheet. */
  onOpenNote: (blockIndex: number) => void;
  /** The offer to leave earlier notes, shown below the circle's own. */
  earlierNotes?: ReactNode;
}

const CARD_STYLE = {
  backgroundColor: 'var(--reader-surface)',
  borderColor: 'var(--reader-border)',
  color: 'var(--reader-text)',
} as const;
const MUTED_STYLE = { color: 'var(--reader-muted)' } as const;

/** The note's text, its transcript for a voice note, or a plain label when it has neither. */
function noteLabel(ann: VisibleAnnotation): string {
  const text = ann.body_text?.trim() || ann.transcript_text?.trim();
  if (text) return excerptOf(text, 140);
  return ann.type === 'voice' ? 'Voice note' : 'Highlighted a passage';
}

/** Circle: who is reading, how far they have got, and the notes on this chapter. */
const SYNC_LABELS: Record<SocketStatus, string> = {
  connecting: 'checking for new notes…',
  connected: 'up to date',
  offline: 'not up to date yet',
};

export function CircleSheet({
  open,
  onClose,
  doc,
  groupId,
  isSyncedGroup,
  connectionStatus,
  chapterTitle,
  chapterStartBlock,
  chapterEndBlock,
  highWaterBlock,
  annotationsByBlock,
  isSealed,
  roster,
  onInvite,
  onOpenNote,
  earlierNotes,
}: CircleSheetProps) {
  const [snapshots, setSnapshots] = useState<ProgressSnapshot[]>([]);
  const [progressError, setProgressError] = useState<string | null>(null);
  const [finishBy, setFinishBy] = useState<string | null>(null);

  // The host's optional finish-by date lives on the reading plan; members can read it.
  useEffect(() => {
    if (!open || !isSyncedGroup) {
      setFinishBy(null);
      return;
    }
    let active = true;
    circleRhythmClient
      .getReadingPlan(groupId)
      .then((res) => {
        if (active) setFinishBy(res.plan?.targetDate ?? null);
      })
      .catch(() => {
        // No plan, or not readable: the line is left out.
      });
    return () => {
      active = false;
    };
  }, [open, isSyncedGroup, groupId]);

  useEffect(() => {
    if (!open || !isSyncedGroup) return;
    let active = true;
    setSnapshots([]);
    setProgressError(null);
    getGroupProgress(groupId)
      .then((rows) => {
        if (active) setSnapshots(rows);
      })
      .catch((err: unknown) => {
        if (active) {
          setProgressError(err instanceof Error ? err.message : 'Reader progress is unavailable');
        }
      });
    return () => {
      active = false;
    };
  }, [open, isSyncedGroup, groupId]);

  const progressRows = useMemo(() => buildProgressRows(snapshots, false), [snapshots]);

  const notes = useMemo(
    () =>
      circleChapterNotes(
        annotationsByBlock,
        chapterStartBlock,
        chapterEndBlock,
        highWaterBlock,
        isSealed
      ),
    [annotationsByBlock, chapterStartBlock, chapterEndBlock, highWaterBlock, isSealed]
  );

  const topPassage = useMemo(() => {
    const best = mostAnnotatedBlock(
      annotationsByBlock,
      chapterStartBlock,
      chapterEndBlock,
      highWaterBlock,
      isSealed
    );
    if (!best || !doc) return null;
    const block = doc.blocks.find((b) => b.block_index === best.blockIndex);
    return block ? { blockIndex: best.blockIndex, excerpt: excerptOf(block.text, 120) } : null;
  }, [annotationsByBlock, chapterStartBlock, chapterEndBlock, highWaterBlock, isSealed, doc]);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Circle"
      subtitle={isSyncedGroup ? `${chapterTitle} · ${SYNC_LABELS[connectionStatus]}` : 'Read with friends'}
    >
      <div className="space-y-4 pb-3">
        {isSyncedGroup && formatFinishByLabel(finishBy) && (
          <p className="text-xs font-medium" style={MUTED_STYLE} data-testid="circle-finish-by">
            {formatFinishByLabel(finishBy)}
          </p>
        )}
        {!isSyncedGroup ? (
          <section className="space-y-3 rounded-2xl border p-4" style={CARD_STYLE}>
            <p className="text-xs leading-relaxed" style={MUTED_STYLE}>
              Read with friends: start a circle and share the link.
            </p>
            <button
              type="button"
              onClick={onInvite}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Start a circle
            </button>
          </section>
        ) : (
          <>
            <button
              type="button"
              onClick={onInvite}
              className="min-h-[44px] w-full rounded-xl border px-4 text-sm font-medium cursor-pointer"
              style={{ borderColor: 'var(--reader-border)', color: 'var(--reader-text)' }}
            >
              Invite to circle
            </button>

            <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Who's here">
              <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                Who’s here
              </h3>
              <CircleProgressList rows={progressRows} snapshots={snapshots} error={progressError} />
            </section>

            <section className="space-y-2.5 rounded-2xl border p-3.5" style={CARD_STYLE} aria-label="Notes on this chapter">
              <h3 className="text-xs font-semibold uppercase tracking-wider" style={MUTED_STYLE}>
                Notes on this chapter
              </h3>
              {topPassage && (
                <p className="font-serif text-xs leading-relaxed" style={MUTED_STYLE}>
                  Most-annotated passage: “{topPassage.excerpt}”
                </p>
              )}
              {notes.length === 0 ? (
                <p className="text-xs" style={MUTED_STYLE}>No notes on this chapter yet.</p>
              ) : (
                <ul className="space-y-1.5">
                  {notes.map(({ blockIndex, ann }) => (
                    <li key={ann.id}>
                      <button
                        type="button"
                        onClick={() => onOpenNote(blockIndex)}
                        className="flex min-h-[44px] w-full flex-col items-start justify-center rounded-xl px-3 py-2 text-left cursor-pointer"
                      >
                        <span className="text-[11px] font-medium" style={MUTED_STYLE}>
                          {roster[ann.author_id]?.display_name ?? 'Reader'}
                        </span>
                        <span className="text-sm">
                          {noteLabel(ann)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {earlierNotes}
          </>
        )}
      </div>
    </BottomSheet>
  );
}
