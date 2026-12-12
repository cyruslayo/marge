import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { OutboxEntry } from './rpcTypes';
import type { SyncedAnnotationWire } from './syncClient';
import {
  computeBackoffMs,
  drainGroupOutbox,
  type OutboxStorageAdapter,
} from './outboxDrainer';
import { PBT_OPTIONS } from '../test/pbt';

/**
 * Stateful model of the offline outbox.
 *
 * The real drainer walks `sync_outbox` in `created_at, id` order, pushes each
 * entry, acks on success, and backs off on failure. This suite generates a
 * batch of edits plus a script of drains (success, failure, "applied but the
 * response was lost") and checks the properties that matter when a device goes
 * offline and comes back:
 *
 *   1. no entry is acked unless the push reached the server;
 *   2. a failed entry is retried later with exponential backoff;
 *   3. an acked entry is never silently lost;
 *   4. once the network heals, the outbox empties and every replica agrees on
 *      the last edit (resolved by HLC, as the server does).
 *
 * The storage adapter mirrors the SQL semantics in storageSchema.ts, including
 * `ORDER BY created_at ASC, id ASC`, so an ordering regression in the drainer
 * or the query shows up as a failure here.
 */

const GROUP = 'group-model';
const BASE_TIME = 1_000;

type Op = 'upsert' | 'delete';
type Network = 'ok' | 'fail' | 'applyThenFail';

interface EntrySpec {
  annotationId: string;
  op: Op;
}

interface DrainStep {
  kind: 'drain';
  network: Network;
}

interface AdvanceStep {
  kind: 'advance';
  ms: number;
}

type ScriptStep = DrainStep | AdvanceStep;

function wireKey(wire: SyncedAnnotationWire): string {
  return `${wire.deleted_at ? 'del' : 'upsert'}:${wire.id}`;
}

function makeWire(annotationId: string, op: Op, createdAt: number): SyncedAnnotationWire {
  return {
    id: annotationId,
    doc_hash: 'doc-model',
    group_id: GROUP,
    author_id: 'author-model',
    type: 'comment',
    anchor: {
      source_cts_hash: 'doc-model',
      block_index: 0,
      start_offset: 0,
      end_offset: 1,
      relative_progress: 0,
      exact: 'x',
      prefix: '',
      suffix: '',
    },
    created_at: createdAt,
    hlc: `${String(createdAt).padStart(15, '0')}-0000-model`,
    ...(op === 'delete' ? { deleted_at: createdAt } : {}),
  };
}

class FakeOutbox implements OutboxStorageAdapter {
  private readonly entries = new Map<string, OutboxEntry>();

  constructor(specs: readonly EntrySpec[]) {
    specs.forEach((spec, index) => {
      const createdAt = BASE_TIME + index;
      const id = `${spec.op === 'upsert' ? 'upsert' : 'del'}:${spec.annotationId}`;
      this.entries.set(id, {
        id,
        group_id: GROUP,
        annotation_id: spec.annotationId,
        op_type: spec.op,
        payload_json: JSON.stringify(makeWire(spec.annotationId, spec.op, createdAt)),
        attempts: 0,
        next_retry_at: 0,
        created_at: createdAt,
      });
    });
  }

  snapshot(): Map<string, { attempts: number; next_retry_at: number }> {
    return new Map(
      [...this.entries.values()].map((entry) => [
        entry.id,
        { attempts: entry.attempts, next_retry_at: entry.next_retry_at },
      ])
    );
  }

  pending(): number {
    return this.entries.size;
  }

  async listDueOutbox(input: { group_id: string; now?: number }): Promise<OutboxEntry[]> {
    const now = input.now ?? 0;
    return [...this.entries.values()]
      .filter((entry) => entry.group_id === input.group_id && entry.next_retry_at <= now)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
      .map((entry) => ({ ...entry }));
  }

  async ackOutbox(input: { id: string; annotation_id: string }): Promise<{ ok: true }> {
    this.entries.delete(input.id);
    return { ok: true };
  }

  async failOutbox(input: { id: string; next_retry_at: number }): Promise<{ ok: true }> {
    const entry = this.entries.get(input.id);
    if (entry) {
      entry.attempts += 1;
      entry.next_retry_at = input.next_retry_at;
    }
    return { ok: true };
  }
}

const entrySpecArb: fc.Arbitrary<EntrySpec> = fc.record({
  annotationId: fc.constantFrom('ann-a', 'ann-b', 'ann-c'),
  op: fc.constantFrom<Op>('upsert', 'delete'),
});

