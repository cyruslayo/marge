import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { compareHlc, createHlcState, parseHlc, receiveHlc, tickHlc } from './hlc';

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

  it('compareHlc defines a total order', () => {
    const a = tickHlc(createHlcState('a', 1000), 1000).hlc;
    const b = tickHlc(createHlcState('b', 1000), 1000).hlc;
    expect(compareHlc(a, b)).toBe(-1);
    expect(compareHlc(b, a)).toBe(1);
    expect(compareHlc(a, a)).toBe(0);
  });
});
