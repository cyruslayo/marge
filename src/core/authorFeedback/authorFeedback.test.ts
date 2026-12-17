import { describe, expect, it } from 'vitest';
import { normalizeText } from '../textNormalize';
import type { CanonicalDocument } from '../types';
import {
  aggregatePromptResponses,
  assembleRevisionDigest,
  authorize,
  canRespondToPrompt,
  canViewDigest,
  canViewPrompt,
  canViewResponse,
  canViewTriageAggregates,
  clusterPromptResponses,
  createReaderFeedbackRecord,
  editDigest,
  isBlockUnlockedForReader,
  markDigestStale,
  migratePassagePrompt,
  publishRevisionDigest,
  transitionReaderFeedback,
  validateDigestGrounding,
  type AuthorizationContext,
  type PassagePrompt,
  type PromptResponse,
} from './index';

function makeDoc(hash: string, texts: string[]): CanonicalDocument {
  return {
    cts_hash: hash,
    shingle_signature: [1],
    title: 'Draft',
    total_blocks: texts.length,
    blocks: texts.map((text, i) => ({
      block_index: i,
      text,
      normalized_text: normalizeText(text),
      chapter_index: 0,
      kind: 'paragraph',
    })),
  };
}

function anchorOf(
  doc: CanonicalDocument,
  blockIndex: number,
  exact: string
): PassagePrompt['anchor'] {
  const text = doc.blocks[blockIndex].text;
  const start = text.indexOf(exact);
  const end = start + exact.length;
  return {
    blockIndex,
    start,
    end,
    exact,
    prefix: text.slice(Math.max(0, start - 32), start),
    suffix: text.slice(end, end + 32),
  };
}

function makePrompt(doc: CanonicalDocument, blockIndex: number, exact: string): PassagePrompt {
  return {
    id: 'prompt-1',
    groupId: 'g1',
    revisionId: 'r1',
    anchor: anchorOf(doc, blockIndex, exact),
    question: 'Did this land?',
    responseType: 'single_choice',
    options: ['yes', 'no'],
    required: true,
    status: 'open',
  };
}

const authorCtx: AuthorizationContext = {
  actor: { userId: 'author-1', role: 'author' },
  groupId: 'g1',
  membershipStatus: 'active',
};
const hostCtx: AuthorizationContext = {
  actor: { userId: 'host-1', role: 'host' },
  groupId: 'g1',
  membershipStatus: 'active',
};
function memberCtx(userId: string): AuthorizationContext {
  return {
    actor: { userId, role: 'member' },
    groupId: 'g1',
    membershipStatus: 'active',
  };
}

