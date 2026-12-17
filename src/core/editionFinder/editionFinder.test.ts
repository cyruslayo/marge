import { describe, expect, it } from 'vitest';
import {
  buildCatalogQuery,
  canOfferOneClickDownload,
  decideAttachment,
  dedupeCandidates,
  rankEditionCandidates,
  sanitizeProviderUrl,
  selectSuggestedCandidate,
  summarizePreviewMatch,
  validateEditionFileMetadata,
} from './index';
import type {
  EditionCandidate,
  ReadingRecordRef,
} from './index';

function publicDomainCandidate(
  overrides: Partial<EditionCandidate> = {}
): EditionCandidate {
  return {
    id: 'cand-pd-1',
    title: 'Pride and Prejudice',
    authors: ['Jane Austen'],
    identifiers: [{ kind: 'isbn13', value: '9780141439518' }],
    source: 'gutenberg',
    format: 'epub',
    language: 'en',
    downloadable: true,
    license: {
      kind: 'public-domain',
      downloadAllowed: true,
      evidenceUrl: 'https://www.gutenberg.org/files/1342/1342-h/1342-h.htm',
    },
    providerUrl: 'https://www.gutenberg.org/ebooks/1342',
    ...overrides,
  };
}

const prideRecord: ReadingRecordRef = {
  title: 'Pride and Prejudice',
  author: 'Jane Austen',
  identifiers: [{ kind: 'isbn13', value: '9780141439518' }],
  language: 'en',
};

describe('license gate — examples', () => {
  it('offers one-click download for a public-domain candidate', () => {
    expect(canOfferOneClickDownload(publicDomainCandidate())).toBe(true);
  });

  it('keeps an in-copyright candidate link-only', () => {
    const candidate = publicDomainCandidate({
      downloadable: false,
      license: { kind: 'copyrighted', downloadAllowed: false },
    });
    expect(canOfferOneClickDownload(candidate)).toBe(false);
    // Even a provider claiming "downloadable" cannot override the license.
    expect(
      canOfferOneClickDownload(
        publicDomainCandidate({
          downloadable: true,
          license: { kind: 'copyrighted', downloadAllowed: true },
        })
      )
    ).toBe(false);
  });

  it('never offers download for unknown or missing licenses', () => {
    for (const license of [
      null,
      { kind: 'unknown', downloadAllowed: true },
      { kind: 'other', downloadAllowed: true },
      { kind: '', downloadAllowed: true },
      { kind: 'proprietary', downloadAllowed: true },
    ] as const) {
      expect(
        canOfferOneClickDownload(
          publicDomainCandidate({ license: license as never })
        )
      ).toBe(false);
    }
  });

  it('flips predictably when any single condition breaks', () => {
    const base = publicDomainCandidate();
    expect(canOfferOneClickDownload(base)).toBe(true);
    const broken: EditionCandidate[] = [
      { ...base, downloadable: false },
      {
        ...base,
        license: { kind: 'public-domain', downloadAllowed: false },
      },
      {
        ...base,
        license: { kind: 'all-rights-reserved', downloadAllowed: true },
      },
      { ...base, license: null },
      { ...base, source: '', provider: undefined },
      { ...base, providerUrl: 'http://www.gutenberg.org/ebooks/1342' },
      { ...base, id: '  ' },
      {
        ...base,
        license: {
          kind: 'author-direct',
          downloadAllowed: true,
          // evidenceUrl required for author-direct
        },
      },
    ];
    for (const candidate of broken) {
      expect(canOfferOneClickDownload(candidate)).toBe(false);
    }
    // ...and author-direct WITH https evidence is offered.
    expect(
      canOfferOneClickDownload({
        ...base,
        license: {
          kind: 'Author-Direct',
          downloadAllowed: true,
          evidenceUrl: 'https://example.com/permission-from-author',
        },
      })
    ).toBe(true);
  });
});

