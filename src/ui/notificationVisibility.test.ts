import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppNotification } from '../workers/syncClient';

const flags = vi.hoisted(() => ({ liveStage: false, authorBeta: false }));
vi.mock('../config/features', () => ({ FEATURES: flags }));

import { countVisibleUnread, isVisibleNotification } from './notificationVisibility';

function note(id: string, kind: string, read = false): AppNotification {
  return {
    id,
    user_id: 'u1',
    kind,
    title: id,
    body: '',
    url: '/',
    group_id: null,
    read_at: read ? 1 : null,
    created_at: 1,
  };
}

describe('notificationVisibility', () => {
  beforeEach(() => {
    flags.liveStage = false;
    flags.authorBeta = false;
  });

  it('hides parked kinds while their flags are off', () => {
    expect(isVisibleNotification({ kind: 'live_stage' })).toBe(false);
    expect(isVisibleNotification({ kind: 'revision' })).toBe(false);
    expect(isVisibleNotification({ kind: 'reply' })).toBe(true);
  });

  it('shows a parked kind once its flag is on', () => {
    flags.liveStage = true;
    flags.authorBeta = true;
    expect(isVisibleNotification({ kind: 'live_stage' })).toBe(true);
    expect(isVisibleNotification({ kind: 'revision' })).toBe(true);
  });

  it('counts only unread notifications that are visible', () => {
    const items = [
      note('a', 'reply'),
      note('b', 'live_stage'),
      note('c', 'revision'),
      note('d', 'circle_activity', true),
      note('e', 'host_alert'),
    ];
    expect(countVisibleUnread(items)).toBe(2);
  });

  it('returns zero when every unread item is hidden', () => {
    expect(countVisibleUnread([note('x', 'live_stage'), note('y', 'revision')])).toBe(0);
  });
});
