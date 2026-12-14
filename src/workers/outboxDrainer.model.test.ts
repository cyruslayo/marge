import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createHlcSource } from '../core/hlc';
import type { Annotation } from '../core/types';
import { PBT_OPTIONS } from '../test/pbt';
import { toDeletionWire } from '../ui/useGroupSync';
import {
  computeBackoffMs,
  drainGroupOutbox,
  type OutboxStorageAdapter,
} from './outboxDrainer';
import type { OutboxEntry } from './rpcTypes';
import type { SyncedAnnotationWire } from './syncClient';

/**
 * Stateful model of the offline outbox.
 *
 * The real drainer walks `sync_outbox` in `enqueue_seq, created_at, id` order,
 * pushes each entry, acks on success, and backs off on failure. This suite
 * generates a batch of edits plus a script of drains (success, failure,
 * "applied but the response was lost") and checks the properties that matter
 * when a device goes offline and comes back:
 *
 *   1. no entry is acked unless the push reached the server;
 *   2. a failed entry is retried later with exponential backoff;
 *   3. an acked entry is never silently lost;
 *   4. once the network heals, the outbox empties and every replica agrees on
 *      the last edit (resolved by HLC, as the server does).
 *
 * The storage fake mirrors the SQL semantics in storageSchema.ts, including
 * `ORDER BY enqueue_seq ASC, created_at ASC, id ASC` with a fresh
 * `MAX(enqueue_seq) + 1` on every enqueue (conflict or not), so an ordering
 * regression in the drainer or the query shows up as a failure here.
 *
 * Deletion wires are built with the real `toDeletionWire`, fed by the same
 * monotonic HLC source the upserts tick — the protocol the client actually
 * runs, not a hand-added HLC the model invented. The server model mirrors
 * `upsertAnnotation` in server/db.ts: greatest HLC wins, the tombstone HLC is
 * the version of a delete, equal HLCs resolve tombstone-wins, and equal-HLC
 * same-kind redelivery is a no-op.
 */

const GROUP = 'group-model';
const BASE_TIME = 1_000;

type Op = 'upsert' | 'delete';
type Network = 'ok' | 'fail' | 'applyThenFail';

interface EntrySpec {
  annotationId: string;
  op: Op;
  createdAt: number;
}

interface EnqueueSpec {
  annotationId: string;
  op: Op;
  createdAt: number;
  wire: SyncedAnnotationWire;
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

function baseWire(annotationId: string, createdAt: number): SyncedAnnotationWire {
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
  };
}

/**
 * Build the wires a real client would enqueue for `specs`, in spec order:
 * upserts tick the shared source, deletes go through `toDeletionWire` with a
 * generator ticking that same source. Timestamps may tie or regress; the HLC
 * sequence (like a real device's) strictly increases in enqueue order.
 */
function buildEnqueueSpecs(specs: readonly EntrySpec[]): EnqueueSpec[] {
  const source = createHlcSource('author-model', BASE_TIME);
  const lastHlcByAnnotation = new Map<string, string>();
  return specs.map((spec) => {
    let wire: SyncedAnnotationWire;
    if (spec.op === 'delete') {
      const {
        waveform_peaks: _waveform,
        seq: _seq,
        e2ee: _e2ee,
        deleted_at: _deletedAt,
        ...annRest
      } = baseWire(spec.annotationId, spec.createdAt);
      const ann: Annotation = {
        ...annRest,
        hlc: lastHlcByAnnotation.get(spec.annotationId),
      };
      wire = toDeletionWire(ann, {
        now: spec.createdAt,
        nextHlc: (nowMs) => source.tick(nowMs),
      });
    } else {
      wire = { ...baseWire(spec.annotationId, spec.createdAt), hlc: source.tick(spec.createdAt) };
    }
    if (wire.hlc) lastHlcByAnnotation.set(spec.annotationId, wire.hlc);
    return { ...spec, wire };
  });
}

type ServerState = Map<string, { op: Op; hlc: string }>;

