import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  CATALOG_QUERY_ALLOWED_FIELDS,
  DOWNLOADABLE_LICENSE_KINDS,
  MAX_CATALOG_QUERY_AUTHOR_LENGTH,
  MAX_CATALOG_QUERY_LANGUAGE_LENGTH,
  MAX_CATALOG_QUERY_TITLE_LENGTH,
  MAX_EDITION_FILE_SIZE_BYTES,
  buildCatalogQuery,
  canOfferOneClickDownload,
  decideAttachment,
  dedupeCandidates,
  isDownloadableLicenseKind,
  rankEditionCandidates,
  sanitizeProviderUrl,
  selectSuggestedCandidate,
  validateEditionFileMetadata,
} from './index';
import type {
  ConfidenceTier,
  DownloadableLicenseKind,
  EditionCandidate,
  EditionFileFormat,
  PreviewMatch,
  RankedEditionCandidate,
  ReadingRecordRef,
} from './index';

const letters = 'abcdefghijklmnopqrstuvwxyz'.split('');
const wordArb = fc.stringOf(fc.constantFrom(...letters), {
  minLength: 3,
  maxLength: 8,
});
const httpsUrlArb = fc
  .tuple(wordArb, wordArb)
  .map(([h, p]) => `https://${h}.com/${p}`);

function expectedCanOffer(c: EditionCandidate): boolean {
  if (!c.id.trim()) return false;
  if (c.downloadable !== true) return false;
  if (!c.license || c.license.downloadAllowed !== true) return false;
  const kind = c.license.kind.trim().toLowerCase();
  if (!isDownloadableLicenseKind(kind)) return false;
  const provider = (c.source.trim() || (c.provider ?? '').trim());
  if (!provider) return false;
  if (kind === 'author-direct') {
    if (sanitizeProviderUrl(c.license.evidenceUrl) === null) return false;
  }
  for (const u of [c.providerUrl, c.downloadUrl, c.license.evidenceUrl]) {
    if (u === undefined || u === null) continue;
    if (typeof u === 'string' && u.trim().length === 0) continue;
    if (sanitizeProviderUrl(u) === null) return false;
  }
  return true;
}

const licenseKindArb = fc.oneof(
  fc.constantFrom(...DOWNLOADABLE_LICENSE_KINDS),
  fc.constantFrom(
    'copyrighted',
    'all-rights-reserved',
    'unknown',
    'other',
    'proprietary',
    ''
  ),
  wordArb
);

const candidateArb: fc.Arbitrary<EditionCandidate> = fc.record({
  id: fc.oneof(
    fc.constant('cand-1'),
    fc.stringOf(fc.constantFrom(...letters, ...'0123456789-'.split('')), {
      minLength: 1,
      maxLength: 10,
    }),
    fc.constant(''),
    fc.constant('   ')
  ),
  title: wordArb,
  authors: fc.constant([]),
  source: fc.constantFrom('gutenberg', 'openlibrary', '', '   '),
  provider: fc.oneof(fc.constant(undefined), fc.constant('gutenberg')),
  format: fc.constant('epub'),
  downloadable: fc.boolean(),
  license: fc.oneof(
    fc.constant(null),
    fc.record({
      kind: licenseKindArb,
      downloadAllowed: fc.boolean(),
      evidenceUrl: fc.oneof(
        fc.constant(undefined),
        fc.constant('https://example.com/evidence'),
        fc.constant('http://example.com/evidence')
      ),
    })
  ),
  providerUrl: fc.oneof(
    fc.constant(undefined),
    fc.constant('https://example.com/book'),
    fc.constant('http://example.com/book'),
    fc.constant('javascript:alert(1)')
  ),
  downloadUrl: fc.oneof(
    fc.constant(undefined),
    fc.constant('https://example.com/dl.epub')
  ),
  identifiers: fc.constant([]),
});

