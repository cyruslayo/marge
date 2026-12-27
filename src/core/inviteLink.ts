/**
 * Circle invite links: `/?join=<group>&t=<token>#k=<key>`. The token is needed once
 * the host has rotated the link, and the key is needed to read an encrypted Circle,
 * so an invite is only ever moved around whole. Who it is from travels after the `#` too,
 * which browsers never send: the link can greet a friend without anyone else being told.
 */
import { extractKeyFromHash } from './e2ee';

export interface InviteLink {
  groupId: string;
  token: string | null;
  keyB64: string | null;
  /** Who is inviting, and to what. Older links have none. */
  personal?: PersonalInvite;
}

export interface PersonalInvite {
  from: string;
  book: string;
  /** What the sender wrote, if anything. */
  line: string | null;
}

/** Long enough for a sentence or two, short enough that the link stays easy to send. */
export const MAX_INVITE_LINE = 140;
const MAX_NAME = 60;
const MAX_BOOK = 160;

/** One line of plain text. Whoever made the link chose these words, so they are kept short. */
function tidy(text: string | null | undefined, max: number): string {
  // Marks that reorder text could disguise a name. Joiners stay: emoji and some scripts need them.
  const plain = (text ?? '')
    .replace(/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return [...plain].slice(0, max).join('').trim();
}

function readPersonal(hash: string): PersonalInvite | undefined {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const from = tidy(params.get('from'), MAX_NAME);
  const book = tidy(params.get('book'), MAX_BOOK);
  if (!from || !book) return undefined;
  return { from, book, line: tidy(params.get('line'), MAX_INVITE_LINE) || null };
}

const FRAGMENT_PARAMS = ['k', 'from', 'book', 'line'];

/** The hash once an invite has been answered, with the key and the greeting gone. */
export function stripInviteFromHash(hash: string): string {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!FRAGMENT_PARAMS.some((name) => params.has(name))) return hash;
  for (const name of FRAGMENT_PARAMS) params.delete(name);
  const rest = params.toString();
  return rest ? `#${rest}` : '';
}

/** The address without the invite, once it has been answered or put away. */
export function pathWithoutInvite(url: Pick<URL, 'pathname' | 'search' | 'hash'>): string {
  const params = new URLSearchParams(url.search);
  params.delete('join');
  params.delete('t');
  const search = params.toString();
  return `${url.pathname}${search ? `?${search}` : ''}${stripInviteFromHash(url.hash)}`;
}

export type InviteParseResult =
  | { ok: true; invite: InviteLink }
  | { ok: false; reason: 'not_an_invite' | 'other_site' };

/** Path, query and hash of an invite, without the site it belongs to. */
export function invitePath({ groupId, token, keyB64, personal }: InviteLink): string {
  const fragment = new URLSearchParams();
  if (personal) {
    const from = tidy(personal.from, MAX_NAME);
    const book = tidy(personal.book, MAX_BOOK);
    const line = tidy(personal.line, MAX_INVITE_LINE);
    if (from && book) {
      fragment.set('from', from);
      fragment.set('book', book);
      if (line) fragment.set('line', line);
    }
  }
  // Chat apps leave a full stop at the end of a link out of it.
  const greeting = fragment.toString().replace(/\.$/, '%2E');
  const hash = [keyB64 ? `k=${keyB64}` : '', greeting].filter(Boolean).join('&');
  return `/?join=${encodeURIComponent(groupId)}${
    token ? `&t=${encodeURIComponent(token)}` : ''
  }${hash ? `#${hash}` : ''}`;
}

export function readInvite(url: Pick<URL, 'search' | 'hash'>): InviteLink | null {
  const params = new URLSearchParams(url.search);
  const groupId = params.get('join')?.trim();
  if (!groupId) return null;
  const personal = readPersonal(url.hash);
  return {
    groupId,
    token: params.get('t') || null,
    keyB64: extractKeyFromHash(url.hash),
    ...(personal ? { personal } : {}),
  };
}

/** Finds an invite in pasted text, which may be a whole chat message around the link. */
export function parseInviteLink(text: string, origin: string): InviteParseResult {
  let otherSite = false;
  for (const word of text.split(/\s+/)) {
    const start = word.search(/https?:\/\//i);
    let candidate = start >= 0 ? word.slice(start) : word;
    if (start < 0) {
      // Some apps drop the scheme when a link is copied by hand.
      if (!/^[^/?#]+\/?\?/.test(candidate)) continue;
      candidate = `${new URL(origin).protocol}//${candidate}`;
    }
    let url: URL;
    try {
      url = new URL(candidate.replace(/[>)\]}"'”’.,;!]+$/, ''));
    } catch {
      continue;
    }
    const invite = readInvite(url);
    if (!invite) continue;
    if (url.origin === origin) return { ok: true, invite };
    otherSite = true;
  }
  return { ok: false, reason: otherSite ? 'other_site' : 'not_an_invite' };
}
