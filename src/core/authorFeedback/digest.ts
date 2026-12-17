/**
 * Revision digests: deterministically grounded "what changed / what we
 * heard / still open" summaries, their lifecycle, and reader feedback
 * status transitions.
 *
 * Grounding contract: every digest item carries exactly one citation to a
 * real source record (`diff_hunk`, `triage_note`, `prompt_result`, or
 * `retest`). Assembly derives items only from the supplied inputs —
 * diff hunks (structured, token-derived via ../wordDiff.ts `diffWords`,
 * or from old/new texts), triaged notes, prompt outcomes, and retests —
 * excluding foreign-group and (where the source carries a revision meant
 * for this digest) foreign-revision records. `validateDigestGrounding`
 * recomputes the expected citation set from the same inputs and requires
 * exact set equality per section plus counts that match the section
 * arrays, so invented items, missing items, moved citations, and drifted
 * counts all fail validation. Editors may rewrite item *text* (via
 * `editDigest`) without breaking grounding; citations never change.
 *
 * Section mapping (deterministic):
 * - what_changed: every eligible diff hunk, in hunk order.
 * - what_we_heard: triage notes / feedback records `addressed` or
 *   `retested`, prompt outcomes that are closed or have responses, and
 *   retests that `passed`.
 * - still_open: triage notes `open` or `retest_requested`, prompt
 *   outcomes unresolved or open with no responses, and retests
 *   `failed` or `pending`.
 *
 * Lifecycle: draft → published (`publishRevisionDigest`, idempotent —
 * republishing a published digest returns it unchanged); a new revision
 * marks a digest `stale` (`markDigestStale`, idempotent). Members only
 * ever see published digests (enforced by policy.ts `canViewDigest`).
 */

import { diffWords, type WordDiffToken } from '../wordDiff';
import { authorize, type AuthorizationContext } from './policy';
import {
  DIGEST_SECTIONS,
  type DigestCitationKind,
  type DigestDiffHunk,
  type DigestItem,
  type DigestSection,
  type DigestStatus,
  type FeedbackStatusTransition,
  type PromptOutcome,
  type ReaderFeedbackRecord,
  type ReaderFeedbackStatus,
  type RetestVerdict,
  type RevisionDigest,
  type TriagedNote,
} from './types';

export interface DigestAssemblyInput {
  groupId: string;
  revisionId: string;
  previousRevisionId?: string | null;
  /** Defaults to `${groupId}:${revisionId}:digest`. */
  digestId?: string;
  /** Epoch ms supplied by the caller, stamped on the draft. */
  createdAt?: number;
  /* Diff sources — first present wins, in this order. */
  diffHunks?: readonly DigestDiffHunk[];
  diffTokens?: readonly WordDiffToken[];
  oldText?: string;
  newText?: string;
  triageNotes?: readonly TriagedNote[];
  /** Feedback records are treated as triage notes sharing the same id space. */
  feedbackRecords?: readonly ReaderFeedbackRecord[];
  promptOutcomes?: readonly PromptOutcome[];
  retests?: readonly RetestVerdict[];
}

export interface DigestValidationError {
  code: string;
  message: string;
  itemId?: string;
  citationId?: string;
}

export interface DigestValidationResult {
  valid: boolean;
  errors: DigestValidationError[];
}

export type DigestMutationResult =
  | { ok: true; digest: RevisionDigest }
  | { ok: false; reason: string; errors?: DigestValidationError[] };

/* ------------------------------------------------------------------ */
/* "What changed" extraction from diff tokens                         */
/* ------------------------------------------------------------------ */

function hunkId(revisionId: string | undefined, index: number): string {
  return `${revisionId ?? 'rev'}:diff-hunk-${String(index).padStart(4, '0')}`;
}

/**
 * Group consecutive insert/delete word-diff tokens into hunks (an equal
 * run breaks a hunk). Ids are deterministic from the revision id and hunk
 * position, so the same tokens always yield the same hunk ids.
 */
