/**
 * Mutation testing runs the same Vitest suite, but under per-test coverage the
 * edition-drift property is much slower than a normal run. Keep mutation
 * deterministic and give that property a small fixed budget; the full budget
 * still runs in `npm test` and the nightly PBT job.
 */
process.env.PBT_SEED ??= '20260101';
process.env.PBT_RUNS ??= '200';
process.env.PBT_HEAVY_RUNS ??= '5';

export default {
  testRunner: 'vitest',
  vitest: {
    configFile: 'vite.config.ts',
    related: true,
  },
  // The pure core algorithms first. The ingestion/export compilers have many
  // string-branch mutants and are added once this baseline is stable; keeping
  // the weekly job under a few hours matters more than mutating everything on
  // day one.
  mutate: [
    'src/core/**/*.ts',
    '!src/core/**/*.test.ts',
    '!src/core/types.ts',
    '!src/core/epubCompiler.ts',
    '!src/core/contentParser.ts',
    '!src/core/documentCompilers.ts',
    '!src/core/margeArchive.ts',
    '!src/core/notebookExport.ts',
  ],
  reporters: ['progress', 'clear-text', 'html', 'json'],
  htmlReporter: {
    fileName: 'reports/mutation/index.html',
  },
  jsonReporter: {
    fileName: 'reports/mutation/mutation.json',
  },
  thresholds: {
    high: 80,
    low: 60,
    break: 40,
  },
  concurrency: 4,
  // The full related suite runs under per-test coverage in a single worker per
  // slot; it needs more than Stryker's 5-minute default.
  dryRunTimeoutMinutes: 30,
  timeoutMS: 30000,
  incremental: true,
  incrementalFile: 'reports/mutation/stryker-incremental.json',
};