describe('passage prompt migration', () => {
  it('maps a prompt across a normal revision and verifies the new anchor', () => {
    const v1 = makeDoc('v1', [
      'Rain over the harbor.',
      'Elena opened the oak door slowly.',
      'An epilogue follows.',
    ]);
    const prompt = makePrompt(v1, 1, 'oak door slowly');
    const v2 = makeDoc('v2', [
      'A new prologue block was added.',
      'Rain over the harbor.',
      'Elena opened the oak door slowly.',
      'An epilogue follows.',
    ]);

    const result = migratePassagePrompt(prompt, { newRevisionId: 'r2', newDocument: v2 });
    expect(result.status).toBe('mapped');
    if (result.status !== 'mapped') return;
    expect(result.previousRevisionId).toBe('r1');
    expect(result.prompt.revisionId).toBe('r2');
    expect(result.prompt.status).toBe('open');
    expect(result.prompt.anchor.blockIndex).toBe(2);
    const block = v2.blocks[result.prompt.anchor.blockIndex];
    const sliced = block.text.slice(result.prompt.anchor.start, result.prompt.anchor.end);
    expect(normalizeText(sliced)).toBe(normalizeText('oak door slowly'));

    // Idempotent on the unchanged document.
    const again = migratePassagePrompt(result.prompt, {
      newRevisionId: 'r2',
      newDocument: v2,
    });
    expect(again.status).toBe('mapped');
    if (again.status === 'mapped') expect(again.prompt).toEqual(result.prompt);
  });

  it('leaves a prompt unresolved after a heavy rewrite deletes its passage', () => {
    const v1 = makeDoc('v1', ['Elena opened the oak door slowly.', 'Short ending.']);
    const prompt = makePrompt(v1, 0, 'oak door slowly');
    const v2 = makeDoc('v2', ['Everything is different now, otters everywhere.', 'Short ending.']);

    const result = migratePassagePrompt(prompt, { newRevisionId: 'r2', newDocument: v2 });
    expect(result.status).toBe('unresolved');
    if (result.status !== 'unresolved') return;
    expect(result.reason).toBe('no_match');
    expect(result.prompt.status).toBe('unresolved');
    expect(result.prompt.revisionId).toBe('r2');
    expect(result.prompt.anchor).toEqual(prompt.anchor);
  });

  it('refuses ambiguous repeated passages, but maps when recorded context disambiguates', () => {
    const v1 = makeDoc('v1', ['Mara opened the red door quietly.']);
    const base = makePrompt(v1, 0, 'red door');
    const v2 = makeDoc('v2', [
      'Mara opened the red door quietly.',
      'Nils opened the red door loudly.',
    ]);

    const noContext: PassagePrompt = {
      ...base,
      anchor: { ...base.anchor, prefix: '', suffix: '' },
    };
    const ambiguous = migratePassagePrompt(noContext, {
      newRevisionId: 'r2',
      newDocument: v2,
    });
    expect(ambiguous.status).toBe('unresolved');
    if (ambiguous.status === 'unresolved') expect(ambiguous.reason).toBe('ambiguous');

    const withContext = migratePassagePrompt(base, {
      newRevisionId: 'r2',
      newDocument: v2,
    });
    expect(withContext.status).toBe('mapped');
    if (withContext.status === 'mapped') {
      expect(withContext.prompt.anchor.blockIndex).toBe(0);
    }

    // Unique exact text elsewhere, but the recorded context no longer
    // surrounds it: never silently point at the unrelated occurrence.
    const v3 = makeDoc('v3', ['Nils opened the red door loudly.']);
    const drifted = migratePassagePrompt(base, { newRevisionId: 'r2', newDocument: v3 });
    expect(drifted.status).toBe('unresolved');
    if (drifted.status === 'unresolved') expect(drifted.reason).toBe('context_mismatch');
  });
});

describe('response aggregation', () => {
  it('counts choices/ratings deterministically and preserves text/voice by reference', () => {
    const doc = makeDoc('v1', ['Some passage.']);
    const prompt = makePrompt(doc, 0, 'passage');
    const voice: PromptResponse = {
      id: 'resp-voice',
      promptId: prompt.id,
      readerId: 'reader-2',
      revisionId: 'r1',
      value: { kind: 'voice', audioRef: 'opfs://memo-1', transcript: 'too quiet' },
      createdAt: 2,
      updatedAt: 2,
    };
    const responses: PromptResponse[] = [
      {
        id: 'resp-1',
        promptId: prompt.id,
        readerId: 'reader-1',
        revisionId: 'r1',
        value: { kind: 'single_choice', choice: 'yes' },
        createdAt: 1,
        updatedAt: 1,
      },
      voice,
      {
        id: 'resp-2',
        promptId: prompt.id,
        readerId: 'reader-3',
        revisionId: 'r1',
        value: { kind: 'text', text: 'Loved the ending.' },
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: 'resp-other',
        promptId: 'another-prompt',
        readerId: 'reader-9',
        revisionId: 'r1',
        value: { kind: 'single_choice', choice: 'no' },
        createdAt: 4,
        updatedAt: 4,
      },
    ];

    const agg = aggregatePromptResponses(prompt, responses, [
      'reader-1',
      'reader-2',
      'reader-3',
      'reader-4',
    ]);
    expect(agg.responseCount).toBe(3);
    expect(agg.distinctRespondentCount).toBe(3);
    expect(agg.unansweredCount).toBe(1);
    expect(agg.countsByChoice).toEqual({ yes: 1 });
    expect(agg.textResponseCount).toBe(1);
    expect(agg.voiceResponseCount).toBe(1);
    expect(agg.responses[1]).toBe(voice);
  });
});

