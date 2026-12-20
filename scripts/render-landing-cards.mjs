#!/usr/bin/env node
/**
 * Renders the two static sample share-card images used by the landing page.
 * Uses the unchanged card engine in src/core/quoteCard.ts; writes 9:16 paper PNGs
 * into public/previews/cards/.
 *
 * Usage: node scripts/render-landing-cards.mjs
 */
import { chromium } from 'playwright-core';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'previews', 'cards');
const PORT = 5198;
const BASE_URL = `http://localhost:${PORT}`;

const BOOK_TITLE = 'The Glass Archipelago';
const BOOK_AUTHOR = 'Marge Specimen Press';

const CARDS = [
  {
    file: 'margin-quote-only.png',
    input: {
      quote: 'A page should be so quiet that the reader forgets anyone arranged it.',
      note: null,
      authorName: null,
      bookTitle: BOOK_TITLE,
      bookAuthor: BOOK_AUTHOR,
      aspect: 'story',
      theme: 'paper',
    },
  },
  {
    file: 'margin-quote-with-note.png',
    input: {
      quote:
        'At low tide the causeway between the two sea-stacks emerged like a spine of wet slate, and every lantern along the harbor wall seemed to lean toward the open water.',
      note: 'That opening line about the sea-stacks—unreal. I had to reread it twice.',
      authorName: 'Tomi',
      bookTitle: BOOK_TITLE,
      bookAuthor: BOOK_AUTHOR,
      aspect: 'story',
      theme: 'paper',
    },
  },
];

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

async function waitForUrl(url, timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startViteServer() {
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => {
    const s = d.toString();
    if (s.includes('Error')) process.stderr.write(`[vite] ${s}`);
  });
  return child;
}

function stopChild(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // fall back
    }
  }
  child.kill('SIGTERM');
}

function pngSize(buf) {
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const vite = startViteServer();
  let browser;
  try {
    await waitForUrl(`${BASE_URL}/privacy.html`);
    const executablePath = findChromeExecutable();
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage();
    await page.goto(`${BASE_URL}/privacy.html`, { waitUntil: 'domcontentloaded' });

    for (const card of CARDS) {
      const base64 = await page.evaluate(async (input) => {
        const mod = await import('/src/core/quoteCard.ts');
        const blob = await mod.renderMarginQuoteCard(input);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      }, card.input);
      const png = Buffer.from(base64, 'base64');
      const size = pngSize(png);
      if (!size || size.width !== 1080 || size.height !== 1920) {
        throw new Error(`Unexpected render size for ${card.file}: ${JSON.stringify(size)}`);
      }
      const outPath = path.join(OUT_DIR, card.file);
      fs.writeFileSync(outPath, png);
      console.log(`${path.relative(ROOT, outPath)} — ${size.width}x${size.height}, ${png.length} bytes`);
    }
  } finally {
    if (browser) await browser.close();
    stopChild(vite);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
