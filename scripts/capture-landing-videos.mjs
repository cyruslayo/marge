#!/usr/bin/env node
/**
 * Reproducible Playwright + FFmpeg capture script for Marge's landing page video suite.
 *
 * Outputs (in reference/landing-page/assets/):
 *   previews-v2/marge-{hero,reader,shelf,circles,notebook,discover,live-stage,shield,voice,pulse}-{desktop,mobile}.{gif,mp4,webm}
 *   screens-v2/marge-{hero,reader,shelf,circles,notebook,discover,live-stage,shield,voice,pulse}-{desktop,mobile}.png
 *
 * Usage:
 *   node scripts/capture-landing-videos.mjs
 *   node scripts/capture-landing-videos.mjs --only=hero
 *   node scripts/capture-landing-videos.mjs --only=reader,discover --viewport=desktop
 *   node scripts/capture-landing-videos.mjs --url=http://localhost:5173 --skip-server
 */

import { chromium } from 'playwright-core';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PREVIEWS_DIR = path.join(ROOT, 'reference', 'landing-page', 'assets', 'previews-v2');
const SCREENS_DIR = path.join(ROOT, 'reference', 'landing-page', 'assets', 'screens-v2');
const TMP_VIDEO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'marge-capture-'));

const VIEWPORTS = {
  desktop: { width: 1088, height: 624 },
  mobile: { width: 390, height: 760 },
};

/**
 * The hero runs wider than the feature clips so the margin thread docks to the
 * right of the page instead of covering it as a bottom sheet.
 */
const VIEWPORT_OVERRIDES = {
  hero: {
    desktop: { width: 1280, height: 734 },
    mobile: { width: 390, height: 760 },
  },
  shield: {
    desktop: { width: 680, height: 391 },
    mobile: { width: 390, height: 760 },
  },
  voice: {
    desktop: { width: 680, height: 391 },
    mobile: { width: 390, height: 760 },
  },
  pulse: {
    desktop: { width: 680, height: 391 },
    mobile: { width: 390, height: 760 },
  },
};

/** Encode the hero at the card aspect ratio; 1280 capture keeps the side thread legible. */
const OUTPUT_SIZE_OVERRIDES = {
  hero: {
    desktop: { width: 1088, height: 624 },
    mobile: { width: 360, height: 702 },
  },
  shield: {
    desktop: { width: 500, height: 287 },
    mobile: { width: 300, height: 585 },
  },
};

const CLIPS = [
  'hero',
  'reader',
  'shelf',
  'circles',
  'notebook',
  'discover',
  'live-stage',
  'shield',
  'voice',
  'pulse',
];

function parseArgs(argv) {
  const opts = {
    url: 'http://localhost:5199',
    skipServer: false,
    only: null,
    viewport: null,
  };
  for (const arg of argv) {
    if (arg.startsWith('--url=')) {
      opts.url = arg.slice(6);
    } else if (arg === '--skip-server') opts.skipServer = true;
    else if (arg.startsWith('--only=')) {
      opts.only = new Set(arg.slice(7).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--viewport=')) {
      opts.viewport = arg.slice(11).trim();
    }
  }
  return opts;
}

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
  throw new Error('Could not find Chrome or Edge executable. Set CHROME_PATH env var.');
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
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startViteServer(port = 5199) {
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const args = [viteBin, '--port', String(port), '--strictPort'];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  child.stderr.on('data', (d) => {
    const s = d.toString();
    if (s.includes('Error')) process.stderr.write(`[vite] ${s}`);
  });
  return child;
}

async function stopChild(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // fallback
    }
  }
  child.kill('SIGTERM');
}

/**
 * Installs clean, user-outcome-focused API & WebSocket mocks on a Playwright page
 * so Discover, Circles, Chapter Pulse, Chapter Lounge, and Live Stage work deterministically.
 */