describe('authorization policy', () => {
  const response: PromptResponse = {
    id: 'resp-1',
    promptId: 'prompt-1',
    readerId: 'reader-1',
    revisionId: 'r1',
    groupId: 'g1',
    value: { kind: 'text', text: 'private thought' },
    createdAt: 1,
    updatedAt: 1,
  };

  it('denies peer visibility of a response while allowing respondent and author/host', () => {
    expect(canViewResponse({ ...memberCtx('reader-1'), response })).toBe(true);
    expect(canViewResponse({ ...memberCtx('reader-2'), response })).toBe(false);
    expect(
      authorize('response.view', { ...memberCtx('reader-2'), response }).reason
    ).toBe('not_respondent');
    expect(canViewResponse({ ...authorCtx, response })).toBe(true);
    expect(canViewResponse({ ...hostCtx, response })).toBe(true);
    expect(canViewTriageAggregates(memberCtx('reader-1'))).toBe(false);
    expect(canViewTriageAggregates(authorCtx)).toBe(true);
  });

  it('gates member prompt visibility on the explicit block-unlock input', () => {
    const prompt: PassagePrompt = {
      ...makePrompt(makeDoc('v1', ['a', 'b', 'c', 'd', 'e', 'x marks it']), 5, 'x'),
      status: 'open',
    };
    expect(canViewPrompt({ ...memberCtx('reader-1'), prompt, isBlockUnlocked: false })).toBe(
      false
    );
    expect(canViewPrompt({ ...memberCtx('reader-1'), prompt, isBlockUnlocked: true })).toBe(true);
    expect(
      canRespondToPrompt({ ...memberCtx('reader-1'), prompt, isBlockUnlocked: true })
    ).toBe(true);

    // Progress is furthest-ever: reread never re-locks, reveal is per-block.
    expect(isBlockUnlockedForReader(5, { furthestBlockIndex: 4 })).toBe(false);
    expect(isBlockUnlockedForReader(5, { furthestBlockIndex: 9 })).toBe(true);
    expect(
      isBlockUnlockedForReader(5, {
        furthestBlockIndex: 0,
        revealedBlockIndices: [5],
      })
    ).toBe(true);
    expect(
      isBlockUnlockedForReader(6, {
        furthestBlockIndex: 0,
        revealedBlockIndices: [5],
      })
    ).toBe(false);
  });

  it('hides drafts from members and denies removed/archived members consistently', () => {
    expect(
      canViewDigest({
        ...memberCtx('reader-1'),
        digest: { groupId: 'g1', status: 'draft' },
      })
    ).toBe(false);
    expect(
      canViewDigest({
        ...memberCtx('reader-1'),
        digest: { groupId: 'g1', status: 'published' },
      })
    ).toBe(true);
    expect(
      canViewDigest({
        actor: { userId: 'reader-1', role: 'member' },
        groupId: 'g1',
        membershipStatus: 'removed',
        digest: { groupId: 'g1', status: 'published' },
      })
    ).toBe(false);
    // Archived: writes deny for everyone; member reads deny; author reads work.
    expect(
      authorize('digest.publish', {
        ...authorCtx,
        circleArchived: true,
        digest: { groupId: 'g1', status: 'draft' },
      }).allowed
    ).toBe(false);
    expect(
      canViewDigest({
        ...memberCtx('reader-1'),
        circleArchived: true,
        digest: { groupId: 'g1', status: 'published' },
      })
    ).toBe(false);
    expect(
      canViewDigest({
        ...authorCtx,
        circleArchived: true,
        digest: { groupId: 'g1', status: 'published' },
      })
    ).toBe(true);
  });
});