const entrySpecsArb = (): fc.Arbitrary<EntrySpec[]> =>
  fc.uniqueArray(entrySpecArb, {
    minLength: 1,
    maxLength: 6,
    selector: (spec) => `${spec.annotationId}:${spec.op}`,
  });

const scriptArb: fc.Arbitrary<ScriptStep[]> = fc.array(
  fc.oneof(
    fc.record({
      kind: fc.constant('drain' as const),
      network: fc.constantFrom<Network>('ok', 'fail', 'applyThenFail'),
    }),
    fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.integer({ min: 0, max: 5_000 }),
    })
  ),
  { maxLength: 30 }
);

describe('outbox drainer (stateful property test)', () => {
  it('delivers in causal order, backs off on failure, and converges after reconnect', async () => {
    await fc.assert(
      fc.asyncProperty(entrySpecsArb(), scriptArb, async (specs, script) => {
        const outbox = new FakeOutbox(specs);
        let clock = BASE_TIME + specs.length + 10;

        // Minimal server: HLC-ordered last-write-wins, the same rule used by
        // `upsertAnnotation` in server/db.ts.
        const server = new Map<string, { op: Op; hlc: string }>();
        // "Reached the server" is weaker than "changed server state": an older
        // retry can be accepted and then skipped by the HLC guard.
        const reachedServer = new Set<string>();

        const applyToServer = (wire: SyncedAnnotationWire): void => {
          const hlc = wire.hlc ?? '';
          const existing = server.get(wire.id);
          if (existing && existing.hlc > hlc) return;
          server.set(wire.id, {
            op: wire.deleted_at ? 'delete' : 'upsert',
            hlc,
          });
        };

        const runDrain = async (network: Network): Promise<void> => {
          const before = outbox.snapshot();
          const drainNow = clock;
          const dueBefore = [...before.values()].filter(
            (entry) => entry.next_retry_at <= drainNow
          ).length;

          const result = await drainGroupOutbox({
            groupId: GROUP,
            storage: outbox,
            media: {
              readAudioBlob: async () => ({ buffer: new ArrayBuffer(0) }),
            },
            pushAnnotation: async (_groupId, wire) => {
              if (network === 'fail') {
                throw new Error('network down before delivery');
              }
              reachedServer.add(wireKey(wire));
              applyToServer(wire);
              if (network === 'applyThenFail') {
                throw new Error('response lost after delivery');
              }
              return { ok: true, id: wire.id };
            },
            uploadBlob: async () => ({ ok: true, key: 'blob', url: '/blob' }),
            now: () => drainNow,
          });

          for (const [id, previous] of before) {
            const stillThere = outbox.snapshot().get(id);
            if (!stillThere) {
              // Acked entries must have reached the server.
              expect(reachedServer.has(id)).toBe(true);
              continue;
            }
            if (previous.next_retry_at > drainNow) {
              // Not due: the drainer must leave it completely alone.
              expect(stillThere).toEqual(previous);
              continue;
            }
            expect(stillThere.attempts).toBe(previous.attempts + 1);
            expect(stillThere.next_retry_at).toBe(
              drainNow + computeBackoffMs(previous.attempts)
            );
          }

          expect(result.sent).toBe(network === 'ok' ? dueBefore : 0);
          expect(result.failed).toBe(network === 'ok' ? 0 : dueBefore);
        };

        for (const step of script) {
          if (step.kind === 'advance') {
            clock += step.ms;
            continue;
          }
          await runDrain(step.network);
        }

        // Heal the network: every remaining entry should drain without new
        // edits and without unbounded retries.
        for (let round = 0; round < 12 && outbox.pending() > 0; round++) {
          clock += 120_000;
          await runDrain('ok');
        }
        expect(outbox.pending()).toBe(0);

        // Every edit reached the server at least once.
        for (const spec of specs) {
          expect(
            reachedServer.has(`${spec.op === 'upsert' ? 'upsert' : 'del'}:${spec.annotationId}`)
          ).toBe(true);
        }

        // Final state per annotation is the last edit by created_at, not the
        // last response the client happened to receive.
        const expected = new Map<string, Op>();
        for (const spec of specs) {
          expected.set(spec.annotationId, spec.op);
        }
        for (const [annotationId, op] of expected) {
          expect(server.get(annotationId)?.op).toBe(op);
        }
      }),
      PBT_OPTIONS
    );
  });
});
