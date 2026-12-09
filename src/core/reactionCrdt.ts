import { compareHlc } from './hlc';

export interface ReactionOp {
  annotation_id: string;
  user_id: string;
  emoji: string;
  active: boolean;
  hlc: string;
}

function opKey(op: Pick<ReactionOp, 'annotation_id' | 'user_id' | 'emoji'>): string {
  return `${op.annotation_id}\u0000${op.user_id}\u0000${op.emoji}`;
}

/**
 * Commutative, associative, idempotent LWW-Element-Set merge per (annotation_id, user_id, emoji).
 */
export function mergeReactionOps(local: ReactionOp[], remote: ReactionOp[]): ReactionOp[] {
  const best = new Map<string, ReactionOp>();
  for (const op of [...local, ...remote]) {
    const key = opKey(op);
    const cur = best.get(key);
    if (!cur) {
      best.set(key, op);
      continue;
    }
    const cmp = compareHlc(op.hlc, cur.hlc);
    if (cmp > 0 || (cmp === 0 && op.active && !cur.active)) {
      best.set(key, op);
    }
  }
  return Array.from(best.values()).sort((a, b) => opKey(a).localeCompare(opKey(b)));
}

/**
 * Materialize active emoji -> sorted unique user_ids map for UI rendering.
 */
export function materializeReactions(ops: ReactionOp[]): Record<string, string[]> {
  const merged = mergeReactionOps([], ops);
  const byEmoji = new Map<string, Set<string>>();
  for (const op of merged) {
    if (!op.active) continue;
    let set = byEmoji.get(op.emoji);
    if (!set) {
      set = new Set();
      byEmoji.set(op.emoji, set);
    }
    set.add(op.user_id);
  }
  const out: Record<string, string[]> = {};
  for (const [emoji, users] of byEmoji.entries()) {
    if (users.size > 0) {
      out[emoji] = Array.from(users).sort();
    }
  }
  return out;
}
