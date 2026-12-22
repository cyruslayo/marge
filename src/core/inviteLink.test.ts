import { describe, expect, it } from 'vitest';
import { invitePath, parseInviteLink } from './inviteLink';

const ORIGIN = 'https://marge.test';
const KEY = 'AbC-_'.repeat(9);

describe('invite links', () => {
  it('round-trips the group, token and key', () => {
    const invite = { groupId: 'a b&c', token: 't/1', keyB64: KEY };
    expect(parseInviteLink(ORIGIN + invitePath(invite), ORIGIN)).toEqual({ ok: true, invite });
  });

  it('finds the link inside a chat message', () => {
    const text = `Join us on Marge!\n(${ORIGIN}/?join=g1&t=tok). See you there`;
    expect(parseInviteLink(text, ORIGIN)).toEqual({
      ok: true,
      invite: { groupId: 'g1', token: 'tok', keyB64: null },
    });
  });

  it('accepts a link copied without its scheme', () => {
    expect(parseInviteLink('marge.test/?join=g1', ORIGIN)).toMatchObject({
      ok: true,
      invite: { groupId: 'g1' },
    });
  });

  it('refuses other sites and text that is not an invite', () => {
    expect(parseInviteLink('https://evil.test/?join=g1', ORIGIN)).toEqual({
      ok: false,
      reason: 'other_site',
    });
    for (const text of ['', 'hello there', `${ORIGIN}/`, `${ORIGIN}/?join=`, 'what?join']) {
      expect(parseInviteLink(text, ORIGIN)).toEqual({ ok: false, reason: 'not_an_invite' });
    }
  });
});
