import crypto from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  createServerRepository,
  type GroupMode,
  type PlanTier,
  type ServerRepository,
  type SyncedAnnotationRecord,
} from './db';

export interface MargeServerOptions {
  dbPath?: string;
  blobsDir?: string;
  port?: number;
  paystackSecretKey?: string;
  openaiApiKey?: string;
  r2BucketUrl?: string;
}

export interface HotspotInput {
  local_block_index: number;
  distinct_authors: number;
  annotation_count: number;
  sample_text?: string;
}

export interface DiscussionPrompt {
  topic_title: string;
  discussion_question: string;
  hands_on_nudge: string;
  cts_anchor: {
    block_index: number;
    exact: string;
  };
  referenced_annotation_ids: string[];
}

export interface EditorialInsight {
  category: 'confusion' | 'engagement' | 'pacing';
  title: string;
  detail: string;
  cts_anchor: {
    block_index: number;
    exact: string;
  };
  referenced_annotation_ids: string[];
}

export interface SynthesisResult {
  mode: 'book_club' | 'author_editorial';
  chapter_title: string;
  provider: 'openai' | 'local';
  prompts: DiscussionPrompt[];
  editorial_summary?: string;
  insights?: EditorialInsight[];
}

const PAYSTACK_PRICING_KOBO: Record<Exclude<PlanTier, 'free'>, number> = {
  book_club_pro: 250000, // ₦2,500/mo
  author_pass: 1500000, // ₦15,000/manuscript
};

function sanitizeBlobKey(rawKey: string): string {
  const base = path.basename(decodeURIComponent(rawKey));
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error('Invalid blob key');
  }
  return safe;
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-paystack-signature',
  });
  res.end(json);
}

const DISPLAY_NAME_MAX_LENGTH = 40;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** Returns an error message when optional member fields are present but invalid. */
function validateMemberFields(input: { display_name?: unknown; color?: unknown }): string | null {
  if (input.display_name != null) {
    if (
      typeof input.display_name !== 'string' ||
      input.display_name.length > DISPLAY_NAME_MAX_LENGTH
    ) {
      return `display_name must be a string of at most ${DISPLAY_NAME_MAX_LENGTH} characters`;
    }
  }
  if (input.color != null) {
    if (typeof input.color !== 'string' || !COLOR_PATTERN.test(input.color)) {
      return 'color must be a hex value like #A1B2C3';
    }
  }
  return null;
}

