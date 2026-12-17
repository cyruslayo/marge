import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  createInboxItem,
  dedupeInboxItems,
  normalizeInboxUrl,
  computeContentHash,
  sanitizeSharedText,
  tryCreateInboxItem,
  DEFAULT_DEDUPE_WINDOW_MS,
  MAX_INBOX_TEXT_CHARS,
  type ShareInboxItem,
} from './inbox';

describe('sanitizeSharedText', () => {
  it('strips markup and removes script/style blocks whole', () => {
    expect(sanitizeSharedText('<p>Hello <b>world</b></p>')).toBe('Hello world');
    expect(sanitizeSharedText('<script>alert(1)</script>hello')).toBe('hello');
    expect(sanitizeSharedText('<style>body{color:red}</style>hello')).toBe('hello');
    expect(sanitizeSharedText('a <!-- comment --> b')).toBe('a b');
    expect(sanitizeSharedText('unclosed <b>bold')).toBe('unclosed bold');
    expect(sanitizeSharedText('trailing <script')).toBe('trailing');
  });

  it('keeps plain text (including lone comparison operators) intact', () => {
    expect(sanitizeSharedText('a < b and c > d')).toBe('a < b and c > d');
  });
});

describe('createInboxItem', () => {
  it('normalizes text, URL (fragment dropped), and assigns a deterministic id', () => {
    const item = createInboxItem({
      text: '  “quoted”\n   snippet ',
      url: 'HTTPS://Example.COM/Path#section',
      title: '<b>Title</b>',
      receivedAt: 1000,
    });
    expect(item.text).toBe('"quoted" snippet');
    expect(item.url).toBe('https://example.com/Path');
    expect(item.title).toBe('Title');
    expect(item.id).toBe(`inbox-${item.contentHash}`);
    expect(item.receivedAt).toBe(1000);
  });

  it('hash is stable under normalization-equivalent content', () => {
    const a = createInboxItem({ text: 'hello   world', url: 'https://example.com/a#x' });
    const b = createInboxItem({ text: 'hello\nworld', url: 'https://example.com/a#y' });
    const c = createInboxItem({ text: '\u201Chello world\u201D' });
    expect(a.contentHash).toBe(b.contentHash);
    expect(a.contentHash).not.toBe(c.contentHash);
    // Title does not affect identity.
    const d = createInboxItem({ text: 'hello world', url: 'https://example.com/a', title: 'other' });
    expect(d.contentHash).toBe(a.contentHash);
  });

  it('allows URL-only and text-only items, rejects empty ones atomically', () => {
    expect(createInboxItem({ url: 'https://example.com' }).text).toBe('');
    expect(createInboxItem({ text: 'hi' }).url).toBeNull();
    expect(tryCreateInboxItem({ text: '   \n ' })).toMatchObject({ ok: false, error: { code: 'empty' } });
    expect(tryCreateInboxItem({})).toMatchObject({ ok: false, error: { code: 'empty' } });
    expect(tryCreateInboxItem({ text: '<script>only script</script>' })).toMatchObject({
      ok: false,
      error: { code: 'empty' },
    });
    expect(() => createInboxItem({})).toThrow();
  });

  it('rejects unsafe URL schemes and malformed URLs', () => {
    const unsafe = [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'blob:https://example.com/123',
      'ftp://example.com/file',
      'vbscript:msgbox',
      '//example.com/protocol-relative',
      'https://user:pass@example.com/secret',
      'https://user@example.com/profile',
      'http://:pass@example.com/',
      'not a url',
      'https://exam ple.com/',
      'http:\\\\evil.example\\path',
    ];
    for (const url of unsafe) {
      expect(normalizeInboxUrl(url).ok, url).toBe(false);
      expect(tryCreateInboxItem({ text: 'x', url }).ok, url).toBe(false);
    }
    expect(normalizeInboxUrl('http://example.com/a?b=c#frag')).toEqual({
      ok: true,
      url: 'http://example.com/a?b=c',
    });
  });

  it('rejects URLs with embedded credentials as invalid_url', () => {
    for (const url of [
      'https://user:pass@example.com/secret',
      'https://user@example.com/profile',
      'https://:pass@example.com/',
    ]) {
      expect(normalizeInboxUrl(url), url).toEqual({
        ok: false,
        error: { code: 'invalid_url', message: 'URL must not contain credentials' },
      });
      expect(tryCreateInboxItem({ text: 'x', url }), url).toMatchObject({
        ok: false,
        error: { code: 'invalid_url' },
      });
    }
    // Valid URLs are unaffected: same canonical form and content hash.
    const item = createInboxItem({ text: 'hello world', url: 'https://example.com/a#frag' });
    expect(item.url).toBe('https://example.com/a');
    expect(item.contentHash).toBe(computeContentHash('v1\nhello world\nhttps://example.com/a'));
  });
  it('rejects oversized text, title, and URL atomically', () => {
    expect(
      tryCreateInboxItem({ text: 'x'.repeat(MAX_INBOX_TEXT_CHARS + 1) })
    ).toMatchObject({ ok: false, error: { code: 'text_too_large' } });
    expect(tryCreateInboxItem({ url: 'https://example.com/' + 'a'.repeat(2100) })).toMatchObject({
      ok: false,
      error: { code: 'url_too_large' },
    });
    expect(tryCreateInboxItem({ text: 'ok', title: 't'.repeat(201) })).toMatchObject({
      ok: false,
      error: { code: 'title_too_large' },
    });
  });
});

