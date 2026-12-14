# Correctness testing

This repo uses four layers of assurance. None of them is formal verification;
together they target the failures users actually experience: lost edits, bad
retries, clock skew, and websocket reconnects.

| Layer | Command | Runs |
| --- | --- | --- |
| Typecheck + build | `npm run verify` | every PR |
| Unit + integration + PBT | `npm test` | every PR |
| Deep PBT (multiple seeds) | `PBT_RUNS=5000 PBT_SEED=… npm test` | nightly |
| Mutation (`src/core`) | `npm run mutate:core` | weekly |
| Restore drill | `node scripts/restore-drill.mjs` | quarterly |

## Pinned property-test seeds

`src/test/setup.ts` applies one budget and seed to every `fast-check` suite.
`src/test/pbt.ts` reads:

- `PBT_SEED` — integer seed. Defaults to a time-based value, which is always
  printed so the run can be replayed.
- `PBT_RUNS` — runs per property. Defaults to 200 locally; CI pins 2,000.
- `PBT_HEAVY_RUNS` — runs for the heavy properties: the edition-drift
  property (each case builds a 260-block edition) and the sync-protocol model
  in `src/workers/syncProtocol.model.test.ts` (each run builds two real client
  SQLite databases plus the real server schema). Defaults to 60 locally; CI
  pins 200 and the nightly job uses 300.

A failing run prints:

```
[pbt] seed=20260101 runs=2000 (replay with PBT_SEED=20260101)
```

Reproduce exactly:

```bash
PBT_SEED=20260101 PBT_RUNS=2000 PBT_HEAVY_RUNS=60 npm test
```

```powershell
$env:PBT_SEED=20260101; $env:PBT_RUNS=2000; $env:PBT_HEAVY_RUNS=60; npm test
```

Rules:

1. **Never paper over a failure by changing the seed.** Fast-check shrinks to a
   minimal counterexample; add it as an example-based regression test, then fix
   the code.
2. When a seed finds a real bug, keep that seed in the nightly matrix for a
   while.
3. Rotate the repo variable `PBT_SEED` monthly so PRs do not all explore the
   same corpus.

## Stateful outbox test

`src/workers/outboxDrainer.model.test.ts` generates edits and a script of
drains (success, failure, response lost after delivery) and asserts:

- no entry is acked unless it reached the server;
- failures increment attempts and set `next_retry_at` to
  `now + computeBackoffMs(previousAttempts)`;
- entries that are not due are untouched;
- after the network heals the outbox empties and the HLC-ordered server state
  matches the last edit per annotation.

The fake storage mirrors `ORDER BY enqueue_seq ASC, created_at ASC, id ASC`
from `storageSchema.ts`. If the drainer or query starts reordering work, this
test fails.

Ordering invariant: drain order is enqueue order. Every enqueue — including a
re-enqueue that conflicts on the op id (`upsert:<id>` / `del:<id>`) — assigns a
fresh `enqueue_seq` (`MAX(enqueue_seq) + 1` in the enqueue statement), so the
latest intent for an annotation always sorts last, even when entries share a
`created_at` millisecond (equal timestamps no longer let `del:<id>` jump ahead
of `upsert:<id>` by id tie-break). `created_at` is kept for display only. The
model test generates equal/regressing timestamps and builds deletion wires
with the real `toDeletionWire` (a fresh HLC past the note's, from the same
shared monotonic source the upserts tick), then asserts the last intent wins
under the server's HLC rules — tombstone HLC included, equal HLCs resolving
tombstone-wins, duplicate deliveries idempotent — across failures, lost
responses, and lost acks.

Remaining caveats: `enqueue_seq` is assigned under the storage worker's single
writer; two writers racing outside that worker could mint the same value
(the `created_at, id` tie-breaks then decide). All current client paths mint
HLCs from the one canonical local source (`LOCAL_HLC_NODE_ID` in
`src/core/hlc.ts`) — creation, updates, deletes, undo-restores, reactions,
replies, vault ops — and the server rejects an HLC-less upsert against a
tombstone. The one legacy allowance left is an HLC-less *delete* landing on an
upsert by arrival order (preserving the greatest HLC stored); it cannot be
ordered against a newer undo, and closes once such clients are gone.

## Stateful sync protocol test

`src/workers/syncProtocol.model.test.ts` connects the real client SQLite
schema/outbox (`storageSchema.ts` builders over `node:sqlite`) to the real
server repository (`createServerRepository` in `server/db.ts`), drives the
real `drainGroupOutbox`, and pulls through the real `applyInboundAnnotation`,
so the model cannot drift from the shipped SQL and LWW rules. It runs on the
heavy budget (`PBT_HEAVY_RUNS`, see above) because each run builds three real
SQLite databases.