export function extractWhatChangedFromTokens(
  tokens: readonly WordDiffToken[],
  opts?: {
    groupId?: string;
    revisionId?: string;
    previousRevisionId?: string;
  }
): DigestDiffHunk[] {
  const hunks: DigestDiffHunk[] = [];
  let oldParts: string[] = [];
  let newParts: string[] = [];

  const flush = (): void => {
    if (oldParts.length === 0 && newParts.length === 0) return;
    const oldText = oldParts.join(' ');
    const newText = newParts.join(' ');
    const index = hunks.length;
    hunks.push({
      id: hunkId(opts?.revisionId, index),
      ...(opts?.groupId !== undefined ? { groupId: opts.groupId } : {}),
      ...(opts?.revisionId !== undefined ? { revisionId: opts.revisionId } : {}),
      ...(opts?.previousRevisionId !== undefined
        ? { previousRevisionId: opts.previousRevisionId }
        : {}),
      kind: oldText && newText ? 'replace' : newText ? 'insert' : 'delete',
      text: newText || oldText,
      oldText,
      newText,
    });
    oldParts = [];
    newParts = [];
  };

  for (const token of tokens) {
    if (token.kind === 'equal') {
      flush();
    } else if (token.kind === 'insert') {
      newParts.push(token.text);
    } else if (token.kind === 'delete') {
      oldParts.push(token.text);
    }
  }
  flush();
  return hunks;
}

function normalizeStructuredHunks(
  hunks: readonly DigestDiffHunk[],
  opts: { groupId?: string; revisionId?: string; previousRevisionId?: string }
): DigestDiffHunk[] {
  const out: DigestDiffHunk[] = [];
  hunks.forEach((hunk, index) => {
    if (!hunk || typeof hunk.id !== 'string' || hunk.id.length === 0) return;
    out.push({
      ...hunk,
      id: hunk.id.length > 0 ? hunk.id : hunkId(opts.revisionId, index),
    });
  });
  return out;
}

/**
 * Deterministic "what changed" extraction. Accepts structured hunks
 * (normalized, order preserved), word-diff tokens, or old/new texts
 * (diffed with the existing `diffWords`). Foreign-group/revision hunks
 * are excluded when the corresponding options are supplied.
 */
