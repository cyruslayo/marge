/**
 * Pure domain types for Marge's Author Feedback Loop.
 *
 * Everything in this module is deterministic, platform-free data: no clock
 * reads, no network, no model calls. Timestamps are supplied by callers.
 *
 * Roles are deliberately flat and single-valued for this pure spec:
 * `author` and `host` are the editorial roles, `member` is a circle reader,
 * and `guest` is a non-member. A person acting in two capacities in the app
 * is represented by the actor for the capacity being exercised (see
 * policy.ts for the full matrix and assumptions).
 */

/** Who is acting, in a single capacity, for a policy decision. */
export type AuthorFeedbackRole = 'author' | 'host' | 'member' | 'guest';

/** Short alias used in policy contexts. */
export type ActorRole = AuthorFeedbackRole;

export interface Actor {
  userId: string;
  role: AuthorFeedbackRole;
}

/**
 * Standing of the actor inside the target circle, as resolved by the
 * (future) server. `removed` members lose access consistently;
 * `none` means the actor is not a member of this circle at all.
 */
export type MembershipStatus = 'active' | 'removed' | 'none';

/* ------------------------------------------------------------------ */
/* Passage prompts and responses                                      */
/* ------------------------------------------------------------------ */

export type PromptResponseType =
  | 'text'
  | 'voice'
  | 'single_choice'
  | 'multi_choice'
  | 'rating';

/**
 * A text anchor inside one canonical block, in the same spirit as
 * `SyncedAnnotationAnchor` (see ../types.ts) but with short field names:
 * `start`/`end` are raw character offsets into the block's `text`,
 * `exact` is the anchored raw text, and `prefix`/`suffix` are the raw
 * context immediately before/after it inside the same block (possibly
 * empty). Migration treats a non-empty prefix/suffix as recorded context
 * that a candidate match must reproduce (normalized) to be eligible.
 */
export interface PassageAnchor {
  blockIndex: number;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
}

export type PromptStatus = 'open' | 'closed' | 'unresolved';

export interface PassagePrompt {
  id: string;
  groupId: string;
  revisionId: string;
  anchor: PassageAnchor;
  question: string;
  responseType: PromptResponseType;
  /** Allowed choices for single_choice / multi_choice prompts. */
  options?: readonly string[];
  /** Inclusive rating bounds for rating prompts, when the author set them. */
  ratingMin?: number;
  ratingMax?: number;
  required: boolean;
  status: PromptStatus;
  /** User id of the author/host who created the prompt, when known. */
  createdById?: string;
}

/** Value carried by a reader response. Voice/text payloads are kept by reference. */
export type PromptResponseValue =
  | { kind: 'text'; text: string }
  | { kind: 'voice'; audioRef?: string; transcript?: string; durationMs?: number }
  | { kind: 'single_choice'; choice: string }
  | { kind: 'multi_choice'; choices: readonly string[] }
  | { kind: 'rating'; rating: number };

export interface PromptResponse {
  id: string;
  promptId: string;
  readerId: string;
  revisionId: string;
  /** Circle the response belongs to, when the caller knows it (cross-group checks). */
  groupId?: string;
  value: PromptResponseValue;
  /** Epoch ms supplied by the caller. */
  createdAt: number;
  /** Epoch ms supplied by the caller. */
  updatedAt: number;
}

/**
 * Deterministic per-prompt aggregation. `responses` holds the original
 * response objects (by reference, sorted by (createdAt, id)) — voice and
 * text payloads are never copied or altered. Choice/rating counts cover
 * every retained response exactly once per its value kind:
 * single_choice contributes to `countsByChoice`, each selected option of a
 * multi_choice response contributes once to `countsByMultiChoice`, and a
 * rating contributes once to `countsByRating` / `ratingSummary`.
 */
export interface PromptAggregation {
  promptId: string;
  responses: PromptResponse[];
  responseCount: number;
  distinctRespondentCount: number;
  /** Distinct eligible readers who have not responded; 0 when no eligible set is supplied. */
  unansweredCount: number;
  eligibleReaderCount?: number;
  countsByChoice: Record<string, number>;
  countsByMultiChoice: Record<string, number>;
  /** Keys are String(rating), inserted in ascending numeric order. */
  countsByRating: Record<string, number>;
  ratingSummary: {
    count: number;
    sum: number;
    average: number | null;
    min: number | null;
    max: number | null;
  };
  textResponseCount: number;
  voiceResponseCount: number;
}