async function installApiMocks(page) {
  const demoUser = {
    id: 'user-maya',
    email: 'maya@marge.app',
    display_name: 'Maya Lin',
    color: '#B45309',
    plan: 'book_club_pro',
    pro_expires_at: Date.now() + 90 * 86400_000,
  };

  let groupState = {
    id: 'circle-sunday-fiction',
    title: 'The Glass Archipelago',
    mode: 'byo_epub',
    cts_hash: 'sample-cts',
    shingle_signature: [],
    host_user_id: demoUser.id,
    plan_tier: 'book_club_pro',
    plan_expires_at: demoUser.pro_expires_at,
    author_epub_key: null,
    invite_token: 'sunday-glass-2026',
    archived_at: null,
    is_public: true,
    category: 'Fiction',
    description: 'Slow-paced weekly reading together. Spoilers stay behind your chapter.',
    created_at: Date.now() - 5 * 86400_000,
    entitlements: {
      tier: 'book_club_pro',
      max_members: 50,
      max_voice_memos: 100,
      liveStageAllowed: true,
    },
    blocked_join_requests: [],
  };

  const members = [
    { user_id: demoUser.id, display_name: 'Maya Lin', color: '#B45309', role: 'host', joined_at: Date.now() - 5 * 86400_000 },
    { user_id: 'user-tomi', display_name: 'Tomi Adeyemi', color: '#0F766E', role: 'member', joined_at: Date.now() - 4 * 86400_000 },
    { user_id: 'user-samira', display_name: 'Samira Patel', color: '#4338CA', role: 'member', joined_at: Date.now() - 3 * 86400_000 },
  ];

  const milestones = [
    {
      id: 'ms-ch2',
      group_id: groupState.id,
      title: 'Chapters 1–2 Discussion',
      target_chapter_index: 1,
      target_block_index: null,
      due_at: Date.now() + 3 * 86400_000,
      created_at: Date.now() - 2 * 86400_000,
    },
  ];

  const checkpoints = [
    {
      id: 'cp-ch1',
      group_id: groupState.id,
      chapter_index: 0,
      prompt_text: 'How did the harbor arrival land for you?',
      options: ['Atmospheric', 'Suspicious', 'Need to discuss'],
      tallies: { Atmospheric: 5, Suspicious: 3, 'Need to discuss': 2 },
      total_responses: 10,
      created_at: Date.now() - 86400_000,
    },
  ];

  const messages = [
    {
      id: 'msg-1',
      group_id: groupState.id,
      chapter_index: 0,
      user_id: 'user-tomi',
      author_name: 'Tomi Adeyemi',
      author_color: '#0F766E',
      body: 'That opening description of the salt fog on the glassworks felt so vivid.',
      created_at: Date.now() - 3600_000,
    },
    {
      id: 'msg-2',
      group_id: groupState.id,
      chapter_index: 0,
      user_id: 'user-samira',
      author_name: 'Samira Patel',
      author_color: '#4338CA',
      body: '@Maya Lin did you catch the detail about the missing compass in paragraph three?',
      created_at: Date.now() - 1800_000,
    },
  ];

  const discoverData = {
    clubs: [
      {
        id: 'club-1',
        title: 'Sunday Night Fiction Club — The Glass Archipelago',
        description: 'Reading two chapters a week with Sunday evening Live Stage check-ins.',
        category: 'Fiction',
        mode: 'byo_epub',
        cts_hash: 'sample-cts',
        host_name: 'Maya Lin',
        host_user_id: demoUser.id,
        member_count: 14,
        max_members: 50,
        invite_token: 'sunday-glass-2026',
        created_at: Date.now() - 5 * 86400_000,
      },
      {
        id: 'club-2',
        title: 'Quiet Classics Circle — Letters from the Northern Coast',
        description: 'Unrushed margin notes and voice reactions—zero spoilers ahead of your page.',
        category: 'Classics',
        mode: 'byo_epub',
        cts_hash: 'classics-cts',
        host_name: 'Tomi Adeyemi',
        host_user_id: 'user-tomi',
        member_count: 9,
        max_members: 50,
        invite_token: 'quiet-classics',
        created_at: Date.now() - 4 * 86400_000,
      },
      {
        id: 'club-3',
        title: 'Founders & Essays Club — Craft of Small Workshops',
        description: 'Weekly highlights, shared commonplace links, and Friday afternoon discussions.',
        category: 'Non-Fiction',
        mode: 'byo_epub',
        cts_hash: 'essays-cts',
        host_name: 'Samira Patel',
        host_user_id: 'user-samira',
        member_count: 21,
        max_members: 50,
        invite_token: 'founders-essays',
        created_at: Date.now() - 3 * 86400_000,
      },
    ],
    editions: [
      {
        id: 'ed-1',
        cts_hash: 'sample-cts',
        title: 'The Glass Archipelago',
        shingle_signature: [],
        creator_name: 'Clara Vance',
        edition_title: "Author's Director's Commentary",
        description: 'Behind-the-scenes voice notes and marginalia on every chapter turn.',
        track_kind: 'commentary',
        blob_key: 'editions/ed-1.marge',
        annotation_count: 34,
        price_kobo: 0,
        creator_subaccount: null,
        category: 'Fiction',
        owned: true,
        created_at: Date.now() - 5 * 86400_000,
      },
      {
        id: 'ed-2',
        cts_hash: 'classics-cts',
        title: 'Letters from the Northern Coast',
        shingle_signature: [],
        creator_name: 'Prof. A. Mensah',
        edition_title: 'Reading Between the Lines',
        description: 'Historical context, vocabulary notes, and guided discussion prompts.',
        track_kind: 'study_guide',
        blob_key: 'editions/ed-2.marge',
        annotation_count: 48,
        price_kobo: 0,
        creator_subaccount: null,
        category: 'Classics',
        owned: true,
        created_at: Date.now() - 4 * 86400_000,
      },
    ],
  };

  await page.routeWebSocket('**/ws**', (ws) => {
    ws.onMessage((msg) => {
      try {
        const parsed = JSON.parse(String(msg));
        if (parsed.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      } catch {
        // ignore
      }
    });
  });

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    const method = req.method();

    const json = (data, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(data),
      });

    if (pathname === '/api/health') return json({ ok: true });
    if (pathname === '/api/auth/me') {
      return json({
        user: demoUser,
        entitlements: {
          tier: 'book_club_pro',
          max_hosted_circles: 25,
          max_circle_members: 50,
          max_voice_memos_per_circle: 100,
          pro_expires_at: demoUser.pro_expires_at,
        },
      });
    }
    if (pathname === '/api/billing/summary') {
      return json({ plan: 'book_club_pro', pro_expires_at: demoUser.pro_expires_at, payments: [] });
    }
    if (pathname === '/api/notifications') return json({ notifications: [], unread_count: 0 });
    if (pathname === '/api/notifications/prefs') return json({ prefs: { mentions: true, replies: true } });
    if (pathname === '/api/safety/blocks') return json({ blocks: [] });
    if (pathname === '/api/webrtc/ice-servers') return json({ iceServers: [] });
    if (pathname === '/api/push/vapid-key') return json({ publicKey: null });

    if (pathname === '/api/discover') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const cat = url.searchParams.get('category') || '';
      const filterItem = (item) => {
        const matchCat = !cat || cat === 'All' || item.category === cat;
        const matchQ =
          !q ||
          JSON.stringify(item).toLowerCase().includes(q);
        return matchCat && matchQ;
      };
      return json({
        clubs: discoverData.clubs.filter(filterItem),
        editions: discoverData.editions.filter(filterItem),
      });
    }

    if (pathname === '/api/groups' && method === 'POST') {
      const body = req.postDataJSON() || {};
      groupState = {
        ...groupState,
        title: body.title || groupState.title,
        mode: body.mode || groupState.mode,
        cts_hash: body.cts_hash || groupState.cts_hash,
        shingle_signature: body.shingle_signature || groupState.shingle_signature,
        host_user_id: body.host_user_id || demoUser.id,
        is_public: body.is_public ?? groupState.is_public,
      };
      return json(groupState, 201);
    }

    if (pathname === '/api/groups/summary') {
      return json({ summaries: {} });
    }

    const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)(\/.*)?$/);
    if (groupMatch) {
      const sub = groupMatch[2] || '';
      if (!sub && method === 'GET') {
        return json(groupState);
      }
      if (sub === '/members' && method === 'GET') {
        return json(members);
      }
      if (sub === '/members/me' && method === 'PUT') {
        return json({ ok: true, member: members[0] });
      }
      if (sub === '/annotations') {
        return json({ annotations: [] });
      }
      if (sub === '/progress') {
        return json({
          progress: [
            { user_id: demoUser.id, display_name: 'Maya Lin', color: '#B45309', chapter_index: 0, progress_pct: 42, updated_at: Date.now() },
            { user_id: 'user-tomi', display_name: 'Tomi Adeyemi', color: '#0F766E', chapter_index: 1, progress_pct: 68, updated_at: Date.now() },
            { user_id: 'user-samira', display_name: 'Samira Patel', color: '#4338CA', chapter_index: 0, progress_pct: 35, updated_at: Date.now() },
          ],
        });
      }
      if (sub === '/milestones') {
        if (method === 'POST') {
          const body = req.postDataJSON() || {};
          const created = { id: `ms-${Date.now()}`, group_id: groupState.id, ...body, created_by: demoUser.id, created_at: Date.now() };
          milestones.push(created);
          return json({ milestone: created }, 201);
        }
        return json({ milestones });
      }
      if (sub === '/checkpoints') {
        return json({ checkpoints });
      }
      const cpResp = sub.match(/^\/checkpoints\/([^/]+)\/respond$/);
      if (cpResp && method === 'POST') {
        const body = req.postDataJSON() || {};
        const cp = checkpoints.find((c) => c.id === cpResp[1]);
        if (cp && body.option_label) {
          cp.tallies[body.option_label] = (cp.tallies[body.option_label] || 0) + 1;
          cp.total_responses += 1;
        }
        return json({ checkpoint: cp, tallies: cp?.tallies, total_responses: cp?.total_responses });
      }
      if (sub === '/messages') {
        if (method === 'POST') {
          const body = req.postDataJSON() || {};
          const created = {
            id: `msg-${Date.now()}`,
            group_id: groupState.id,
            chapter_index: body.chapter_index ?? 0,
            user_id: demoUser.id,
            author_name: demoUser.display_name,
            author_color: demoUser.color,
            body: body.body || '',
            created_at: Date.now(),
          };
          messages.push(created);
          return json({ message: created }, 201);
        }
        return json({ messages });
      }
      if (sub === '/telemetry' || sub === '/revisions') {
        return json({ ok: true, items: [] });
      }
    }

    return json({ ok: true });
  });

  // Fallback dictionary response so "Define" always displays a real, legible definition
  await page.route('https://api.dictionaryapi.dev/api/v2/entries/en/*', async (route) => {
    const word = decodeURIComponent(route.request().url().split('/').pop() || 'astrolabe');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          word,
          phonetic: '/ˈæs.trə.leɪb/',
          meanings: [
            {
              partOfSpeech: 'noun',
              definitions: [
                {
                  definition:
                    'An instrument formerly used to make astronomical measurements and in navigation for calculating latitude.',
                },
              ],
            },
          ],
        },
      ]),
    });
  });
}

