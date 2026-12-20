import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';

/**
 * Wrangler rejects any single static asset larger than 25 MiB. The ORT wasm
 * emitted for the optional whisper worker is ~25.6 MiB, so it is listed in
 * dist/.assetsignore and served by the container instead of the edge upload.
 * The worker routes /assets/ort-wasm-*.wasm to the container for that reason.
 */
function cloudflareAssetLimit(): Plugin {
  const LIMIT_BYTES = 25 * 1024 * 1024;
  return {
    name: 'marge-cloudflare-asset-limit',
    apply: 'build',
    writeBundle(options, bundle) {
      if (!options.dir) return;
      const excluded = Object.entries(bundle)
        .filter(([, output]) => {
          if (output.type !== 'asset') return false;
          const bytes =
            typeof output.source === 'string'
              ? Buffer.byteLength(output.source)
              : output.source.byteLength;
          return bytes > LIMIT_BYTES;
        })
        .map(([fileName]) => fileName);
      writeFileSync(
        path.join(options.dir, '.assetsignore'),
        excluded.length > 0 ? `${excluded.join('\n')}\n` : ''
      );
    },
  };
}

const pbtRuns = Number.parseInt(process.env.PBT_RUNS ?? '200', 10);
const pbtHeavyRuns = Number.parseInt(process.env.PBT_HEAVY_RUNS ?? '60', 10);
/**
 * Nightly deep PBT (5,000/300) spends more than 20s per property; the PR and
 * default budgets stay on the tighter timeout so a hung unit test fails fast.
 */
const deepPbt = pbtRuns >= 5000 || pbtHeavyRuns >= 300;

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflareAssetLimit()],
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm', '@huggingface/transformers', 'phonemizer', 'onnxruntime-web'],
  },
  worker: {
    format: 'es',
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:8787',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'server/**/*.test.ts'],
    setupFiles: ['./src/test/setup.ts'],
    environment: 'node',
    // Heavy DOM + SQLite suites run in parallel; 5s starved a few of them.
    // Deep nightly PBT needs the larger budget; default/PR stays tight.
    testTimeout: deepPbt ? 120_000 : 20_000,
    hookTimeout: deepPbt ? 120_000 : 20_000,
    // Cap parallel files so the heaviest UI suites do not starve each other.
    maxWorkers: 2,
  },
});