describe('sanitizeProviderUrl', () => {
  it('accepts https and strips fragments', () => {
    expect(sanitizeProviderUrl('https://example.com/title#reviews')).toBe(
      'https://example.com/title'
    );
    expect(sanitizeProviderUrl('  https://example.com/a?x=1  ')).toBe(
      'https://example.com/a?x=1'
    );
  });

  it('rejects unsafe schemes, credentials, controls, and odd hosts', () => {
    const rejected: unknown[] = [
      'http://example.com/title',
      'javascript:alert(1)',
      'data:text/html,hi',
      '//example.com/title',
      '/relative/path',
      'https://user:pass@example.com/title',
      'https://localhost/title',
      'https://example.local/title',
      'https://exa mple.com/title',
      'https://example.com/a\nb',
      'https://example.com\\title',
      '',
      '   ',
      null,
      undefined,
      42,
    ];
    for (const value of rejected) {
      expect(sanitizeProviderUrl(value)).toBeNull();
    }
  });
});

describe('validateEditionFileMetadata — examples', () => {
  it('accepts a well-formed epub at the size cap', () => {
    const result = validateEditionFileMetadata({
      mimeType: 'application/epub+zip',
      fileName: 'book.epub',
      sizeBytes: 100 * 1024 * 1024,
    });
    expect(result.accepted).toBe(true);
    expect(result.format).toBe('epub');
    expect(result.reason).toBe('ok');
  });

  it('rejects empty, negative, non-integer, and oversized files', () => {
    for (const sizeBytes of [0, -1, 1.5, Number.NaN]) {
      expect(
        validateEditionFileMetadata({ mimeType: 'application/pdf', sizeBytes })
          .accepted
      ).toBe(false);
    }
    expect(
      validateEditionFileMetadata({
        mimeType: 'application/pdf',
        sizeBytes: 100 * 1024 * 1024 + 1,
      }).reason
    ).toBe('size-too-large');
  });

  it('rejects mime/extension mismatches and unsupported formats', () => {
    expect(
      validateEditionFileMetadata({
        mimeType: 'application/pdf',
        extension: 'epub',
        sizeBytes: 10,
      }).reason
    ).toBe('mime-extension-mismatch');
    expect(
      validateEditionFileMetadata({
        mimeType: 'application/x-msdownload',
        sizeBytes: 10,
      }).reason
    ).toBe('unsupported-mime');
    expect(validateEditionFileMetadata({ sizeBytes: 10 }).reason).toBe(
      'missing-format'
    );
    expect(
      validateEditionFileMetadata({
        mimeType: 'text/plain; charset=utf-8',
        sizeBytes: 10,
      }).accepted
    ).toBe(true);
  });
});

describe('buildCatalogQuery — privacy projection', () => {
  it('projects only allowlisted, trimmed metadata and drops secrets', () => {
    const dirty = {
      title: '  Pride   and\nPrejudice  ',
      author: ' Jane Austen ',
      identifiers: [
        { kind: 'ISBN-13', value: '978-0-14-143951-8' },
        { kind: 'isbn13', value: '9780141439518' },
      ],
      language: 'EN_us',
      notes: 'SECRET-NOTE-TEXT',
      quotes: ['SECRET-QUOTED-TEXT'],
      progress: 0.37,
      readingHistory: ['SECRET-HISTORY'],
      circle: { id: 'circle-1', members: ['SECRET-MEMBER'] },
      memberInfo: 'SECRET-MEMBER-INFO',
      docHash: 'SECRET-HASH',
    };
    const query = buildCatalogQuery(dirty as unknown as ReadingRecordRef);
    expect(Object.keys(query).sort()).toEqual([
      'author',
      'identifiers',
      'language',
      'title',
    ]);
    expect(query.title).toBe('Pride and Prejudice');
    expect(query.author).toBe('Jane Austen');
    expect(query.language).toBe('en-us');
    expect(query.identifiers).toEqual([
      { kind: 'isbn13', value: '9780141439518' },
    ]);
    const serialized = JSON.stringify(query);
    expect(serialized).not.toContain('SECRET');
    expect(serialized).not.toContain('notes');
    expect(serialized).not.toContain('quotes');
  });

  it('drops empty fields and caps length', () => {
    const query = buildCatalogQuery({
      title: '   ',
      author: '',
      language: 'not a language!!',
    });
    expect(query).toEqual({});
    const long = buildCatalogQuery({ title: 'x'.repeat(5000) });
    expect(long.title).toHaveLength(500);
  });
});