describe('revision digest', () => {
  const input = {
    groupId: 'g1',
    revisionId: 'r2',
    previousRevisionId: 'r1',
    oldText: 'Elena opened the old oak door.',
    newText: 'Elena opened the heavy oak door quietly.',
    triageNotes: [
      { id: 'note-addressed', groupId: 'g1', status: 'addressed' as const, text: 'Door felt heavy' },
      { id: 'note-open', groupId: 'g1', status: 'open' as const, text: 'Ending rushed' },
      { id: 'note-foreign', groupId: 'gX', status: 'addressed' as const, text: 'foreign' },
    ],
    promptOutcomes: [
      { id: 'outcome-1', groupId: 'g1', promptId: 'prompt-1', revisionId: 'r2', status: 'closed' as const, responseCount: 4 },
    ],
    retests: [
      { id: 'retest-1', groupId: 'g1', revisionId: 'r2', verdict: 'passed' as const, summary: 'Door beat retested' },
    ],
  };

  it('assembles an addressed-note digest with grounding citations and matching counts', () => {
    const digest = assembleRevisionDigest(input);
    expect(digest.status).toBe('draft');
    expect(digest.sections.what_changed.length).toBeGreaterThan(0);
    const heardIds = digest.sections.what_we_heard.map((i) => i.citation.id);
    expect(heardIds).toContain('note-addressed');
    expect(heardIds).toContain('outcome-1');
    expect(heardIds).toContain('retest-1');
    expect(heardIds).not.toContain('note-foreign');
    const openIds = digest.sections.still_open.map((i) => i.citation.id);
    expect(openIds).toEqual(['note-open']);
    expect(digest.counts.total).toBe(
      digest.sections.what_changed.length +
        digest.sections.what_we_heard.length +
        digest.sections.still_open.length
    );
    expect(validateDigestGrounding(digest, input).valid).toBe(true);
  });

  it('rejects tampered citations, publishes idempotently, and goes stale on a new revision', () => {
    const digest = assembleRevisionDigest(input);

    const tampered = {
      ...digest,
      sections: {
        ...digest.sections,
        what_we_heard: [
          ...digest.sections.what_we_heard,
          {
            id: 'bogus',
            section: 'what_we_heard' as const,
            text: 'invented',
            citation: { kind: 'triage_note' as const, id: 'note-foreign' },
          },
        ],
      },
    };
    const tamperedCounts = {
      ...tampered,
      counts: {
        ...digest.counts,
        what_we_heard: tampered.sections.what_we_heard.length,
        total: digest.counts.total + 1,
      },
    };
    expect(validateDigestGrounding(tamperedCounts, input).valid).toBe(false);

    // Members cannot publish; author can; republishing is a no-op.
    expect(publishRevisionDigest(digest, memberCtx('reader-1')).ok).toBe(false);
    const published = publishRevisionDigest(digest, authorCtx, { at: 100 });
    expect(published.ok).toBe(true);
    if (!published.ok) return;
    expect(published.digest.status).toBe('published');
    const republished = publishRevisionDigest(published.digest, authorCtx, { at: 999 });
    expect(republished.ok).toBe(true);
    if (republished.ok) {
      expect(republished.digest).toBe(published.digest);
      expect(republished.digest.publishedAt).toBe(100);
    }
    expect(
      canViewDigest({ ...memberCtx('reader-1'), digest: published.digest })
    ).toBe(true);

    // Editor text edits preserve citations; member edits are rejected.
    const firstItem = published.digest.sections.what_we_heard[0];
    expect(editDigest(published.digest, [{ itemId: firstItem.id, text: 'edited' }], memberCtx('reader-1')).ok).toBe(false);
    const edited = editDigest(
      published.digest,
      [{ itemId: firstItem.id, text: 'edited by author' }],
      authorCtx,
      { at: 200 }
    );
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.digest.sections.what_we_heard[0].text).toBe('edited by author');
      expect(edited.digest.sections.what_we_heard[0].citation).toEqual(firstItem.citation);
      expect(validateDigestGrounding(edited.digest, input).valid).toBe(true);
    }

    // A new revision marks it stale: members no longer see it, it cannot publish.
    const stale = markDigestStale(published.digest, {
      newRevisionId: 'r3',
      ctx: authorCtx,
      at: 300,
    });
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.digest.status).toBe('stale');
    expect(stale.digest.staleForRevisionId).toBe('r3');
    expect(canViewDigest({ ...memberCtx('reader-1'), digest: stale.digest })).toBe(false);
    expect(publishRevisionDigest(stale.digest, authorCtx).ok).toBe(false);
  });
});

