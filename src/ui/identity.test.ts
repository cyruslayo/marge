// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  defaultProfileColor,
  getClientUserId,
  getOwnUserIds,
  getProfile,
  PROFILE_COLORS,
  setProfile,
} from '../workers/syncClient';
import { getAuthorMeta } from './readerHelpers';

describe('reader identity', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('keeps the same id across calls and across new tabs (localStorage)', () => {
    const first = getClientUserId();
    expect(first).toMatch(/^reader-[0-9a-f]{8}$/);
    expect(window.localStorage.getItem('marge:user-id')).toBe(first);

    // A "new tab" has an empty sessionStorage but the same localStorage.
    window.sessionStorage.clear();
    expect(getClientUserId()).toBe(first);
  });

  it('migrates an id from sessionStorage when localStorage is empty', () => {
    window.sessionStorage.setItem('marge:user-id', 'reader-legacy1');
    expect(getClientUserId()).toBe('reader-legacy1');
    expect(window.localStorage.getItem('marge:user-id')).toBe('reader-legacy1');
  });

  it('keeps an existing localStorage id over a sessionStorage value', () => {
    window.localStorage.setItem('marge:user-id', 'reader-stable');
    window.sessionStorage.setItem('marge:user-id', 'reader-other');
    expect(getClientUserId()).toBe('reader-stable');
  });

  it('appends every id used to marge:own-user-ids', () => {
    const id = getClientUserId();
    expect(getOwnUserIds()).toContain(id);

    window.localStorage.setItem('marge:user-id', 'reader-second');
    expect(getClientUserId()).toBe('reader-second');
    expect(getOwnUserIds()).toEqual([id, 'reader-second']);
  });

  it('round-trips a profile through localStorage', () => {
    expect(getProfile()).toBeNull();
    setProfile({ display_name: '  Ada Lovelace  ', color: PROFILE_COLORS[2] });
    expect(getProfile()).toEqual({ display_name: 'Ada Lovelace', color: PROFILE_COLORS[2] });
    expect(JSON.parse(window.localStorage.getItem('marge:profile') ?? 'null')).toEqual({
      display_name: 'Ada Lovelace',
      color: PROFILE_COLORS[2],
    });
  });

  it('truncates profile names to 40 characters', () => {
    setProfile({ display_name: 'x'.repeat(60), color: PROFILE_COLORS[0] });
    expect(getProfile()?.display_name).toHaveLength(40);
  });

  it('returns null for invalid JSON or unusable profile records', () => {
    window.localStorage.setItem('marge:profile', '{not json');
    expect(getProfile()).toBeNull();

    window.localStorage.setItem('marge:profile', JSON.stringify({ display_name: '   ', color: '#000000' }));
    expect(getProfile()).toBeNull();

    window.localStorage.setItem('marge:profile', JSON.stringify(42));
    expect(getProfile()).toBeNull();
  });

  it('falls back to the first palette colour when the stored colour is invalid', () => {
    window.localStorage.setItem(
      'marge:profile',
      JSON.stringify({ display_name: 'Ada', color: 'javascript:alert(1)' })
    );
    expect(getProfile()).toEqual({ display_name: 'Ada', color: PROFILE_COLORS[0] });
  });

  it('picks a deterministic default colour from the palette', () => {
    const color = defaultProfileColor('reader-abc12345');
    expect(PROFILE_COLORS).toContain(color);
    expect(defaultProfileColor('reader-abc12345')).toBe(color);
  });
});

describe('getAuthorMeta', () => {
  const roster = {
    'reader-xyz': { display_name: 'Grace', color: '#047857' },
    'reader-blank': { display_name: '   ', color: '#0369a1' },
    'reader-you': { display_name: 'Someone Else', color: '#be123c' },
  };

  it('uses the roster name and derives colours from the roster hex', () => {
    const meta = getAuthorMeta('reader-xyz', roster);
    expect(meta.name).toBe('Grace');
    expect(meta.color).toBe('#047857');
    expect(meta.underlineColor).toBe('rgba(4, 120, 87, 0.65)');
    expect(meta.badgeStyle?.color).toBe('#047857');
    expect(meta.badgeStyle?.backgroundColor).toBe('rgba(4, 120, 87, 0.12)');
  });

  it('ignores roster entries with an empty name', () => {
    const meta = getAuthorMeta('reader-blank', roster);
    expect(meta.name).toBe('reader-blank');
    expect(meta.color).toBeUndefined();
  });

  it('presets win over the roster', () => {
    const meta = getAuthorMeta('reader-you', roster);
    expect(meta.name).toBe('You');
    expect(meta.underlineColor).toBe('rgba(217, 119, 6, 0.72)');
    expect(meta.color).toBeUndefined();
  });

  it('keeps the fallback behaviour without a roster entry', () => {
    expect(getAuthorMeta('friend-clara').name).toBe('Clara');
    const unknown = getAuthorMeta('reader-unknown1');
    expect(unknown.name).toBe('reader-unknown1');
    expect(unknown.accentClass).toMatch(/^text-(violet|rose)-900$/);
    expect(getAuthorMeta('reader-unknown1', roster)).toEqual(unknown);
  });

  it('shows the local profile for the reader\u2019s own note ids', () => {
    window.localStorage.clear();
    const id = getClientUserId();
    setProfile({ display_name: 'Maya Lin', color: PROFILE_COLORS[0] });
    const meta = getAuthorMeta(id);
    expect(meta.name).toBe('Maya Lin');
    expect(meta.color).toBe(PROFILE_COLORS[0]);
    expect(meta.badgeStyle?.color).toBe(PROFILE_COLORS[0]);
  });
});
