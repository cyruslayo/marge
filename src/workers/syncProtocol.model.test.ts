import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createHlcSource, type HlcSource } from '../core/hlc';
import type { Annotation, CanonicalDocument } from '../core/types';
import { PBT_HEAVY_OPTIONS } from '../test/pbt';
import { applyInboundAnnotation, toDeletionWire, toWireAnnotation } from '../ui/useGroupSync';
import { createServerRepository, type ServerRepository } from '../../server/db';
import { drainGroupOutbox, type OutboxStorageAdapter } from './outboxDrainer';
import type { OutboxEntry, SaveAnnotationInput, VisibleAnnotation } from './rpcTypes';
import {
  SCHEMA_MIGRATION_SQL,
  buildAckOutboxSql,
  buildDeleteAnnotationSql,
  buildEnqueueOutboxSql,
  buildFailOutboxSql,
  buildGetSyncCursorSql,
  buildHasPendingDeleteSql,
  buildListDueOutboxSql,
  buildMarkAnnotationSyncedSql,
  buildResetSyncCursorsSql,
  buildRestoreAnnotationSql,
  buildSaveAnnotationSql,
  buildStoredAnnotationSql,
  mergeWithStored,
  buildSetSyncCursorSql,
  buildUpsertResolvedAnchorSql,
  buildVisibleAnnotationsSql,
  mapRowToOutboxEntry,
  mapRowToVisibleAnnotation,
  type SqlQuery,
} from './storageSchema';
import type { SyncedAnnotationWire } from './syncClient';

/**
 * Faithful stateful model of the whole annotation sync protocol.
 *
 * `outboxDrainer.model.test.ts` models the outbox against a fake store and a
 * mirrored server. This suite instead wires the REAL pieces together so the
 * model cannot drift from the shipped SQL and LWW rules:
 *
 *   - Client: `node:sqlite` in-memory DB built from the real
 *     `SCHEMA_MIGRATION_SQL`, every read/write executed through the real
 *     builders in storageSchema.ts (`buildEnqueueOutboxSql`,
 *     `buildListDueOutboxSql`, `buildGetSyncCursorSql`,
 *     `buildSetSyncCursorSql`, `buildResetSyncCursorsSql`,
 *     `buildSaveAnnotationSql` +
 *     `buildUpsertResolvedAnchorSql`, `buildDeleteAnnotationSql`,
 *     `buildRestoreAnnotationSql`, `buildVisibleAnnotationsSql`) exactly as
 *     the `storageHandler.ts` RPC cases call them. The FTS sync inside
 *     `saveAnnotation` is the one storageHandler step skipped (search is not
 *     under test here).
 *   - Server: the real `createServerRepository(':memory:')` from server/db.ts.
 *     Pushes go through `pushToServer`, which mirrors the POST
 *     /api/groups/:id/annotations handler in server/index.ts argument
 *     extraction (`payload.hlc` string-or-null, `payload.created_at`,
 *     `payload.updated_at`) into the real `upsertAnnotation`.
 *   - Drain: the real `drainGroupOutbox` (outboxDrainer.ts) over a storage
 *     adapter backed by the real sync_outbox SQL above, mirroring the
 *     storageHandler `listDueOutbox` / `ackOutbox` / `failOutbox` cases.
 *   - Pull: `ClientDevice.pull` mirrors the delta branch of
 *     `pullGroupAnnotations` (useGroupSync.ts) fed by `listGroupAnnotationsDelta`:
 *     read the real durable cursor (`buildGetSyncCursorSql`), call the real
 *     `listAnnotationsSince`, apply the blocked-author filter and
 *     `{...payload, seq}` mapping from the GET handler in server/index.ts,
 *     apply each wire through the real `applyInboundAnnotation` with the real
 *     client SQL adapter, then advance the real cursor
 *     (`buildSetSyncCursorSql`) to `latest_seq`.
 *
 * Local writes mirror useGroupSync.ts: creates/edits save locally
 * (`sync_status: 'local'`) and enqueue `upsert:<id>` with `toWireAnnotation`;
 * deletes enqueue `del:<id>` built by the real `toDeletionWire`; undo is
 * `restoreAnnotation` + a fresh-HLC upsert reusing the stored row. Generated
 * writes tick an explicit per-device `createHlcSource('device-a'|'device-b')`
 * — never the global local source — so the model is deterministic; inbound
 * observation into that same per-device source mirrors what
 * `applyInboundAnnotation`'s `observeLocalHlc` does to the device's canonical
 * source in the real app.
 *
 * Not modelled: E2EE envelopes (the outer-HLC/deleted_at presentation in
 * useGroupSync's encryptWire), voice blob upload, and the websocket live path.
 * The spoiler shield in `buildVisibleAnnotationsSql` is satisfied the honest
 * way — a `reading_progress` row read past every block — rather than debrief.
 *
 * Invariants asserted after every step / drain:
 *   1. no outbox entry is acked unless its push reached the server;
 *   2. the durable cursor never exceeds the server's `latest_seq`, and the
 *      monotonic `buildSetSyncCursorSql` MAX guard never regresses it. The
 *      one deliberate exception is the explicit `resetSyncCursors` on
 *      unblock (see below), which rebaselines the cursor to zero;
 *   3. a tombstone's HLC is never downgraded (and focused tests show a stale
 *      upsert — HLC-bearing or HLC-less legacy — cannot resurrect it);
 *   4. after the network heals and both clients pull, client visible state
 *      equals server visible state (id, body, deleted) for every annotation.
 *      Notes filtered out while their author was blocked sit behind the
 *      cursor until the blocker's unblock resets that device's cursors to
 *      zero (mirroring `removeBlockedUser`) and a pull replays from zero;
 *      the focused test proves the reset is what recovers them.
 */

const GROUP = 'group-proto';
const DOC = 'doc-proto';
const BASE = 1_700_000_000_000;
const ANN_A = 'ann-a';
const ANN_B = 'ann-b';

const DOCSTUB: CanonicalDocument = {
  cts_hash: DOC,
  shingle_signature: [],
  title: 'Protocol model',
  total_blocks: 1,
  blocks: [{ block_index: 0, text: 'x', normalized_text: 'x', chapter_index: 0 }],
};

