# Quarterly restore drill

Purpose: prove that the Litestream replica in R2 can be restored and used
before an incident, not during one.

Owner: on-call backend engineer for the quarter.
Cadence: first day of Jan/Apr/Jul/Oct, 04:00 UTC (see
`.github/workflows/restore-drill.yml`). Run it manually after any change to
`litestream.yml`, the Dockerfile, or the SQLite schema.

## What the drill does

1. Restores the latest replica into a temporary directory.
2. Runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.
3. Confirms the core tables exist and counts rows.
4. Fails if the database is empty (`DRILL_EXPECT_DATA=1`).
5. Writes `reports/restore-drill.json` as evidence.

It never writes to `/data/marge.sqlite` or the live replica.

## Run it

CI (recommended): Actions → **Restore drill** → Run workflow. The workflow needs
repository secrets `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`.

Locally:

```bash
# Litestream v0.3.13 on PATH
export R2_BUCKET=... R2_ENDPOINT=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
node scripts/restore-drill.mjs
cat reports/restore-drill.json
```

Keep the restored copy for inspection with `DRILL_KEEP=1`, or choose the
location with `DRILL_DIR=/tmp/marge-drill`.

## Pass criteria

- `ok: true` in the evidence file.
- `integrity: "ok"`.
- `foreign_key_violations: 0`.
- No missing required tables.
- `counts.groups > 0` when `DRILL_EXPECT_DATA=1`.
- Row counts are in the same order of magnitude as the previous drill. A large
  unexplained drop is a failure even if SQLite says the file is valid.

Record in the incident/ops log:

- restore start and finish time (RTO);
- latest annotation timestamp restored (RPO);
- evidence artifact link;
- any anomaly and the follow-up ticket.

## If it fails

1. Confirm the Litestream process is replicating (`litestream snapshots` or the
   container logs) and that R2 credentials/retention are intact.
2. Try an older timestamp with `litestream restore -timestamp <RFC3339>`.
3. If no replica exists, treat it as a backup outage: escalate immediately and
   do not wait for the next quarter.
4. File a ticket with the evidence file attached; do not close the drill as
   passed.
