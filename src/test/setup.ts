import fc from 'fast-check';
import { logPbtConfigOnce, PBT_RUNS, PBT_SEED } from './pbt';

/**
 * Vitest setup file. Applies the pinned seed and run budget to every fast-check
 * suite that does not pass its own options, and makes the seed visible on the
 * first line of the test log.
 */
fc.configureGlobal({ numRuns: PBT_RUNS, seed: PBT_SEED });
logPbtConfigOnce();