function anchorFor(): Annotation['anchor'] {
  return {
    source_cts_hash: DOC,
    block_index: 0,
    start_offset: 0,
    end_offset: 1,
    relative_progress: 0,
    exact: 'x',
    prefix: '',
    suffix: '',
  };
}

/**
 * Mirror of the POST /api/groups/:id/annotations handler in server/index.ts:
 * it extracts id/doc_hash/author_id/created_at/hlc/updated_at from the wire
 * and calls the real server `upsertAnnotation` (server/db.ts) with the whole
 * payload. The server's HLC LWW guard — including the tombstone-HLC rules —
 * lives there, not in this file.
 */
function pushToServer(server: ServerRepository, wire: SyncedAnnotationWire) {
  return server.upsertAnnotation(
    wire.group_id ?? GROUP,
    wire.doc_hash,
    wire.author_id,
    wire.id,
    wire,
    wire.created_at ?? BASE,
    typeof wire.hlc === 'string' ? wire.hlc : null,
    typeof wire.updated_at === 'number' ? wire.updated_at : null
  );
}

type Network = 'ok' | 'fail' | 'applyThenFail' | 'duplicate' | 'ackFail';

class ClientDevice {
  readonly db: DatabaseSync;
  readonly authorId: string;
  readonly hlc: HlcSource;
  /** Entry ids (`upsert:<id>` / `del:<id>`) whose push actually reached the server repo. */
  readonly reachedEntryIds = new Set<string>();
  /** Entry ids removed by a successful real `buildAckOutboxSql` run, in ack order. */
  readonly ackedEntryIds: string[] = [];
  readonly tombstoneHlcByAnn = new Map<string, string>();
  ackFailNext = false;
  inboundNow = BASE;
  prevCursorSeen = 0;

  constructor(authorId: string) {
    this.authorId = authorId;
    this.hlc = createHlcSource(authorId, BASE);
    this.db = new DatabaseSync(':memory:');
    this.db.exec(SCHEMA_MIGRATION_SQL);
    // The reader has read past every block, so the Spoiler Shield predicate in
    // buildVisibleAnnotationsSql (storageSchema.ts) passes via READ_PAST.
    this.db
      .prepare(
        'INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at) VALUES (?, ?, ?, ?)'
      )
      .run(DOC, 9999, 9999, BASE);
  }

  close(): void {
    this.db.close();
  }

  private runQuery(q: SqlQuery): void {
    this.db.prepare(q.sql).run(...q.params);
  }

  private rowsQuery(q: SqlQuery): Record<string, unknown>[] {
    return this.db.prepare(q.sql).all(...q.params) as unknown as Record<string, unknown>[];
  }

  // --- Real client SQL, mirroring the storageHandler.ts RPC cases ---

  /** Mirror of storageHandler `saveAnnotation` (minus its FTS index sync). */
  saveAnnotation(input: SaveAnnotationInput): { id: string } {
    const merged = mergeWithStored(input, this.rowsQuery(buildStoredAnnotationSql(input.id))[0]);
    this.runQuery(buildSaveAnnotationSql(merged));
    this.runQuery(buildUpsertResolvedAnchorSql(merged));
    return { id: input.id };
  }

  /** Mirror of storageHandler `deleteAnnotation` (tombstone row only; the annotation row stays). */
  deleteAnnotation(id: string, now: number): { ok: true } {
    this.runQuery(buildDeleteAnnotationSql(id, now));
    return { ok: true };
  }

  /** Mirror of storageHandler `restoreAnnotation`. */
  restoreAnnotation(id: string): { ok: true } {
    this.runQuery(buildRestoreAnnotationSql(id));
    return { ok: true };
  }

  /** Mirror of storageHandler `hasPendingDelete` (real `buildHasPendingDeleteSql`). */
  hasPendingDelete(input: { annotation_id: string }): { pending: boolean } {
    return { pending: this.rowsQuery(buildHasPendingDeleteSql(input.annotation_id)).length > 0 };
  }

  /** Mirror of storageHandler `getSyncCursor`. */
  getSyncCursor(): number {
    const row = this.rowsQuery(buildGetSyncCursorSql(GROUP))[0];
    return Number(row?.last_seq ?? 0);
  }

  /** Mirror of storageHandler `setSyncCursor` (SQL keeps MAX: never regresses). */
  setSyncCursor(lastSeq: number, now: number): { ok: true } {
    this.runQuery(buildSetSyncCursorSql(GROUP, lastSeq, now));
    return { ok: true };
  }

  /**
   * Mirror of storageHandler `resetSyncCursors` (real
   * `buildResetSyncCursorsSql`, no MAX guard): every row zeroes, so the
   * next pull replays the full delta from seq 0. Called on the blocker's
   * device when a block transitions to an unblock, mirroring the real
   * `removeBlockedUser` in SafetyActions.tsx. The intentional rebaseline
   * resets `prevCursorSeen` so the step invariant does not flag it as an
   * accidental regression — the MAX guard still prevents any other rewind.
   */
  resetSyncCursors(now: number): { ok: true } {
    this.runQuery(buildResetSyncCursorsSql(now));
    this.prevCursorSeen = 0;
    return { ok: true };
  }

  /** Adapter handed to the real `applyInboundAnnotation` (useGroupSync.ts). */
  inboundAdapter() {
    return {
      saveAnnotation: async (input: SaveAnnotationInput) => this.saveAnnotation(input),
      deleteAnnotation: async (id: string) => this.deleteAnnotation(id, this.inboundNow),
      restoreAnnotation: async (id: string) => this.restoreAnnotation(id),
      hasPendingDelete: async (input: { annotation_id: string }) => this.hasPendingDelete(input),
      getSyncCursor: async (_input: { group_id: string }) => this.getSyncCursor(),
      setSyncCursor: async (input: { group_id: string; last_seq: number }) =>
        this.setSyncCursor(input.last_seq, this.inboundNow),
    };
  }