**Blocked-author cursor recovery on unblock.** The delta response filters
out blocked-author rows but still returns the global `latest_seq`, and the
client's durable sync cursor advances to that `latest_seq`, so notes a
blocked author wrote while blocked sit behind the cursor. Unblocking is an
explicit request to see that reader again, so a successful unblock
(`removeBlockedUser` in `SafetyActions.tsx`) resets this device's durable
group sync cursors to zero (the `resetSyncCursors` storage RPC) and
announces it; `useGroupSync` then re-runs the delta pull for the active
group from zero. If a pull is already in flight when the reset is
announced, its closing cursor write can land after the zeroing and
re-advance the cursor past the filtered rows, so the pull sequencer
(`createGroupSyncPullSequencer` in `useGroupSync.ts`) re-applies the
reset at the loop boundary — after that pull's cursor write, before the
trailing pull — guaranteeing the trailing pull starts from zero;
`src/ui/useGroupSync.pullSequencer.test.ts` pins that interleaving.
Older notes written during the block are therefore
recovered on the next pull and converge with the server — the focused test
in `src/workers/syncProtocol.model.test.ts` proves the reset is what
recovers them (unblock without a reset still misses them; unblock + reset +
pull delivers them), and the stateful property requires convergence for
every annotation with no lost-notes exemption.

## Fault injection

- **Clock skew** — `src/core/hlcSimulation.test.ts` runs three nodes with
  independent clock offsets, delayed/reordered/duplicated/dropped messages, and
  asserts the HLC never regresses and all nodes converge on the greatest write
  after quiescence.
- **Reconnect** — `src/workers/groupSyncSocket.reconnect.test.ts` drives a fake
  `WebSocket` under fake timers: send-before-open is refused, close schedules a
  reconnect, backoff doubles when an attempt closes before opening, and
  `close()` is final.

Add fault-injection cases when a production incident involves timing:
duplicate frames, out-of-order frames, a socket that opens and immediately
closes, a server response lost after it committed.

## Mutation testing

`stryker.config.mjs` mutates the pure `src/core` algorithms (excluding tests,
the type-only `types.ts`, and the ingestion/export compilers) and runs the
Vitest suite through `@stryker-mutator/vitest-runner`. Add the compilers back
once the baseline score is stable; a full run is hours, not minutes.

```bash
npm run mutate:core
open reports/mutation/index.html
```

Interpretation:

- **Killed** — a test caught the mutant. Good.
- **Survived** — a behavior change passed every test. Either the test is weak or
  the mutant is equivalent. Add a property/example for the real behavior.
- **No coverage** — no test touched the line.

The `break` threshold starts at 40 so the first runs are informative. Ratchet it
up (`thresholds.break` in `stryker.config.mjs`) as the score improves; never
lower it to make a run pass.

## Authorization gaps closed (matrix pins now strict denials)

The previously ungated surfaces pinned in `server/authzMatrix.test.ts` are now closed in auth mode (`requireAuth: true`) and live in the main matrix as strict denials; the legacy `requireAuth: false` behaviour is unchanged:

- Annotation POST/GET require a session or capability actor who is a Circle member (401 `AUTH_REQUIRED` signed-out, 403 `NOT_A_MEMBER` outsider, 404 for a missing Circle). POST to an archived Circle is 410 `CIRCLE_ARCHIVED` for members and the host alike. In auth mode the stored `author_id` is forced to the resolved actor — a spoofed body author is ignored — while blocked-author filtering and the voice-memo quota still apply behind the gate.
- Telemetry `DELETE /telemetry/me` requires the same actor + membership (401/403); the reader key still derives from the actor.
- The checkpoint list requires actor + membership (401/403); verbatim responses stay host-only and free-text `note_text` is never exposed in the list.
- Superseded manuscript keys resolve through the durable `group_blob_keys` history, recorded when a group is created, when a revision publish displaces the old key (inside the revision transaction), and when a blob key is claimed. Startup backfills the table from `groups.author_epub_key`, `group_revisions.author_epub_key`, and claimed `blob_objects` rows. A superseded key therefore stays hidden (404) signed-out and readable (200) by members whether or not a claimed blob row exists.

Remaining caveat: pre-migration superseded keys that left no trace in `groups`, `group_revisions`, or a claimed `blob_objects` row (displaced before the history table existed) cannot be recovered and remain readable by anyone who knows the key. There are no remaining probe-only authorization gaps in the matrix file.

Rate limiting (429) is covered in the same file by a separate low-limit server instance (`rateLimitPerMinute: 2`).

## When a check fails

1. Re-run with the printed seed.
2. Read the shrunk counterexample.
3. Add a regression test with that exact input.
4. Fix the behavior, not the generator, unless the generator allowed an invalid
   state (then document why).
5. If the failure is a protocol-level question the tests cannot settle, capture
   the trace and consider a small TLA+ model before redesigning.
