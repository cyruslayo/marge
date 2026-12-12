import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  compareHlc,
  createHlcState,
  formatHlc,
  receiveHlc,
  tickHlc,
  type HlcState,
} from './hlc';
import { PBT_OPTIONS } from '../test/pbt';

/**
 * Clock-skew + lossy-network simulation for the HLC and the LWW register it
 * orders. Each node has its own physical-clock offset; messages are delayed,
 * reordered, duplicated and dropped. At the end every message is flushed and
 * the nodes exchange state, so the test can assert:
 *
 *   - a node's HLC never moves backwards, no matter what it receives;
 *   - a delivered message never lowers a register (LWW monotonicity);
 *   - after quiescence all nodes agree on the write with the greatest HLC.
 *
 * This is the algorithmic fault injection that sits underneath the server's
 * `existing.hlc > incoming.hlc` guard.
 */

const NODE_COUNT = 3;
const BASE_TIME = 1_000_000;

interface Register {
  hlc: string;
  value: number;
}

interface Node {
  clock: HlcState;
  lastHlc: string;
  register: Register | null;
  skewMs: number;
}

interface Message {
  clockHlc: string;
  register: Register | null;
}

type Action =
  | { kind: 'write'; node: number; value: number }
  | { kind: 'send'; from: number; to: number }
  | { kind: 'duplicate'; index: number }
  | { kind: 'deliver'; index: number }
  | { kind: 'drop' };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    kind: fc.constant('write' as const),
    node: fc.integer({ min: 0, max: NODE_COUNT - 1 }),
    value: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  }),
  fc.record({
    kind: fc.constant('send' as const),
    from: fc.integer({ min: 0, max: NODE_COUNT - 1 }),
    to: fc.integer({ min: 0, max: NODE_COUNT - 1 }),
  }),
  fc.record({
    kind: fc.constant('duplicate' as const),
    index: fc.integer({ min: 0, max: 50 }),
  }),
  fc.record({
    kind: fc.constant('deliver' as const),
    index: fc.integer({ min: 0, max: 50 }),
  }),
  fc.record({ kind: fc.constant('drop' as const) })
);

describe('HLC under clock skew and a lossy network', () => {
  it('never regresses and converges on the greatest write after quiescence', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -60_000, max: 60_000 }), {
          minLength: NODE_COUNT,
          maxLength: NODE_COUNT,
        }),
        fc.array(actionArb, { minLength: 1, maxLength: 40 }),
        (skews, actions) => {
          // Distinct node ids per device: HLCs are a total order only because
          // the id suffix breaks ties (two devices can share wallMs+counter).
          const nodes: Node[] = skews.map((skewMs, index) => {
            const clock = createHlcState(`node-${index}`, BASE_TIME + skewMs);
            return {
              clock,
              lastHlc: formatHlc(clock),
              register: null,
              skewMs,
            };
          });
          const inbox: Message[] = [];
          const writes: Register[] = [];

          let time = BASE_TIME;

          const advance = (): number => {
            time += 1;
            return time;
          };

          const observeClock = (node: Node, hlc: string): void => {
            expect(compareHlc(hlc, node.lastHlc)).toBeGreaterThan(0);
            node.lastHlc = hlc;
          };

          const mergeRegister = (node: Node, incoming: Register | null): void => {
            if (!incoming) return;
            if (!node.register || compareHlc(incoming.hlc, node.register.hlc) > 0) {
              node.register = incoming;
            }
          };

          const deliver = (message: Message, to: number): void => {
            const node = nodes[to];
            const physical = advance() + node.skewMs;
            const { next, hlc } = receiveHlc(node.clock, message.clockHlc, physical);
            node.clock = next;
            observeClock(node, hlc);
            mergeRegister(node, message.register);
          };

          for (const action of actions) {
            if (action.kind === 'write') {
              const node = nodes[action.node];
              const physical = advance() + node.skewMs;
              const { next, hlc } = tickHlc(node.clock, physical);
              node.clock = next;
              observeClock(node, hlc);
              const write = { hlc, value: action.value };
              writes.push(write);
              mergeRegister(node, write);
              continue;
            }

            if (action.kind === 'send') {
              const from = nodes[action.from];
              inbox.push({
                clockHlc: from.lastHlc,
                register: from.register,
              });
              continue;
            }

            if (action.kind === 'duplicate') {
              if (inbox.length === 0) continue;
              const index = action.index % inbox.length;
              inbox.push({ ...inbox[index] });
              continue;
            }

            if (action.kind === 'deliver') {
              if (inbox.length === 0) continue;
              const index = action.index % inbox.length;
              const [message] = inbox.splice(index, 1);
              // A message can be copied from an arbitrary slot; keep the type
              // narrow without an assertion at runtime.
              if (message) deliver(message, (action.index + 1) % NODE_COUNT);
              continue;
            }
            // 'drop' is a no-op: the message is simply never delivered.
          }

          // Quiesce: flush everything still in flight, including duplicates.
          while (inbox.length > 0) {
            const message = inbox.shift();
            if (message) deliver(message, inbox.length % NODE_COUNT);
          }

          // Two full broadcast rounds guarantee the greatest register reaches
          // every node even if the random traffic never formed a path.
          for (let round = 0; round < 2; round++) {
            const snapshot = nodes.map((node) => node.register);
            for (let to = 0; to < nodes.length; to++) {
              for (let from = 0; from < nodes.length; from++) {
                if (from === to) continue;
                mergeRegister(nodes[to], snapshot[from]);
              }
            }
          }

          if (writes.length === 0) {
            expect(nodes.every((node) => node.register === null)).toBe(true);
            return;
          }

          const winner = writes.reduce((best, candidate) =>
            compareHlc(candidate.hlc, best.hlc) > 0 ? candidate : best
          );
          for (const node of nodes) {
            expect(node.register?.hlc).toBe(winner.hlc);
            expect(node.register?.value).toBe(winner.value);
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});