  /**
   * `OutboxStorageAdapter` for the real `drainGroupOutbox`, mirroring the
   * storageHandler cases: `listDueOutbox` (buildListDueOutboxSql),
   * `ackOutbox` (buildAckOutboxSql + buildMarkAnnotationSyncedSql in one
   * transaction there; sequential here, single writer), `failOutbox`
   * (buildFailOutboxSql).
   */
  outboxAdapter(): OutboxStorageAdapter {
    return {
      listDueOutbox: async (input: { group_id: string; now?: number }) =>
        this.rowsQuery(buildListDueOutboxSql(input.group_id, input.now ?? BASE)).map(
          mapRowToOutboxEntry
        ),
      ackOutbox: async (input: { id: string; annotation_id: string }): Promise<{ ok: true }> => {
        if (this.ackFailNext) {
          this.ackFailNext = false;
          throw new Error('ack lost after delivery (injected)');
        }
        this.runQuery(buildAckOutboxSql(input.id));
        this.runQuery(buildMarkAnnotationSyncedSql(input.annotation_id));
        this.ackedEntryIds.push(input.id);
        return { ok: true };
      },
      failOutbox: async (input: { id: string; next_retry_at: number }): Promise<{ ok: true }> => {
        this.runQuery(buildFailOutboxSql(input.id, input.next_retry_at));
        return { ok: true };
      },
    };
  }

  pendingCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM sync_outbox WHERE group_id = ?')
      .get(GROUP) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Any outbox entry by id (including not-yet-due ones) via the real due query with a far-future now. */
  outboxEntry(id: string): OutboxEntry | undefined {
    return this.rowsQuery(buildListDueOutboxSql(GROUP, BASE + 10_000_000_000))
      .map(mapRowToOutboxEntry)
      .find((entry) => entry.id === id);
  }