/** Mirror of the server LWW guard in server/db.ts `upsertAnnotation`. */
function applyWireToServer(server: ServerState, wire: SyncedAnnotationWire): void {
  const incomingOp: Op = wire.deleted_at ? 'delete' : 'upsert';
  const incomingHlc = wire.hlc ?? '';
  const existing = server.get(wire.id);
  if (!existing) {
    server.set(wire.id, { op: incomingOp, hlc: incomingHlc });
    return;
  }
  // A tombstone is authoritative against an HLC-less upsert (server/db.ts).
  if (!incomingHlc && incomingOp === 'upsert' && existing.op === 'delete') return;
  if (incomingHlc && existing.hlc) {
    if (incomingHlc < existing.hlc) return; // stale retry / replayed delete
    if (incomingHlc === existing.hlc) {
      // Tombstone wins the tie; same-kind redelivery keeps the stored row.
      if (incomingOp === 'delete' && existing.op === 'upsert') {
        server.set(wire.id, { op: 'delete', hlc: existing.hlc });
      }
      return;
    }
    server.set(wire.id, { op: incomingOp, hlc: incomingHlc });
    return;
  }
  // Legacy HLC-less write on either side: arrival wins, greatest HLC preserved.
  server.set(wire.id, { op: incomingOp, hlc: incomingHlc || existing.hlc });
}

class FakeOutbox implements OutboxStorageAdapter {
  private readonly entries = new Map<string, OutboxEntry>();

  constructor(specs: readonly EnqueueSpec[] = []) {
    specs.forEach((spec) => this.enqueue(spec));
  }

  /** Mirror of buildEnqueueOutboxSql: fresh MAX(enqueue_seq)+1 even on conflict. */
  enqueue(spec: EnqueueSpec): void {
    const id = wireKey(spec.wire);
    const enqueueSeq =
      [...this.entries.values()].reduce((max, entry) => Math.max(max, entry.enqueue_seq), 0) + 1;
    this.entries.set(id, {
      id,
      group_id: GROUP,
      annotation_id: spec.annotationId,
      op_type: spec.op,
      payload_json: JSON.stringify(spec.wire),
      attempts: 0,
      next_retry_at: 0,
      created_at: spec.createdAt,
      enqueue_seq: enqueueSeq,
    });
  }