/**
 * Seeds localStorage profile and loads the sample book, then opens the shelf or reader.
 */
async function bootstrapApp(page, baseUrl, { readingMode } = {}) {
  await page.addInitScript((mode) => {
    try {
      localStorage.setItem(
        'marge:profile',
        JSON.stringify({ display_name: 'Maya Lin', color: '#B45309' })
      );
      localStorage.setItem('marge_pwa_install_dismissed', '1');
      // Marketing frames start after onboarding, never on the first-run tip.
      localStorage.setItem('marge:reader-hint-dismissed', '1');
      // Partial prefs are merged with the reader defaults on load.
      if (mode) {
        localStorage.setItem('marge:reader-prefs', JSON.stringify({ readingMode: mode }));
      }
    } catch {
      // ignore
    }

    // Subtle visual cursor + click/drag indicator so screen recordings read like a human demo
    const mountCursor = () => {
      if (document.getElementById('marge-demo-cursor')) return;
      const style = document.createElement('style');
      style.textContent = `
        #marge-demo-cursor {
          position: fixed;
          left: -40px;
          top: -40px;
          width: 12px;
          height: 12px;
          border-radius: 9999px;
          background: rgba(28, 25, 23, 0.22);
          border: 2px solid rgba(255, 255, 255, 0.95);
          box-shadow:
            0 0 0 7px rgba(28, 25, 23, 0.10),
            0 3px 12px rgba(28, 25, 23, 0.34);
          transform: translate(-50%, -50%) scale(1);
          pointer-events: none;
          z-index: 2147483647;
          transition: transform 120ms ease-out, background-color 120ms ease-out,
            box-shadow 120ms ease-out;
        }
        #marge-demo-cursor.is-down {
          transform: translate(-50%, -50%) scale(0.68);
          background: rgba(180, 83, 9, 0.55);
          box-shadow:
            0 0 0 11px rgba(180, 83, 9, 0.14),
            0 3px 12px rgba(28, 25, 23, 0.34);
        }
        .marge-demo-ripple {
          position: fixed;
          width: 14px;
          height: 14px;
          margin-left: -7px;
          margin-top: -7px;
          border-radius: 9999px;
          border: 2px solid rgba(180, 83, 9, 0.55);
          pointer-events: none;
          z-index: 2147483646;
          animation: marge-demo-ripple 420ms ease-out forwards;
        }
        @keyframes marge-demo-ripple {
          from { opacity: 0.7; transform: scale(0.5); }
          to { opacity: 0; transform: scale(2.4); }
        }
      `;
      const dot = document.createElement('div');
      dot.id = 'marge-demo-cursor';
      document.head?.appendChild(style);
      document.body?.appendChild(dot);

      window.addEventListener(
        'mousemove',
        (e) => {
          dot.style.left = `${e.clientX}px`;
          dot.style.top = `${e.clientY}px`;
        },
        { passive: true }
      );
      window.addEventListener(
        'mousedown',
        (e) => {
          dot.classList.add('is-down');
          const ripple = document.createElement('div');
          ripple.className = 'marge-demo-ripple';
          ripple.style.left = `${e.clientX}px`;
          ripple.style.top = `${e.clientY}px`;
          document.body?.appendChild(ripple);
          window.setTimeout(() => ripple.remove(), 460);
        },
        { passive: true }
      );
      window.addEventListener('mouseup', () => dot.classList.remove('is-down'), { passive: true });
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountCursor, { once: true });
    } else {
      mountCursor();
    }
  }, readingMode);
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(
    () => !document.body.innerText.includes('Opening your local library'),
    { timeout: 45_000 }
  );
  await page.waitForSelector('h1, button, [data-block-index]', { timeout: 15_000 });
  await page.waitForTimeout(500);
}

async function ensureSampleBookLoaded(page) {
  const openBtn = page
    .getByRole('button', {
      name: /Try Chapter I Live|Try the sample circle|Open Sample Book|Try the sample book|The Glass Archipelago/i,
    })
    .first();
  if (await openBtn.isVisible().catch(() => false)) {
    await openBtn.click();
    await page.waitForSelector('[data-block-index]', { timeout: 35_000 });
    await page.waitForTimeout(600);
    return;
  }
  // Already on shelf with sample book card
  const card = page.locator('text=The Glass Archipelago').first();
  if (await card.isVisible().catch(() => false)) {
    await card.click();
    await page.waitForSelector('[data-block-index]', { timeout: 20_000 });
    await page.waitForTimeout(600);
  }
}

async function humanMove(page, toX, toY, durationMs = 420) {
  const vp = page.viewportSize() || { width: 1088, height: 624 };
  const from = page._cursorPos || { x: Math.round(vp.width * 0.68), y: Math.round(vp.height * 0.52) };
  const steps = Math.max(12, Math.round(durationMs / 18));
  const arcY = (Math.random() - 0.5) * 18;

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const x = from.x + (toX - from.x) * ease;
    const y = from.y + (toY - from.y) * ease + Math.sin(Math.PI * t) * arcY;
    await page.mouse.move(x, y);
    await page.waitForTimeout(Math.round(durationMs / steps));
  }
  page._cursorPos = { x: toX, y: toY };
}

async function humanClick(page, locator, pauseAfterMs = 200) {
  const box = await locator.boundingBox();
  if (!box) {
    await locator.click();
    return;
  }
  const tx = box.x + box.width * 0.5;
  const ty = box.y + box.height * 0.5;
  await humanMove(page, tx, ty, 340);
  await page.waitForTimeout(140);
  await page.mouse.down();
  await page.waitForTimeout(75);
  await page.mouse.up();
  if (pauseAfterMs > 0) await page.waitForTimeout(pauseAfterMs);
}

/**
 * Clicks the first rendered line of a multi-line inline mark. A wrapped <mark>
 * has a bounding box whose centre can fall in the gap between lines.
 */