function validCandidate(
  overrides: Partial<EditionCandidate> = {}
): EditionCandidate {
  return {
    id: 'cand-valid',
    title: 'Some Book Title',
    authors: ['Jane Austen'],
    identifiers: [],
    source: 'gutenberg',
    format: 'epub',
    downloadable: true,
    license: { kind: 'public-domain', downloadAllowed: true },
    providerUrl: 'https://example.com/book',
    ...overrides,
  };
}

describe('license gate — properties', () => {
  it('offers download iff every documented condition holds', () => {
    fc.assert(
      fc.property(candidateArb, (candidate) => {
        expect(canOfferOneClickDownload(candidate)).toBe(
          expectedCanOffer(candidate)
        );
      }),
      PBT_OPTIONS
    );
  });

  it('unknown or missing licenses are never downloadable, for any flags', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.record({
            kind: fc.oneof(
              fc.constantFrom('unknown', 'other', '???', ''),
              wordArb.filter((w) => !isDownloadableLicenseKind(w))
            ),
            downloadAllowed: fc.boolean(),
          })
        ),
        fc.boolean(),
        (license, downloadable) => {
          const candidate = validCandidate({
            downloadable,
            license: license as EditionCandidate['license'],
          });
          expect(canOfferOneClickDownload(candidate)).toBe(false);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('each single broken condition flips a valid offer off', () => {
    fc.assert(
      fc.property(fc.constantFrom(0, 1, 2, 3, 4, 5, 6), (mutation) => {
        const base = validCandidate();
        expect(canOfferOneClickDownload(base)).toBe(true);
        const broken: EditionCandidate[] = [
          { ...base, downloadable: false },
          {
            ...base,
            license: { kind: 'public-domain', downloadAllowed: false },
          },
          {
            ...base,
            license: { kind: 'unknown', downloadAllowed: true },
          },
          { ...base, license: null },
          { ...base, source: ' ', provider: undefined },
          { ...base, providerUrl: 'http://example.com/book' },
          {
            ...base,
            license: { kind: 'author-direct', downloadAllowed: true },
          },
        ];
        expect(
          canOfferOneClickDownload(broken[mutation] as EditionCandidate)
        ).toBe(false);
      }),
      PBT_OPTIONS
    );
  });

  it('every allowlisted kind (with author-direct evidence) is offered', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DOWNLOADABLE_LICENSE_KINDS),
        (kind: DownloadableLicenseKind) => {
          const candidate = validCandidate({
            license: {
              kind,
              downloadAllowed: true,
              evidenceUrl:
                kind === 'author-direct'
                  ? 'https://example.com/permission'
                  : undefined,
            },
          });
          expect(canOfferOneClickDownload(candidate)).toBe(true);
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('sanitizeProviderUrl — properties', () => {
  it('never accepts http URLs', () => {
    fc.assert(
      fc.property(wordArb, wordArb, (host, path) => {
        expect(sanitizeProviderUrl(`http://${host}.com/${path}`)).toBeNull();
      }),
      PBT_OPTIONS
    );
  });

  it('accepts well-formed https URLs unchanged', () => {
    fc.assert(
      fc.property(httpsUrlArb, (url) => {
        expect(sanitizeProviderUrl(url)).toBe(url);
      }),
      PBT_OPTIONS
    );
  });

  it('rejects URLs containing control characters', () => {
    fc.assert(
      fc.property(wordArb, (path) => {
        expect(
          sanitizeProviderUrl(`https://example.com/${path}\n${path}`)
        ).toBeNull();
        expect(
          sanitizeProviderUrl(`https://example.com/${path}\t${path}`)
        ).toBeNull();
      }),
      PBT_OPTIONS
    );
  });

  it('any accepted result is https, credential-free, and parseable', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (value) => {
        const result = sanitizeProviderUrl(value);
        if (result !== null) {
          const parsed = new URL(result);
          expect(parsed.protocol).toBe('https:');
          expect(parsed.username).toBe('');
          expect(parsed.password).toBe('');
        }
      }),
      PBT_OPTIONS
    );
  });
});

describe('validateEditionFileMetadata — properties', () => {
  const mimeToFormat: Record<string, EditionFileFormat> = {
    'application/epub+zip': 'epub',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'text/html': 'html',
  };

  it('accepts iff size is in range and mime/extension agree', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...Object.keys(mimeToFormat)),
        fc.constantFrom('epub', 'pdf', 'txt', 'html', 'xyz', ''),
        fc.integer({ min: -100, max: MAX_EDITION_FILE_SIZE_BYTES + 100000 }),
        (mimeType, extension, sizeBytes) => {
          const result = validateEditionFileMetadata({
            mimeType,
            extension: extension || undefined,
            sizeBytes,
          });
          const sizeOk =
            Number.isInteger(sizeBytes) &&
            sizeBytes > 0 &&
            sizeBytes <= MAX_EDITION_FILE_SIZE_BYTES;
          if (!sizeOk) {
            expect(result.accepted).toBe(false);
            return;
          }
          const extOk =
            !extension ||
            extension === mimeToFormat[mimeType] ||
            (mimeType === 'text/html' && extension === 'html');
          const expected = extOk && extension !== 'xyz';
          expect(result.accepted).toBe(expected);
          if (result.accepted) {
            expect(result.format).toBe(mimeToFormat[mimeType]);
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach((v) =>
      collectStrings(v, out)
    );
  }
}

describe('buildCatalogQuery — privacy properties', () => {
  it('never leaks arbitrary sensitive fields, whatever they contain', () => {
    fc.assert(
      fc.property(
        fc.stringOf(
          fc.constantFrom(...letters, ...' ABC-0123'.split('')),
          { minLength: 0, maxLength: 80 }
        ),
        fc.stringOf(fc.constantFrom(...letters), {
          minLength: 0,
          maxLength: 30,
        }),
        fc.array(
          fc.record({
            kind: fc.constantFrom('isbn13', 'ISBN-10', 'asin', 'oclc', 'doi'),
            value: fc.stringOf(
              fc.constantFrom(...'0123456789-xX '.split('')),
              { minLength: 0, maxLength: 20 }
            ),
          }),
          { maxLength: 6 }
        ),
        fc.oneof(
          fc.constant(undefined),
          fc.constantFrom('en', 'EN-US', 'pt_BR', 'english please', '', 'x')
        ),
        fc.stringMatching(/^SECRET[A-Z0-9]{4,10}$/),
        (title, author, identifiers, language, secret) => {
          const dirty = {
            title,
            author,
            identifiers,
            language,
            notes: secret,
            quotes: [secret],
            progress: secret,
            readingHistory: [secret],
            circle: { members: [secret] },
            memberInfo: secret,
            docHash: secret,
            highlights: [{ body: secret }],
          };
          const query = buildCatalogQuery(
            dirty as unknown as ReadingRecordRef
          );

          for (const key of Object.keys(query)) {
            expect(CATALOG_QUERY_ALLOWED_FIELDS).toContain(
              key as (typeof CATALOG_QUERY_ALLOWED_FIELDS)[number]
            );
          }
          const strings: string[] = [];
          collectStrings(query, strings);
          const joined = strings.join(' ');
          expect(joined).not.toContain(secret);
          expect(joined).not.toContain('SECRET');
          for (const s of strings) {
            expect(/[\u0000-\u001f\u007f]/.test(s)).toBe(false);
          }
          if (query.title !== undefined) {
            expect(query.title.length).toBeLessThanOrEqual(
              MAX_CATALOG_QUERY_TITLE_LENGTH
            );
          }
          if (query.author !== undefined) {
            expect(query.author.length).toBeLessThanOrEqual(
              MAX_CATALOG_QUERY_AUTHOR_LENGTH
            );
          }
          if (query.language !== undefined) {
            expect(query.language.length).toBeLessThanOrEqual(
              MAX_CATALOG_QUERY_LANGUAGE_LENGTH
            );
            expect(query.language).toBe(query.language.toLowerCase());
          }
          if (query.identifiers) {
            const keys = query.identifiers.map(
              (i) => `${i.kind}:${i.value}`
            );
            expect(new Set(keys).size).toBe(keys.length);
            const sorted = [...query.identifiers].sort((a, b) =>
              a.kind === b.kind
                ? a.value < b.value
                  ? -1
                  : 1
                : a.kind < b.kind
                  ? -1
                  : 1
            );
            expect(query.identifiers).toEqual(sorted);
          }
          // Deterministic: same input, same projection.
          expect(buildCatalogQuery(dirty as unknown as ReadingRecordRef)).toEqual(
            query
          );
        }
      ),
      PBT_OPTIONS
    );
  });

  it('caps over-long titles at the documented maximum', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: MAX_CATALOG_QUERY_TITLE_LENGTH + 1, max: 5000 }),
        (n) => {
          const query = buildCatalogQuery({
            title: 'a'.repeat(n),
            author: 'b'.repeat(1000),
          });
          expect(query.title).toHaveLength(MAX_CATALOG_QUERY_TITLE_LENGTH);
          expect(query.author).toHaveLength(MAX_CATALOG_QUERY_AUTHOR_LENGTH);
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('ranking — safety properties', () => {
  it('an identifier match outranks a title-only match', () => {
    fc.assert(
      fc.property(
        fc.stringOf(fc.constantFrom(...letters), {
          minLength: 3,
          maxLength: 8,
        }),
        (suffix) => {
          const record: ReadingRecordRef = {
            title: `recordtitle${suffix}`,
            identifiers: [{ kind: 'isbn13', value: '9780306406157' }],
          };
          const byTitle = validCandidate({
            id: 'cand-title',
            title: `recordtitle${suffix}`,
            authors: [],
            identifiers: [],
          });
          const byId = validCandidate({
            id: 'cand-id',
            title: `differenttitle${suffix}`,
            authors: [],
            identifiers: [{ kind: 'isbn10', value: '0306406152' }],
          });
          const ranked = rankEditionCandidates(record, [byTitle, byId]);
          expect(ranked[0]?.candidate.id).toBe('cand-id');
          expect(ranked[0]?.tier).toBe('strong');
          expect(ranked[0]?.score).toBeGreaterThan(
            ranked[1]?.score as number
          );
          expect(ranked[1]?.tier).toBe('possible');
        }
      ),
      PBT_OPTIONS
    );
  });

  it('a clearly different author is never strong or auto-suggested', () => {
    const distinctArb = fc
      .tuple(wordArb, wordArb)
      .filter(
        ([a, b]) =>
          a !== b &&
          a !== 'author' &&
          a !== 'writer' &&
          b !== 'author' &&
          b !== 'writer'
      );
    fc.assert(
      fc.property(distinctArb, ([a, b]) => {
        const record: ReadingRecordRef = {
          title: 'Shared Exact Title',
          author: `Author ${a}`,
        };
        const candidate = validCandidate({
          id: 'cand-diff-author',
          title: 'Shared Exact Title',
          authors: [`Writer ${b}`],
          identifiers: [],
        });
        const ranked = rankEditionCandidates(record, [candidate]);
        expect(ranked[0]?.authorStatus).toBe('different');
        expect(ranked[0]?.tier).not.toBe('strong');
        expect(ranked[0]?.score).toBeLessThanOrEqual(44);
        expect(selectSuggestedCandidate(ranked)).toBeNull();
      }),
      PBT_OPTIONS
    );
  });

  it('tiny titles never yield strong', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('', ' ', 'A', '!', 'I', 'a'),
        fc.boolean(),
        (title, withAuthor) => {
          const record: ReadingRecordRef = {
            title,
            ...(withAuthor ? { author: 'Jane Austen' } : {}),
          };
          const candidate = validCandidate({
            id: 'cand-tiny',
            title,
            authors: withAuthor ? ['Jane Austen'] : [],
            identifiers: [],
          });
          const ranked = rankEditionCandidates(record, [candidate]);
          expect(ranked[0]?.tier).not.toBe('strong');
        }
      ),
      PBT_OPTIONS
    );
  });

  it('ranking is permutation-invariant with id tie-breaking', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 99 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (numbers) => {
          const unique = [...new Set(numbers)];
          const record: ReadingRecordRef = {
            title: 'Shared Title Words',
            author: 'Jane Austen',
          };
          const candidates = unique.map((n) =>
            validCandidate({
              id: `cand-${n}`,
              title: 'Shared Title Words',
              authors: ['Jane Austen'],
              identifiers: [],
              downloadable: false,
              license: null,
            })
          );
          const forward = rankEditionCandidates(record, candidates);
          const reversed = rankEditionCandidates(record, [
            ...candidates,
          ].reverse());
          const byIdDesc = rankEditionCandidates(record, [
            ...candidates,
          ].sort((x, y) => (x.id < y.id ? 1 : -1)));
          expect(reversed).toEqual(forward);
          expect(byIdDesc).toEqual(forward);
          expect(forward.map((r) => r.candidate.id)).toEqual(
            [...unique.map((n) => `cand-${n}`)].sort()
          );
          // All scores tie, so the order is purely the id tie-break.
          const scores = forward.map((r) => r.score);
          expect(new Set(scores).size).toBe(1);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('a suggestion implies unique strong candidate with margin', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            score: fc.integer({ min: 0, max: 100 }),
            tier: fc.constantFrom('strong', 'possible', 'manual'),
          }),
          { maxLength: 5 }
        ),
        (specs) => {
          const ranked: RankedEditionCandidate[] = specs.map((s, i) => ({
            candidate: validCandidate({ id: `cand-${i}` }),
            score: s.score,
            tier: s.tier as ConfidenceTier,
            reasons: [],
            identifierMatch: false,
            titleSimilarity: 0,
            authorStatus: 'missing',
          }));
          const suggested = selectSuggestedCandidate(ranked);
          if (suggested !== null) {
            expect(ranked[0]).toBe(suggested);
            expect(suggested.tier).toBe('strong');
            expect(
              ranked.filter((r) => r.tier === 'strong')
            ).toHaveLength(1);
            const runnerUp = ranked[1];
            if (runnerUp) {
              expect(suggested.score - runnerUp.score).toBeGreaterThanOrEqual(
                15
              );
            }
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});

function templateCandidate(variant: number): EditionCandidate {
  if (variant === 0) {
    return {
      id: 'prov-a',
      title: 'Pride and Prejudice',
      authors: ['Jane Austen'],
      identifiers: [{ kind: 'isbn13', value: '9780141439518' }],
      source: 'gutenberg',
      format: 'epub',
      language: 'en',
      downloadable: true,
      license: { kind: 'public-domain', downloadAllowed: true },
      providerUrl: 'https://example.com/a',
      description: 'short',
    };
  }
  if (variant === 1) {
    return {
      id: 'prov-b',
      title: 'Pride and Prejudice',
      authors: ['Jane Austen'],
      identifiers: [{ kind: 'isbn-13', value: '978-0-14-143951-8' }],
      source: 'openlibrary',
      format: 'epub',
      downloadable: true,
      license: {
        kind: 'Public-Domain',
        downloadAllowed: true,
        evidenceUrl: 'https://example.com/evidence',
      },
      providerUrl: 'https://example.com/b',
      coverUrl: 'https://example.com/cover.jpg',
      description: 'a considerably longer and richer description',
      matchConfidence: 0.9,
    };
  }
  return {
    id: 'prov-c',
    title: 'Other Book Entirely',
    authors: ['Someone Else'],
    identifiers: [{ kind: 'isbn13', value: '9780306406157' }],
    source: 'bookseller',
    format: 'pdf',
    downloadable: true,
    license: {
      kind: 'cc-by',
      downloadAllowed: true,
      evidenceUrl: 'https://example.com/cc',
    },
    providerUrl: 'http://unsafe.example.com/c',
  };
}

describe('dedupeCandidates — algebra properties', () => {
  it('is idempotent, order-independent, and non-mutating', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 8 }),
        (variants) => {
          const input = variants.map(templateCandidate);
          const snapshot = JSON.stringify(input);
          const once = dedupeCandidates(input);
          expect(JSON.stringify(input)).toBe(snapshot);
          const twice = dedupeCandidates(once);
          expect(twice).toEqual(once);
          const reversed = dedupeCandidates([...input].reverse());
          expect(reversed).toEqual(once);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('conservative merge: one bad member poisons one-click download', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(0, 1, 2, 3),
        (badKind) => {
          const good = templateCandidate(1);
          const badVariants: EditionCandidate[] = [
            { ...templateCandidate(0), license: null, downloadable: false },
            {
              ...templateCandidate(0),
              license: { kind: 'cc-by', downloadAllowed: true },
            },
            {
              ...templateCandidate(0),
              license: { kind: 'public-domain', downloadAllowed: false },
            },
            {
              ...templateCandidate(0),
              license: { kind: 'public-domain', downloadAllowed: true },
              downloadable: false,
            },
          ];
          const merged = dedupeCandidates([
            good,
            badVariants[badKind] as EditionCandidate,
          ]);
          expect(merged).toHaveLength(1);
          expect(merged[0]?.downloadable).toBe(false);
          expect(canOfferOneClickDownload(merged[0] as EditionCandidate)).toBe(
            false
          );
        }
      ),
      PBT_OPTIONS
    );
  });

  it('two identically licensed copies merge into an offerable candidate', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DOWNLOADABLE_LICENSE_KINDS),
        (kind: DownloadableLicenseKind) => {
          const make = (id: string): EditionCandidate => ({
            ...templateCandidate(0),
            id,
            identifiers: [{ kind: 'isbn13', value: '9780141439518' }],
            license: {
              kind,
              downloadAllowed: true,
              evidenceUrl: 'https://example.com/evidence',
            },
          });
          const merged = dedupeCandidates([make('prov-a'), make('prov-b')]);
          expect(merged).toHaveLength(1);
          expect(canOfferOneClickDownload(merged[0] as EditionCandidate)).toBe(
            true
          );
        }
      ),
      PBT_OPTIONS
    );
  });

  it('author-direct groups: no borrowed evidence (mixed evidence, varying richness)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            evidence: fc.constantFrom<'same' | 'other' | 'missing' | 'unsafe'>(
              'same',
              'other',
              'missing',
              'unsafe'
            ),
            descriptionLength: fc.integer({ min: 0, max: 80 }),
            host: wordArb,
            downloadable: fc.boolean(),
            downloadAllowed: fc.boolean(),
          }),
          { minLength: 1, maxLength: 5 }
        ),
        (specs) => {
          const evidenceByKind = {
            same: 'https://example.com/permission',
            other: 'https://example.com/other-permission',
            unsafe: 'http://example.com/permission',
            missing: undefined,
          } as const;
          const members: EditionCandidate[] = specs.map((s) => ({
            id: 'group-1',
            title: 'Group Book',
            authors: ['An Author'],
            source: 'provider-x',
            format: 'epub',
            downloadable: s.downloadable,
            license: {
              kind: 'author-direct',
              downloadAllowed: s.downloadAllowed,
              evidenceUrl: evidenceByKind[s.evidence],
            },
            downloadUrl: `https://${s.host}.example/dl.epub`,
            description: 'x'.repeat(s.descriptionLength),
          }));
          const merged = dedupeCandidates(members);
          expect(merged).toHaveLength(1);
          const result = merged[0] as EditionCandidate;

          const everyPasses = members.every((m) =>
            canOfferOneClickDownload(m)
          );
          const evidences = members.map((m) =>
            sanitizeProviderUrl(m.license?.evidenceUrl)
          );
          const unanimousEvidence = evidences.every(
            (e) => e !== null && e === evidences[0]
          );

          // Core anti-upgrade invariant: the merged candidate may be
          // offered only if EVERY member passes the gate for its own URL
          // and all members carry the same normalized valid evidence.
          if (!everyPasses || !unanimousEvidence) {
            expect(canOfferOneClickDownload(result)).toBe(false);
            expect(result.downloadable).toBe(false);
          }
          expect(canOfferOneClickDownload(result)).toBe(
            everyPasses && unanimousEvidence
          );

          // Still order-independent and idempotent.
          expect(dedupeCandidates([...members].reverse())).toEqual(merged);
          expect(dedupeCandidates(merged)).toEqual(merged);
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('decideAttachment — properties', () => {
  type PreviewKind =
    | 'none'
    | 'good'
    | 'weak'
    | 'zeroquotes'
    | 'nohash'
    | 'invalidcounts';

  it('attach happens only with confirmation + usable preview + license + no conflict', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<PreviewKind>(
          'none',
          'good',
          'weak',
          'zeroquotes',
          'nohash',
          'invalidcounts'
        ),
        fc.constantFrom('none', 'same', 'different'),
        fc.boolean(),
        (licenseValid, httpsProvider, previewKind, existingKind, confirmed) => {
          const candidate = validCandidate({
            downloadable: licenseValid,
            license: licenseValid
              ? { kind: 'public-domain', downloadAllowed: true }
              : { kind: 'copyrighted', downloadAllowed: false },
            providerUrl: httpsProvider
              ? 'https://example.com/book'
              : 'http://example.com/book',
          });
          const previewByKind: Record<PreviewKind, PreviewMatch | undefined> = {
            none: undefined,
            good: { quoteHits: 8, totalQuotes: 10, documentHash: 'ABC123' },
            weak: { quoteHits: 1, totalQuotes: 10, documentHash: 'ABC123' },
            zeroquotes: {
              quoteHits: 0,
              totalQuotes: 0,
              documentHash: 'ABC123',
            },
            nohash: { quoteHits: 8, totalQuotes: 10 },
            invalidcounts: {
              quoteHits: 11,
              totalQuotes: 10,
              documentHash: 'ABC123',
            },
          };
          const previewMatch = previewByKind[previewKind];
          const existingLinkedDocHash =
            existingKind === 'none'
              ? undefined
              : existingKind === 'same'
                ? 'abc123'
                : 'other999';

          const decision = decideAttachment({
            candidate,
            previewMatch,
            userConfirmed: confirmed,
            existingLinkedDocHash,
          });

          // Expected action, following the documented precedence.
          const previewHash = previewMatch?.documentHash?.toLowerCase();
          let expected: string;
          if (existingLinkedDocHash && previewHash) {
            expected =
              existingLinkedDocHash === previewHash
                ? 'already-linked'
                : 'reject';
          } else if (!httpsProvider) {
            expected = 'reject';
            expect(decision.reason).toBe('unsafe-provider-url');
          } else if (!licenseValid) {
            expected = 'reject';
          } else if (previewKind === 'none' || previewKind === 'nohash') {
            expected = 'preview-needed';
          } else if (previewKind !== 'good') {
            expected = 'reject';
          } else if (!confirmed) {
            expected = 'confirm-required';
          } else {
            expected = 'attach';
          }
          expect(decision.action).toBe(expected);

          if (decision.action === 'attach') {
            expect(canOfferOneClickDownload(candidate)).toBe(true);
            expect(confirmed).toBe(true);
            expect(previewKind).toBe('good');
            expect(existingKind).toBe('none');
            expect(decision.documentHash).toBe('abc123');
          }
          // Non-https provider URLs are rejected outright, confirmation or not.
          if (!httpsProvider && decision.action !== 'already-linked') {
            expect(decision.action).not.toBe('attach');
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});