function normalizeProgressPct(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

interface ParsedAnnotationPayload {
  id: string;
  author_id: string;
  type: string;
  body_text?: string;
  anchor: {
    block_index: number;
    exact: string;
  };
}

function parseAnnotations(records: SyncedAnnotationRecord[]): ParsedAnnotationPayload[] {
  const out: ParsedAnnotationPayload[] = [];
  for (const rec of records) {
    try {
      const parsed = JSON.parse(rec.payload_json) as Partial<ParsedAnnotationPayload> & {
        deleted_at?: number;
      };
      if (parsed.deleted_at) continue;
      out.push({
        id: rec.id,
        author_id: rec.author_id,
        type: String(parsed.type ?? 'comment'),
        body_text: typeof parsed.body_text === 'string' ? parsed.body_text : undefined,
        anchor: {
          block_index: Number(parsed.anchor?.block_index ?? 0),
          exact: String(parsed.anchor?.exact ?? ''),
        },
      });
    } catch {
      // Skip malformed annotation payload
    }
  }
  return out;
}

function synthesizeLocally(
  mode: 'book_club' | 'author_editorial',
  chapterTitle: string,
  hotspots: HotspotInput[],
  annotations: ParsedAnnotationPayload[]
): SynthesisResult {
  const byBlock = new Map<number, ParsedAnnotationPayload[]>();
  for (const ann of annotations) {
    const list = byBlock.get(ann.anchor.block_index) ?? [];
    list.push(ann);
    byBlock.set(ann.anchor.block_index, list);
  }

  const rankedBlocks: HotspotInput[] =
    hotspots.length > 0
      ? hotspots
      : Array.from(byBlock.entries())
          .map(([blockIdx, anns]) => ({
            local_block_index: blockIdx,
            distinct_authors: new Set(anns.map((a) => a.author_id)).size,
            annotation_count: anns.length,
          }))
          .sort((a, b) => b.distinct_authors - a.distinct_authors || b.annotation_count - a.annotation_count)
          .slice(0, 5);

  const prompts: DiscussionPrompt[] = rankedBlocks.slice(0, 3).map((spot, idx) => {
    const anns = byBlock.get(spot.local_block_index) ?? [];
    const exact =
      anns.find((a) => a.anchor.exact)?.anchor.exact ??
      spot.sample_text ??
      `${chapterTitle} (paragraph ${spot.local_block_index + 1})`;
    const snippet = exact.length > 110 ? `${exact.slice(0, 107)}...` : exact;
    const ids = anns.map((a) => a.id);

    if (mode === 'author_editorial') {
      return {
        topic_title: `Editorial Hotspot #${idx + 1} (Block ${spot.local_block_index + 1})`,
        discussion_question: `${spot.distinct_authors || 1} reader(s) left ${spot.annotation_count || 1} note(s) around "${snippet}". Does this passage land with the clarity and pacing you intended?`,
        hands_on_nudge: `Ask beta readers whether "${snippet}" felt earned or needed an extra beat of setup.`,
        cts_anchor: {
          block_index: spot.local_block_index,
          exact: snippet,
        },
        referenced_annotation_ids: ids,
      };
    }

    return {
      topic_title: `Passage Moment #${idx + 1}: "${snippet.slice(0, 36)}${snippet.length > 36 ? '...' : ''}"`,
      discussion_question: `Multiple readers paused at "${snippet}". What tension or turning point did this line surface for you?`,
      hands_on_nudge: `Tap "Zoom for Context" and have each person share one sentence or voice memo reacting to this exact line before moving on.`,
      cts_anchor: {
        block_index: spot.local_block_index,
        exact: snippet,
      },
      referenced_annotation_ids: ids,
    };
  });

  if (prompts.length === 0) {
    prompts.push({
      topic_title: `Opening Reflections on ${chapterTitle}`,
      discussion_question: `What moment in ${chapterTitle} surprised you most, or shifted how you read the narrator?`,
      hands_on_nudge: `Swipe across your favorite sentence in ${chapterTitle} and drop a 10-second voice memo before the group debrief.`,
      cts_anchor: {
        block_index: 0,
        exact: chapterTitle,
      },
      referenced_annotation_ids: [],
    });
  }

  if (mode === 'author_editorial') {
    const insights: EditorialInsight[] = prompts.map((p, idx) => ({
      category: idx === 0 ? 'engagement' : idx === 1 ? 'confusion' : 'pacing',
      title: p.topic_title,
      detail: p.discussion_question,
      cts_anchor: p.cts_anchor,
      referenced_annotation_ids: p.referenced_annotation_ids,
    }));

    return {
      mode,
      chapter_title: chapterTitle,
      provider: 'local',
      prompts,
      editorial_summary: `Synthesized ${annotations.length} reader note(s) across ${rankedBlocks.length} hotspot(s) in ${chapterTitle}.`,
      insights,
    };
  }

  return {
    mode,
    chapter_title: chapterTitle,
    provider: 'local',
    prompts,
  };
}

async function synthesizeWithOpenAI(
  apiKey: string,
  mode: 'book_club' | 'author_editorial',
  chapterTitle: string,
  hotspots: HotspotInput[],
  annotations: ParsedAnnotationPayload[]
): Promise<SynthesisResult> {
  const systemPrompt =
    mode === 'author_editorial'
      ? 'You are an editorial synthesizer for an author beta-reading platform. Return strict JSON with keys: editorial_summary (string), prompts (array of {topic_title, discussion_question, hands_on_nudge, cts_anchor: {block_index, exact}, referenced_annotation_ids}), and insights (array of {category: "confusion"|"engagement"|"pacing", title, detail, cts_anchor: {block_index, exact}, referenced_annotation_ids}). Ground every anchor and annotation id in the provided data.'
      : 'You are a literary book-club facilitator. Return strict JSON with key prompts: array of {topic_title, discussion_question, hands_on_nudge, cts_anchor: {block_index, exact}, referenced_annotation_ids}. Ground every anchor and annotation id in the provided data.';

  const userPayload = JSON.stringify({
    chapterTitle,
    hotspots,
    annotations: annotations.slice(0, 40),
  });

  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPayload },
      ],
      temperature: 0.4,
    }),
  });

  if (!resp.ok) {
    throw new Error(`OpenAI API returned ${resp.status}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty OpenAI response');

  const parsed = JSON.parse(content) as Partial<SynthesisResult>;
  if (!Array.isArray(parsed.prompts) || parsed.prompts.length === 0) {
    throw new Error('OpenAI response missing prompts');
  }

  return {
    mode,
    chapter_title: chapterTitle,
    provider: 'openai',
    prompts: parsed.prompts,
    editorial_summary: parsed.editorial_summary,
    insights: parsed.insights,
  };
}

export function createMargeServer(options: MargeServerOptions = {}) {
  const repo: ServerRepository = createServerRepository(options.dbPath);
  const blobsDir = options.blobsDir ?? path.resolve(process.cwd(), 'server/blobs');
  mkdirSync(blobsDir, { recursive: true });

  const rooms = new Map<string, Set<{ ws: WebSocket; userId: string }>>();

  function broadcastToGroup(groupId: string, senderWs: WebSocket | null, message: unknown): void {
    const clients = rooms.get(groupId);
    if (!clients) return;
    const encoded = JSON.stringify(message);
    for (const client of clients) {
      if (client.ws !== senderWs && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(encoded);
      }
    }
  }

  /** De-duplicated, sorted userIds with at least one open socket in the room. */
  function onlineUserIds(groupId: string): string[] {
    const clients = rooms.get(groupId);
    if (!clients) return [];
    return Array.from(new Set(Array.from(clients, (c) => c.userId))).sort();
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-paystack-signature',
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      // POST /api/groups
      if (method === 'POST' && pathname === '/api/groups') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          id?: string;
          mode?: GroupMode;
          title?: string;
          cts_hash?: string;
          shingle_signature?: number[];
          host_user_id?: string;
          author_epub_key?: string | null;
          plan_tier?: PlanTier;
        };

        if (
          (body.mode !== 'byo_epub' && body.mode !== 'author_beta') ||
          !body.title ||
          !body.cts_hash ||
          !Array.isArray(body.shingle_signature) ||
          !body.host_user_id
        ) {
          sendJson(res, 400, { error: 'Invalid group creation payload' });
          return;
        }

        if (body.mode === 'author_beta' && !body.author_epub_key) {
          sendJson(res, 400, { error: 'author_beta group requires author_epub_key' });
          return;
        }

        const id = body.id?.trim() || crypto.randomUUID().slice(0, 8);
        const group = repo.createGroup({
          id,
          mode: body.mode,
          title: body.title,
          cts_hash: body.cts_hash,
          shingle_signature: body.shingle_signature,
          host_user_id: body.host_user_id,
          author_epub_key: body.mode === 'byo_epub' ? null : body.author_epub_key,
          plan_tier: body.plan_tier ?? 'free',
        });

        sendJson(res, 201, group);
        return;
      }

      // GET /api/groups/summary?ids=a,b&since=a:1700000000000,b:...
      // Must stay above GET /api/groups/:id so "summary" is not treated as a group id.
      if (method === 'GET' && pathname === '/api/groups/summary') {
        const ids = [
          ...new Set(
            (url.searchParams.get('ids') ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          ),
        ];
        if (ids.length > 50) {
          sendJson(res, 400, { error: 'At most 50 group ids are allowed' });
          return;
        }

        const sinceByGroup = new Map<string, number>();
        for (const entry of (url.searchParams.get('since') ?? '').split(',').map((s) => s.trim())) {
          if (!entry) continue;
          const sep = entry.lastIndexOf(':');
          const value = sep > 0 ? Number(entry.slice(sep + 1)) : Number.NaN;
          if (!Number.isFinite(value) || value < 0) {
            sendJson(res, 400, { error: 'since must be a list of groupId:epochMs pairs' });
            return;
          }
          sinceByGroup.set(entry.slice(0, sep), value);
        }

        // exclude=id1,id2 drops the caller's own notes from new_annotation_count (max 20 ids).
        const excludeAuthors = [
          ...new Set(
            (url.searchParams.get('exclude') ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          ),
        ];
        if (excludeAuthors.length > 20) {
          sendJson(res, 400, { error: 'At most 20 exclude ids are allowed' });
          return;
        }

        const summary: Record<string, unknown> = {};
        for (const groupId of ids) {
          if (!repo.getGroup(groupId)) continue;
          const stats = repo.summarizeGroup(
            groupId,
            sinceByGroup.get(groupId) ?? 0,
            excludeAuthors
          );
          summary[groupId] = { ...stats, online_user_ids: onlineUserIds(groupId) };
        }
        sendJson(res, 200, summary);
        return;
      }

      // PUT /api/groups/:id/members/me
      const membersMeMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members\/me$/);
      if (method === 'PUT' && membersMeMatch) {
        const groupId = decodeURIComponent(membersMeMatch[1]);
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          user_id?: unknown;
          display_name?: string | null;
          color?: string | null;
        };
        if (typeof body.user_id !== 'string' || !body.user_id) {
          sendJson(res, 400, { error: 'Missing user_id' });
          return;
        }
        const fieldError = validateMemberFields(body);
        if (fieldError) {
          sendJson(res, 400, { error: fieldError });
          return;
        }
        if (!repo.getGroup(groupId)) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const member = repo.upsertMember(groupId, body.user_id, {
          display_name: body.display_name ?? null,
          color: body.color ?? null,
        });
        sendJson(res, 200, member);
        return;
      }

      // GET /api/groups/:id/members
      const membersMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members$/);
      if (method === 'GET' && membersMatch) {
        const groupId = decodeURIComponent(membersMatch[1]);
        if (!repo.getGroup(groupId)) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        const online = new Set(onlineUserIds(groupId));
        const members = repo.listMembers(groupId).map((m) => ({
          user_id: m.user_id,
          display_name: m.display_name,
          color: m.color,
          joined_at: m.joined_at,
          last_seen_at: m.last_seen_at,
          progress_pct: m.progress_pct,
          high_water_block: m.high_water_block,
          total_blocks: m.total_blocks,
          online: online.has(m.user_id),
        }));
        sendJson(res, 200, members);
        return;
      }

      // GET /api/groups/:id
      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (method === 'GET' && groupMatch) {
        const groupId = decodeURIComponent(groupMatch[1]);
        const group = repo.getGroup(groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }
        sendJson(res, 200, {
          id: group.id,
          title: group.title,
          mode: group.mode,
          cts_hash: group.cts_hash,
          shingle_signature: group.shingle_signature,
          host_user_id: group.host_user_id,
          plan_tier: group.plan_tier,
          author_epub_key: group.author_epub_key,
          created_at: group.created_at,
        });
        return;
      }

      // GET/POST /api/groups/:id/annotations
      const annMatch = pathname.match(/^\/api\/groups\/([^/]+)\/annotations$/);
      if (annMatch) {
        const groupId = decodeURIComponent(annMatch[1]);
        if (method === 'GET') {
          const rows = repo.listAnnotations(groupId);
          const annotations = rows.map((r) => JSON.parse(r.payload_json) as Record<string, unknown>);
          sendJson(res, 200, { annotations });
          return;
        }
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}') as {
            id?: string;
            doc_hash?: string;
            author_id?: string;
            created_at?: number;
          };
          if (!payload.id || !payload.doc_hash || !payload.author_id) {
            sendJson(res, 400, { error: 'Annotation payload missing id, doc_hash, or author_id' });
            return;
          }
          const saved = repo.upsertAnnotation(
            groupId,
            payload.doc_hash,
            payload.author_id,
            payload.id,
            payload,
            payload.created_at ?? Date.now()
          );
          sendJson(res, 200, { ok: true, id: saved.id });
          return;
        }
      }

      // POST/GET /api/groups/:id/progress
      const progressMatch = pathname.match(/^\/api\/groups\/([^/]+)\/progress$/);
      if (progressMatch) {
        const groupId = decodeURIComponent(progressMatch[1]);
        if (method === 'POST') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            user_id?: string;
            high_water_block?: number;
            total_blocks?: number;
            progress_pct?: number;
            display_name?: string | null;
            color?: string | null;
          };
          if (!body.user_id || typeof body.high_water_block !== 'number') {
            sendJson(res, 400, { error: 'Missing user_id or high_water_block' });
            return;
          }
          const fieldError = validateMemberFields(body);
          if (fieldError) {
            sendJson(res, 400, { error: fieldError });
            return;
          }
          // Member upsert first so the returned snapshot carries the current name/color.
          if (repo.getGroup(groupId)) {
            repo.upsertMember(groupId, body.user_id, {
              display_name: body.display_name ?? null,
              color: body.color ?? null,
            });
          }
          const snap = repo.upsertProgress(
            groupId,
            body.user_id,
            body.high_water_block,
            Math.max(1, body.total_blocks ?? 1),
            normalizeProgressPct(body.progress_pct)
          );
          sendJson(res, 200, snap);
          return;
        }
        if (method === 'GET') {
          const rows = repo.listProgress(groupId);
          const snapshots = rows.map((r, idx) => {
            const percent = Math.min(
              100,
              Math.round(((r.high_water_block + 1) / Math.max(1, r.total_blocks)) * 100)
            );
            return {
              // Kept for existing clients (FacilitatorSheet, syncClient).
              reader_label: `Reader ${idx + 1}`,
              high_water_block: r.high_water_block,
              total_blocks: r.total_blocks,
              percent,
              user_id: r.user_id,
              display_name: r.display_name,
              color: r.color,
              // Falls back to the block-derived percent for clients that never sent progress_pct.
              progress_pct: r.progress_pct ?? percent,
              updated_at: r.updated_at,
            };
          });
          sendJson(res, 200, { snapshots });
          return;
        }
      }

      // POST /api/groups/:id/synthesize
      const synthMatch = pathname.match(/^\/api\/groups\/([^/]+)\/synthesize$/);
      if (method === 'POST' && synthMatch) {
        const groupId = decodeURIComponent(synthMatch[1]);
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          mode?: 'book_club' | 'author_editorial';
          chapterTitle?: string;
          hotspots?: HotspotInput[];
        };
        const mode = body.mode === 'author_editorial' ? 'author_editorial' : 'book_club';
        const chapterTitle = body.chapterTitle?.trim() || 'Current Chapter';
        const hotspots = Array.isArray(body.hotspots) ? body.hotspots : [];
        const annotations = parseAnnotations(repo.listAnnotations(groupId));
        const openaiKey = options.openaiApiKey ?? process.env.OPENAI_API_KEY;

        if (openaiKey) {
          try {
            const result = await synthesizeWithOpenAI(
              openaiKey,
              mode,
              chapterTitle,
              hotspots,
              annotations
            );
            sendJson(res, 200, result);
            return;
          } catch {
            // Fall back to deterministic local synthesizer if OpenAI fails
          }
        }

        const localResult = synthesizeLocally(mode, chapterTitle, hotspots, annotations);
        sendJson(res, 200, localResult);
        return;
      }

      // PUT/GET /api/blobs/:key
      const blobMatch = pathname.match(/^\/api\/blobs\/([^/]+)$/);
      if (blobMatch) {
        const key = sanitizeBlobKey(blobMatch[1]);
        const r2Url = options.r2BucketUrl ?? process.env.R2_BUCKET_URL;

        if (r2Url) {
          const targetUrl = `${r2Url.replace(/\/$/, '')}/${encodeURIComponent(key)}`;
          if (method === 'PUT') {
            const buf = await readRawBody(req);
            const r2Res = await fetch(targetUrl, {
              method: 'PUT',
              headers: { 'Content-Type': req.headers['content-type'] ?? 'application/octet-stream' },
              body: new Uint8Array(buf),
            });
            if (!r2Res.ok) {
              sendJson(res, 502, { error: 'Failed to store blob in R2' });
              return;
            }
            sendJson(res, 200, { ok: true, key, url: `/api/blobs/${key}` });
            return;
          }
          if (method === 'GET') {
            const r2Res = await fetch(targetUrl);
            if (!r2Res.ok) {
              sendJson(res, 404, { error: 'Blob not found' });
              return;
            }
            const arr = Buffer.from(await r2Res.arrayBuffer());
            res.writeHead(200, {
              'Content-Type': r2Res.headers.get('content-type') ?? 'application/octet-stream',
              'Content-Length': String(arr.byteLength),
              'Access-Control-Allow-Origin': '*',
            });
            res.end(arr);
            return;
          }
        }

        const blobPath = path.join(blobsDir, key);
        if (method === 'PUT') {
          const buf = await readRawBody(req);
          writeFileSync(blobPath, buf);
          sendJson(res, 200, { ok: true, key, bytes: buf.byteLength, url: `/api/blobs/${key}` });
          return;
        }
        if (method === 'GET') {
          if (!existsSync(blobPath)) {
            sendJson(res, 404, { error: 'Blob not found' });
            return;
          }
          const buf = readFileSync(blobPath);
          const contentType = key.endsWith('.opus')
            ? 'audio/ogg'
            : key.endsWith('.epub')
              ? 'application/epub+zip'
              : 'application/octet-stream';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': String(buf.byteLength),
            'Access-Control-Allow-Origin': '*',
          });
          res.end(buf);
          return;
        }
      }

      // POST /api/paystack/initialize
      if (method === 'POST' && pathname === '/api/paystack/initialize') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          tier?: Exclude<PlanTier, 'free'>;
          groupId?: string;
          email?: string;
          callbackUrl?: string;
        };

        if (
          (body.tier !== 'book_club_pro' && body.tier !== 'author_pass') ||
          !body.groupId ||
          !body.email
        ) {
          sendJson(res, 400, { error: 'Missing tier, groupId, or email' });
          return;
        }

        const group = repo.getGroup(body.groupId);
        if (!group) {
          sendJson(res, 404, { error: 'Group not found' });
          return;
        }

        const amountKobo = PAYSTACK_PRICING_KOBO[body.tier];
        const secretKey = options.paystackSecretKey ?? process.env.PAYSTACK_SECRET_KEY;

        if (!secretKey) {
          const devRef = `dev_ref_${crypto.randomUUID()}`;
          repo.updateGroupPlan(body.groupId, body.tier, devRef);
          sendJson(res, 200, {
            authorization_url: null,
            reference: devRef,
            devUpgraded: true,
            plan_tier: body.tier,
          });
          return;
        }

        const payload: Record<string, unknown> = {
          email: body.email,
          amount: amountKobo,
          currency: 'NGN',
          metadata: { groupId: body.groupId, tier: body.tier },
        };
        if (body.callbackUrl) {
          payload.callback_url = body.callbackUrl;
        }
        if (body.tier === 'book_club_pro' && process.env.PAYSTACK_BOOK_CLUB_PLAN_CODE) {
          payload.plan = process.env.PAYSTACK_BOOK_CLUB_PLAN_CODE;
        }

        const psRes = await fetch('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        const psJson = (await psRes.json()) as {
          status?: boolean;
          message?: string;
          data?: { authorization_url?: string; reference?: string };
        };
        if (!psRes.ok || !psJson.status || !psJson.data?.reference) {
          sendJson(res, 502, { error: psJson.message ?? 'Paystack initialization failed' });
          return;
        }

        repo.updateGroupPlan(body.groupId, group.plan_tier, psJson.data.reference);
        sendJson(res, 200, {
          authorization_url: psJson.data.authorization_url ?? null,
          reference: psJson.data.reference,
          devUpgraded: false,
          plan_tier: group.plan_tier,
        });
        return;
      }

      // GET /api/paystack/verify/:reference
      const verifyMatch = pathname.match(/^\/api\/paystack\/verify\/([^/]+)$/);
      if (method === 'GET' && verifyMatch) {
        const reference = decodeURIComponent(verifyMatch[1]);
        const secretKey = options.paystackSecretKey ?? process.env.PAYSTACK_SECRET_KEY;

        if (!secretKey) {
          const group = repo.getGroupByPaystackReference(reference);
          if (!group) {
            sendJson(res, 404, { error: 'Reference not found' });
            return;
          }
          sendJson(res, 200, {
            verified: true,
            status: 'success',
            groupId: group.id,
            plan_tier: group.plan_tier,
          });
          return;
        }

        const psRes = await fetch(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
          {
            headers: { Authorization: `Bearer ${secretKey}` },
          }
        );
        const psJson = (await psRes.json()) as {
          status?: boolean;
          data?: {
            status?: string;
            metadata?: { groupId?: string; tier?: PlanTier };
          };
        };
        if (!psRes.ok || !psJson.status || !psJson.data) {
          sendJson(res, 502, { error: 'Paystack verification failed' });
          return;
        }

        const groupId = psJson.data.metadata?.groupId;
        const tier = psJson.data.metadata?.tier;
        if (
          psJson.data.status === 'success' &&
          groupId &&
          (tier === 'book_club_pro' || tier === 'author_pass')
        ) {
          repo.updateGroupPlan(groupId, tier, reference);
        }

        const updatedGroup = groupId ? repo.getGroup(groupId) : null;
        sendJson(res, 200, {
          verified: psJson.data.status === 'success',
          status: psJson.data.status ?? 'unknown',
          groupId: groupId ?? null,
          plan_tier: updatedGroup?.plan_tier ?? 'free',
        });
        return;
      }

      // POST /api/paystack/webhook
      if (method === 'POST' && pathname === '/api/paystack/webhook') {
        const rawBody = await readRawBody(req);
        const secretKey = options.paystackSecretKey ?? process.env.PAYSTACK_SECRET_KEY ?? '';
        const signatureHeader = req.headers['x-paystack-signature'];
        const sig = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;

        if (!secretKey || !sig) {
          sendJson(res, 401, { error: 'Missing Paystack signature or secret key' });
          return;
        }

        const expected = crypto
          .createHmac('sha512', secretKey)
          .update(rawBody)
          .digest('hex');

        const sigBuf = Buffer.from(sig, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          sendJson(res, 401, { error: 'Invalid Paystack signature' });
          return;
        }

        const event = JSON.parse(rawBody.toString('utf8') || '{}') as {
          event?: string;
          data?: {
            reference?: string;
            metadata?: { groupId?: string; tier?: PlanTier };
          };
        };

        if (event.event === 'charge.success' || event.event === 'subscription.create') {
          const groupId = event.data?.metadata?.groupId;
          const tier = event.data?.metadata?.tier;
          const ref = event.data?.reference ?? null;
          if (groupId && (tier === 'book_club_pro' || tier === 'author_pass')) {
            repo.updateGroupPlan(groupId, tier, ref);
          }
        }

        sendJson(res, 200, { received: true });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const groupId = url.searchParams.get('groupId') ?? 'local-circle';
    const userId = url.searchParams.get('userId') ?? 'anonymous';

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, groupId, userId);
    });
  });

  wss.on(
    'connection',
    (ws: WebSocket, _req: http.IncomingMessage, groupId: string, userId: string) => {
      let room = rooms.get(groupId);
      if (!room) {
        room = new Set();
        rooms.set(groupId, room);
      }
      const client = { ws, userId };
      room.add(client);

      if (repo.getGroup(groupId)) {
        repo.upsertMember(groupId, userId);
      }
      broadcastToGroup(groupId, null, {
        type: 'PRESENCE',
        groupId,
        userId,
        payload: { online: onlineUserIds(groupId) },
        timestamp: Date.now(),
      });

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString()) as {
            type?: string;
            payload?: unknown;
          };
          if (
            msg.type === 'ANNOTATION_UPSERT' ||
            msg.type === 'PROGRESS_UPDATE' ||
            msg.type === 'HOST_FOCUS'
          ) {
            broadcastToGroup(groupId, ws, {
              type: msg.type,
              groupId,
              userId,
              payload: msg.payload,
              timestamp: Date.now(),
            });
          }
        } catch {
          // Ignore malformed WS frames
        }
      });

      ws.on('close', () => {
        const before = onlineUserIds(groupId);
        room?.delete(client);
        if (room && room.size === 0) {
          rooms.delete(groupId);
          return;
        }
        const after = onlineUserIds(groupId);
        const changed =
          before.length !== after.length || before.some((id, i) => id !== after[i]);
        if (changed) {
          broadcastToGroup(groupId, null, {
            type: 'PRESENCE',
            groupId,
            userId,
            payload: { online: after },
            timestamp: Date.now(),
          });
        }
      });
    }
  );

  return {
    server,
    wss,
    repo,
    async start(port = options.port ?? Number(process.env.PORT ?? 8787)): Promise<number> {
      await new Promise<void>((resolve) => {
        server.listen(port, () => resolve());
      });
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repo.close();
    },
  };
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const instance = createMargeServer();
  instance.start().then((port) => {
    console.log(`[marge-server] listening on http://localhost:${port}`);
  });
}
