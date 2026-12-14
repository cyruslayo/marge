/**
 * Shared property-based-test configuration.
 *
 * A failing fast-check run prints the seed it used. That seed is only useful if
 * the next run can replay it, so every suite reads its budget from the
 * environment and CI always pins one seed:
 *
 *   PBT_SEED=123456 PBT_RUNS=5000 npm test     # bash
 *   $env:PBT_SEED=123456; $env:PBT_RUNS=5000; npm test   # PowerShell
 *
 * Defaults keep the local loop fast (200 runs, fresh random seed). The deep
 * nightly workflow raises PBT_RUNS and rotates PBT_SEED.
 */

const DEFAULT_RUNS = 200;
const MAX_SEED = 0x7fffffff;

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function readSeed(): number {
  const raw = process.env.PBT_SEED;
  if (!raw) {
    // Time-based by default so a local run explores new inputs, but the value
    // is always printed and therefore replayable.
    return Date.now() % MAX_SEED;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return Date.now() % MAX_SEED;
  return Math.abs(parsed) % MAX_SEED;
}

export const PBT_RUNS = readPositiveInt('PBT_RUNS', DEFAULT_RUNS);
/**
 * Separately budgeted for the heavy suites: the edition-drift property (each
 * case builds a 260-block edition) and the sync-protocol model (each run
 * builds two real client SQLite DBs plus the real server schema).
 */
export const PBT_HEAVY_RUNS = readPositiveInt('PBT_HEAVY_RUNS', 60);
export const PBT_SEED = readSeed();

/** Options to spread into `fc.assert(...)` when a suite needs overrides. */
export const PBT_OPTIONS = { numRuns: PBT_RUNS, seed: PBT_SEED } as const;
export const PBT_HEAVY_OPTIONS = { numRuns: PBT_HEAVY_RUNS, seed: PBT_SEED } as const;

const marker = '__margePbtConfigLogged';

/** Logs once per worker so a failing CI run always has the seed in the log. */
export function logPbtConfigOnce(): void {
  const target = globalThis as typeof globalThis & Record<string, unknown>;
  if (target[marker]) return;
  target[marker] = true;
  // eslint-disable-next-line no-console -- test bootstrap, intentionally visible.
  console.log(
    `[pbt] seed=${PBT_SEED} runs=${PBT_RUNS} heavy=${PBT_HEAVY_RUNS} (replay with PBT_SEED=${PBT_SEED})`
  );
}