async function humanClickFirstLine(page, locator, pauseAfterMs = 200) {
  const rect = await locator
    .evaluate((el) => {
      for (const r of el.getClientRects()) {
        if (r.width > 8 && r.height > 8) {
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return null;
    })
    .catch(() => null);
  if (!rect) {
    await locator.click();
    if (pauseAfterMs > 0) await page.waitForTimeout(pauseAfterMs);
    return;
  }
  const tx = rect.x + Math.min(rect.width * 0.55, 140);
  const ty = rect.y + rect.height / 2;
  await humanMove(page, tx, ty, 520);
  await page.waitForTimeout(180);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
  if (pauseAfterMs > 0) await page.waitForTimeout(pauseAfterMs);
}

async function selectPassageInReader(page, blockIdx = 1, wordOnly = false, phrase = null) {
  const coords = await page.evaluate(({ idx, wordOnly, phrase }) => {
    const blocks = Array.from(document.querySelectorAll('[data-block-index]'));
    const target = blocks[idx] || blocks[0];
    if (!target) return null;
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.textContent || '';
      if (txt.trim().length > 15) {
        const range = document.createRange();
        if (wordOnly) {
          const match = txt.match(/\b(astrolabe|horizon|lantern|causeway|observatory)\b/i) || txt.match(/[A-Za-z]{6,}/);
          if (match && match.index !== undefined) {
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
          } else {
            range.setStart(node, 0);
            range.setEnd(node, Math.min(8, txt.length));
          }
        } else if (phrase && txt.toLowerCase().includes(phrase.toLowerCase())) {
          const start = txt.toLowerCase().indexOf(phrase.toLowerCase());
          range.setStart(node, start);
          range.setEnd(node, start + phrase.length);
        } else {
          // Select a clean complete-word clause ending at punctuation or whitespace
          const clause = txt.match(/\b[A-Za-z][^,.!?]{18,48}[,.!?]?/);
          if (clause && clause.index !== undefined) {
            range.setStart(node, clause.index);
            range.setEnd(node, clause.index + clause[0].trimEnd().length);
          } else {
            const start = Math.max(0, txt.indexOf(' ') + 1);
            const rawEnd = Math.min(txt.length, start + 38);
            const spaceEnd = txt.lastIndexOf(' ', rawEnd);
            const end = spaceEnd > start + 10 ? spaceEnd : rawEnd;
            range.setStart(node, start);
            range.setEnd(node, end);
          }
        }
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 2 && r.height > 2);
        if (rects.length > 0) {
          const first = rects[0];
          const last = rects[rects.length - 1];
          return {
            x1: first.left + 2,
            y1: first.top + first.height / 2,
            x2: last.right - 2,
            y2: last.top + last.height / 2,
          };
        }
      }
    }
    return null;
  }, { idx: blockIdx, wordOnly, phrase });

  if (!coords) return false;
  await humanMove(page, coords.x1, coords.y1, 460);
  await page.waitForTimeout(220);
  await page.mouse.down();
  await page.waitForTimeout(110);

  // Smooth eased drag across text (handles multi-line selections naturally)
  const dragSteps = wordOnly ? 14 : 24;
  for (let i = 1; i <= dragSteps; i++) {
    const t = i / dragSteps;
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const x = coords.x1 + (coords.x2 - coords.x1) * ease;
    const y = coords.y1 + (coords.y2 - coords.y1) * ease + Math.sin(Math.PI * t) * 1.5;
    await page.mouse.move(x, y);
    await page.waitForTimeout(wordOnly ? 18 : 22);
  }
  page._cursorPos = { x: coords.x2, y: coords.y2 };
  await page.waitForTimeout(130);
  await page.mouse.up();
  await page.waitForTimeout(650);
  return true;
}

/** Clicks a button in the active floating action dock, after a readable cursor move. */
async function clickDockButton(page, accessibleName) {
  const dock = page.locator('[data-action-dock="true"]').last();
  await dock.waitFor({ timeout: 5_000 });
  const btn = dock.getByRole('button', { name: accessibleName, exact: true }).first();
  await btn.waitFor({ timeout: 3_000 });
  const box = await btn.boundingBox().catch(() => null);
  if (box) await humanMove(page, box.x + box.width / 2, box.y + box.height / 2, 260);
  await btn.click({ force: true });
}

/** Clicks the last visible button with this label (sheets, docks, confirmation bars). */
async function clickVisibleButton(page, label) {
  const buttons = page.getByRole('button', { name: label, exact: true });
  const count = await buttons.count();
  for (let i = count - 1; i >= 0; i--) {
    const btn = buttons.nth(i);
    if (await btn.isVisible().catch(() => false)) {
      const box = await btn.boundingBox().catch(() => null);
      if (box) await humanMove(page, box.x + box.width / 2, box.y + box.height / 2, 240);
      await btn.click({ force: true });
      return true;
    }
  }
  return false;
}

async function ensureReaderChromeVisible(page) {
  const displayBtn = page.getByRole('button', { name: /Display/i }).first();
  const box = await displayBtn.boundingBox().catch(() => null);
  const vp = page.viewportSize() || { width: 1088, height: 624 };
  if (!box || box.y < 0 || box.y + box.height > vp.height) {
    await page.mouse.click(Math.round(vp.width * 0.5), Math.round(vp.height * 0.5));
    await page.waitForTimeout(400);
  }
}

/** Focuses the prose so the reader's ArrowLeft/ArrowRight page turns work. */
async function turnReaderPage(page, direction) {
  const article = page.locator('article[aria-label^="Book text"]').first();
  await article.focus().catch(() => {});
  await page.keyboard.press(direction > 0 ? 'ArrowRight' : 'ArrowLeft');
  await page.waitForTimeout(950);
}

/** The rendered highlight/comment span for a phrase in the sample chapter. */
function markForPhrase(page, phrase) {
  return page.locator('[data-annotation-span]').filter({ hasText: phrase }).first();
}

/** Fails loudly rather than recording an empty margin demo. */
async function assertHeroNotesVisible(page) {
  const count = await page.locator('[data-annotation-span]').count();
  if (count < 2) {
    throw new Error(
      `Hero setup failed: expected Clara and Marcus highlights, found ${count}. ` +
        'The sample book may already exist without seeded annotations.'
    );
  }
}async function countVisibleNotes(page) {
  return page.locator('[data-annotation-span]').count();
}

/** Counts highlighted passages that are actually inside the current page viewport. */
async function countVisibleNotesInViewport(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-annotation-span]')].filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > 0 &&
        r.top < window.innerHeight &&
        r.right > 0 &&
        r.left < window.innerWidth
      );
    }).length
  );
}

/** Filled highlights have no thread (comments are underline-only). */
async function countVisibleFilledHighlights(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-annotation-span]:not([data-threaded])')].filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > 0 &&
        r.top < window.innerHeight &&
        r.right > 0 &&
        r.left < window.innerWidth
      );
    }).length
  );
}

async function assertAnnotationColor(page, phrase, expectedColor) {
  const mark = page.locator('[data-annotation-span]').filter({ hasText: phrase }).first();
  await mark.waitFor({ timeout: 5_000 });
  const actual = await mark.getAttribute('data-highlight-color');
  if (actual !== expectedColor) {
    throw new Error(
      `Highlight colour check failed for "${phrase}": expected ${expectedColor}, got ${actual}.`
    );
  }
}

/** Turns the page with a visible edge click, not a keyboard shortcut. */
async function clickReaderEdge(page, direction) {
  const vp = page.viewportSize() || { width: 1088, height: 624 };
  const x = direction > 0 ? vp.width - 36 : 36;
  const y = Math.round(vp.height * 0.55);
  await humanMove(page, x, y, 480);
  await page.waitForTimeout(180);
  await page.mouse.down();
  await page.waitForTimeout(70);
  await page.mouse.up();
  await page.waitForTimeout(950);
}

/**
 * Imports two small Markdown books, then re-opens the sample so it stays the
 * Continue Reading hero. Leaves the Library Shelf visible with three books.
 */
