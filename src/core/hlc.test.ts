import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  LOCAL_HLC_NODE_ID,
  compareHlc,
  createHlcState,
  getLocalHlcSource,
  getSharedHlcSource,
  hlcStrictlyAfter,
  nextHlcAbove,
  nextLocalHlcAbove,
  observeLocalHlc,
  parseHlc,
  receiveHlc,
  tickHlc,
  tickLocalHlc,
} from './hlc';

describe('Hybrid Logical Clock (HLC)', () => {
  it('tickHlc is strictly monotonic even when physical clock regresses', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1_000_000, max: 2_000_000_000_000 }), {
          minLength: 2,
          maxLength: 50,
        }),
        (timestamps) => {
          let state = createHlcState('device-a', timestamps[0]);
          let prev = '';
          for (const ts of timestamps) {
            const { next, hlc } = tickHlc(state, ts);
            if (prev) {
              expect(compareHlc(prev, hlc)).toBe(-1);
            }
            state = next;
            prev = hlc;
          }
        }
      )
    );
  });

  it('receiveHlc produces a clock strictly greater than both local and remote', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000_000, max: 2_000_000_000_000 }),
        fc.integer({ min: 1_000_000, max: 2_000_000_000_000 }),
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 1_000_000, max: 2_000_000_000_000 }),
        (localMs, remoteMs, remoteCounter, nowMs) => {
          const local = createHlcState('node-a', localMs);
          const remoteBase = { wallMs: remoteMs, counter: remoteCounter, nodeId: 'node-b' };
          const { next: localAfterTick, hlc: localTicked } = tickHlc(local, localMs);
          const { hlc: remoteStr } = tickHlc(remoteBase, remoteMs);

          const { hlc: merged } = receiveHlc(localAfterTick, remoteStr, nowMs);
          expect(compareHlc(merged, localTicked)).toBe(1);
          expect(compareHlc(merged, remoteStr)).toBe(1);
          expect(parseHlc(merged)).not.toBeNull();
        }
      )
    );
  });

  it('shared source is one monotonic counter per node id', () => {
    const first = getSharedHlcSource('shared-node-test');
    const again = getSharedHlcSource('shared-node-test');
    expect(again).toBe(first);
    const a = first.tick(1_700_000_000_000);
    const b = again.tick(1_700_000_000_000);
    expect(compareHlc(a, b)).toBe(-1);
  });

  it('nextHlcAbove is strictly greater than the given HLC, even from a skewed clock', () => {
    const above = '009999999999999-00ff-future-node';
    const hlc = nextHlcAbove('shared-node-test', above, 1_000);
    expect(compareHlc(hlc, above)).toBe(1);
    // And it keeps moving from there.
    expect(compareHlc(nextHlcAbove('shared-node-test', undefined, 1_000), hlc)).toBe(1);
  });

  it('hlcStrictlyAfter bumps a stale candidate past the given HLC', () => {
    const above = '001700000000000-0005-alice';
    expect(hlcStrictlyAfter('001700000000000-0009-alice', above, 1_700_000_000_000)).toBe(
      '001700000000000-0009-alice'
    );
    const bumped = hlcStrictlyAfter('001600000000000-0000-bob', above, 1_700_000_000_000);
    expect(compareHlc(bumped, above)).toBe(1);
    expect(compareHlc(bumped, '001600000000000-0000-bob')).toBe(1);
  });

  it('local HLC API is one canonical node counter for every local path', () => {
    expect(getLocalHlcSource()).toBe(getLocalHlcSource());
    const a = tickLocalHlc(1_700_000_100_000);
    const b = tickLocalHlc(1_700_000_100_000);
    expect(parseHlc(a)?.nodeId).toBe(LOCAL_HLC_NODE_ID);
    expect(parseHlc(b)?.nodeId).toBe(LOCAL_HLC_NODE_ID);
    expect(compareHlc(a, b)).toBe(-1);

    // Observation and above-style minting stay on the same counter/node.
    const future = '009999999999999-00ff-someone-else';
    const observed = observeLocalHlc(future, 1_000);
    expect(compareHlc(observed, future)).toBe(1);
    expect(parseHlc(observed)?.nodeId).toBe(LOCAL_HLC_NODE_ID);
    const after = nextLocalHlcAbove(observed, 1_000);
    expect(compareHlc(after, observed)).toBe(1);
    expect(parseHlc(after)?.nodeId).toBe(LOCAL_HLC_NODE_ID);
  });

  it('compareHlc defines a total order', () => {
    const a = tickHlc(createHlcState('a', 1000), 1000).hlc;
    const b = tickHlc(createHlcState('b', 1000), 1000).hlc;
    expect(compareHlc(a, b)).toBe(-1);
    expect(compareHlc(b, a)).toBe(1);
    expect(compareHlc(a, a)).toBe(0);
  });
});
