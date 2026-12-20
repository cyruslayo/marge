import { FEATURES } from '../config/features';
import type { AppNotification } from '../workers/syncClient';

/** Hides notification kinds whose feature is parked. The server still stores them. */
export function isVisibleNotification(item: Pick<AppNotification, 'kind'>): boolean {
  if (item.kind === 'live_stage') return FEATURES.liveStage;
  if (item.kind === 'revision') return FEATURES.authorBeta;
  return true;
}

/** Unread count over the notifications the inbox actually shows. */
export function countVisibleUnread(items: ReadonlyArray<AppNotification>): number {
  return items.filter((item) => item.read_at == null && isVisibleNotification(item)).length;
}