async function seedShelfDemoBooks(page) {
  const books = [
    {
      filename: 'letters-northern-coast.md',
      title: 'Letters from the Northern Coast',
      author: 'Ada Reader',
      body: 'The sea was calm when the first letter arrived, folded twice and smelling faintly of salt.\n\nEvery envelope carried a different postmark, yet the same hand had written them all.\n\nBy the third winter the drawer was full, and the lighthouse keeper had stopped pretending not to wait for the post.',
    },
    {
      filename: 'cartographers-table.md',
      title: "The Cartographer's Table",
      author: 'Elias Ward',
      body: 'The map was drawn from memory, which is to say it was drawn from argument.\n\nEach headland carried two names: one from the survey, one from the people who fished there.\n\nAt the centre of the table a brass compass turned slowly, pointing at a coast that no longer existed.',
    },
  ];

  for (const book of books) {
    const filePath = path.join(TMP_VIDEO_DIR, book.filename);
    fs.writeFileSync(
      filePath,
      `---\ntitle: ${book.title}\nauthor: ${book.author}\n---\n\n# Chapter One\n\n${book.body}\n`,
      'utf8'
    );

    const input = page.locator('input[type="file"]').first();
    await input.setInputFiles(filePath);
    await page.waitForSelector('[data-block-index]', { timeout: 30_000 });
    await page.waitForTimeout(500);
    await ensureReaderChromeVisible(page);
    await page.getByRole('button', { name: 'Back to shelf' }).click();
    await page.waitForSelector('input[placeholder="Search title or author"]', {
      timeout: 15_000,
    });
    await page.waitForTimeout(600);
  }

  // Open the sample last so its progress timestamp makes it the hero again.
  const sample = page.getByRole('button', { name: /The Glass Archipelago/ }).first();
  await sample.click();
  await page.waitForSelector('[data-block-index]', { timeout: 20_000 });
  await page.waitForTimeout(500);
  await ensureReaderChromeVisible(page);
  await page.getByRole('button', { name: 'Back to shelf' }).click();
  await page.waitForSelector('input[placeholder="Search title or author"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(700);
}

async function waitForMarginThread(page) {  await page
    .getByText(/margin thread/i)
    .first()
    .waitFor({ timeout: 5_000 });
  await page.waitForTimeout(450);
}

async function closeMarginThread(page) {
  const collapse = page.getByRole('button', { name: /Collapse/i }).first();
  if (await collapse.isVisible().catch(() => false)) {
    await humanClick(page, collapse, 900);
    return;
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
}

/** Closes a modal sheet even when its close control is off-screen at a small viewport. */
async function closeVisibleDialog(page, namePattern) {
  const dialog = page.getByRole('dialog', { name: namePattern }).last();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!(await dialog.isVisible().catch(() => false))) return true;
    if (attempt === 0) {
      const close = dialog.getByRole('button', { name: 'Close', exact: true }).last();
      if (await close.isVisible().catch(() => false)) {
        await close.click({ force: true }).catch(() => {});
      } else {
        await page.keyboard.press('Escape');
      }
    } else if (attempt === 1) {
      await page.keyboard.press('Escape');
    } else {
      await page.mouse.click(8, 8);
    }
    await page.waitForTimeout(650);
  }
  return !(await dialog.isVisible().catch(() => false));
}

