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
- `PBT_HEAVY_RUNS` — runs for the edition-drift property, which builds a
  260-block edition per case. Defaults to 60; the nightly job uses 300.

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

The fake storage mirrors `ORDER BY created_at ASC, id ASC` from
`storageSchema.ts`. If the drainer or query starts reordering work, this test
fails.

Known gap: the query's tie-break is `id ASC`, so for two entries created in the
same millisecond the `del:<id>` entry sorts before `upsert:<id>`. A delete that
races an upsert can therefore be delivered first. The model test uses strictly
increasing timestamps; the tie case is a candidate fix (order `upsert` before
`delete` for equal `created_at`, so the tombstone wins).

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

## When a check fails

1. Re-run with the printed seed.
2. Read the shrunk counterexample.
3. Add a regression test with that exact input.
4. Fix the behavior, not the generator, unless the generator allowed an invalid
   state (then document why).
5. If the failure is a protocol-level question the tests cannot settle, capture
   the trace and consider a small TLA+ model before redesigning.
