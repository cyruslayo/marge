/**
 * Circle invite links: `/?join=<group>&t=<token>#k=<key>`. The token is needed once
 * the host has rotated the link, and the key is needed to read an encrypted Circle,
 * so an invite is only ever moved around whole.
 */
import { extractKeyFromHash } from './e2ee';

export interface InviteLink {
  groupId: string;
  token: string | null;
  keyB64: string | null;
}

export type InviteParseResult =
  | { ok: true; invite: InviteLink }
  | { ok: false; reason: 'not_an_invite' | 'other_site' };

/** Path, query and hash of an invite, without the site it belongs to. */
export function invitePath({ groupId, token, keyB64 }: InviteLink): string {
  return `/?join=${encodeURIComponent(groupId)}${
    token ? `&t=${encodeURIComponent(token)}` : ''
  }${keyB64 ? `#k=${keyB64}` : ''}`;
}

export function readInvite(url: Pick<URL, 'search' | 'hash'>): InviteLink | null {
  const params = new URLSearchParams(url.search);
  const groupId = params.get('join')?.trim();
  if (!groupId) return null;
  return { groupId, token: params.get('t') || null, keyB64: extractKeyFromHash(url.hash) };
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