export function extractWhatChanged(
  input: {
    diffHunks?: readonly DigestDiffHunk[];
    diffTokens?: readonly WordDiffToken[];
    oldText?: string;
    newText?: string;
  },
  opts?: {
    groupId?: string;
    revisionId?: string;
    previousRevisionId?: string;
  }
): DigestDiffHunk[] {
  let hunks: DigestDiffHunk[];
  if (input.diffHunks !== undefined) {
    hunks = normalizeStructuredHunks(input.diffHunks, opts ?? {});
  } else if (input.diffTokens !== undefined) {
    hunks = extractWhatChangedFromTokens(input.diffTokens, opts);
  } else {
    hunks = extractWhatChangedFromTokens(
      diffWords(input.oldText ?? '', input.newText ?? ''),
      opts
    );
  }
  return hunks.filter((hunk) => {
    if (opts?.groupId !== undefined && hunk.groupId !== undefined && hunk.groupId !== opts.groupId) {
      return false;
    }
    if (opts?.revisionId !== undefined && hunk.revisionId !== undefined && hunk.revisionId !== opts.revisionId) {
      return false;
    }
    if (
      opts?.previousRevisionId !== undefined &&
      hunk.previousRevisionId !== undefined &&
      hunk.previousRevisionId !== opts.previousRevisionId
    ) {
      return false;
    }
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Assembly                                                           */
/* ------------------------------------------------------------------ */

interface ExpectedItem {
  section: DigestSection;
  citationKind: DigestCitationKind;
  citationId: string;
  text: string;
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of [...items].sort(byId)) {
    if (!seen.has(item.id)) seen.set(item.id, item);
  }
  return [...seen.values()].sort(byId);
}

function expectedItems(input: DigestAssemblyInput): ExpectedItem[] {
  const items: ExpectedItem[] = [];
  const groupId = input.groupId;
  const revisionId = input.revisionId;

  const hunks = extractWhatChanged(
    {
      ...(input.diffHunks !== undefined ? { diffHunks: input.diffHunks } : {}),
      ...(input.diffTokens !== undefined ? { diffTokens: input.diffTokens } : {}),
      ...(input.oldText !== undefined ? { oldText: input.oldText } : {}),
      ...(input.newText !== undefined ? { newText: input.newText } : {}),
    },
    {
      groupId,
      revisionId,
      ...(input.previousRevisionId != null
        ? { previousRevisionId: input.previousRevisionId }
        : {}),
    }
  );
  for (const hunk of hunks) {
    const text = (hunk.newText ?? hunk.text ?? hunk.oldText ?? '').trim();
    items.push({
      section: 'what_changed',
      citationKind: 'diff_hunk',
      citationId: hunk.id,
      text: text.length > 0 ? text : hunk.id,
    });
  }

  interface NoteLike {
    id: string;
    groupId?: string;
    addressedRevisionId?: string;
    status: ReaderFeedbackStatus;
    text?: string;
    summary?: string;
  }
  const notes: NoteLike[] = [
    ...(input.triageNotes ?? []),
    ...(input.feedbackRecords ?? []).map((record) => ({
      id: record.id,
      groupId: record.groupId,
      status: record.status,
    })),
  ];
  const eligibleNotes = dedupeById(
    notes.filter(
      (note) =>
        note &&
        typeof note.id === 'string' &&
        (note.groupId === undefined || note.groupId === groupId) &&
        (note.addressedRevisionId === undefined ||
          note.addressedRevisionId === revisionId)
    )
  );
  for (const note of eligibleNotes) {
    const section: DigestSection =
      note.status === 'addressed' || note.status === 'retested'
        ? 'what_we_heard'
        : 'still_open';
    const text = (note.text ?? note.summary ?? '').trim();
    items.push({
      section,
      citationKind: 'triage_note',
      citationId: note.id,
      text: text.length > 0 ? text : note.id,
    });
  }

  const outcomes = dedupeById(
    (input.promptOutcomes ?? []).filter(
      (outcome) =>
        outcome &&
        typeof outcome.id === 'string' &&
        (outcome.groupId === undefined || outcome.groupId === groupId) &&
        (outcome.revisionId === undefined || outcome.revisionId === revisionId)
    )
  );
  for (const outcome of outcomes) {
    const heard =
      outcome.status === 'closed' ||
      ((outcome.responseCount ?? 0) > 0 && outcome.status !== 'unresolved');
    const text = (outcome.summary ?? outcome.text ?? '').trim();
    items.push({
      section: heard ? 'what_we_heard' : 'still_open',
      citationKind: 'prompt_result',
      citationId: outcome.id,
      text:
        text.length > 0
          ? text
          : `${outcome.promptId}: ${outcome.responseCount ?? 0} response(s)`,
    });
  }

  const retests = dedupeById(
    (input.retests ?? []).filter(
      (retest) =>
        retest &&
        typeof retest.id === 'string' &&
        (retest.groupId === undefined || retest.groupId === groupId) &&
        (retest.revisionId === undefined || retest.revisionId === revisionId)
    )
  );
  for (const retest of retests) {
    const text = (retest.summary ?? retest.text ?? '').trim();
    items.push({
      section: retest.verdict === 'passed' ? 'what_we_heard' : 'still_open',
      citationKind: 'retest',
      citationId: retest.id,
      text: text.length > 0 ? text : retest.verdict,
    });
  }

  return items;
}

function countsFor(sections: Record<DigestSection, DigestItem[]>): RevisionDigest['counts'] {
  const what_changed = sections.what_changed.length;
  const what_we_heard = sections.what_we_heard.length;
  const still_open = sections.still_open.length;
  return { what_changed, what_we_heard, still_open, total: what_changed + what_we_heard + still_open };
}

/**
 * Assemble a draft digest from grounded inputs. Foreign-group /
 * foreign-revision sources are excluded; every retained source becomes
 * exactly one item with exactly one citation, so section counts equal
 * the retained source sets by construction.
 */
export function assembleRevisionDigest(input: DigestAssemblyInput): RevisionDigest {
  const digestId = input.digestId ?? `${input.groupId}:${input.revisionId}:digest`;
  const sections: Record<DigestSection, DigestItem[]> = {
    what_changed: [],
    what_we_heard: [],
    still_open: [],
  };
  for (const expected of expectedItems(input)) {
    sections[expected.section].push({
      id: `${digestId}/${expected.section}/${expected.citationKind}/${expected.citationId}`,
      section: expected.section,
      text: expected.text,
      citation: { kind: expected.citationKind, id: expected.citationId },
    });
  }
  return {
    id: digestId,
    groupId: input.groupId,
    revisionId: input.revisionId,
    previousRevisionId: input.previousRevisionId ?? null,
    status: 'draft',
    sections,
    counts: countsFor(sections),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

function citationKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

/**
 * Validate a digest against the inputs it claims to summarize: identity
 * (group/revision) must match, every citation must exist in the eligible
 * source set for its section with no duplicates and no omissions, item
 * ids must be unique, texts non-empty, and counts must equal the actual
 * section lengths. Item text itself is free (editors may rewrite it).
 */
export function validateDigestGrounding(
  digest: RevisionDigest,
  input: DigestAssemblyInput
): DigestValidationResult {
  const errors: DigestValidationError[] = [];
  if (!digest || typeof digest !== 'object') {
    return { valid: false, errors: [{ code: 'missing_digest', message: 'digest is missing' }] };
  }
  if (digest.groupId !== input.groupId) {
    errors.push({
      code: 'group_mismatch',
      message: `digest group ${digest.groupId} does not match input group ${input.groupId}`,
    });
  }
  if (digest.revisionId !== input.revisionId) {
    errors.push({
      code: 'revision_mismatch',
      message: `digest revision ${digest.revisionId} does not match input revision ${input.revisionId}`,
    });
  }
  if (
    input.previousRevisionId !== undefined &&
    (digest.previousRevisionId ?? null) !== input.previousRevisionId
  ) {
    errors.push({
      code: 'previous_revision_mismatch',
      message: 'digest previous revision does not match input',
    });
  }
  if (digest.status !== 'draft' && digest.status !== 'published' && digest.status !== 'stale') {
    errors.push({ code: 'invalid_status', message: `unknown digest status ${String(digest.status)}` });
  }

  const expectedBySection = new Map<DigestSection, Map<string, ExpectedItem>>();
  for (const section of DIGEST_SECTIONS) expectedBySection.set(section, new Map());
  for (const expected of expectedItems(input)) {
    expectedBySection.get(expected.section)?.set(citationKey(expected.citationKind, expected.citationId), expected);
  }

  const seenItemIds = new Set<string>();
  const seenCitations = new Set<string>();
  let total = 0;
  for (const section of DIGEST_SECTIONS) {
    const sectionItems = digest.sections?.[section];
    if (!Array.isArray(sectionItems)) {
      errors.push({ code: 'missing_section', message: `section ${section} is missing` });
      continue;
    }
    total += sectionItems.length;
    const expectedHere = expectedBySection.get(section) ?? new Map();
    for (const item of sectionItems) {
      if (!item || typeof item.id !== 'string' || item.id.length === 0) {
        errors.push({ code: 'invalid_item', message: `item in ${section} has no id` });
        continue;
      }
      if (seenItemIds.has(item.id)) {
        errors.push({ code: 'duplicate_item', message: `duplicate item ${item.id}`, itemId: item.id });
      }
      seenItemIds.add(item.id);
      if (item.section !== section) {
        errors.push({
          code: 'section_mismatch',
          message: `item ${item.id} claims section ${String(item.section)} but sits in ${section}`,
          itemId: item.id,
        });
      }
      if (typeof item.text !== 'string' || item.text.trim().length === 0) {
        errors.push({ code: 'empty_text', message: `item ${item.id} has empty text`, itemId: item.id });
      }
      const citation = item.citation;
      if (!citation || typeof citation.id !== 'string' || citation.id.length === 0) {
        errors.push({ code: 'missing_citation', message: `item ${item.id} has no citation`, itemId: item.id });
        continue;
      }
      const key = citationKey(citation.kind, citation.id);
      if (seenCitations.has(key)) {
        errors.push({
          code: 'duplicate_citation',
          message: `citation ${key} is used more than once`,
          itemId: item.id,
          citationId: citation.id,
        });
      }
      seenCitations.add(key);
      if (!expectedHere.has(key)) {
        errors.push({
          code: 'ungrounded_citation',
          message: `citation ${key} is not an eligible ${section} source for this digest`,
          itemId: item.id,
          citationId: citation.id,
        });
      }
    }
    for (const [key, expected] of expectedHere) {
      if (!seenCitations.has(key)) {
        errors.push({
          code: 'missing_citation_for_source',
          message: `source ${key} (${expected.section}) has no digest item`,
          citationId: expected.citationId,
        });
      }
    }
    if (digest.counts?.[section] !== sectionItems.length) {
      errors.push({
        code: 'count_mismatch',
        message: `counts.${section}=${String(digest.counts?.[section])} but section has ${sectionItems.length} item(s)`,
      });
    }
  }
  if (digest.counts?.total !== total) {
    errors.push({
      code: 'count_mismatch',
      message: `counts.total=${String(digest.counts?.total)} but sections hold ${total} item(s)`,
    });
  }

  return { valid: errors.length === 0, errors };
}

function internalCountErrors(digest: RevisionDigest): DigestValidationError[] {
  const errors: DigestValidationError[] = [];
  let total = 0;
  for (const section of DIGEST_SECTIONS) {
    const items = digest.sections?.[section];
    if (!Array.isArray(items)) {
      errors.push({ code: 'missing_section', message: `section ${section} is missing` });
      continue;
    }
    total += items.length;
    if (digest.counts?.[section] !== items.length) {
      errors.push({ code: 'count_mismatch', message: `counts.${section} does not match section length` });
    }
    for (const item of items) {
      if (!item?.citation?.id) {
        errors.push({ code: 'missing_citation', message: `item ${item?.id ?? '?'} has no citation` });
      }
    }
  }
  if (digest.counts?.total !== total) {
    errors.push({ code: 'count_mismatch', message: 'counts.total does not match section lengths' });
  }
  return errors;
}

/* ------------------------------------------------------------------ */
/* Lifecycle: publish / edit / stale                                  */
/* ------------------------------------------------------------------ */

/**
 * Publish a draft digest. Idempotent: republishing an already-published
 * digest by an authorized editor returns it unchanged (same object).
 * Stale digests cannot be published. When `groundingInput` is supplied
 * the digest must validate against it first; otherwise internal counts
 * and citation presence are checked. Unauthorized actors are rejected.
 */
export function publishRevisionDigest(
  digest: RevisionDigest,
  ctx: AuthorizationContext,
  opts?: { at?: number; groundingInput?: DigestAssemblyInput }
): DigestMutationResult {
  const decision = authorize('digest.publish', {
    ...ctx,
    digest,
    ...(ctx.groupId !== undefined ? {} : { groupId: digest.groupId }),
  });
  if (!decision.allowed) return { ok: false, reason: decision.reason };
  if (digest.status === 'published') return { ok: true, digest };
  if (digest.status === 'stale') return { ok: false, reason: 'stale' };
  if (opts?.groundingInput) {
    const validation = validateDigestGrounding(digest, opts.groundingInput);
    if (!validation.valid) {
      return { ok: false, reason: 'invalid_grounding', errors: validation.errors };
    }
  } else {
    const errors = internalCountErrors(digest);
    if (errors.length > 0) return { ok: false, reason: 'invalid_grounding', errors };
  }
  return {
    ok: true,
    digest: {
      ...digest,
      status: 'published' as DigestStatus,
      ...(opts?.at !== undefined
        ? { publishedAt: opts.at, updatedAt: opts.at }
        : {}),
    },
  };
}

/** Alias for {@link publishRevisionDigest}. */
export const publishDigest = publishRevisionDigest;

/**
 * Rewrite item text without touching citations, ids, sections, or counts.
 * Works on drafts and published digests; stale digests are immutable.
 * Unknown item ids and empty texts are rejected.
 */
export function editDigest(
  digest: RevisionDigest,
  edits: readonly { itemId: string; text: string }[],
  ctx: AuthorizationContext,
  opts?: { at?: number }
): DigestMutationResult {
  const decision = authorize('digest.edit', {
    ...ctx,
    digest,
    ...(ctx.groupId !== undefined ? {} : { groupId: digest.groupId }),
  });
  if (!decision.allowed) return { ok: false, reason: decision.reason };
  if (digest.status === 'stale') return { ok: false, reason: 'stale' };

  const textByItem = new Map<string, string>();
  for (const edit of edits) {
    if (typeof edit.text !== 'string' || edit.text.trim().length === 0) {
      return { ok: false, reason: 'empty_text' };
    }
    textByItem.set(edit.itemId, edit.text);
  }
  const knownIds = new Set<string>();
  for (const section of DIGEST_SECTIONS) {
    for (const item of digest.sections[section] ?? []) knownIds.add(item.id);
  }
  for (const itemId of textByItem.keys()) {
    if (!knownIds.has(itemId)) return { ok: false, reason: 'unknown_item' };
  }

  const sections = { ...digest.sections };
  for (const section of DIGEST_SECTIONS) {
    sections[section] = (digest.sections[section] ?? []).map((item) =>
      textByItem.has(item.id) ? { ...item, text: textByItem.get(item.id) as string } : item
    );
  }
  return {
    ok: true,
    digest: {
      ...digest,
      sections,
      counts: countsFor(sections),
      ...(opts?.at !== undefined ? { updatedAt: opts.at } : {}),
    },
  };
}

/**
 * Mark a digest stale because a newer revision superseded it. Idempotent
 * for an already-stale digest. When `ctx` is supplied it must be an
 * authorized editor; omitting it models the system transition that fires
 * when a new revision is published.
 */
export function markDigestStale(
  digest: RevisionDigest,
  opts?: {
    newRevisionId?: string;
    ctx?: AuthorizationContext;
    at?: number;
  }
): DigestMutationResult {
  if (opts?.ctx) {
    const decision = authorize('digest.edit', {
      ...opts.ctx,
      digest,
      ...(opts.ctx.groupId !== undefined ? {} : { groupId: digest.groupId }),
    });
    // A system stale-marking is not an editor write; editors may do it too,
    // but authorization is only consulted when a ctx was actually supplied.
    if (!decision.allowed && opts.ctx.actor) return { ok: false, reason: decision.reason };
  }
  if (digest.status === 'stale') return { ok: true, digest };
  return {
    ok: true,
    digest: {
      ...digest,
      status: 'stale' as DigestStatus,
      ...(opts?.newRevisionId !== undefined
        ? { staleForRevisionId: opts.newRevisionId }
        : {}),
      ...(opts?.at !== undefined ? { updatedAt: opts.at } : {}),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Reader feedback status transitions                                 */
/* ------------------------------------------------------------------ */

/**
 * Allowed feedback transitions. `retested -> open` is the regression
 * reopen. Same-status "transitions" are never allowed (they would fake
 * history).
 */
export const FEEDBACK_TRANSITIONS: Record<
  ReaderFeedbackStatus,
  readonly ReaderFeedbackStatus[]
> = {
  open: ['addressed', 'retest_requested'],
  addressed: ['retest_requested', 'open'],
  retest_requested: ['retested', 'open'],
  retested: ['open'],
};

export function canTransitionFeedbackStatus(
  from: ReaderFeedbackStatus,
  to: ReaderFeedbackStatus
): boolean {
  return (FEEDBACK_TRANSITIONS[from] ?? []).includes(to);
}

/** Create a feedback record with its initial history entry (from: null). */
export function createReaderFeedbackRecord(input: {
  id: string;
  groupId: string;
  readerId: string;
  revisionId: string;
  promptId?: string;
  responseId?: string;
  noteId?: string;
  status?: ReaderFeedbackStatus;
  createdAt?: number;
  actorId?: string;
}): ReaderFeedbackRecord {
  const status = input.status ?? 'open';
  const entry: FeedbackStatusTransition = {
    from: null,
    to: status,
    actorId: input.actorId ?? input.readerId,
    at: input.createdAt ?? 0,
  };
  return {
    id: input.id,
    groupId: input.groupId,
    readerId: input.readerId,
    revisionId: input.revisionId,
    ...(input.promptId !== undefined ? { promptId: input.promptId } : {}),
    ...(input.responseId !== undefined ? { responseId: input.responseId } : {}),
    ...(input.noteId !== undefined ? { noteId: input.noteId } : {}),
    status,
    history: [entry],
  };
}

export type FeedbackTransitionResult =
  | { ok: true; record: ReaderFeedbackRecord }
  | { ok: false; reason: string };

/**
 * Apply a feedback status transition. Only authorized actors may
 * transition (author/host, plus the respondent-confirming-retest
 * exception in policy.ts); only graph-valid transitions apply. The
 * original record is untouched and the new record retains the full
 * history plus the appended transition.
 */
export function transitionReaderFeedback(
  record: ReaderFeedbackRecord,
  to: ReaderFeedbackStatus,
  ctx: AuthorizationContext,
  opts?: { at?: number; note?: string }
): FeedbackTransitionResult {
  if (!canTransitionFeedbackStatus(record.status, to)) {
    return { ok: false, reason: 'invalid_transition' };
  }
  const decision = authorize('feedback.transition', {
    ...ctx,
    feedback: record,
    transitionTo: to,
    ...(ctx.groupId !== undefined ? {} : { groupId: record.groupId }),
  });
  if (!decision.allowed) return { ok: false, reason: decision.reason };
  const entry: FeedbackStatusTransition = {
    from: record.status,
    to,
    actorId: ctx.actor.userId,
    at: opts?.at ?? 0,
    ...(opts?.note !== undefined ? { note: opts.note } : {}),
  };
  return {
    ok: true,
    record: {
      ...record,
      status: to,
      history: [...record.history, entry],
    },
  };
}