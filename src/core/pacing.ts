/**
 * Reading milestone pacing.
 *
 * A Circle host sets a reading goal ("Week 1: Chapters 1–4", due Friday). The
 * helper below turns the target chapter and due date into a single status the
 * reader can act on. It is deliberately pure and platform-free so the server,
 * the reader UI and tests all agree on the wording.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type MilestoneState = 'completed' | 'on_pace' | 'behind' | 'overdue';

/** The fields pacing needs; any full milestone record satisfies this shape. */
export interface MilestonePacingInput {
  /** Zero-based index of the chapter the Circle should finish by `due_at`. */
  target_chapter_index: number;
  /** Epoch ms when the goal is due. */
  due_at: number;
}

export interface MilestoneStatus {
  state: MilestoneState;
  /** Chapters left between the reader and the goal, never negative. */
  chaptersRemaining: number;
  /** Human label for the card, e.g. `2 chapters left · Due in 3 days`. */
  dueLabel: string;
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

/**
 * Compares the reader's current chapter to a milestone.
 *
 * Pacing assumes roughly one chapter per day, which is the default plan the
 * host UI offers. A reader is `behind` when more chapters remain than days are
 * left before the goal is due, and `overdue` once the due date passes with the
 * target chapter still unread. Reaching the target chapter always wins, even
 * if it happens after the due date: the goal is done.
 */
export function computeMilestoneStatus(
  milestone: MilestonePacingInput,
  currentChapterIndex: number,
  now: number = Date.now()
): MilestoneStatus {
  const target = Number.isFinite(milestone.target_chapter_index)
    ? Math.max(0, Math.floor(milestone.target_chapter_index))
    : 0;
  const current = Number.isFinite(currentChapterIndex)
    ? Math.max(0, Math.floor(currentChapterIndex))
    : 0;
  const chaptersRemaining = Math.max(0, target - current);

  if (chaptersRemaining === 0) {
    return { state: 'completed', chaptersRemaining: 0, dueLabel: 'Completed ✓' };
  }

  const dueAt = Number.isFinite(milestone.due_at) ? milestone.due_at : 0;
  if (now > dueAt) {
    const overdueDays = Math.max(1, Math.ceil((now - dueAt) / DAY_MS));
    return {
      state: 'overdue',
      chaptersRemaining,
      dueLabel: `Overdue by ${plural(overdueDays, 'day')}`,
    };
  }

  const daysLeft = Math.max(0, Math.ceil((dueAt - now) / DAY_MS));
  if (chaptersRemaining > daysLeft) {
    const chaptersBehind = chaptersRemaining - daysLeft;
    return {
      state: 'behind',
      chaptersRemaining,
      dueLabel: `${plural(chaptersBehind, 'chapter')} behind`,
    };
  }

  return {
    state: 'on_pace',
    chaptersRemaining,
    dueLabel: `${plural(chaptersRemaining, 'chapter')} left · Due in ${plural(daysLeft, 'day')}`,
  };
}
