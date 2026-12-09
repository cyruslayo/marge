import { describe, expect, it } from 'vitest';
import { extractMentions, matchMentionedMembers } from './mentions';

describe('extractMentions', () => {
  it('extracts @handles and ignores email addresses', () => {
    const text = 'Mail ada@example.com or ping @Bola and @ada.';
    expect(extractMentions(text)).toEqual(['Bola', 'ada']);
  });

  it('deduplicates case-insensitively while keeping the first casing', () => {
    expect(extractMentions('@Ada @bola @ADA @Bola!')).toEqual(['Ada', 'bola']);
  });

  it('returns nothing for empty text, lone @ symbols, or punctuation', () => {
    expect(extractMentions('')).toEqual([]);
    expect(extractMentions('@ and @@ and .@.')).toEqual([]);
  });

  it('does not treat the domain of an email as a mention', () => {
    expect(extractMentions('ada@example.com')).toEqual([]);
    expect(extractMentions('write to reader.name@mail.co')).toEqual([]);
  });

  it('stops handles before trailing punctuation', () => {
    expect(extractMentions('Thanks @Ada.')).toEqual(['Ada']);
    expect(extractMentions('@bola, @chidi!')).toEqual(['bola', 'chidi']);
  });
});

describe('matchMentionedMembers', () => {
  const members = [
    { user_id: 'u1', display_name: 'Ada Lovelace' },
    { user_id: 'u2', display_name: 'Bola' },
    { user_id: 'u3', display_name: 'Chidi Okonkwo' },
    { user_id: 'u4', display_name: null },
  ];

  it('matches first words case-insensitively', () => {
    expect(matchMentionedMembers('@ada and @BOLA', members).map((m) => m.user_id)).toEqual([
      'u1',
      'u2',
    ]);
  });

  it('matches a full name containing a space', () => {
    expect(
      matchMentionedMembers('Loved this, @Chidi Okonkwo!', members).map((m) => m.user_id)
    ).toEqual(['u3']);
  });

  it('does not match partial names', () => {
    expect(matchMentionedMembers('@Ad @Adah @Bol', members)).toEqual([]);
  });

  it('ignores emails and members without a display name', () => {
    expect(matchMentionedMembers('ada@example.com wrote this', members)).toEqual([]);
  });

  it('returns each member once even when mentioned repeatedly', () => {
    expect(
      matchMentionedMembers('@Ada @ada Lovelace @ADA', members).map((m) => m.user_id)
    ).toEqual(['u1']);
  });

  it('handles empty input and an empty roster', () => {
    expect(matchMentionedMembers('', members)).toEqual([]);
    expect(matchMentionedMembers('@ada', [])).toEqual([]);
  });
});