describe('reader feedback transitions', () => {
  it('walks open -> addressed -> retest_requested -> retested retaining history', () => {
    const record = createReaderFeedbackRecord({
      id: 'fb-1',
      groupId: 'g1',
      readerId: 'reader-1',
      revisionId: 'r1',
      createdAt: 10,
    });
    const addressed = transitionReaderFeedback(record, 'addressed', authorCtx, { at: 20 });
    expect(addressed.ok).toBe(true);
    if (!addressed.ok) return;
    expect(record.status).toBe('open');
    expect(record.history).toHaveLength(1);

    // Peer member cannot transition someone else's feedback.
    const peer = transitionReaderFeedback(addressed.record, 'retest_requested', memberCtx('reader-2'), { at: 25 });
    expect(peer.ok).toBe(false);

    const requested = transitionReaderFeedback(addressed.record, 'retest_requested', authorCtx, { at: 30 });
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;

    // Invalid jump: retest_requested -> addressed is not in the graph.
    expect(transitionReaderFeedback(requested.record, 'addressed', authorCtx, { at: 35 }).ok).toBe(false);

    // The respondent (member) may confirm their own retest.
    const retested = transitionReaderFeedback(requested.record, 'retested', memberCtx('reader-1'), { at: 40 });
    expect(retested.ok).toBe(true);
    if (!retested.ok) return;
    expect(retested.record.status).toBe('retested');
    expect(retested.record.history.map((h) => h.to)).toEqual([
      'open',
      'addressed',
      'retest_requested',
      'retested',
    ]);
  });
});

describe('response clustering', () => {
  const responses: PromptResponse[] = [
    { id: 'a', promptId: 'p', readerId: 'r1', revisionId: 'r1', value: { kind: 'single_choice', choice: 'yes' }, createdAt: 1, updatedAt: 1 },
    { id: 'b', promptId: 'p', readerId: 'r2', revisionId: 'r1', value: { kind: 'single_choice', choice: 'no' }, createdAt: 2, updatedAt: 2 },
    { id: 'c', promptId: 'p', readerId: 'r3', revisionId: 'r1', value: { kind: 'single_choice', choice: 'yes' }, createdAt: 3, updatedAt: 3 },
    { id: 'd', promptId: 'p', readerId: 'r4', revisionId: 'r1', value: { kind: 'text', text: 'because reasons' }, createdAt: 4, updatedAt: 4 },
  ];

  it('groups structured choices deterministically and leaves text unclustered', () => {
    const result = clusterPromptResponses(responses);
    expect(result.autoPublished).toBe(false);
    expect(result.source).toBe('structured');
    expect(result.clusters.map((c) => c.responseIds)).toContainEqual(['a', 'c']);
    expect(result.unclusteredResponseIds).toEqual(['d']);
    const reversed = clusterPromptResponses([...responses].reverse());
    expect(reversed).toEqual(result);
  });

  it('validates injected clusterer output: no invented or duplicated ids, missing ids unclustered', () => {
    const result = clusterPromptResponses(responses, () => [
      { id: 't1', label: 'One', responseIds: ['a', 'a', 'invented-id'] },
      { id: 't2', label: 'Two', responseIds: ['a', 'b'] },
    ]);
    const all = [
      ...result.clusters.flatMap((c) => c.responseIds),
      ...result.unclusteredResponseIds,
    ].sort();
    expect(all).toEqual(['a', 'b', 'c', 'd']);
    expect(result.clusters.flatMap((c) => c.responseIds)).not.toContain('invented-id');
    expect(result.unclusteredResponseIds).toEqual(['c', 'd']);
  });

  it('falls back to a single unclustered bucket when the clusterer throws', () => {
    const result = clusterPromptResponses(responses, () => {
      throw new Error('model unavailable');
    });
    expect(result.source).toBe('fallback_single_bucket');
    expect(result.clusters).toEqual([]);
    expect(result.unclusteredResponseIds).toEqual(['a', 'b', 'c', 'd']);
  });
});