/* ------------------------------------------------------------------ */
/* Reader feedback status (per reader note/response)                  */
/* ------------------------------------------------------------------ */

export type ReaderFeedbackStatus =
  | 'open'
  | 'addressed'
  | 'retest_requested'
  | 'retested';

export interface FeedbackStatusTransition {
  from: ReaderFeedbackStatus | null;
  to: ReaderFeedbackStatus;
  actorId: string;
  /** Epoch ms supplied by the caller. */
  at: number;
  note?: string;
}

export interface ReaderFeedbackRecord {
  id: string;
  groupId: string;
  readerId: string;
  revisionId: string;
  promptId?: string;
  responseId?: string;
  noteId?: string;
  status: ReaderFeedbackStatus;
  /** Full transition history, oldest first. Never rewritten by a transition. */
  history: FeedbackStatusTransition[];
}

/* ------------------------------------------------------------------ */
/* Revision digest                                                    */
/* ------------------------------------------------------------------ */

export type DigestSection = 'what_changed' | 'what_we_heard' | 'still_open';

export const DIGEST_SECTIONS: readonly DigestSection[] = [
  'what_changed',
  'what_we_heard',
  'still_open',
] as const;

export type DigestStatus = 'draft' | 'published' | 'stale';

export type DigestCitationKind =
  | 'diff_hunk'
  | 'triage_note'
  | 'prompt_result'
  | 'retest';

export interface DigestCitation {
  kind: DigestCitationKind;
  id: string;
}

export interface DigestItem {
  id: string;
  section: DigestSection;
  /** Human-readable text. Editors may rewrite this; the citation may not change. */
  text: string;
  citation: DigestCitation;
}

export interface DigestCounts extends Record<DigestSection, number> {
  total: number;
}

export interface RevisionDigest {
  id: string;
  groupId: string;
  revisionId: string;
  previousRevisionId?: string | null;
  status: DigestStatus;
  sections: Record<DigestSection, DigestItem[]>;
  counts: DigestCounts;
  /** Epoch ms supplied by callers, when known. */
  createdAt?: number;
  updatedAt?: number;
  publishedAt?: number;
  /** New revision that superseded this digest, when marked stale. */
  staleForRevisionId?: string;
}

/**
 * One structured diff hunk. `text` is the primary display text; when only
 * `oldText` is present (pure deletion) it is used for display instead.
 */
export interface DigestDiffHunk {
  id: string;
  groupId?: string;
  revisionId?: string;
  previousRevisionId?: string;
  kind?: 'insert' | 'delete' | 'replace' | 'equal';
  text?: string;
  oldText?: string;
  newText?: string;
  blockIndex?: number;
}

/** A reader note after author/host triage. */
export interface TriagedNote {
  id: string;
  groupId?: string;
  readerId?: string;
  promptId?: string;
  responseId?: string;
  /** Revision the note is anchored to (its origin). Not used for digest filtering. */
  revisionId?: string;
  /** Revision in which the note was marked addressed, when this digest must match it. */
  addressedRevisionId?: string;
  status: ReaderFeedbackStatus;
  text?: string;
  summary?: string;
}

/** Aggregate outcome of one prompt, as reported to the digest. */
export interface PromptOutcome {
  id: string;
  groupId?: string;
  promptId: string;
  revisionId?: string;
  status: PromptStatus;
  responseCount?: number;
  summary?: string;
  text?: string;
}

/** Result of retesting addressed feedback in the new revision. */
export interface RetestVerdict {
  id: string;
  groupId?: string;
  /** Revision the retest was run against; digests only include matching retests. */
  revisionId?: string;
  feedbackId?: string;
  noteId?: string;
  responseId?: string;
  verdict: 'passed' | 'failed' | 'pending';
  summary?: string;
  text?: string;
}