# Marge 0.2.0 — sync and authorization hardening

## Summary
- HLC tombstone deletions, canonical local HLC source, undo-restore HLC.
- Monotonic `enqueue_seq` outbox ordering and client schema v7 migration.
- Faithful sync protocol model; unblock cursor recovery; in-flight pull reset race fix; pending-local-delete guard.
- Auth-mode annotation/telemetry/checkpoint gates; forced author identity; archived Circles 410.
- `group_blob_keys` manuscript-key history and claim ownership guard.
- 401 sign-in prompt for annotation sync.
- Restore-drill tables; E2EE and authorization matrices.

## Behavior changes
- Production annotation sync requires a session or saved guest capability (401/403 otherwise).
- Archived Circles reject annotation writes (410).
- A spoofed body `author_id` is ignored in auth mode.
- Unblocking recovers notes written while the author was blocked.
- Checkpoint lists are member-only.
- Clients get an in-app sign-in prompt on 401.

## Pre-deploy checklist
- Selective commit; exclude unrelated untracked assets/scripts.
- CI PBT 2,000/200; one deep seed 5,000/300.
- Fresh mutation run; triage survivors.
- Litestream snapshot; restore drill; boot on a production-DB copy.
- Measure startup/backfill time; run blob-key collision audit.
- Smoke: signed-out, capability-only, old client, archived Circle, superseded key anon/member, E2EE delete/undo.
- Monitor 401/403/410/404/409 rates, health 503s, sync failures/outbox depth.

## Rollback
- Server/client schema changes are additive; old code can run while new tables/columns exist.
- Rolling back reopens anonymous reads of superseded manuscript keys; prefer restoring the pre-deploy snapshot rather than only redeploying old code.
- Client schema v7 downgrade is safe; interrupted enqueue_seq backfill falls back to created_at/id.

## Known residual risks
- Pre-migration superseded keys with no trace remain readable; audit/rotate.
- Unblock resets all group cursors; non-active groups replay on next open.
- Per-tab HLC source can collide across tabs; legacy HLC-less deletes remain arrival-ordered.
- Docx test has a 60s per-test timeout.
- WebSocket auth is not yet in the authorization matrix.