describe('dedupeInboxItems', () => {
  const at = (text: string, receivedAt: number | null) =>
    createInboxItem({ text, receivedAt });

  it('keeps the first occurrence inside the window and later repeats outside it', () => {
    const first = at('same', 0);
    const inside = at('same', DEFAULT_DEDUPE_WINDOW_MS - 1);
    const outside = at('same', DEFAULT_DEDUPE_WINDOW_MS + 1);
    const other = at('other', 0);
    const deduped = dedupeInboxItems([first, inside, other, outside]);
    expect(deduped.map((i) => i.id)).toEqual([first.id, other.id, outside.id]);
  });

  it('is idempotent and does not mutate its input', () => {
    const items = [at('a', 0), at('a', 1), at('b', 2), at('a', 10 * 60 * 1000 + 5)];
    const snapshot = items.map((i) => ({ ...i }));
    const once = dedupeInboxItems(items);
    expect(dedupeInboxItems(once)).toEqual(once);
    expect(items).toEqual(snapshot);
  });
});

describe('inbox properties', () => {
  it('dedupe is idempotent, order-preserving, and never keeps in-window duplicates', () => {
    const itemArb = fc
      .record({
        text: fc.constantFrom('alpha', 'beta', 'gamma', ' alpha ', 'ALPHA'),
        receivedAt: fc.constantFrom(0, 1000, 60_000, 700_000, 1_400_000),
      })
      .map(({ text, receivedAt }): ShareInboxItem => createInboxItem({ text, receivedAt }));

    fc.assert(
      fc.property(fc.array(itemArb, { minLength: 0, maxLength: 24 }), (items) => {
        const deduped = dedupeInboxItems(items);
        expect(dedupeInboxItems(deduped)).toEqual(deduped);
        expect(deduped.length).toBeLessThanOrEqual(items.length);

        // Subsequence: kept items appear in input order (by reference).
        let cursor = 0;
        for (const keptItem of deduped) {
          const found = items.indexOf(keptItem, cursor);
          expect(found).toBeGreaterThanOrEqual(cursor);
          cursor = found + 1;
        }

        // No two kept items share a hash within the dedupe window.
        for (let i = 0; i < deduped.length; i++) {
          for (let j = i + 1; j < deduped.length; j++) {
            if (deduped[i].contentHash === deduped[j].contentHash) {
              expect(Math.abs(deduped[i].receivedAt! - deduped[j].receivedAt!)).toBeGreaterThan(
                DEFAULT_DEDUPE_WINDOW_MS
              );
            }
          }
        }
      }),
      PBT_OPTIONS
    );
  });

  it('no complete HTML tag survives sanitization of arbitrary fragments', () => {
    const fragmentArb = fc.constantFrom(
      'hello', ' ', '<b>', '</b>', '<script>alert(1)</script>', '<script>', '</script>',
      '<img src=x onerror=alert(1)>', '<div class="x">', '</div>', '<<b>>', '<', '>', 'a < b',
      '<style>p{}</style>', '<!-- c -->', 'wor-\nld', '\u201Cq\u201D'
    );
    fc.assert(
      fc.property(fc.array(fragmentArb, { minLength: 0, maxLength: 12 }), (fragments) => {
        const sanitized = sanitizeSharedText(fragments.join(''));
        expect(sanitized).not.toMatch(/<\/?[a-zA-Z][^>]*>/);
        expect(sanitized.toLowerCase()).not.toContain('<script');
        expect(sanitized).not.toContain('onerror=');
      }),
      PBT_OPTIONS
    );
  });

  it('unsafe schemes are rejected and http/https accepted when well-formed', () => {
    const schemeArb = fc.constantFrom(
      'javascript', 'data', 'file', 'blob', 'ftp', 'vbscript', 'ws', 'wss', 'chrome', 'about'
    );
    fc.assert(
      fc.property(schemeArb, fc.stringOf(fc.constantFrom('a', 'b', '1', '/', ':'), { minLength: 0, maxLength: 10 }), (scheme, rest) => {
        expect(normalizeInboxUrl(`${scheme}://${rest}`).ok).toBe(false);
      }),
      PBT_OPTIONS
    );
    fc.assert(
      fc.property(
        fc.stringOf(fc.constantFrom('a', 'b', 'example', '.', '-'), { minLength: 1, maxLength: 12 }),
        (host) => {
          const trimmed = host.trim();
          if (trimmed.length === 0 || trimmed.includes('..')) return;
          const result = normalizeInboxUrl(`https://${trimmed}.com/path`);
          expect(result.ok).toBe(true);
        }
      ),
      PBT_OPTIONS
    );
  });
});