async function createAndBindCircle(page) {
  await ensureReaderChromeVisible(page);
  const groupBtn = page.getByRole('button', { name: 'Group & share settings' });
  await groupBtn.click();
  await page.waitForTimeout(450);

  const nameInput = page.getByPlaceholder('e.g. Ada');
  if (await nameInput.isVisible().catch(() => false)) {
    await nameInput.fill('Maya Lin');
    const saveNameBtn = page.getByRole('button', { name: /Save name/i });
    if (await saveNameBtn.isVisible().catch(() => false)) {
      await saveNameBtn.click();
      await page.waitForTimeout(350);
    }
  }

  const createBtn = page.getByRole('button', { name: /Create Circle & Get Invite Link/i });
  if (await createBtn.isVisible().catch(() => false)) {
    await createBtn.click();
    await page.waitForSelector('text=Share this invite link', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(750);
  }
  return groupBtn;
}

/**
 * Scenario runners. Each returns the timestamp (ms since record start) when the clean
 * starting frame is visible, so ffmpeg trims out the setup seconds.
 */
async function runScenario(slug, page, baseUrl, screenOutPath) {
  await installApiMocks(page);
  const recordStartMs = Date.now();
  await bootstrapApp(page, baseUrl, slug === 'shield' ? { readingMode: 'scroll' } : undefined);
  await ensureSampleBookLoaded(page);

  let trimStartMs = recordStartMs;

  if (slug === 'hero') {
    // Spoiler Shield setup: read to page 2 and back so both seeded Chapter I
    // notes (Clara on the astrolabe, Marcus on the chronometer) are revealed.
    await turnReaderPage(page, 1);
    await turnReaderPage(page, -1);
    await assertHeroNotesVisible(page);

    trimStartMs = Date.now();
    await page.waitForTimeout(900);

    // 01 — settle, then open Clara's margin note.
    const claraMark = markForPhrase(page, 'wrapped in oiled linen');
    await page.waitForTimeout(300);
    await humanClickFirstLine(page, claraMark, 500);
    await waitForMarginThread(page);
    await page.waitForTimeout(1800); // read Clara's note

    // 02 — a single reaction, then close the thread.
    const heart = page.getByRole('button', { name: /❤️/ }).first();
    if (await heart.isVisible().catch(() => false)) {
      await humanClick(page, heart, 700);
    }
    await closeMarginThread(page);

    // 03 — highlight a line of your own in Sky ink.
    await selectPassageInReader(page, 3, false, 'the double reflection on the horizon');
    await page.waitForTimeout(350);
    await clickDockButton(page, 'Sky highlight').catch(async () => {
      await page.waitForTimeout(1000);
    });
    await page.waitForTimeout(1500);

    // 04 — leave a margin note on the opening paragraph.
    await selectPassageInReader(page, 1, false, 'every lantern along the harbor wall');
    await page.waitForTimeout(350);
    try {
      await clickDockButton(page, 'Comment');
    } catch {
      // The dock did not open; skip the note rather than record a dead hold.
    }
    const textarea = page.getByPlaceholder('Write a thought for your reading circle...');
    if (await textarea.isVisible().catch(() => false)) {
      await textarea.fill('The silence here is louder than the storm.');
      await page.waitForTimeout(650);
      await clickVisibleButton(page, 'Save');
      await page.waitForTimeout(1400);
    }

    // 05 — open Marcus's note and settle on the annotated page.
    await humanClickFirstLine(page, markForPhrase(page, 'the chronometer clicked'), 500);
    await waitForMarginThread(page);
    await page.screenshot({ path: screenOutPath });
    await page.waitForTimeout(1800);
    await closeMarginThread(page);
    await page.waitForTimeout(1200);
  } else if (slug === 'shield') {
    // Scroll-mode reading: notes stay hidden until the reading position reaches
    // them, so a smooth scroll down unlocks Clara and Marcus's notes in place.
    const vp = page.viewportSize() || { width: 1088, height: 624 };
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));
    await page.waitForTimeout(300);
    // Park the cursor in the margin so it never covers the reveal.
    await humanMove(page, vp.width - 46, Math.round(vp.height * 0.45), 500);

    trimStartMs = Date.now();
    await page.waitForTimeout(600);

    // One smooth scroll down; the high-water mark advances as blocks pass the
    // reading line, unlocking both highlights in place.
    await page.evaluate(() => window.scrollTo({ top: 1050, behavior: 'smooth' }));
    await page.waitForTimeout(900);
    if ((await countVisibleFilledHighlights(page)) < 2) {
      await page.evaluate(() => window.scrollTo({ top: 1450, behavior: 'smooth' }));
      await page.waitForTimeout(700);
    }
    const filled = await countVisibleFilledHighlights(page);
    if (filled === 0) {
      throw new Error('Spoiler Shield scroll demo never revealed a filled highlight.');
    }

    // Hold the unlocked passage briefly, then tap through them to name the owners.
    await page.waitForTimeout(700);
    const skyMark = markForPhrase(page, 'the double reflection');
    await skyMark.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(400);
    await humanClickFirstLine(page, skyMark, 600);
    await waitForMarginThread(page);
    await page.waitForTimeout(350);
    const skyText = await page.evaluate(() => {
      const el = document.querySelector('[role="dialog"]');
      return (el?.innerText || '') + ' ' + (document.body.innerText || '');
    });
    if (!/Highlighted passage/.test(skyText) && !/sky|Sky/i.test(skyText)) {
      throw new Error(
        `Sky highlight did not open its menu: ${(skyText || '').slice(0, 160)}`
      );
    }
    await page.screenshot({ path: screenOutPath });
    await page.waitForTimeout(1500);
    await closeMarginThread(page);

    // The rose highlight is Clara's plain highlight; its panel names her.
    const roseMark = markForPhrase(page, 'a rumor from another century');
    await roseMark.evaluate((el) => el.scrollIntoView({ block: 'center' })).catch(() => {});
    await page.waitForTimeout(600);
    const roseBox = await roseMark.evaluate((el) => {
      const r = el.getClientRects()[0];
      return r ? { x: r.x + Math.min(r.width * 0.55, 120), y: r.y + r.height / 2 } : null;
    });
    if (roseBox) {
      await humanMove(page, roseBox.x, roseBox.y, 520);
      await page.waitForTimeout(180);
      await page.mouse.down();
      await page.waitForTimeout(80);
      await page.mouse.up();
      await page.waitForTimeout(500);
    } else {
      await humanClickFirstLine(page, roseMark, 600);
    }
    await waitForMarginThread(page);
    await page.waitForTimeout(350);
    const roseText = await page.evaluate(() => {
      const selectors = ['[data-inline-thread]', '[data-thread-panel]', 'aside', '[role="dialog"]'];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && (el.innerText || '').trim()) return el.innerText.slice(0, 400);
      }
      return (document.body.innerText || '').slice(0, 400);
    });
    if (!/Clara/.test(roseText)) {
      throw new Error(`Rose highlight thread did not name Clara: ${roseText.slice(0, 160)}`);
    }
    await page.waitForTimeout(1700);
    await closeMarginThread(page);
    await page.waitForTimeout(700);
  } else if (slug === 'voice') {
    trimStartMs = Date.now();
    await page.waitForTimeout(900);

    // Record a reaction on the opening line.
    await selectPassageInReader(page, 1, false, 'the causeway between the two sea-stacks');
    await page.waitForTimeout(300);
    await clickDockButton(page, 'Voice');
    await page.getByText('Ready to record').first().waitFor({ timeout: 6_000 });
    await page.waitForTimeout(650);

    const startMic = page.getByRole('button', { name: 'Start Mic', exact: true });
    if (await startMic.isVisible().catch(() => false)) {
      await startMic.click();
      await page.waitForTimeout(2200);
      const stop = page.getByRole('button', { name: 'Stop', exact: true });
      if (await stop.isVisible().catch(() => false)) await stop.click();
      await page.waitForTimeout(900);
    }

    // Fall back to the built-in 3s sample if the fake microphone produced nothing.
    const reviewing = await page
      .getByText('Review before saving')
      .first()
      .isVisible()
      .catch(() => false);
    if (!reviewing) {
      const simulate = page
        .getByRole('button', { name: /Simulate 3s Voice Note/i })
        .first();
      if (await simulate.isVisible().catch(() => false)) {
        await simulate.click();
        await page.waitForTimeout(700);
      }
    }

    await page.getByText('Review before saving').first().waitFor({ timeout: 8_000 });
    await page.waitForTimeout(600);
    await clickVisibleButton(page, 'Save');
    await page.waitForTimeout(1300);

    // Open the new voice note and play it from the margin.
    await humanClickFirstLine(page, markForPhrase(page, 'the causeway between'), 500);
    await waitForMarginThread(page);
    await page.waitForTimeout(600);
    const play = page.getByRole('button', { name: 'Play voice memo' }).first();
    if (await play.isVisible().catch(() => false)) {
      await play.click();
      await page.waitForTimeout(1500);
    }
    await page.screenshot({ path: screenOutPath });
    await page.waitForTimeout(1500);
    await closeMarginThread(page);
    await page.waitForTimeout(800);
  } else if (slug === 'pulse') {
    // Pulse needs the mock circle (checkpoints, voting, Lounge).
    await createAndBindCircle(page);
    await closeVisibleDialog(page, /Reading Circle & Share/i);
    await page.waitForTimeout(700);

    trimStartMs = Date.now();
    await page.waitForTimeout(900);

    await ensureReaderChromeVisible(page);
    const pulseBtn = page.getByRole('button', { name: 'Chapter Pulse' });
    await pulseBtn.click();
    await page.waitForTimeout(1200);

    const pollOpt = page.getByRole('button', { name: 'Atmospheric' }).first();
    if (await pollOpt.isVisible().catch(() => false)) {
      await pollOpt.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(250);
      await pollOpt.click({ force: true });
      await page.waitForTimeout(1100);
    }

    await page.screenshot({ path: screenOutPath });
    await page.waitForTimeout(900);

    const loungeTab = page.getByRole('button', { name: /Lounge/i }).first();
    if (await loungeTab.isVisible().catch(() => false)) {
      await loungeTab.click();
      await page.waitForTimeout(1800);
    }
    await page.waitForTimeout(1200);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(900);
  } else if (slug === 'reader') {
    // Dwell naturally as if reading the opening lines before highlighting
    await page.waitForTimeout(500);
    trimStartMs = Date.now();
    await page.waitForTimeout(1200);

    // 1. Smoothly select a complete, meaningful phrase and apply one exact ink.
    const selected = await selectPassageInReader(
      page,
      1,
      false,
      'the causeway between the two sea-stacks'
    );
    if (!selected) throw new Error('Reader demo could not select the causeway phrase.');
    const sageSwatch = page
      .getByRole('button', { name: 'Sage highlight', exact: true })
      .first();
    if (!(await sageSwatch.isVisible().catch(() => false))) {
      throw new Error('Reader demo could not find the Sage highlight swatch.');
    }
    const sageBox = await sageSwatch.boundingBox();
    if (sageBox) {
      await humanMove(
        page,
        sageBox.x + sageBox.width / 2,
        sageBox.y + sageBox.height / 2,
        340
      );
    }
    await sageSwatch.click();
    await page.waitForTimeout(800);
    await assertAnnotationColor(
      page,
      'the causeway between the two sea-stacks',
      'sage'
    );

    // 2. Select "astrolabe" and open Dictionary ("Define")
    await selectPassageInReader(page, 2, true);
    const defineBtn = page.getByRole('button', { name: 'Define' });
    if (await defineBtn.isVisible().catch(() => false)) {
      await humanClick(page, defineBtn, 1500);
      await page.screenshot({ path: screenOutPath });
      const closeDict = page.getByRole('button', { name: 'Close dictionary' });
      if (await closeDict.isVisible().catch(() => false)) await humanClick(page, closeDict, 450);
    } else {
      await page.screenshot({ path: screenOutPath });
    }

    // 3. Switch theme Paper -> Sepia via Display settings
    await ensureReaderChromeVisible(page);
    const displayBtn = page.getByRole('button', { name: /Display/i });
    if (await displayBtn.isVisible().catch(() => false)) {
      await humanClick(page, displayBtn, 600);
      const sepiaBtn = page.getByRole('button', { name: /Sepia/i }).first();
      if (await sepiaBtn.isVisible().catch(() => false)) {
        await humanClick(page, sepiaBtn, 950);
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
    }

    // 4. Open Read-Aloud bar briefly
    await ensureReaderChromeVisible(page);
    const listenBtn = page.getByRole('button', { name: /Listen to this book/i });
    if (await listenBtn.isVisible().catch(() => false)) {
      await humanClick(page, listenBtn, 1200);
    }
  } else if (slug === 'shelf') {
    // Return to shelf so clip starts cleanly on the populated Library Shelf
    await ensureReaderChromeVisible(page);
    const backBtn = page.getByRole('button', { name: 'Back to shelf' });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(600);
    }

    // The demo needs more than the single hero book for List/Grid to be visible.
    await seedShelfDemoBooks(page);

    trimStartMs = Date.now();
    await page.waitForTimeout(1000);

    // List view, then scroll to the two shelf books below the Continue Reading hero.
    const listBtn = page.getByRole('button', { name: 'List view' });
    if (await listBtn.isVisible().catch(() => false)) {
      await listBtn.click();
      await page.waitForTimeout(700);
    }
    await page.evaluate(() => window.scrollTo({ top: 520, behavior: 'smooth' }));
    await page.waitForTimeout(1400);

    // Grid view, same shelf section, so the layout change is visible.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));
    await page.waitForTimeout(700);
    const gridBtn = page.getByRole('button', { name: 'Grid view' });
    if (await gridBtn.isVisible().catch(() => false)) {
      await gridBtn.click();
      await page.waitForTimeout(700);
    }
    await page.evaluate(() => window.scrollTo({ top: 520, behavior: 'smooth' }));
    await page.waitForTimeout(1400);
    await page.screenshot({ path: screenOutPath });
    await page.waitForTimeout(1000);

    // Search library
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));
    await page.waitForTimeout(700);
    const searchInput = page.getByPlaceholder('Search title or author');
    if (await searchInput.isVisible().catch(() => false)) {
      await searchInput.fill('Glass');
      await page.waitForTimeout(950);
      const clearBtn = page.getByRole('button', { name: 'Clear search' });
      if (await clearBtn.isVisible().catch(() => false)) await clearBtn.click();
      await page.waitForTimeout(600);
    }

    // Open book back into Chapter I
    const bookCard = page.getByRole('button', { name: /Resume|The Glass Archipelago/i }).first();
    if (await bookCard.isVisible().catch(() => false)) {
      await bookCard.click();
      await page.waitForSelector('[data-block-index]', { timeout: 10_000 });
      await page.waitForTimeout(900);
    }
  } else if (slug === 'circles') {
    await createAndBindCircle(page);
    // Close GroupSheet briefly so we start clean, or start with GroupSheet open
    trimStartMs = Date.now();
    await page.waitForTimeout(1000);
    const closeSheet = page.locator('[role="dialog"] button[aria-label="Close"], [role="dialog"] button:has-text("✕")').first();
    if (await closeSheet.isVisible().catch(() => false)) await closeSheet.click();
    else await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    // Open Chapter Pulse
    await ensureReaderChromeVisible(page);
    const pulseBtn = page.getByRole('button', { name: 'Chapter Pulse' });
    if (await pulseBtn.isVisible().catch(() => false)) {
      await pulseBtn.click();
      await page.waitForTimeout(1100);
      // Vote on a chapter poll option if visible
      const pollOpt = page.getByRole('button', { name: 'Atmospheric' }).first();
      if (await pollOpt.isVisible().catch(() => false)) {
        await pollOpt.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(250);
        await pollOpt.click({ force: true });
        await page.waitForTimeout(900);
      }
      await page.screenshot({ path: screenOutPath });

      // Switch to Chapter Lounge if tab/button is inside Pulse or open Lounge
      const loungeTab = page.getByRole('button', { name: /Lounge/i }).first();
      if (await loungeTab.isVisible().catch(() => false)) {
        await loungeTab.click();
        await page.waitForTimeout(1400);
      } else {
        await page.waitForTimeout(800);
      }
    }
  } else if (slug === 'notebook') {
    // Add a fresh highlight first so notebook is rich, then open ShareCardSheet & Notebook
    await selectPassageInReader(page, 1, false);
    const highlightBtn = page.getByRole('button', { name: 'Highlight', exact: true });
    if (await highlightBtn.isVisible().catch(() => false)) {
      await highlightBtn.click();
      await page.waitForTimeout(500);
    }

    // Go to shelf -> All notes
    await ensureReaderChromeVisible(page);
    const backBtn = page.getByRole('button', { name: 'Back to shelf' });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(500);
    }
    const allNotesBtn = page.getByRole('button', { name: /All notes/i }).first();
    if (await allNotesBtn.isVisible().catch(() => false)) {
      await allNotesBtn.click();
      await page.waitForTimeout(700);
    }

    trimStartMs = Date.now();
    await page.waitForTimeout(800);
    const showAnywayBtn = page.getByRole('button', { name: /Show anyway/i });
    if (await showAnywayBtn.isVisible().catch(() => false)) {
      await showAnywayBtn.click();
      await page.waitForTimeout(900);
    }

    // Jump back into book and open 1-tap Editorial Quote Card
    const shelfTab = page.getByRole('button', { name: /^(Shelf|Back)$/i }).first();
    if (await shelfTab.isVisible().catch(() => false)) {
      await shelfTab.click();
      await page.waitForTimeout(450);
    }
    const bookCard = page.getByRole('button', { name: /Resume|The Glass Archipelago/i }).first();
    if (await bookCard.isVisible().catch(() => false)) {
      await bookCard.click();
      await page.waitForSelector('[data-block-index]', { timeout: 10_000 });
      await page.waitForTimeout(500);
    }
    await selectPassageInReader(page, 2, false);
    const moreBtn = page.getByRole('button', { name: 'More actions' });
    if (await moreBtn.isVisible().catch(() => false)) {
      await moreBtn.click();
      await page.waitForTimeout(400);
      const shareCardBtn = page.getByRole('button', { name: 'Share Card' });
      if (await shareCardBtn.isVisible().catch(() => false)) {
        await shareCardBtn.click();
        await page.waitForTimeout(1000);
        await page.screenshot({ path: screenOutPath });
        // Cycle a card theme
        const themeBtns = page.locator('[aria-label="Card theme"] button');
        const count = await themeBtns.count();
        if (count > 1) {
          await themeBtns.nth(1).click();
          await page.waitForTimeout(1000);
        }
      }
    }
  } else if (slug === 'discover') {
    await ensureReaderChromeVisible(page);
    const backBtn = page.getByRole('button', { name: 'Back to shelf' });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(500);
    }
    const discoverBtn = page.getByRole('button', { name: /Discover/i }).first();
    await discoverBtn.click();
    await page.waitForTimeout(700);

    trimStartMs = Date.now();
    await page.waitForTimeout(1000);
    await page.screenshot({ path: screenOutPath });

    // Click Fiction chip
    const fictionChip = page.locator('[aria-label="Discover categories"] button', { hasText: 'Fiction' });
    if (await fictionChip.isVisible().catch(() => false)) {
      await fictionChip.click();
      await page.waitForTimeout(850);
    }

    // Switch to Commentary Tracks tab
    const tracksTab = page.getByRole('tab', { name: /Commentary Tracks/i });
    if (await tracksTab.isVisible().catch(() => false)) {
      await tracksTab.click();
      await page.waitForTimeout(1100);
    }

    // Close Discover, enter book, and open Director's Commentary mode
    await page.keyboard.press('Escape');
    await page.waitForTimeout(450);
    const bookCard = page.getByRole('button', { name: /Resume|The Glass Archipelago/i }).first();
    if (await bookCard.isVisible().catch(() => false)) {
      await bookCard.click();
      await page.waitForSelector('[data-block-index]', { timeout: 10_000 });
      await page.waitForTimeout(500);
    }
    const commentaryBtn = page.getByRole('button', { name: "Director's Commentary mode" });
    await ensureReaderChromeVisible(page);
    if (await commentaryBtn.isVisible().catch(() => false)) {
      await commentaryBtn.click();
      await page.waitForTimeout(1100);
      const nextBtn = page.getByRole('button', { name: 'Next' });
      if (await nextBtn.isVisible().catch(() => false)) {
        await nextBtn.click();
        await page.waitForTimeout(900);
      }
    }
  } else if (slug === 'live-stage') {
    await createAndBindCircle(page);
    const closeSheet = page.locator('[role="dialog"] button[aria-label="Close"], [role="dialog"] button:has-text("✕")').first();
    if (await closeSheet.isVisible().catch(() => false)) await closeSheet.click();
    else await page.keyboard.press('Escape');
    await page.waitForTimeout(450);

    await ensureReaderChromeVisible(page);
    const commentaryBtn = page.getByRole('button', { name: "Director's Commentary mode" });
    await commentaryBtn.click();
    await page.waitForTimeout(600);

    trimStartMs = Date.now();
    await page.waitForTimeout(900);

    const liveVoiceBtn = page.getByRole('button', { name: /Live Voice/i }).first();
    if (await liveVoiceBtn.isVisible().catch(() => false)) {
      await liveVoiceBtn.click();
      await page.waitForTimeout(1000);
    }

    const raiseHandBtn = page.getByRole('button', { name: /Raise hand/i });
    if (await raiseHandBtn.isVisible().catch(() => false)) {
      await raiseHandBtn.click();
      await page.waitForTimeout(900);
    }

    await page.screenshot({ path: screenOutPath });

    const syncPageBtn = page.getByRole('button', { name: 'Sync Page' });
    if (await syncPageBtn.isVisible().catch(() => false)) {
      await syncPageBtn.click();
      await page.waitForTimeout(1100);
    }
  }

  // Fallback screenshot if a branch didn't capture one
  if (!fs.existsSync(screenOutPath)) {
    await page.screenshot({ path: screenOutPath });
  }

  return Math.max(0, (trimStartMs - recordStartMs) / 1000);
}