describe('ranking — examples', () => {
  it('ranks a public-domain exact title+author match as strong', () => {
    const [ranked] = rankEditionCandidates(prideRecord, [
      publicDomainCandidate(),
    ]);
    expect(ranked?.tier).toBe('strong');
    expect(ranked?.identifierMatch).toBe(true);
    expect(ranked?.reasons).toContain('title-exact');
    expect(ranked?.reasons).toContain('author-match');
  });

  it('matches identifiers across ISBN-13 / ISBN-10 presentations', () => {
    const record: ReadingRecordRef = {
      title: 'Completely Different Words Here',
      identifiers: [{ kind: 'isbn13', value: '9780306406157' }],
    };
    const candidate = publicDomainCandidate({
      id: 'cand-isbn10',
      title: 'Nothing Alike At All',
      authors: [],
      identifiers: [{ kind: 'isbn10', value: '0306406152' }],
    });
    const [ranked] = rankEditionCandidates(record, [candidate]);
    expect(ranked?.identifierMatch).toBe(true);
    expect(ranked?.tier).toBe('strong');
    expect(ranked?.score).toBeGreaterThanOrEqual(50);
  });

  it('never makes same-title/different-author strong or suggested', () => {
    const record: ReadingRecordRef = { title: 'Emma', author: 'Jane Austen' };
    const candidate = publicDomainCandidate({
      id: 'cand-emma-other',
      title: 'Emma',
      authors: ['Charlotte Brontë'],
      identifiers: [],
    });
    const ranked = rankEditionCandidates(record, [candidate]);
    expect(ranked[0]?.authorStatus).toBe('different');
    expect(ranked[0]?.tier).not.toBe('strong');
    expect(ranked[0]?.score).toBeLessThanOrEqual(44);
    expect(selectSuggestedCandidate(ranked)).toBeNull();
  });

  it('caps title-only matches at possible', () => {
    const record: ReadingRecordRef = { title: 'Emma' };
    const candidate = publicDomainCandidate({
      id: 'cand-emma',
      title: 'Emma',
      authors: ['Jane Austen'],
      identifiers: [],
    });
    const [ranked] = rankEditionCandidates(record, [candidate]);
    expect(ranked?.tier).toBe('possible');
  });

  it('handles subtitles, initials, and diacritics', () => {
    const record: ReadingRecordRef = {
      title: 'Café del Mar: A Novel',
      author: 'J. R. R. Tolkien',
    };
    const candidate = publicDomainCandidate({
      id: 'cand-cafe',
      title: 'Cafe del Mar',
      authors: ['John Ronald Reuel Tolkien'],
      identifiers: [],
    });
    const [ranked] = rankEditionCandidates(record, [candidate]);
    expect(ranked?.tier).toBe('strong');
  });

  it('does not treat a one-character title as strong evidence', () => {
    const record: ReadingRecordRef = { title: 'A', author: 'Jane Austen' };
    const candidate = publicDomainCandidate({
      id: 'cand-a',
      title: 'A',
      authors: ['Jane Austen'],
      identifiers: [],
    });
    const [ranked] = rankEditionCandidates(record, [candidate]);
    expect(ranked?.tier).not.toBe('strong');
  });

  it('suggests only a unique strong candidate with a clear margin', () => {
    const record: ReadingRecordRef = {
      title: 'Wuthering Heights',
      identifiers: [{ kind: 'isbn13', value: '9780306406157' }],
    };
    const byId = publicDomainCandidate({
      id: 'cand-by-id',
      title: 'Unrelated Display Title',
      authors: [],
      identifiers: [{ kind: 'isbn10', value: '0306406152' }],
    });
    const byTitle = publicDomainCandidate({
      id: 'cand-by-title',
      title: 'Wuthering Heights',
      authors: [],
      identifiers: [],
    });
    const ranked = rankEditionCandidates(record, [byTitle, byId]);
    expect(ranked[0]?.candidate.id).toBe('cand-by-id');
    expect(selectSuggestedCandidate(ranked)?.candidate.id).toBe('cand-by-id');

    const twoStrong = rankEditionCandidates(record, [
      byId,
      publicDomainCandidate({
        id: 'cand-by-id-2',
        title: 'Another Display Title',
        authors: [],
        identifiers: [{ kind: 'isbn13', value: '9780306406157' }],
      }),
    ]);
    expect(twoStrong.filter((r) => r.tier === 'strong')).toHaveLength(2);
    expect(selectSuggestedCandidate(twoStrong)).toBeNull();
  });
});

