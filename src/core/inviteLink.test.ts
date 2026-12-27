import { describe, expect, it } from 'vitest';
import { invitePath, MAX_INVITE_LINE, parseInviteLink, readInvite, stripInviteFromHash } from './inviteLink';

const ORIGIN = 'https://marge.test';
const KEY = 'AbC-_'.repeat(9);

describe('invite links', () => {
  it('round-trips the group, token and key', () => {
    const invite = { groupId: 'a b&c', token: 't/1', keyB64: KEY };
    expect(parseInviteLink(ORIGIN + invitePath(invite), ORIGIN)).toEqual({ ok: true, invite });
  });

  it('carries who it is from where no server sees it, even when it ends in a full stop', () => {
    const personal = { from: 'Adaọra & Co', book: 'Purple Hibiscus', line: 'You’ll cry. I did.' };
    const invite = { groupId: 'g1', token: 'tok', keyB64: KEY, personal };
    const link = ORIGIN + invitePath(invite);
    expect(link.split('#')[0]).toBe(`${ORIGIN}/?join=g1&t=tok`);
    expect(parseInviteLink(`Come and read!\n${link}`, ORIGIN)).toEqual({ ok: true, invite });
  });

  it('keeps the greeting short and plain, and drops one without a name', () => {
    const read = (hash: string) => readInvite({ search: '?join=g1', hash })?.personal;
    expect(read(`#from=Ada&book=B&line=${'x'.repeat(500)}`)?.line).toHaveLength(MAX_INVITE_LINE);
    expect(read('#from=A%0Ada%E2%80%AE&book=B')).toEqual({ from: 'A da', book: 'B', line: null });
    expect(read('#from=Ada&book=B&line=For+us+👩\u200d👧')?.line).toBe('For us 👩\u200d👧');
    expect(read('#from=+&book=B')).toBeUndefined();
    expect(read('#k=x')).toBeUndefined();
  });

  it('leaves nothing of an answered invite in the address', () => {
    expect(stripInviteFromHash(`#k=${KEY}&from=Ada&book=B&line=C`)).toBe('');
    expect(stripInviteFromHash('#read/abc')).toBe('#read/abc');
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