  /** The stored annotation row as an `Annotation`, for building delete/undo wires like the app does. */
  readAnnotation(id: string): Annotation | undefined {
    const row = this.db
      .prepare(
        `SELECT id, doc_hash, group_id, author_id, type, source_cts_hash, block_index,
                start_offset, end_offset, relative_progress, exact, prefix, suffix,
                body_text, created_at, parent_id, updated_at, hlc
         FROM annotations WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      doc_hash: String(row.doc_hash),
      group_id: String(row.group_id),
      author_id: String(row.author_id),
      type: row.type as Annotation['type'],
      anchor: {
        source_cts_hash: String(row.source_cts_hash),
        block_index: Number(row.block_index),
        start_offset: Number(row.start_offset),
        end_offset: Number(row.end_offset),
        relative_progress: Number(row.relative_progress),
        exact: String(row.exact),
        prefix: String(row.prefix),
        suffix: String(row.suffix),
      },
      body_text: row.body_text != null ? String(row.body_text) : undefined,
      created_at: Number(row.created_at),
      parent_id: row.parent_id != null ? String(row.parent_id) : undefined,
      updated_at: row.updated_at != null ? Number(row.updated_at) : undefined,
      hlc: row.hlc != null ? String(row.hlc) : undefined,
    };
  }

  isDeleted(id: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM deleted_annotations WHERE annotation_id = ?')
      .get(id) as { found: number } | undefined;
    return Boolean(row);
  }

  /** Real visible-notes query (storageHandler `getVisibleAnnotations` case). */
  visible(): VisibleAnnotation[] {
    return this.rowsQuery(
      buildVisibleAnnotationsSql({
        local_doc_hash: DOC,
        group_id: GROUP,
        current_user_id: this.authorId,
        start_block: 0,
        end_block: 9999,
        debrief_mode: false,
      })
    ).map(mapRowToVisibleAnnotation);
  }

  private enqueue(op: 'upsert' | 'delete', annotationId: string, wire: SyncedAnnotationWire, now: number): void {
    // Mirror syncOutgoingAnnotation / syncOutgoingDeletion in useGroupSync.ts:
    // op ids are `upsert:<id>` / `del:<id>` and go through storageHandler
    // `enqueueOutbox` -> buildEnqueueOutboxSql (fresh enqueue_seq every time).
    const id = op === 'delete' ? `del:${annotationId}` : `upsert:${annotationId}`;
    this.runQuery(
      buildEnqueueOutboxSql(
        {
          id,
          group_id: GROUP,
          annotation_id: annotationId,
          op_type: op,
          payload_json: JSON.stringify(wire),
          created_at: now,
        },
        id,
        now
      )
    );
  }

  private writeLocal(base: Annotation, body: string, now: number): SyncedAnnotationWire {
    const wire: SyncedAnnotationWire = {
      ...toWireAnnotation({ ...base, body_text: body, updated_at: now, hlc: base.hlc }),
    };
    // Local save first (sync_status 'local'), mirroring the app's create/edit
    // path, then enqueue. A fresh local write on a locally-deleted note is the
    // model’s undo/edit-after-delete: clear the local tombstone too.
    this.saveAnnotation({
      ...base,
      body_text: body,
      updated_at: now,
      sync_status: 'local',
      local_doc_hash: DOC,
      local_block_index: base.anchor.block_index,
      local_start_offset: base.anchor.start_offset,
      local_end_offset: base.anchor.end_offset,
      resolution_status: 'exact',
    });
    if (this.isDeleted(base.id)) this.restoreAnnotation(base.id);
    this.enqueue('upsert', base.id, wire, now);
    return wire;
  }

  /**
   * Local create/update: tick THIS device's explicit HLC source (never the
   * global local source), save locally, enqueue `upsert:<id>`. An existing
   * row's author/created_at/anchor are preserved, as a real edit does.
   */
  localUpsert(annotationId: string, body: string, now: number): SyncedAnnotationWire {
    const existing = this.readAnnotation(annotationId);
    const base: Annotation = existing ?? {
      id: annotationId,
      doc_hash: DOC,
      group_id: GROUP,
      author_id: this.authorId,
      type: 'comment',
      anchor: anchorFor(),
      created_at: now,
    };
    return this.writeLocal({ ...base, hlc: this.hlc.tick(now) }, body, now);
  }

  /**
   * Local delete: real `toDeletionWire` (useGroupSync.ts) fed by this device's
   * HLC source, real tombstone row (buildDeleteAnnotationSql), enqueue `del:<id>`.
   */
  localDelete(annotationId: string, now: number): SyncedAnnotationWire | undefined {
    const existing = this.readAnnotation(annotationId);
    if (!existing) return undefined;
    const wire = toDeletionWire(existing, { now, nextHlc: (tickNow) => this.hlc.tick(tickNow) });
    this.deleteAnnotation(annotationId, now);
    if (wire.hlc) this.tombstoneHlcByAnn.set(annotationId, wire.hlc);
    this.enqueue('delete', annotationId, wire, now);
    return wire;
  }

  /**
   * Local undo of a delete: observe the tombstone HLC into this device's
   * source (a real device observed it via applyInboundAnnotation or minted it
   * itself), then write the stored body back with a fresh HLC, clear the local
   * tombstone and enqueue the upsert — the app's restore path.
   */
  localUndo(annotationId: string, now: number): SyncedAnnotationWire | undefined {
    if (!this.isDeleted(annotationId)) return undefined;
    const existing = this.readAnnotation(annotationId);
    if (!existing) return undefined;
    const tombHlc = this.tombstoneHlcByAnn.get(annotationId);
    if (tombHlc) this.hlc.observe(tombHlc, now);
    return this.writeLocal(
      { ...existing, hlc: this.hlc.tick(now) },
      existing.body_text ?? '',
      now
    );
  }

  /**
   * Drain through the real `drainGroupOutbox` with a push adapter that calls
   * the real server repo. Network outcomes:
   *  - `ok`:            delivered once, acked;
   *  - `fail`:          throws before delivery (server never sees the wire);
   *  - `applyThenFail`: delivered, then the response is lost (no ack; retry);
   *  - `duplicate`:     the same wire is delivered twice in one drain;
   *  - `ackFail`:       delivered, but the first ackOutbox throws (entry stays
   *                     and is redelivered next drain — a duplicate delivery).
   * Asserts invariant 1: every newly acked entry had reached the server.
   */
  async drain(
    server: ServerRepository,
    network: Network,
    now: number
  ): Promise<{ sent: number; failed: number }> {
    const dueBefore = this.rowsQuery(buildListDueOutboxSql(GROUP, now)).length;
    const acksBefore = this.ackedEntryIds.length;
    if (network === 'ackFail') this.ackFailNext = true;

    const result = await drainGroupOutbox({
      groupId: GROUP,
      storage: this.outboxAdapter(),
      media: {
        readAudioBlob: async () => ({ buffer: new ArrayBuffer(0) }),
      },
      pushAnnotation: async (_groupId: string, wire: SyncedAnnotationWire) => {
        if (network === 'fail') {
          throw new Error('network down before delivery');
        }
        pushToServer(server, wire);
        this.reachedEntryIds.add(`${wire.deleted_at ? 'del' : 'upsert'}:${wire.id}`);
        if (network === 'duplicate') {
          // Same wire delivered again (e.g. a retry whose first ack was lost
          // inside the same round trip): server LWW must make this a no-op.
          pushToServer(server, wire);
        }
        if (network === 'applyThenFail') {
          throw new Error('response lost after delivery');
        }
        return { ok: true, id: wire.id };
      },
      uploadBlob: async () => ({ ok: true as const, key: 'blob', url: '/blob' }),
      now: () => now,
    });
    this.ackFailNext = false;

    const expectedSent = network === 'ok' || network === 'duplicate' ? dueBefore : network === 'ackFail' ? Math.max(0, dueBefore - 1) : 0;
    expect(result.sent).toBe(expectedSent);
    expect(result.failed).toBe(dueBefore - expectedSent);

    for (const ackedId of this.ackedEntryIds.slice(acksBefore)) {
      expect(this.reachedEntryIds.has(ackedId)).toBe(true);
    }
    return result;
  }

  /**
   * Pull, mirroring `pullGroupAnnotations`' delta branch (useGroupSync.ts)
   * over `listGroupAnnotationsDelta` and the GET handler in server/index.ts:
   * real cursor read, real `listAnnotationsSince`, blocked-author filter by
   * the real `listBlockedUserIds`, `{...payload, seq}` mapping, real
   * `applyInboundAnnotation` per wire, then the durable cursor advances to
   * `latest_seq` — including past filtered-out rows. Filtered rows are
   * recovered only when an unblock resets the cursor to zero (see
   * `resetSyncCursors`) and this pull replays from there.
   */
  async pull(server: ServerRepository, now: number): Promise<void> {
    this.inboundNow = now;
    const sinceSeq = this.getSyncCursor();
    const { rows, latest_seq } = server.listAnnotationsSince(GROUP, sinceSeq);
    const blockedAuthors = new Set(server.listBlockedUserIds(this.authorId));
    const wires = rows
      .filter((row) => !blockedAuthors.has(row.author_id))
      .map(
        (row) =>
          ({ ...(JSON.parse(row.payload_json) as Record<string, unknown>), seq: row.seq }) as SyncedAnnotationWire
      );

    for (const wire of wires) {
      // Mirror applyInboundAnnotation's observeLocalHlc, but into this
      // device's explicit source so its next local write wins causally.
      if (wire.hlc) this.hlc.observe(wire.hlc, now);
      await applyInboundAnnotation(wire, DOCSTUB, GROUP, [this.authorId], this.inboundAdapter());
      if (wire.deleted_at) {
        if (wire.hlc) this.tombstoneHlcByAnn.set(wire.id, wire.hlc);
      } else {
        this.tombstoneHlcByAnn.delete(wire.id);
      }
    }

    this.setSyncCursor(latest_seq, now);
    const cursor = this.getSyncCursor();
    expect(cursor).toBeGreaterThanOrEqual(sinceSeq);
    expect(cursor).toBe(latest_seq);
    expect(cursor).toBeLessThanOrEqual(server.listAnnotationsSince(GROUP, 0).latest_seq);
    this.prevCursorSeen = cursor;
  }
}

function makeWorld() {
  const server = createServerRepository(':memory:');
  server.createGroup({
    id: GROUP,
    mode: 'byo_epub',
    title: 'Protocol model',
    cts_hash: DOC,
    shingle_signature: [],
    host_user_id: 'device-a',
    created_at: BASE,
  });
  const a = new ClientDevice('device-a');
  const b = new ClientDevice('device-b');
  return {
    server,
    a,
    b,
    close(): void {
      a.close();
      b.close();
      server.close();
    },
  };
}

interface VisibleState {
  body_text: string | undefined;
  author_id: string;
}

/** Server-visible (non-tombstone) state per the real `listAnnotations` rows in server/db.ts. */
function serverVisible(server: ServerRepository, blocked: ReadonlySet<string>): Map<string, VisibleState> {
  const out = new Map<string, VisibleState>();
  for (const row of server.listAnnotations(GROUP)) {
    const payload = JSON.parse(row.payload_json) as { body_text?: string; deleted_at?: number };
    if (payload.deleted_at) continue;
    if (blocked.has(row.author_id)) continue;
    out.set(row.id, { body_text: payload.body_text, author_id: row.author_id });
  }
  return out;
}

/** Client-visible state via the real `buildVisibleAnnotationsSql` query. */
function clientVisible(device: ClientDevice): Map<string, VisibleState> {
  const out = new Map<string, VisibleState>();
  for (const ann of device.visible()) {
    out.set(ann.id, { body_text: ann.body_text, author_id: ann.author_id });
  }
  return out;
}

function serverPayload(server: ServerRepository, id: string): Record<string, unknown> {
  const row = server.getAnnotation(id);
  expect(row).not.toBeNull();
  return JSON.parse(row!.payload_json) as Record<string, unknown>;
}

describe('sync protocol (real client SQL + real server repo)', () => {
  it('two devices converge through outbox drain and delta pull', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      a.localUpsert(ANN_A, 'hello from a', BASE + 1);
      await a.drain(server, 'ok', BASE + 2);
      await b.pull(server, BASE + 3);
      expect(clientVisible(b).get(ANN_A)).toEqual({ body_text: 'hello from a', author_id: 'device-a' });

      // Cross-device edit: B edits A's note; author and created_at are preserved.
      b.localUpsert(ANN_A, 'edited by b', BASE + 4);
      await b.drain(server, 'ok', BASE + 5);
      await a.pull(server, BASE + 6);
      expect(clientVisible(a).get(ANN_A)).toEqual({ body_text: 'edited by b', author_id: 'device-a' });
      expect(clientVisible(a)).toEqual(clientVisible(b));
      expect(clientVisible(a)).toEqual(serverVisible(server, new Set()));
    } finally {
      world.close();
    }
  });

  it('fail-before-delivery: nothing reaches the server, entry backs off, heal delivers', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      a.localUpsert(ANN_A, 'offline note', BASE + 1);
      const result = await a.drain(server, 'fail', BASE + 2);
      expect(result).toEqual({ sent: 0, failed: 1 });
      expect(server.listAnnotations(GROUP)).toHaveLength(0);
      expect(a.outboxEntry(`upsert:${ANN_A}`)?.attempts).toBe(1);
      expect(a.ackedEntryIds).toHaveLength(0);

      await a.drain(server, 'ok', BASE + 2 + 120_000);
      expect(a.pendingCount()).toBe(0);
      await b.pull(server, BASE + 3 + 120_000);
      expect(clientVisible(b).get(ANN_A)?.body_text).toBe('offline note');
    } finally {
      world.close();
    }
  });

  it('apply-then-fail (lost response): server has it, no ack, redelivery is a seq-stable duplicate', async () => {
    const world = makeWorld();
    try {
      const { server, a } = world;
      a.localUpsert(ANN_A, 'v1', BASE + 1);
      await a.drain(server, 'ok', BASE + 2);
      const seqAfterV1 = server.getAnnotation(ANN_A)!.seq;

      a.localUpsert(ANN_A, 'v2', BASE + 3);
      const lost = await a.drain(server, 'applyThenFail', BASE + 4);
      expect(lost).toEqual({ sent: 0, failed: 1 });
      // The push committed server-side even though the client never acked.
      expect(serverPayload(server, ANN_A).body_text).toBe('v2');
      const seqAfterV2 = server.getAnnotation(ANN_A)!.seq;
      expect(seqAfterV2).toBeGreaterThan(seqAfterV1);
      expect(a.pendingCount()).toBe(1);

      await a.drain(server, 'ok', BASE + 4 + 120_000);
      expect(a.pendingCount()).toBe(0);
      // Duplicate redelivery of the same HLC: no new seq, same row.
      expect(server.getAnnotation(ANN_A)!.seq).toBe(seqAfterV2);
    } finally {
      world.close();
    }
  });

  it('duplicate delivery within one drain does not advance the server seq', async () => {
    const world = makeWorld();
    try {
      const { server, a } = world;
      a.localUpsert(ANN_A, 'once', BASE + 1);
      await a.drain(server, 'duplicate', BASE + 2);
      expect(a.pendingCount()).toBe(0);
      expect(server.listAnnotationsSince(GROUP, 0).latest_seq).toBe(1);
      expect(serverPayload(server, ANN_A).body_text).toBe('once');
    } finally {
      world.close();
    }
  });

  it('ack failure after delivery: entry survives, redelivery changes nothing server-side', async () => {
    const world = makeWorld();
    try {
      const { server, a } = world;
      a.localUpsert(ANN_A, 'first', BASE + 1);
      a.localUpsert(ANN_B, 'second', BASE + 2);
      const first = await a.drain(server, 'ackFail', BASE + 3);
      expect(first).toEqual({ sent: 1, failed: 1 });
      expect(a.pendingCount()).toBe(1);
      expect(a.outboxEntry(`upsert:${ANN_A}`)?.attempts).toBe(1);
      const seqA = server.getAnnotation(ANN_A)!.seq;

      await a.drain(server, 'ok', BASE + 3 + 120_000);
      expect(a.pendingCount()).toBe(0);
      expect(server.getAnnotation(ANN_A)!.seq).toBe(seqA);
    } finally {
      world.close();
    }
  });

  it('a stale upsert cannot resurrect a tombstone; the tombstone HLC never downgrades', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      const createWire = a.localUpsert(ANN_A, 'to be deleted', BASE + 1);
      await a.drain(server, 'ok', BASE + 2);
      await b.pull(server, BASE + 3);
      expect(clientVisible(b).has(ANN_A)).toBe(true);

      const deleteWire = a.localDelete(ANN_A, BASE + 4);
      await a.drain(server, 'ok', BASE + 5);
      const tombstone = server.getAnnotation(ANN_A)!;
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE + 4);
      expect(tombstone.hlc).toBe(deleteWire!.hlc);

      // Replay the original create wire (stale retry / lost ack redelivery).
      pushToServer(server, createWire);
      const afterReplay = server.getAnnotation(ANN_A)!;
      expect(afterReplay.seq).toBe(tombstone.seq);
      expect(afterReplay.hlc).toBe(tombstone.hlc);
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE + 4);

      await b.pull(server, BASE + 6);
      expect(clientVisible(b).has(ANN_A)).toBe(false);
      await a.pull(server, BASE + 7);
      expect(clientVisible(a).has(ANN_A)).toBe(false);
    } finally {
      world.close();
    }
  });

  it('equal-HLC tie resolves tombstone-wins on the real server repo', () => {
    const world = makeWorld();
    try {
      const { server } = world;
      const tieHlc = '001700000000000-0007-device-a';
      const base = {
        id: ANN_A,
        doc_hash: DOC,
        group_id: GROUP,
        author_id: 'device-a',
        type: 'comment' as const,
        anchor: anchorFor(),
        created_at: BASE,
      };
      // Hand-crafted wires (only for the tie): the server guard in
      // upsertAnnotation (server/db.ts) is what is under test.
      pushToServer(server, { ...base, body_text: 'tie upsert', hlc: tieHlc });
      pushToServer(server, { ...base, deleted_at: BASE, hlc: tieHlc });
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE);
      pushToServer(server, { ...base, body_text: 'tie upsert again', hlc: tieHlc });
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE);
      expect(server.getAnnotation(ANN_A)!.hlc).toBe(tieHlc);
      expect(serverPayload(server, ANN_A).body_text).toBeUndefined();
    } finally {
      world.close();
    }
  });

  it('HLC-less legacy upsert cannot resurrect a tombstone; HLC-less delete still lands preserving the greatest HLC', () => {
    const world = makeWorld();
    try {
      const { server, a } = world;
      const createWire = a.localUpsert(ANN_A, 'legacy target', BASE + 1);
      // drain then delete synchronously via the async drain below is avoided:
      // push the exact wires `drainGroupOutbox` would push (same payloads).
      pushToServer(server, createWire);
      const deleteWire = a.localDelete(ANN_A, BASE + 2)!;
      pushToServer(server, deleteWire);
      const tombstone = server.getAnnotation(ANN_A)!;
      expect(tombstone.hlc).toBe(deleteWire.hlc);

      // Legacy (pre-HLC) client retrying its queued upsert after the delete:
      // server/db.ts treats a tombstone as authoritative against it.
      const { hlc: _dropCreate, ...legacyCreate } = createWire;
      pushToServer(server, legacyCreate);
      const after = server.getAnnotation(ANN_A)!;
      expect(after.seq).toBe(tombstone.seq);
      expect(after.hlc).toBe(tombstone.hlc);
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE + 2);

      // The documented legacy allowance (docs/operations/testing.md): an
      // HLC-less delete over an upsert lands by arrival, but never erases the
      // greatest HLC seen.
      const upsertWire = a.localUpsert(ANN_B, 'legacy delete target', BASE + 3);
      pushToServer(server, upsertWire);
      const { hlc: _dropDel, ...legacyDelete } = {
        ...upsertWire,
        body_text: undefined,
        deleted_at: BASE + 4,
      };
      pushToServer(server, legacyDelete);
      expect(serverPayload(server, ANN_B).deleted_at).toBe(BASE + 4);
      expect(server.getAnnotation(ANN_B)!.hlc).toBe(upsertWire.hlc);
    } finally {
      world.close();
    }
  });

  it('same-millisecond and regressing wall clocks still order by HLC (delete wins)', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      const up = a.localUpsert(ANN_A, 'same ms', BASE + 1000);
      const del = a.localDelete(ANN_A, BASE + 1000)!;
      expect(del.hlc! > up.hlc!).toBe(true);
      await a.drain(server, 'ok', BASE + 1001);
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE + 1000);

      // Wall clock regresses by ~5s between create and delete; the HLC
      // source's counter still makes the delete strictly greater.
      const up2 = a.localUpsert(ANN_B, 'regressing clock', BASE + 5000);
      const del2 = a.localDelete(ANN_B, BASE + 10)!;
      expect(del2.hlc! > up2.hlc!).toBe(true);
      await a.drain(server, 'ok', BASE + 5001);
      expect(serverPayload(server, ANN_B).deleted_at).toBe(BASE + 10);

      await b.pull(server, BASE + 5002);
      expect(clientVisible(b).size).toBe(0);
    } finally {
      world.close();
    }
  });

  it('undo-restore after a synced delete brings the note back on both devices', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      a.localUpsert(ANN_A, 'undo me', BASE + 1);
      await a.drain(server, 'ok', BASE + 2);
      await b.pull(server, BASE + 3);

      a.localDelete(ANN_A, BASE + 4);
      await a.drain(server, 'ok', BASE + 5);
      await b.pull(server, BASE + 6);
      expect(clientVisible(b).has(ANN_A)).toBe(false);

      const restored = a.localUndo(ANN_A, BASE + 7)!;
      expect(restored.body_text).toBe('undo me');
      await a.drain(server, 'ok', BASE + 8);
      expect(serverPayload(server, ANN_A).body_text).toBe('undo me');
      expect(serverPayload(server, ANN_A).deleted_at).toBeUndefined();

      await b.pull(server, BASE + 9);
      expect(clientVisible(b).get(ANN_A)?.body_text).toBe('undo me');
      expect(clientVisible(a)).toEqual(clientVisible(b));
    } finally {
      world.close();
    }
  });

  it('the durable cursor never regresses (buildSetSyncCursorSql keeps MAX)', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      b.localUpsert(ANN_A, 'one', BASE + 1);
      await b.drain(server, 'ok', BASE + 2);
      await a.pull(server, BASE + 3);
      const cursor1 = a.getSyncCursor();
      expect(cursor1).toBe(1);

      // A stale writer trying to rewind the cursor loses to the SQL MAX guard
      // in buildSetSyncCursorSql (storageSchema.ts).
      a.setSyncCursor(0, BASE + 4);
      expect(a.getSyncCursor()).toBe(cursor1);

      b.localUpsert(ANN_B, 'two', BASE + 5);
      await b.drain(server, 'ok', BASE + 6);
      await a.pull(server, BASE + 7);
      expect(a.getSyncCursor()).toBeGreaterThan(cursor1);
      expect(a.getSyncCursor()).toBe(server.listAnnotationsSince(GROUP, 0).latest_seq);
    } finally {
      world.close();
    }
  });

  it('unblock resets the cursor: notes written during the block are recovered on the next pull', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      // Real server block (server/db.ts blockUser), the same list the GET
      // handler in server/index.ts filters by via listBlockedUserIds.
      server.blockUser('device-a', 'device-b');

      b.localUpsert(ANN_A, 'while blocked', BASE + 1);
      await b.drain(server, 'ok', BASE + 2);

      await a.pull(server, BASE + 3);
      expect(clientVisible(a).has(ANN_A)).toBe(false);
      // The pull's durable cursor advanced to the global latest_seq even
      // though ann-a's row was filtered out of the response, so ann-a's seq
      // is now behind the cursor.
      expect(a.getSyncCursor()).toBe(server.listAnnotationsSince(GROUP, 0).latest_seq);
      expect(serverVisible(server, new Set()).has(ANN_A)).toBe(true);

      // Unblocking alone (no reset) cannot recover it: the next pull starts
      // from the advanced cursor and never sees ann-a's seq again. This is
      // what fails before the fix — the reset below is what recovers it.
      server.unblockUser('device-a', 'device-b');
      await a.pull(server, BASE + 4);
      expect(clientVisible(a).has(ANN_A)).toBe(false);

      // Mirror removeBlockedUser (SafetyActions.tsx): a successful unblock
      // resets the blocker's durable cursors to zero, forcing a full pull.
      a.resetSyncCursors(BASE + 5);
      expect(a.getSyncCursor()).toBe(0);
      await a.pull(server, BASE + 6);
      expect(clientVisible(a).get(ANN_A)).toEqual({
        body_text: 'while blocked',
        author_id: 'device-b',
      });
      expect(clientVisible(a)).toEqual(serverVisible(server, new Set()));
      expect(a.getSyncCursor()).toBe(server.listAnnotationsSince(GROUP, 0).latest_seq);

      // A note written after the unblock (seq ahead of the cursor) IS delivered.
      b.localUpsert(ANN_B, 'after unblock', BASE + 7);
      await b.drain(server, 'ok', BASE + 8);
      await a.pull(server, BASE + 9);
      expect(clientVisible(a).get(ANN_B)?.body_text).toBe('after unblock');
      expect(clientVisible(a)).toEqual(serverVisible(server, new Set()));
    } finally {
      world.close();
    }
  });

  it('pending local delete is not restored by a cursor-reset replay before it drains', async () => {
    const world = makeWorld();
    try {
      const { server, a, b } = world;
      b.localUpsert(ANN_A, 'deleted by a', BASE + 1);
      await b.drain(server, 'ok', BASE + 2);
      await a.pull(server, BASE + 3);
      expect(clientVisible(a).get(ANN_A)).toEqual({ body_text: 'deleted by a', author_id: 'device-b' });
      expect(a.hasPendingDelete({ annotation_id: ANN_A })).toEqual({ pending: false });

      // A deletes B's note locally but does not drain yet, so `del:<id>` is
      // still sitting in A's outbox.
      a.localDelete(ANN_A, BASE + 4);
      expect(clientVisible(a).has(ANN_A)).toBe(false);
      expect(a.hasPendingDelete({ annotation_id: ANN_A })).toEqual({ pending: true });

      // A cursor reset (e.g. unblock) forces a replay from zero before the
      // delete drains. The replayed upsert must not resurrect the note:
      // applyInboundAnnotation's pending-delete guard keeps A's tombstone.
      a.resetSyncCursors(BASE + 5);
      await a.pull(server, BASE + 6);
      expect(clientVisible(a).has(ANN_A)).toBe(false);
      expect(a.hasPendingDelete({ annotation_id: ANN_A })).toEqual({ pending: true });
      expect(serverVisible(server, new Set()).has(ANN_A)).toBe(true);

      await a.drain(server, 'ok', BASE + 7);
      expect(a.hasPendingDelete({ annotation_id: ANN_A })).toEqual({ pending: false });
      expect(serverPayload(server, ANN_A).deleted_at).toBe(BASE + 4);

      await a.pull(server, BASE + 8);
      await b.pull(server, BASE + 9);
      expect(clientVisible(a).has(ANN_A)).toBe(false);
      expect(serverVisible(server, new Set()).has(ANN_A)).toBe(false);
      expect(clientVisible(a)).toEqual(clientVisible(b));
      expect(clientVisible(a)).toEqual(serverVisible(server, new Set()));
      expect(clientVisible(b)).toEqual(serverVisible(server, new Set()));
    } finally {
      world.close();
    }
  });

  // --- Bounded stateful property over the real stack ---

  type DeviceIndex = 0 | 1;
  type Step =
    | { kind: 'write'; device: DeviceIndex; ann: string; body: string; skew: number }
    | { kind: 'delete'; device: DeviceIndex; ann: string; skew: number }
    | { kind: 'undo'; device: DeviceIndex; ann: string; skew: number }
    | { kind: 'drain'; device: DeviceIndex; network: Network }
    | { kind: 'pull'; device: DeviceIndex }
    | { kind: 'toggleBlock'; device: DeviceIndex; target: DeviceIndex }
    | { kind: 'advance'; ms: number };

  const deviceArb: fc.Arbitrary<DeviceIndex> = fc.integer({ min: 0, max: 1 }) as fc.Arbitrary<DeviceIndex>;
  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
      kind: fc.constant('write' as const),
      device: deviceArb,
      ann: fc.constantFrom(ANN_A, ANN_B),
      body: fc.constantFrom('alpha', 'beta', 'gamma'),
      // Same-ms writes and small clock regressions against the device source.
      skew: fc.constantFrom(-100, 0, 0, 0, 5),
    }),
    fc.record({
      kind: fc.constant('delete' as const),
      device: deviceArb,
      ann: fc.constantFrom(ANN_A, ANN_B),
      skew: fc.constantFrom(-100, 0, 0, 5),
    }),
    fc.record({
      kind: fc.constant('undo' as const),
      device: deviceArb,
      ann: fc.constantFrom(ANN_A, ANN_B),
      skew: fc.constantFrom(0, 5),
    }),
    fc.record({
      kind: fc.constant('drain' as const),
      device: deviceArb,
      network: fc.constantFrom<Network>('ok', 'fail', 'applyThenFail', 'duplicate', 'ackFail'),
    }),
    fc.record({ kind: fc.constant('pull' as const), device: deviceArb }),
    fc.record({
      kind: fc.constant('toggleBlock' as const),
      device: deviceArb,
      target: deviceArb,
    }),
    fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.integer({ min: 0, max: 5000 }),
    })
  );
  const scriptArb: fc.Arbitrary<Step[]> = fc.array(stepArb, { minLength: 1, maxLength: 26 });

  it('stateful: chaotic drains/pulls/blocks converge after heal', async () => {
    await fc.assert(
      fc.asyncProperty(scriptArb, async (script) => {
        const world = makeWorld();
        const { server } = world;
        const devices = [world.a, world.b];
        let clock = BASE;
        // Greatest tombstone HLC ever observed per annotation on the server:
        // it must never go down while the row stays a tombstone.
        const tombstoneHlcFloor = new Map<string, string>();

        const assertStepInvariants = () => {
          const latest = server.listAnnotationsSince(GROUP, 0).latest_seq;
          for (const device of devices) {
            const cursor = device.getSyncCursor();
            expect(cursor).toBeGreaterThanOrEqual(device.prevCursorSeen);
            expect(cursor).toBeLessThanOrEqual(latest);
            device.prevCursorSeen = cursor;
          }
          for (const row of server.listAnnotations(GROUP)) {
            const payload = JSON.parse(row.payload_json) as { deleted_at?: number };
            if (!payload.deleted_at || !row.hlc) continue;
            const floor = tombstoneHlcFloor.get(row.id);
            if (floor !== undefined) {
              expect(row.hlc >= floor).toBe(true);
            }
            tombstoneHlcFloor.set(row.id, row.hlc);
          }
        };

        try {
          for (const step of script) {
            switch (step.kind) {
              case 'write':
                devices[step.device].localUpsert(step.ann, step.body, clock + step.skew);
                break;
              case 'delete':
                devices[step.device].localDelete(step.ann, clock + step.skew);
                break;
              case 'undo':
                devices[step.device].localUndo(step.ann, clock + step.skew);
                break;
              case 'drain':
                await devices[step.device].drain(server, step.network, clock);
                break;
              case 'pull':
                await devices[step.device].pull(server, clock);
                break;
              case 'toggleBlock': {
                const blocker = devices[step.device].authorId;
                const target = devices[step.target].authorId;
                if (server.listBlockedUserIds(blocker).includes(target)) {
                  server.unblockUser(blocker, target);
                  // Mirror removeBlockedUser (SafetyActions.tsx): a
                  // successful unblock resets the blocker's durable sync
                  // cursors to zero so the next pull recovers any notes
                  // filtered out while the target was blocked.
                  devices[step.device].resetSyncCursors(clock);
                } else {
                  server.blockUser(blocker, target);
                }
                break;
              }
              case 'advance':
                clock += step.ms;
                break;
            }
            assertStepInvariants();
          }

          // Heal: unblock everyone, drain both outboxes dry, then pull both
          // clients to the server's latest_seq (two rounds so pushes drained
          // in round one are pulled in round two). Each heal unblock that
          // actually removed a block mirrors removeBlockedUser: the
          // blocker's device resets its cursors, so notes filtered during
          // a still-active block at script end are recovered by the pulls
          // below instead of sitting behind the cursor.
          for (const device of devices) {
            for (const other of devices) {
              if (server.unblockUser(device.authorId, other.authorId)) {
                device.resetSyncCursors(clock);
              }
            }
          }
          for (let round = 0; round < 12; round++) {
            clock += 120_000;
            await devices[0].drain(server, 'ok', clock);
            await devices[1].drain(server, 'ok', clock);
            if (devices.every((device) => device.pendingCount() === 0)) break;
          }
          expect(devices.every((device) => device.pendingCount() === 0)).toBe(true);
          await devices[0].pull(server, clock);
          await devices[1].pull(server, clock);
          await devices[0].pull(server, clock);
          await devices[1].pull(server, clock);
          assertStepInvariants();

          const expected = serverVisible(server, new Set());
          for (const device of devices) {
            expect(device.getSyncCursor()).toBe(server.listAnnotationsSince(GROUP, 0).latest_seq);
            const actual = clientVisible(device);
            // No exceptions: every server-visible annotation must be
            // client-visible with the same state, and vice versa. Notes
            // skipped while blocked converge because each unblock reset
            // the blocker's cursor and the heal pulls replay from zero.
            for (const [id, state] of expected) {
              expect(actual.get(id)).toEqual(state);
            }
            for (const [id, state] of actual) {
              expect(expected.get(id)).toEqual(state);
            }
          }
        } finally {
          world.close();
        }
      }),
      // Heavy budget (PBT_HEAVY_OPTIONS: 60 local, 200 in CI, 300 nightly):
      // each run builds two real client SQLite DBs plus the real server
      // schema (~15-60ms/run), so this suite must not take the plain
      // PBT_RUNS budget — but it must still scale with the environment, or
      // nightly deep runs would silently stop exploring the sync protocol.
      PBT_HEAVY_OPTIONS
    );
  }, 120_000);
});