describe('dedupeCandidates — examples', () => {
  it('merges by identifier and never upgrades an unlicensed member', () => {
    const licensed = publicDomainCandidate({ id: 'prov-a' });
    const unlicensed = publicDomainCandidate({
      id: 'prov-b',
      downloadable: false,
      license: null,
      identifiers: [{ kind: 'isbn13', value: '978-0141439518' }],
      description: 'A longer, richer description of this edition.',
    });
    const merged = dedupeCandidates([licensed, unlicensed]);
    expect(merged).toHaveLength(1);
    expect(canOfferOneClickDownload(merged[0] as EditionCandidate)).toBe(false);
    expect(merged[0]?.license).toBeNull();
    expect(merged[0]?.description).toContain('longer, richer');
  });

  it('merges two identically-licensed copies into an offerable candidate', () => {
    const a = publicDomainCandidate({ id: 'prov-a' });
    const b = publicDomainCandidate({
      id: 'prov-b',
      license: {
        kind: 'Public-Domain',
        downloadAllowed: true,
        // Same normalized valid evidence as `a`: unanimous, so it is kept.
        evidenceUrl:
          'https://www.gutenberg.org/files/1342/1342-h/1342-h.htm',
      },
    });
    const merged = dedupeCandidates([a, b]);
    expect(merged).toHaveLength(1);
    expect(canOfferOneClickDownload(merged[0] as EditionCandidate)).toBe(true);
    expect(merged[0]?.license?.evidenceUrl).toBe(
      'https://www.gutenberg.org/files/1342/1342-h/1342-h.htm'
    );
  });

  it('a member with unsafe evidence poisons the merge (no borrowed evidence)', () => {
    const a = publicDomainCandidate({ id: 'prov-a' });
    const b = publicDomainCandidate({
      id: 'prov-b',
      license: {
        kind: 'Public-Domain',
        downloadAllowed: true,
        evidenceUrl: 'http://unsafe.example.com/evidence',
      },
    });
    const merged = dedupeCandidates([a, b]);
    expect(merged).toHaveLength(1);
    // `b` fails the gate for its own evidence URL, so the group cannot
    // be offered even though `a` alone could be.
    expect(canOfferOneClickDownload(merged[0] as EditionCandidate)).toBe(false);
    expect(merged[0]?.downloadable).toBe(false);
    expect(merged[0]?.license?.evidenceUrl).toBeUndefined();
  });

  it('REGRESSION: author-direct evidence is never borrowed for another member URL', () => {
    // A is the richest member (long description) and carries the download
    // URL, but has NO evidence. B carries valid author-direct evidence.
    // Merging must not arm A's URL with B's evidence.
    const a: EditionCandidate = {
      id: 'same-1',
      title: 'Some Author-Direct Book',
      authors: ['An Author'],
      source: 'provider-x',
      format: 'epub',
      downloadable: true,
      license: { kind: 'author-direct', downloadAllowed: true },
      downloadUrl: 'https://evil.example/a.epub',
      description:
        'A deliberately long description that makes this member the richest one.',
    };
    const b: EditionCandidate = {
      id: 'same-1',
      title: 'Some Author-Direct Book',
      authors: ['An Author'],
      source: 'provider-x',
      format: 'epub',
      downloadable: true,
      license: {
        kind: 'author-direct',
        downloadAllowed: true,
        evidenceUrl: 'https://example.com/permission-from-author',
      },
      downloadUrl: 'https://example.com/b.epub',
    };
    expect(canOfferOneClickDownload(a)).toBe(false);
    expect(canOfferOneClickDownload(b)).toBe(true);

    const merged = dedupeCandidates([a, b]);
    expect(merged).toHaveLength(1);
    const result = merged[0] as EditionCandidate;
    // A's URL is still the merged URL (A won richness) ...
    expect(result.downloadUrl).toBe('https://evil.example/a.epub');
    // ... but B's evidence must not authorize it.
    expect(canOfferOneClickDownload(result)).toBe(false);
    expect(result.downloadable).toBe(false);
    expect(result.license?.evidenceUrl).toBeUndefined();
    expect(result.license?.downloadAllowed).toBe(false);
    // Order-independent and idempotent.
    expect(dedupeCandidates([b, a])).toEqual(merged);
    expect(dedupeCandidates(merged)).toEqual(merged);
  });
});