function transcodeWithFfmpeg(inputWebm, outBase, trimSeconds, width, height, fps = 25, maxColors = 128) {
  const webmOut = `${outBase}.webm`;
  const mp4Out = `${outBase}.mp4`;
  const gifOut = `${outBase}.gif`;
  const palettePath = `${outBase}.palette.png`;

  const ssArgs = trimSeconds > 0.15 ? ['-ss', trimSeconds.toFixed(2)] : [];

  // 1. Clean trimmed WebM
  execFileSync('ffmpeg', [
    '-y', ...ssArgs, '-i', inputWebm,
    '-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-an',
    webmOut,
  ], { stdio: 'ignore' });

  // 2. Web-optimized H.264 MP4
  execFileSync('ffmpeg', [
    '-y', ...ssArgs, '-i', inputWebm,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'medium', '-movflags', '+faststart', '-an',
    mp4Out,
  ], { stdio: 'ignore' });

  // 3. Two-pass looping GIF
  const scaleFilter = `fps=${fps},scale=${width}:${height}:flags=lanczos`;
  execFileSync('ffmpeg', [
    '-y', ...ssArgs, '-i', inputWebm,
    '-vf', `${scaleFilter},palettegen=stats_mode=diff:max_colors=${maxColors}`,
    palettePath,
  ], { stdio: 'ignore' });

  execFileSync('ffmpeg', [
    '-y', ...ssArgs, '-i', inputWebm, '-i', palettePath,
    '-lavfi', `${scaleFilter} [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
    '-loop', '0',
    gifOut,
  ], { stdio: 'ignore' });

  if (fs.existsSync(palettePath)) fs.unlinkSync(palettePath);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(PREVIEWS_DIR, { recursive: true });
  fs.mkdirSync(SCREENS_DIR, { recursive: true });

  const chromePath = findChromeExecutable();
  let viteChild = null;

  if (!opts.skipServer) {
    console.log(`[capture] Starting Vite dev server on ${opts.url} ...`);
    viteChild = startViteServer(5199);
    await waitForUrl(opts.url, 60_000);
  }

  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  try {
    const selectedClips = opts.only ? CLIPS.filter((c) => opts.only.has(c)) : CLIPS;
    const selectedViewports = opts.viewport ? [opts.viewport] : ['desktop', 'mobile'];

    for (const slug of selectedClips) {
      for (const vpName of selectedViewports) {
        const vp = VIEWPORT_OVERRIDES[slug]?.[vpName] ?? VIEWPORTS[vpName];
        if (!vp) throw new Error(`Unknown viewport: ${vpName}`);

        console.log(`[capture] Recording ${slug} (${vpName} ${vp.width}x${vp.height})...`);
        const context = await browser.newContext({
          viewport: vp,
          deviceScaleFactor: 1,
          recordVideo: {
            dir: TMP_VIDEO_DIR,
            size: vp,
          },
        });
        const page = await context.newPage();
        page.on('pageerror', (err) => console.error(`[pageerror ${slug}-${vpName}]`, err.message));
        const screenOut = path.join(SCREENS_DIR, `marge-${slug}-${vpName}.png`);
        if (fs.existsSync(screenOut)) fs.unlinkSync(screenOut);

        const trimSec = await runScenario(slug, page, opts.url, screenOut);
        const video = page.video();
        await context.close();

        const rawWebm = await video.path();
        const outBase = path.join(PREVIEWS_DIR, `marge-${slug}-${vpName}`);
        const outSize = OUTPUT_SIZE_OVERRIDES[slug]?.[vpName] ?? vp;
        // Full-frame scrolling is the heaviest GIF content; 20 fps on the mobile
        // shield keeps it in budget while staying smooth.
        const fps = slug === 'shield' && vpName === 'mobile' ? 20 : 25;
        const maxColors = 128;
        console.log(
          `[capture] Transcoding ${slug}-${vpName} (trim=${trimSec.toFixed(2)}s, ${fps}fps, ${outSize.width}x${outSize.height}, ${maxColors} colors)...`
        );
        transcodeWithFfmpeg(rawWebm, outBase, trimSec, outSize.width, outSize.height, fps, maxColors);
      }
    }

    console.log('[capture] All requested clips captured and transcoded successfully.');
  } catch (err) {
    console.error('[capture] Error during scenario execution:', err);
    throw err;
  } finally {
    await browser.close().catch(() => {});
    await stopChild(viteChild);
    try {
      fs.rmSync(TMP_VIDEO_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    } catch {
      // Windows may briefly lock temp webm handle
    }
  }
}

main().catch((err) => {
  console.error('[capture] Failed:', err);
  process.exit(1);
});