  entry(id: string): OutboxEntry | undefined {
    const entry = this.entries.get(id);
    return entry ? { ...entry } : undefined;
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
      .sort(
        (a, b) =>
          a.enqueue_seq - b.enqueue_seq ||
          a.created_at - b.created_at ||
          a.id.localeCompare(b.id)
      )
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

const drainOptions = (server: ServerState, deliveries?: SyncedAnnotationWire[]) => ({
  media: {
    readAudioBlob: async () => ({ buffer: new ArrayBuffer(0) }),
  },
  pushAnnotation: async (_groupId: string, wire: SyncedAnnotationWire) => {
    deliveries?.push(wire);
    applyWireToServer(server, wire);
    return { ok: true, id: wire.id };
  },
  uploadBlob: async () => ({ ok: true as const, key: 'blob', url: '/blob' }),
});

const entrySpecArb: fc.Arbitrary<EntrySpec> = fc.record({
  annotationId: fc.constantFrom('ann-a', 'ann-b', 'ann-c'),
  op: fc.constantFrom<Op>('upsert', 'delete'),
  // A tiny timestamp pool forces equal created_at values (and regressions),
  // which the old created_at/id ordering would silently reorder.
  createdAt: fc.integer({ min: BASE_TIME, max: BASE_TIME + 3 }),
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
        const outbox = new FakeOutbox(buildEnqueueSpecs(specs));
        let clock = BASE_TIME + specs.length + 10;

        // Minimal server: HLC-ordered last-write-wins, the same rule used by
        // `upsertAnnotation` in server/db.ts (tombstone HLC included).
        const server: ServerState = new Map();
        // "Reached the server" is weaker than "changed server state": an older
        // retry can be accepted and then skipped by the HLC guard.
        const reachedServer = new Set<string>();

        const runDrain = async (network: Network): Promise<void> => {
          const before = outbox.snapshot();
          const drainNow = clock;
          const dueBefore = [...before.values()].filter(
            (entry) => entry.next_retry_at <= drainNow
          ).length;

          const result = await drainGroupOutbox({
            groupId: GROUP,
            storage: outbox,
            ...drainOptions(server),
            pushAnnotation: async (_groupId, wire) => {
              if (network === 'fail') {
                throw new Error('network down before delivery');
              }
              reachedServer.add(wireKey(wire));
              applyWireToServer(server, wire);
              if (network === 'applyThenFail') {
                throw new Error('response lost after delivery');
              }
              return { ok: true, id: wire.id };
            },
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

        // Final state per annotation is the last edit in enqueue order: the
        // shared HLC source ticks strictly upward per enqueue, so LWW by HLC
        // lands on the last intent even when deliveries were retried,
        // duplicated, or reordered by backoff.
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

  it('builds deletes with the real deletion wire: fresh HLC past the note HLC, no body', () => {
    const [upsert, deletion] = buildEnqueueSpecs([
      { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
      { annotationId: 'ann-a', op: 'delete', createdAt: BASE_TIME },
    ]);
    expect(upsert.wire.hlc).toBeTruthy();
    expect(deletion.wire.body_text).toBeUndefined();
    expect(deletion.wire.deleted_at).toBe(BASE_TIME);
    expect(deletion.wire.hlc).toBeTruthy();
    expect(deletion.wire.hlc! > upsert.wire.hlc!).toBe(true);
  });

  it('orders equal-timestamp entries by enqueue_seq, not by id', async () => {
    // Same millisecond: `del:ann-a` would sort before `upsert:ann-a` by id, but
    // enqueue order (upsert first, delete second) must win.
    const specs = buildEnqueueSpecs([
      { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
      { annotationId: 'ann-a', op: 'delete', createdAt: BASE_TIME },
    ]);
    const outbox = new FakeOutbox(specs);
    const due = await outbox.listDueOutbox({ group_id: GROUP, now: BASE_TIME + 10_000 });
    expect(due.map((entry) => entry.id)).toEqual(['upsert:ann-a', 'del:ann-a']);

    const server: ServerState = new Map();
    await drainGroupOutbox({
      groupId: GROUP,
      storage: outbox,
      ...drainOptions(server),
      now: () => BASE_TIME + 10_000,
    });
    expect(server.get('ann-a')?.op).toBe('delete');

    // Reverse intent at the same timestamp: delete enqueued first, upsert last.
    const reversed = new FakeOutbox(
      buildEnqueueSpecs([
        { annotationId: 'ann-a', op: 'delete', createdAt: BASE_TIME },
        { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
      ])
    );
    const reversedServer: ServerState = new Map();
    await drainGroupOutbox({
      groupId: GROUP,
      storage: reversed,
      ...drainOptions(reversedServer),
      now: () => BASE_TIME + 10_000,
    });
    expect(reversedServer.get('ann-a')?.op).toBe('upsert');
  });

  it('re-enqueueing an op assigns a new enqueue_seq so the latest intent sorts last', async () => {
    const specs = buildEnqueueSpecs([
      { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
      { annotationId: 'ann-a', op: 'delete', createdAt: BASE_TIME },
      // Undo-restore: the same upsert op id enqueued again, after the delete.
      { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
    ]);
    const outbox = new FakeOutbox(specs.slice(0, 2));
    await outbox.failOutbox({ id: 'upsert:ann-a', next_retry_at: BASE_TIME + 60_000 });
    expect(outbox.entry('upsert:ann-a')?.attempts).toBe(1);

    outbox.enqueue(specs[2]);
    const restored = outbox.entry('upsert:ann-a');
    expect(restored?.attempts).toBe(0);
    expect(restored!.enqueue_seq).toBeGreaterThan(outbox.entry('del:ann-a')!.enqueue_seq);

    const due = await outbox.listDueOutbox({ group_id: GROUP, now: BASE_TIME + 120_000 });
    expect(due.map((entry) => entry.id)).toEqual(['del:ann-a', 'upsert:ann-a']);

    const server: ServerState = new Map();
    await drainGroupOutbox({
      groupId: GROUP,
      storage: outbox,
      ...drainOptions(server),
      now: () => BASE_TIME + 120_000,
    });
    // The restore (last intent) survives the earlier delete.
    expect(server.get('ann-a')?.op).toBe('upsert');
  });

  it('redelivers after an ack failure without losing the entry or changing server state', async () => {
    const specs = buildEnqueueSpecs([
      { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
      { annotationId: 'ann-a', op: 'delete', createdAt: BASE_TIME },
    ]);
    const outbox = new FakeOutbox(specs);
    const server: ServerState = new Map();
    const deliveries: SyncedAnnotationWire[] = [];
    let ackFailsOnce = true;
    const storage: OutboxStorageAdapter = {
      listDueOutbox: (input) => outbox.listDueOutbox(input),
      ackOutbox: async (input) => {
        if (ackFailsOnce) {
          ackFailsOnce = false;
          throw new Error('ack lost after delivery');
        }
        return outbox.ackOutbox(input);
      },
      failOutbox: (input) => outbox.failOutbox(input),
    };

    const first = await drainGroupOutbox({
      groupId: GROUP,
      storage,
      ...drainOptions(server, deliveries),
      now: () => BASE_TIME + 10_000,
    });
    expect(first.sent).toBe(1); // the delete acked; the upsert ack was lost
    expect(first.failed).toBe(1);
    expect(outbox.pending()).toBe(1);
    expect(outbox.entry('upsert:ann-a')?.attempts).toBe(1);
    expect(server.get('ann-a')?.op).toBe('delete');

    const second = await drainGroupOutbox({
      groupId: GROUP,
      storage,
      ...drainOptions(server, deliveries),
      now: () => BASE_TIME + 120_000,
    });
    expect(second).toEqual({ sent: 1, failed: 0 });
    expect(outbox.pending()).toBe(0);
    // The upsert was delivered twice; its stale HLC lost to the tombstone both
    // times, so the duplicate changed nothing.
    expect(deliveries.filter((wire) => wireKey(wire) === 'upsert:ann-a')).toHaveLength(2);
    expect(server.get('ann-a')?.op).toBe('delete');
  });

  it('treats duplicate delivery and equal-HLC ties as tombstone-wins in the server model', () => {
    const [upsert, deletion] = buildEnqueueSpecs([
      { annotationId: 'ann-a', op: 'upsert', createdAt: BASE_TIME },
      { annotationId: 'ann-a', op: 'delete', createdAt: BASE_TIME },
    ]);
    const server: ServerState = new Map();
    applyWireToServer(server, upsert.wire);
    applyWireToServer(server, deletion.wire);
    const afterDelete = { ...server.get('ann-a') };
    applyWireToServer(server, deletion.wire); // duplicate delete
    applyWireToServer(server, upsert.wire); // stale upsert retry
    expect(server.get('ann-a')).toEqual(afterDelete);
    expect(server.get('ann-a')?.op).toBe('delete');

    // Equal HLC on both kinds: the tombstone wins, whichever arrives second.
    const tieHlc = '001700000000000-0007-author-model';
    const tieServer: ServerState = new Map();
    applyWireToServer(tieServer, { ...baseWire('ann-b', BASE_TIME), hlc: tieHlc });
    applyWireToServer(tieServer, {
      ...baseWire('ann-b', BASE_TIME),
      hlc: tieHlc,
      deleted_at: BASE_TIME,
    });
    applyWireToServer(tieServer, { ...baseWire('ann-b', BASE_TIME), hlc: tieHlc });
    expect(tieServer.get('ann-b')).toEqual({ op: 'delete', hlc: tieHlc });

    // An HLC-less stale upsert cannot resurrect a tombstone, but an HLC-less
    // delete on an upsert still lands by arrival (legacy allowance).
    const legacyServer: ServerState = new Map();
    applyWireToServer(legacyServer, { ...baseWire('ann-c', BASE_TIME), hlc: tieHlc });
    applyWireToServer(legacyServer, {
      ...baseWire('ann-c', BASE_TIME),
      hlc: '001700000000000-0008-author-model',
      deleted_at: BASE_TIME,
    });
    applyWireToServer(legacyServer, baseWire('ann-c', BASE_TIME)); // no HLC, not a tombstone
    expect(legacyServer.get('ann-c')?.op).toBe('delete');
    applyWireToServer(legacyServer, { ...baseWire('ann-d', BASE_TIME), hlc: tieHlc });
    applyWireToServer(legacyServer, { ...baseWire('ann-d', BASE_TIME), deleted_at: BASE_TIME });
    expect(legacyServer.get('ann-d')?.op).toBe('delete');
  });
});
