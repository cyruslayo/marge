import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { materializeReactions, mergeReactionOps, type ReactionOp } from './reactionCrdt';

const opArb: fc.Arbitrary<ReactionOp> = fc.record({
  annotation_id: fc.constantFrom('ann-1', 'ann-2'),
  user_id: fc.constantFrom('alice', 'bob', 'carol'),
  emoji: fc.constantFrom('👍', '❤️', '🤔', '🔥'),
  active: fc.boolean(),
  hlc: fc
    .tuple(
      fc.integer({ min: 1_000_000, max: 2_000_000 }),
      fc.integer({ min: 0, max: 9 }),
      fc.constantFrom('a', 'b', 'c')
    )
    .map(([w, c, n]) => `${w.toString().padStart(15, '0')}-${c.toString(16).padStart(4, '0')}-${n}`),
});

describe('Reaction CRDT (LWW-Element-Set)', () => {
  it('mergeReactionOps is commutative, associative, and idempotent', () => {
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 15 }),
        fc.array(opArb, { maxLength: 15 }),
        fc.array(opArb, { maxLength: 15 }),
        (a, b, c) => {
          expect(mergeReactionOps(a, b)).toEqual(mergeReactionOps(b, a));
          expect(mergeReactionOps(mergeReactionOps(a, b), c)).toEqual(
            mergeReactionOps(a, mergeReactionOps(b, c))
          );
          const mergedA = mergeReactionOps([], a);
          expect(mergeReactionOps(mergedA, mergedA)).toEqual(mergedA);
        }
      )
    );
  });

  it('preserves concurrent reactions from different users without clobbering', () => {
    const aliceOp: ReactionOp = {
      annotation_id: 'ann-1',
      user_id: 'alice',
      emoji: '👍',
      active: true,
      hlc: '000000001000000-0000-alice',
    };
    const bobOp: ReactionOp = {
      annotation_id: 'ann-1',
      user_id: 'bob',
      emoji: '❤️',
      active: true,
      hlc: '000000001000005-0000-bob',
    };
    const merged = mergeReactionOps([aliceOp], [bobOp]);
    expect(materializeReactions(merged)).toEqual({
      '👍': ['alice'],
      '❤️': ['bob'],
    });
  });
});
