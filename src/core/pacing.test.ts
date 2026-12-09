import { describe, expect, it } from 'vitest';
import { computeMilestoneStatus, type MilestonePacingInput } from './pacing';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0); // Wed 9 Dec 2026

function milestone(overrides: Partial<MilestonePacingInput> = {}): MilestonePacingInput {
  return {
    target_chapter_index: 3,
    due_at: NOW + 3 * DAY_MS,
    ...overrides,
  };
}

describe('computeMilestoneStatus', () => {
  it('marks a milestone completed once the reader reaches the target chapter', () => {
    const status = computeMilestoneStatus(milestone(), 3, NOW);
    expect(status).toEqual({
      state: 'completed',
      chaptersRemaining: 0,
      dueLabel: 'Completed ✓',
    });
  });

  it('stays completed even when the goal was finished after its due date', () => {
    const status = computeMilestoneStatus(
      milestone({ due_at: NOW - 5 * DAY_MS }),
      4,
      NOW
    );
    expect(status.state).toBe('completed');
    expect(status.dueLabel).toBe('Completed ✓');
  });

  it('reports a reader on pace with chapters and days remaining', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 5, due_at: NOW + 3 * DAY_MS }),
      3,
      NOW
    );
    expect(status).toEqual({
      state: 'on_pace',
      chaptersRemaining: 2,
      dueLabel: '2 chapters left · Due in 3 days',
    });
  });

  it('uses singular wording for a single chapter and day', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 4, due_at: NOW + DAY_MS }),
      3,
      NOW
    );
    expect(status.dueLabel).toBe('1 chapter left · Due in 1 day');
  });

  it('flags a reader behind when more chapters remain than days left', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 7, due_at: NOW + 2 * DAY_MS }),
      3,
      NOW
    );
    expect(status).toEqual({
      state: 'behind',
      chaptersRemaining: 4,
      dueLabel: '2 chapters behind',
    });
  });

  it('flags a goal with no days left as behind', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 3, due_at: NOW }),
      2,
      NOW
    );
    expect(status.state).toBe('behind');
    expect(status.dueLabel).toBe('1 chapter behind');
  });

  it('reports overdue days once the due date has passed', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 3, due_at: NOW - DAY_MS }),
      2,
      NOW
    );
    expect(status).toEqual({
      state: 'overdue',
      chaptersRemaining: 1,
      dueLabel: 'Overdue by 1 day',
    });
  });

  it('pluralises multi-day overdue goals', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 3, due_at: NOW - 3 * DAY_MS }),
      1,
      NOW
    );
    expect(status.dueLabel).toBe('Overdue by 3 days');
  });

  it('treats a chapter index at or past the target as no work left', () => {
    const status = computeMilestoneStatus(
      milestone({ target_chapter_index: 0 }),
      0,
      NOW
    );
    expect(status.state).toBe('completed');
    expect(status.chaptersRemaining).toBe(0);
  });
});