describe('decideAttachment — examples', () => {
  const goodPreview = {
    quoteHits: 8,
    totalQuotes: 10,
    documentHash: 'ABC123HASH',
  };

  it('requires confirmation before attaching a valid candidate', () => {
    const decision = decideAttachment({
      candidate: publicDomainCandidate(),
      previewMatch: goodPreview,
      userConfirmed: false,
    });
    expect(decision.action).toBe('confirm-required');
    expect(decision.reason).toBe('user-confirmation-required');
  });

  it('attaches only with confirmation + good preview + no conflict', () => {
    const decision = decideAttachment({
      candidate: publicDomainCandidate(),
      previewMatch: goodPreview,
      userConfirmed: true,
    });
    expect(decision.action).toBe('attach');
    expect(decision.documentHash).toBe('abc123hash');
  });

  it('needs a preview, reports already-linked, and rejects conflicts', () => {
    const candidate = publicDomainCandidate();
    expect(
      decideAttachment({ candidate, userConfirmed: true }).action
    ).toBe('preview-needed');
    expect(
      decideAttachment({
        candidate,
        previewMatch: goodPreview,
        userConfirmed: true,
        existingLinkedDocHash: 'abc123hash',
      }).action
    ).toBe('already-linked');
    const conflict = decideAttachment({
      candidate,
      previewMatch: goodPreview,
      userConfirmed: true,
      existingLinkedDocHash: 'someotherhash',
    });
    expect(conflict.action).toBe('reject');
    expect(conflict.reason).toBe('link-conflict');
  });

  it('rejects weak previews, unlicensed candidates, and unsafe URLs', () => {
    expect(
      decideAttachment({
        candidate: publicDomainCandidate(),
        previewMatch: { quoteHits: 1, totalQuotes: 10, documentHash: 'h1' },
        userConfirmed: true,
      }).reason
    ).toBe('preview-mismatch');

    expect(
      decideAttachment({
        candidate: publicDomainCandidate({
          downloadable: false,
          license: { kind: 'copyrighted', downloadAllowed: false },
        }),
        previewMatch: goodPreview,
        userConfirmed: true,
      }).reason
    ).toBe('license-not-allowed');

    expect(
      decideAttachment({
        candidate: publicDomainCandidate({
          providerUrl: 'http://www.gutenberg.org/ebooks/1342',
        }),
        previewMatch: goodPreview,
        userConfirmed: true,
      }).reason
    ).toBe('unsafe-provider-url');
  });

  it('summarizes preview quality honestly', () => {
    expect(summarizePreviewMatch({ quoteHits: 0, totalQuotes: 0 }).status).toBe(
      'no-quotes'
    );
    expect(summarizePreviewMatch({ quoteHits: 0, totalQuotes: 0 }).usable).toBe(
      false
    );
    expect(summarizePreviewMatch({ quoteHits: 9, totalQuotes: 10 }).status).toBe(
      'strong'
    );
    expect(summarizePreviewMatch({ quoteHits: 11, totalQuotes: 10 }).status).toBe(
      'invalid'
    );
  });
});