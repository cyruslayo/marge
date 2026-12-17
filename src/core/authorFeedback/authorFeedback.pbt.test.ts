import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PBT_OPTIONS } from '../../test/pbt';
import { normalizeText } from '../textNormalize';
import type { CanonicalDocument } from '../types';
import {
  assembleRevisionDigest,
  authorize,
  canTransitionFeedbackStatus,
  clusterPromptResponses,
  createReaderFeedbackRecord,
  editDigest,
  markDigestStale,
  migratePassagePrompt,
  publishRevisionDigest,
  transitionReaderFeedback,
  validateDigestGrounding,
  type AuthorizationContext,
  type PassagePrompt,
  type PromptResponse,
  type ReaderFeedbackStatus,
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

const VOCAB = [
  'rain', 'harbor', 'elena', 'door', 'quiet', 'stone', 'river',
  'letter', 'winter', 'garden', 'market', 'lantern', 'meadow',
] as const;

const wordArb = fc.constantFrom(...VOCAB);
const roleArb = fc.constantFrom('author', 'host', 'member', 'guest') as fc.Arbitrary<
  AuthorizationContext['actor']['role']
>;
const membershipArb = fc.constantFrom('active', 'removed', 'none') as fc.Arbitrary<
  AuthorizationContext['membershipStatus']
>;
const feedbackStatusArb = fc.constantFrom(
  'open',
  'addressed',
  'retest_requested',
  'retested'
) as fc.Arbitrary<ReaderFeedbackStatus>;

function ctxFor(
  role: AuthorizationContext['actor']['role'],
  membership: AuthorizationContext['membershipStatus'],
  extra: Partial<AuthorizationContext>
): AuthorizationContext {
  return {
    actor: { userId: 'u1', role },
    groupId: 'g1',
    membershipStatus: membership,
    ...extra,
  };
}

describe('anchor migration safety (property)', () => {
  it('never maps to non-equivalent text; unchanged edits map idempotently', () => {
    fc.assert(
      fc.property(
        fc.array(fc.array(wordArb, { minLength: 4, maxLength: 7 }), {
          minLength: 2,
          maxLength: 4,
        }),
        fc.array(wordArb, { minLength: 2, maxLength: 3 }),
        wordArb,
        fc.integer({ min: 0, max: 99999 }),
        fc.constantFrom(
          'unchanged',
          'insertBlock',
          'deleteOther',
          'duplicateTarget',
          'rewriteTarget',
          'caseChange'
        ),
        fc.boolean(),
        (fillers, preWords, postWord, markerNum, op, includeContext) => {
          const marker = `mark${markerNum}x`;
          const phrase = `${marker} stone river`;
          const targetBlock = `${preWords.join(' ')} ${phrase} ${postWord}.`;
          const targetIndex = 1;
          const oldBlocks = [
            fillers[0].join(' ') + '.',
            targetBlock,
            ...fillers.slice(1).map((w) => w.join(' ') + '.'),
          ];
          const start = targetBlock.indexOf(phrase);
          const prompt: PassagePrompt = {
            id: 'p1',
            groupId: 'g1',
            revisionId: 'r1',
            anchor: {
              blockIndex: targetIndex,
              start,
              end: start + phrase.length,
              exact: phrase,
              prefix: includeContext ? targetBlock.slice(0, start) : '',
              suffix: includeContext ? targetBlock.slice(start + phrase.length) : '',
            },
            question: 'q?',
            responseType: 'text',
            required: false,
            status: 'open',
          };

          let newBlocks: string[] = [];
          let expectedMapped = false;
          switch (op) {
            case 'unchanged':
              newBlocks = [...oldBlocks];
              expectedMapped = true;
              break;
            case 'insertBlock':
              newBlocks = ['an inserted otters block about rivers', ...oldBlocks];
              expectedMapped = true;
              break;
            case 'deleteOther':
              newBlocks = oldBlocks.filter((_, i) => i !== 0);
              expectedMapped = true;
              break;
            case 'duplicateTarget':
              newBlocks = [...oldBlocks, targetBlock];
              expectedMapped = false;
              break;
            case 'rewriteTarget':
              newBlocks = oldBlocks.map((b, i) =>
                i === targetIndex ? 'completely rewritten otters and snow' : b
              );
              expectedMapped = false;
              break;
            case 'caseChange':
              newBlocks = oldBlocks.map((b, i) =>
                i === targetIndex ? b.toUpperCase() : b
              );
              expectedMapped = true;
              break;
          }

          const newDoc = makeDoc('v2', newBlocks);
          const result = migratePassagePrompt(prompt, {
            newRevisionId: 'r2',
            newDocument: newDoc,
          });

          if (result.status === 'mapped') {
            const block = newDoc.blocks.find(
              (b) => b.block_index === result.prompt.anchor.blockIndex
            );
            expect(block, `mapped to missing block for op=${op}`).toBeDefined();
            const sliced = block!.text.slice(
              result.prompt.anchor.start,
              result.prompt.anchor.end
            );
            expect(normalizeText(sliced)).toBe(normalizeText(phrase));
            expect(result.prompt.revisionId).toBe('r2');

            // Idempotent on the unchanged new document.
            const again = migratePassagePrompt(result.prompt, {
              newRevisionId: 'r2',
              newDocument: newDoc,
            });
            expect(again.status).toBe('mapped');
            if (again.status === 'mapped') {
              expect(again.prompt).toEqual(result.prompt);
            }
          } else {
            expect(result.prompt.status).toBe('unresolved');
            expect(['no_match', 'ambiguous', 'context_mismatch']).toContain(result.reason);
          }

          expect(result.status === 'mapped', `op=${op} includeContext=${includeContext}`).toBe(
            expectedMapped
          );
          if (op === 'unchanged' && result.status === 'mapped') {
            expect(result.prompt.anchor).toEqual(prompt.anchor);
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('authorization policy matrix (property)', () => {
  const ALL_ACTIONS = [
    'prompt.create',
    'prompt.edit',
    'prompt.close',
    'prompt.view',
    'prompt.respond',
    'response.view',
    'response.triage.view',
    'clusters.view',
    'feedback.transition',
    'digest.create',
    'digest.edit',
    'digest.publish',
    'digest.view',
  ] as const;

  it('holds the peer/draft/archived/removed/spoiler invariants for generated contexts', () => {
    fc.assert(
      fc.property(
        roleArb,
        membershipArb,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom('open', 'closed', 'unresolved') as fc.Arbitrary<
          'open' | 'closed' | 'unresolved'
        >,
        fc.constantFrom('draft', 'published', 'stale') as fc.Arbitrary<
          'draft' | 'published' | 'stale'
        >,
        fc.boolean(),
        (role, membership, archived, unlocked, promptStatus, digestStatus, isSelf) => {
          const ctx = ctxFor(role, membership, {
            circleArchived: archived,
            isBlockUnlocked: unlocked,
            prompt: { groupId: 'g1', status: promptStatus },
            digest: { groupId: 'g1', status: digestStatus },
            response: { groupId: 'g1', readerId: isSelf ? 'u1' : 'u2' },
          });
          const editor = role === 'author' || role === 'host';
          const active = membership === 'active';

          // Removed members and guests lose everything.
          if (membership === 'removed' || role === 'guest') {
            for (const action of ALL_ACTIONS) {
              expect(authorize(action, ctx).allowed, `${action} for ${role}/${membership}`).toBe(false);
            }
            return;
          }
          // Explicit non-membership also denies.
          if (!active) {
            for (const action of ALL_ACTIONS) {
              expect(authorize(action, ctx).allowed).toBe(false);
            }
            return;
          }
          // Archived: members lose all access; editors lose writes only.
          if (archived && !editor) {
            for (const action of ALL_ACTIONS) {
              expect(authorize(action, ctx).allowed, `archived member ${action}`).toBe(false);
            }
            return;
          }
          if (archived && editor) {
            expect(authorize('prompt.create', ctx).allowed).toBe(false);
            expect(authorize('digest.publish', ctx).allowed).toBe(false);
            expect(authorize('response.view', ctx).allowed).toBe(true);
            return;
          }

          // Active, unarchived contexts.
          if (!isSelf && role === 'member') {
            // Peers never see another reader's response or triage.
            expect(authorize('response.view', ctx).allowed).toBe(false);
            expect(authorize('response.triage.view', ctx).allowed).toBe(false);
            expect(authorize('clusters.view', ctx).allowed).toBe(false);
          }
          if (isSelf && role === 'member') {
            expect(authorize('response.view', ctx).allowed).toBe(true);
          }
          if (editor) {
            expect(authorize('response.view', ctx).allowed).toBe(true);
            expect(authorize('response.triage.view', ctx).allowed).toBe(true);
            expect(authorize('prompt.view', ctx).allowed).toBe(true);
            expect(authorize('prompt.respond', ctx).allowed).toBe(false);
            expect(authorize('digest.publish', ctx).allowed).toBe(true);
          }
          if (role === 'member') {
            const expectView =
              unlocked && promptStatus !== 'unresolved';
            expect(authorize('prompt.view', ctx).allowed).toBe(expectView);
            // The generated ctx carries a response target; a peer's response
            // in it must also block responding as someone else.
            expect(authorize('prompt.respond', ctx).allowed).toBe(
              unlocked && promptStatus === 'open' && isSelf
            );
            expect(authorize('digest.view', ctx).allowed).toBe(digestStatus === 'published');
            expect(authorize('prompt.create', ctx).allowed).toBe(false);
            expect(authorize('digest.publish', ctx).allowed).toBe(false);
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('digest grounding and lifecycle (property)', () => {
  it('keeps citations grounded, counts exact, publication idempotent, drafts hidden', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 2 }),
        fc.array(
          fc.record({
            status: feedbackStatusArb,
            foreign: fc.boolean(),
          }),
          { maxLength: 5 }
        ),
        fc.array(
          fc.record({
            status: fc.constantFrom('open', 'closed', 'unresolved') as fc.Arbitrary<
              'open' | 'closed' | 'unresolved'
            >,
            responses: fc.integer({ min: 0, max: 3 }),
            foreign: fc.boolean(),
          }),
          { maxLength: 4 }
        ),
        fc.array(
          fc.record({
            verdict: fc.constantFrom('passed', 'failed', 'pending') as fc.Arbitrary<
              'passed' | 'failed' | 'pending'
            >,
            foreign: fc.boolean(),
          }),
          { maxLength: 4 }
        ),
        (hunkCount, foreignHunkCount, noteSpecs, outcomeSpecs, retestSpecs) => {
          const hunks = [
            ...Array.from({ length: hunkCount }, (_, i) => ({
              id: `h${i}`,
              groupId: 'g1',
              revisionId: 'r2',
              text: `new words ${i}`,
            })),
            ...Array.from({ length: foreignHunkCount }, (_, i) => ({
              id: `foreign-h${i}`,
              groupId: 'gX',
              revisionId: 'r2',
              text: `foreign ${i}`,
            })),
          ];
          const notes = noteSpecs.map((s, i) => ({
            id: `n${i}`,
            groupId: s.foreign ? 'gX' : 'g1',
            status: s.status,
            text: `note ${i}`,
          }));
          const outcomes = outcomeSpecs.map((s, i) => ({
            id: `o${i}`,
            groupId: s.foreign ? 'gX' : 'g1',
            promptId: `p${i}`,
            revisionId: 'r2',
            status: s.status,
            responseCount: s.responses,
          }));
          const retests = retestSpecs.map((s, i) => ({
            id: `t${i}`,
            groupId: s.foreign ? 'gX' : 'g1',
            revisionId: 'r2',
            verdict: s.verdict,
          }));

          const input = {
            groupId: 'g1',
            revisionId: 'r2',
            previousRevisionId: 'r1',
            diffHunks: hunks,
            triageNotes: notes,
            promptOutcomes: outcomes,
            retests,
          };
          const digest = assembleRevisionDigest(input);

          expect(validateDigestGrounding(digest, input).valid).toBe(true);
          const expectedTotal =
            hunkCount +
            noteSpecs.filter((s) => !s.foreign).length +
            outcomeSpecs.filter((s) => !s.foreign).length +
            retestSpecs.filter((s) => !s.foreign).length;
          expect(digest.counts.total).toBe(expectedTotal);
          expect(digest.counts.what_changed).toBe(hunkCount);

          const citationIds = [
            ...digest.sections.what_changed,
            ...digest.sections.what_we_heard,
            ...digest.sections.still_open,
          ].map((item) => item.citation.id);
          expect(new Set(citationIds).size).toBe(citationIds.length);
          for (const id of citationIds) {
            expect(id.startsWith('foreign-')).toBe(false);
          }

          const author: AuthorizationContext = {
            actor: { userId: 'author-1', role: 'author' },
            groupId: 'g1',
            membershipStatus: 'active',
          };
          const member: AuthorizationContext = {
            actor: { userId: 'reader-1', role: 'member' },
            groupId: 'g1',
            membershipStatus: 'active',
          };

          // Drafts are invisible to members; members cannot publish or edit.
          expect(authorize('digest.view', { ...member, digest }).allowed).toBe(false);
          expect(publishRevisionDigest(digest, member).ok).toBe(false);
          expect(
            editDigest(digest, [{ itemId: 'x', text: 'y' }], member).ok
          ).toBe(false);

          const published = publishRevisionDigest(digest, author, { at: 100 });
          expect(published.ok).toBe(true);
          if (!published.ok) return;
          const republished = publishRevisionDigest(published.digest, author, { at: 999 });
          expect(republished.ok).toBe(true);
          if (republished.ok) {
            expect(republished.digest).toBe(published.digest);
          }
          expect(authorize('digest.view', { ...member, digest: published.digest }).allowed).toBe(true);

          // Editor text edit preserves every citation.
          const itemsBefore = [
            ...published.digest.sections.what_changed,
            ...published.digest.sections.what_we_heard,
            ...published.digest.sections.still_open,
          ];
          if (itemsBefore.length > 0) {
            const edited = editDigest(
              published.digest,
              [{ itemId: itemsBefore[0].id, text: 'retouched text' }],
              author
            );
            expect(edited.ok).toBe(true);
            if (edited.ok) {
              const citationsAfter = [
                ...edited.digest.sections.what_changed,
                ...edited.digest.sections.what_we_heard,
                ...edited.digest.sections.still_open,
              ].map((i) => i.citation);
              expect(citationsAfter).toEqual(itemsBefore.map((i) => i.citation));
              expect(validateDigestGrounding(edited.digest, input).valid).toBe(true);
            }
          }

          // Stale: hidden from members, cannot be (re)published.
          const stale = markDigestStale(published.digest, {
            newRevisionId: 'r3',
            ctx: author,
          });
          expect(stale.ok).toBe(true);
          if (!stale.ok) return;
          expect(stale.digest.status).toBe('stale');
          expect(authorize('digest.view', { ...member, digest: stale.digest }).allowed).toBe(false);
          expect(publishRevisionDigest(stale.digest, author).ok).toBe(false);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('preserves feedback history and rejects unauthorized/invalid transitions', () => {
    fc.assert(
      fc.property(
        feedbackStatusArb,
        fc.array(feedbackStatusArb, { minLength: 1, maxLength: 5 }),
        (startStatus, attempts) => {
          let record = createReaderFeedbackRecord({
            id: 'fb1',
            groupId: 'g1',
            readerId: 'reader-1',
            revisionId: 'r1',
            status: startStatus,
            createdAt: 1,
          });
          const author: AuthorizationContext = {
            actor: { userId: 'author-1', role: 'author' },
            groupId: 'g1',
            membershipStatus: 'active',
          };
          const peer: AuthorizationContext = {
            actor: { userId: 'reader-2', role: 'member' },
            groupId: 'g1',
            membershipStatus: 'active',
          };

          for (const to of attempts) {
            const before = JSON.stringify(record);
            const historyBefore = record.history.length;
            const validGraph = canTransitionFeedbackStatus(record.status, to);

            // A peer member can never transition this record.
            const peerAttempt = transitionReaderFeedback(record, to, peer, { at: 10 });
            expect(peerAttempt.ok).toBe(false);

            const attempt = transitionReaderFeedback(record, to, author, { at: 10 });
            if (validGraph) {
              expect(attempt.ok).toBe(true);
              if (!attempt.ok) continue;
              expect(attempt.record.status).toBe(to);
              expect(attempt.record.history).toHaveLength(historyBefore + 1);
              expect(attempt.record.history[attempt.record.history.length - 1]).toMatchObject({
                from: record.status,
                to,
                actorId: 'author-1',
              });
              // Original record untouched.
              expect(JSON.stringify(record)).toBe(before);
              record = attempt.record;
            } else {
              expect(attempt.ok).toBe(false);
              if (!attempt.ok) expect(attempt.reason).toBe('invalid_transition');
              expect(JSON.stringify(record)).toBe(before);
            }
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('clustering conservation (property)', () => {
  const responseArb = (index: number) =>
    fc.record({
      kindPick: fc.integer({ min: 0, max: 4 }),
      choice: fc.constantFrom('a', 'b', 'c'),
      rating: fc.integer({ min: 1, max: 5 }),
      multi: fc.array(fc.constantFrom('x', 'y', 'z'), { minLength: 1, maxLength: 3 }),
    }).map((spec): PromptResponse => {
      const base = {
        id: `r${index}`,
        promptId: 'p1',
        readerId: `reader-${index}`,
        revisionId: 'r1',
        createdAt: index,
        updatedAt: index,
      };
      switch (spec.kindPick) {
        case 0:
          return { ...base, value: { kind: 'single_choice', choice: spec.choice } };
        case 1:
          return { ...base, value: { kind: 'rating', rating: spec.rating } };
        case 2:
          return {
            ...base,
            value: { kind: 'multi_choice', choices: [...new Set(spec.multi)].sort() },
          };
        case 3:
          return { ...base, value: { kind: 'voice', audioRef: `opfs://m${index}` } };
        default:
          return { ...base, value: { kind: 'text', text: `text ${index}` } };
      }
    });

  function allIds(result: ReturnType<typeof clusterPromptResponses>): string[] {
    return [
      ...result.clusters.flatMap((c) => c.responseIds),
      ...result.unclusteredResponseIds,
    ];
  }

  it('assigns every response exactly once, independent of input order', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 4 }), { maxLength: 12 }),
        (picks) => {
          const responses = picks.map((pick, i) =>
            fc.sample(responseArb(i), { numRuns: 1, seed: 1000 + pick * 17 + i })[0]
          );
          const expectedIds = responses.map((r) => r.id).sort();

          const result = clusterPromptResponses(responses);
          expect(result.autoPublished).toBe(false);
          expect([...allIds(result)].sort()).toEqual(expectedIds);
          expect(new Set(allIds(result)).size).toBe(allIds(result).length);
          expect(result.assignedCount).toBe(responses.length);

          const reversed = clusterPromptResponses([...responses].reverse());
          expect(reversed).toEqual(result);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('contains adversarial injected clusterers: no invention, no duplication, deterministic', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 8 }),
        (picks) => {
          const responses = picks.map((pick, i) =>
            fc.sample(responseArb(i), { numRuns: 1, seed: 5000 + pick * 31 + i })[0]
          );
          const expectedIds = responses.map((r) => r.id).sort();
          const firstId = responses[0].id;

          const adversarial: Parameters<typeof clusterPromptResponses>[1] = () => [
            { id: 't1', label: 'One', responseIds: [firstId, firstId, 'invented-xyz'] },
            { id: 't2', label: 'Two', responseIds: [firstId, responses[responses.length - 1].id] },
          ];
          const result = clusterPromptResponses(responses, adversarial);
          expect([...allIds(result)].sort()).toEqual(expectedIds);
          expect(allIds(result)).not.toContain('invented-xyz');
          expect(new Set(allIds(result)).size).toBe(allIds(result).length);

          const reversed = clusterPromptResponses([...responses].reverse(), adversarial);
          expect(reversed).toEqual(result);

          const throwing = clusterPromptResponses(responses, () => {
            throw new Error('boom');
          });
          expect(throwing.source).toBe('fallback_single_bucket');
          expect(throwing.clusters).toEqual([]);
          expect([...throwing.unclusteredResponseIds].sort()).toEqual(expectedIds);
        }
      ),
      PBT_OPTIONS
    );
  });
});