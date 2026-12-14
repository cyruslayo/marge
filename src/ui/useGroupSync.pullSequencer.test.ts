import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../workers/syncClient';
import { createAuthRequiredThrottle, createGroupSyncPullSequencer } from './useGroupSync';

/**
 * Regression tests for the reset-during-pull race in `useGroupSync`.
 *
 * `removeBlockedUser` zeroes the durable cursors and dispatches
 * `SYNC_CURSORS_RESET`. If a pull is already in flight, that pull read the
 * old cursor before the reset, so its closing `setSyncCursor(latestSeq)`
 * lands *after* the zeroing and re-advances the cursor past the rows the
 * blocked-author filter dropped. Merely queueing a trailing pull then
 * replays from the re-advanced cursor and the notes stay lost. The
 * sequencer must re-apply the reset at the loop boundary — after the
 * in-flight pull's cursor write, before the trailing pull.
 *
 * These tests drive the extracted `createGroupSyncPullSequencer` with a
 * fake pull that faithfully mimics `pullGroupAnnotations`' delta branch:
 * read cursor → fetch filtered delta → (paused here) → apply → write
 * `latest_seq` to the cursor.
 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const ROW = { seq: 1, id: 'ann-a', author_id: 'device-b' };
const LATEST_SEQ = 1;

describe('group sync pull sequencer (reset-during-pull race)', () => {
  it('re-applies a reset arriving during an in-flight pull after its cursor write, so the trailing pull recovers the filtered note', async () => {
    let cursor = 0;
    let blocked = true;
    const applied: string[] = [];
    const pullStartedAt: number[] = [];
    const events: string[] = [];

    const started = deferred();
    const gate = deferred();
    let pullCount = 0;

    const sequencer = createGroupSyncPullSequencer({
      resetCursors: async () => {
        events.push(`sequencer-reset(cursor=${cursor}->0)`);
        cursor = 0;
      },
      pullOnce: async () => {
        pullCount += 1;
        const myPull = pullCount;
        const since = cursor;
        pullStartedAt.push(since);
        events.push(`pull${myPull}:start(cursor=${since})`);
        // Snapshot the filtered delta now, as the real pull does at fetch time.
        const wires = [ROW].filter((r) => r.seq > since && !(blocked && r.author_id === 'device-b'));
        if (myPull === 1) {
          started.resolve();
          await gate.promise; // paused mid-flight: cursor read, delta fetched, nothing applied/written yet
        }
        for (const wire of wires) applied.push(wire.id);
        // Closing cursor write (setSyncCursor(latest_seq)) — lands after any
        // external reset that happened while this pull was paused.
        cursor = LATEST_SEQ;
        events.push(`pull${myPull}:write(cursor=${cursor},applied=[${wires.map((w) => w.id).join(',')}])`);
      },
    });

    const firstRound = sequencer.runPull();
    await started.promise;

    // The unblock, mid-flight: SafetyActions' durable reset zeroes the
    // cursor, then the dispatched event reaches the listener.
    blocked = false;
    cursor = 0;
    events.push('external-reset(cursor=0)');
    void sequencer.requestResetPull();

    gate.resolve();
    await firstRound;

    // Without the boundary re-reset, pull2 would have started at cursor=1
    // (written by pull1 after the external reset) and ann-a would be lost.
    expect(pullStartedAt).toEqual([0, 0]);
    expect(applied).toEqual(['ann-a']);
    expect(cursor).toBe(LATEST_SEQ);
    expect(events).toEqual([
      'pull1:start(cursor=0)',
      'external-reset(cursor=0)',
      'pull1:write(cursor=1,applied=[])',
      'sequencer-reset(cursor=1->0)',
      'pull2:start(cursor=0)',
      'pull2:write(cursor=1,applied=[ann-a])',
    ]);
  });

  it('a reset arriving while idle is applied before the pull it triggers', async () => {
    let cursor = 5; // advanced durable cursor
    const applied: string[] = [];
    const events: string[] = [];

    const sequencer = createGroupSyncPullSequencer({
      resetCursors: async () => {
        events.push(`reset(cursor=${cursor}->0)`);
        cursor = 0;
      },
      pullOnce: async () => {
        const since = cursor;
        events.push(`pull:start(cursor=${since})`);
        for (const row of [ROW]) if (row.seq > since) applied.push(row.id);
        cursor = LATEST_SEQ;
      },
    });

    await sequencer.requestResetPull();

    expect(events).toEqual(['reset(cursor=5->0)', 'pull:start(cursor=0)']);
    expect(applied).toEqual(['ann-a']);
    expect(cursor).toBe(LATEST_SEQ);
  });

  it('a reset arriving just after the loop ends schedules a fresh run instead of being lost', async () => {
    let cursor = 0;
    let blocked = true;
    const applied: string[] = [];
    const pullStartedAt: number[] = [];

    const sequencer = createGroupSyncPullSequencer({
      resetCursors: async () => {
        cursor = 0;
      },
      pullOnce: async () => {
        const since = cursor;
        pullStartedAt.push(since);
        const wires = [ROW].filter((r) => r.seq > since && !(blocked && r.author_id === 'device-b'));
        for (const wire of wires) applied.push(wire.id);
        cursor = LATEST_SEQ;
      },
    });

    // First round runs to completion with the author still blocked.
    await sequencer.runPull();
    expect(applied).toEqual([]);
    expect(cursor).toBe(LATEST_SEQ);

    // The loop has ended (finally window) when the unblock lands: the
    // request must start a new run, reset first, and replay from zero.
    blocked = false;
    cursor = 0; // SafetyActions' durable reset
    await sequencer.requestResetPull();

    expect(pullStartedAt).toEqual([0, 0]);
    expect(applied).toEqual(['ann-a']);
  });
});

describe('createAuthRequiredThrottle', () => {
  it('prompts once per group for a 401, never for a 403, and resets per-group and globally', () => {
    const throttle = createAuthRequiredThrottle();
    const onRequireAuth = vi.fn<(reason?: string) => void>();

    // First 401 for the group prompts exactly once.
    expect(throttle.notifyIfAuthRequired(new ApiError('x', 401), 'group', onRequireAuth)).toBe(true);
    expect(onRequireAuth).toHaveBeenCalledTimes(1);
    expect(throttle.hasNotified('group')).toBe(true);

    // Second 401 for the same group does not call again.
    expect(throttle.notifyIfAuthRequired(new ApiError('x', 401), 'group', onRequireAuth)).toBe(false);
    expect(onRequireAuth).toHaveBeenCalledTimes(1);

    // 403 never calls, even for a group that has not been notified.
    expect(throttle.notifyIfAuthRequired(new ApiError('x', 403), 'other-group', onRequireAuth)).toBe(
      false
    );
    expect(onRequireAuth).toHaveBeenCalledTimes(1);
    expect(throttle.hasNotified('other-group')).toBe(false);

    // reset('group') allows a new prompt for that group.
    throttle.reset('group');
    expect(throttle.hasNotified('group')).toBe(false);
    expect(throttle.notifyIfAuthRequired(new ApiError('x', 401), 'group', onRequireAuth)).toBe(true);
    expect(onRequireAuth).toHaveBeenCalledTimes(2);

    // Track a second group, then reset() clears all groups.
    expect(
      throttle.notifyIfAuthRequired(new ApiError('x', 401), 'other-group', onRequireAuth)
    ).toBe(true);
    expect(onRequireAuth).toHaveBeenCalledTimes(3);
    expect(throttle.hasNotified('group')).toBe(true);
    expect(throttle.hasNotified('other-group')).toBe(true);

    throttle.reset();
    expect(throttle.hasNotified('group')).toBe(false);
    expect(throttle.hasNotified('other-group')).toBe(false);
    expect(throttle.notifyIfAuthRequired(new ApiError('x', 401), 'group', onRequireAuth)).toBe(true);
    expect(throttle.notifyIfAuthRequired(new ApiError('x', 401), 'other-group', onRequireAuth)).toBe(
      true
    );
    expect(onRequireAuth).toHaveBeenCalledTimes(5);
  });
});
