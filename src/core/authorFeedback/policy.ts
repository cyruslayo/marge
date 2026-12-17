/**
 * Visibility / authorization policy for the Author Feedback Loop.
 *
 * These pure functions are the tested spec; the server must enforce the
 * same matrix (see docs/operations/testing.md for the authz-matrix style
 * this mirrors). The policy is fail-closed: missing membership, a missing
 * spoiler-unlock input, or a cross-group target all deny.
 *
 * Policy table (actor = resolved role; "editor" = author or host):
 *
 * | Action                  | author/host | member (active)                  | guest |
 * |-------------------------|-------------|----------------------------------|-------|
 * | prompt.create/edit/close| allow*      | deny                             | deny  |
 * | prompt.view             | allow (any status, spoiler-exempt)| only open/closed, block unlocked, not draft | deny |
 * | prompt.respond          | deny (editors triage, not respond)| only open, block unlocked, not draft | deny |
 * | response.view           | allow (any response)             | only own response                | deny  |
 * | response.triage.view    | allow (aggregates + clusters)    | deny                             | deny  |
 * | feedback.transition     | allow (valid graph only, enforced by digest.ts) | deny, except respondent confirming retest_requested -> retested | deny |
 * | digest.create/edit/    | allow*      | deny                             | deny  |
 * |   publish               |             |                                  |       |
 * | digest.view             | allow (any status)               | only published                   | deny  |
 *
 * Standing rules, applied before the table:
 * - Cross-group: when `ctx.groupId` is set and the target resource
 *   (prompt/response/digest/feedback) carries a different `groupId`, deny.
 * - Removed membership (`membershipStatus: 'removed'`) denies everything,
 *   for every role — including the respondent seeing their own response.
 * - Membership: an explicit `membershipStatus` wins; when omitted,
 *   author/host are treated as active and member/guest as `none`
 *   (fail-closed). Any non-active effective membership denies.
 * - Archived circle: all writes deny for everyone; member/guest reads
 *   deny; author/host reads still work. This matches the existing server
 *   behaviour (writes 410, member reads 403, host reads work).
 * - Drafts: a target flagged draft (`targetIsDraft`, or a digest whose
 *   status is `draft`) is invisible to members/guests.
 * - Spoilers: readers see/respond to a prompt only when its anchored
 *   block is unlocked. The caller supplies that as the explicit boolean
 *   input `isBlockUnlocked` in the context (usually derived with
 *   {@link isBlockUnlockedForReader} from the reader's progress), or by
 *   revealing the block explicitly. Reread behaviour: progress is the
 *   furthest block ever reached (monotonic), so going back to reread
 *   never re-locks a block; an explicit reveal unlocks only the listed
 *   block(s), never later ones. Authors/hosts are spoiler-exempt for
 *   viewing/triage, but that exemption never grants them `prompt.respond`.
 *
 * Assumption recorded for integration: host is treated as an authorized
 * editorial delegate for prompt management and digest publication (the
 * "authorized host where specified" case), matching "only author/host can
 * see triage". If a deployment wants author-only publishing, tighten the
 * `isEditor` checks in that deployment's server layer — the pure matrix
 * below is the contract this repo tests.
 */

import type {
  Actor,
  DigestStatus,
  MembershipStatus,
  PassagePrompt,
  PromptResponse,
  PromptStatus,
  ReaderFeedbackRecord,
  ReaderFeedbackStatus,
  RevisionDigest,
} from './types';

export type AuthorFeedbackAction =
  | 'prompt.create'
  | 'prompt.edit'
  | 'prompt.close'
  | 'prompt.view'
  | 'prompt.respond'
  | 'response.view'
  | 'response.triage.view'
  | 'clusters.view'
  | 'feedback.transition'
  | 'digest.create'
  | 'digest.edit'
  | 'digest.publish'
  | 'digest.view';

export const AUTHOR_FEEDBACK_ACTIONS: readonly AuthorFeedbackAction[] = [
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

export type AuthorizationDenyReason =
  | 'ok'
  | 'invalid_actor'
  | 'invalid_action'
  | 'cross_group'
  | 'removed'
  | 'not_member'
  | 'guest'
  | 'forbidden_role'
  | 'archived'
  | 'archived_read'
  | 'draft'
  | 'spoiler_locked'
  | 'prompt_not_open'
  | 'prompt_unresolved'
  | 'digest_not_published'
  | 'not_respondent'
  | 'missing_target';

export interface AuthorizationDecision {
  allowed: boolean;
  reason: AuthorizationDenyReason;
}

/** Structural views of targets; full domain objects satisfy these. */
export interface PromptTarget {
  groupId?: string;
  status?: PromptStatus;
}
export interface ResponseTarget {
  groupId?: string;
  readerId?: string;
  promptId?: string;
}
export interface DigestTarget {
  groupId?: string;
  status?: DigestStatus;
}
export interface FeedbackTarget {
  groupId?: string;
  readerId?: string;
  status?: ReaderFeedbackStatus;
}

export interface AuthorizationContext {
  actor: Actor;
  /** Expected circle for this request; targets in other groups deny. */
  groupId?: string;
  /** Explicit standing; see module doc for the default when omitted. */
  membershipStatus?: MembershipStatus;
  /** The target circle has been archived. */
  circleArchived?: boolean;
  /**
   * Explicit spoiler input: true only when the anchored block is unlocked
   * for this reader (progress-based or explicitly revealed). Absent means
   * locked (fail-closed) for member prompt view/respond.
   */
  isBlockUnlocked?: boolean;
  /** Target resource is an unpublished draft (also derived from digest status). */
  targetIsDraft?: boolean;
  prompt?: PromptTarget | PassagePrompt | null;
  response?: ResponseTarget | PromptResponse | null;
  digest?: DigestTarget | RevisionDigest | null;
  feedback?: FeedbackTarget | ReaderFeedbackRecord | null;
  /** Intended feedback status, for the respondent-retest exception. */
  transitionTo?: ReaderFeedbackStatus;
}

export interface ReaderBlockProgress {
  /** Furthest block index ever reached (monotonic across rereads). */
  furthestBlockIndex: number;
  /** Blocks the reader explicitly revealed; reveals only those blocks. */
  revealedBlockIndices?: readonly number[];
}

/**
 * Spoiler predicate: a block is unlocked when the reader has reached it
 * (furthest-ever progress, so rereading earlier blocks never re-locks) or
 * has explicitly revealed exactly this block. Revealing one block never
 * unlocks later blocks. Invalid progress reveals nothing.
 */
export function isBlockUnlockedForReader(
  blockIndex: number,
  progress: ReaderBlockProgress | null | undefined
): boolean {
  if (!progress || !Number.isFinite(blockIndex)) return false;
  if ((progress.revealedBlockIndices ?? []).includes(blockIndex)) return true;
  const furthest = progress.furthestBlockIndex;
  return (
    typeof furthest === 'number' &&
    Number.isFinite(furthest) &&
    blockIndex <= furthest
  );
}

/** Convenience form for prompts: unlocked when their anchored block is. */
export function isPromptBlockUnlocked(
  prompt: PassagePrompt,
  progress: ReaderBlockProgress | null | undefined
): boolean {
  return isBlockUnlockedForReader(prompt.anchor.blockIndex, progress);
}

const WRITE_ACTIONS: ReadonlySet<AuthorFeedbackAction> = new Set([
  'prompt.create',
  'prompt.edit',
  'prompt.close',
  'prompt.respond',
  'feedback.transition',
  'digest.create',
  'digest.edit',
  'digest.publish',
]);

function deny(reason: AuthorizationDenyReason): AuthorizationDecision {
  return { allowed: false, reason };
}
function allow(): AuthorizationDecision {
  return { allowed: true, reason: 'ok' };
}

export function isEditorRole(role: Actor['role']): boolean {
  return role === 'author' || role === 'host';
}

function effectiveMembership(ctx: AuthorizationContext): MembershipStatus {
  if (ctx.membershipStatus) return ctx.membershipStatus;
  return isEditorRole(ctx.actor?.role) ? 'active' : 'none';
}

function targetGroup(ctx: AuthorizationContext): string | undefined {
  return (
    ctx.prompt?.groupId ??
    ctx.response?.groupId ??
    ctx.digest?.groupId ??
    ctx.feedback?.groupId ??
    undefined
  );
}

function isDraftTarget(ctx: AuthorizationContext, action: AuthorFeedbackAction): boolean {
  if (ctx.targetIsDraft === true) return true;
  // A draft *digest* only taints digest views; a stray digest in a prompt
  // context (or vice versa) must not change decisions for other actions.
  if (action === 'digest.view' && ctx.digest?.status === 'draft') return true;
  return false;
}

/**
 * Standing checks shared by every action. Returns a deny decision or null
 * when standing is fine. Archived handling depends on the action kind, so
 * it is applied by the caller after role checks that need role context —
 * except that members/guests lose archived reads too.
 */
function standingDeny(
  ctx: AuthorizationContext,
  action: AuthorFeedbackAction
): AuthorizationDecision | null {
  const actor = ctx.actor;
  if (
    !actor ||
    typeof actor.userId !== 'string' ||
    actor.userId.length === 0 ||
    (actor.role !== 'author' &&
      actor.role !== 'host' &&
      actor.role !== 'member' &&
      actor.role !== 'guest')
  ) {
    return deny('invalid_actor');
  }
  if (ctx.groupId !== undefined) {
    const group = targetGroup(ctx);
    if (group !== undefined && group !== ctx.groupId) return deny('cross_group');
  }
  const membership = effectiveMembership(ctx);
  if (ctx.membershipStatus === 'removed' || membership === 'removed') {
    return deny('removed');
  }
  if (membership !== 'active') return deny('not_member');
  if (actor.role === 'guest') return deny('guest');
  if (ctx.circleArchived) {
    if (WRITE_ACTIONS.has(action)) return deny('archived');
    if (!isEditorRole(actor.role)) return deny('archived_read');
  }
  return null;
}

/** The single entry point implementing the documented policy table. */
export function authorize(
  action: AuthorFeedbackAction,
  ctx: AuthorizationContext
): AuthorizationDecision {
  if (!AUTHOR_FEEDBACK_ACTIONS.includes(action)) return deny('invalid_action');
  if (!ctx || !ctx.actor) return deny('invalid_actor');

  const standing = standingDeny(ctx, action);
  if (standing) return standing;

  const role = ctx.actor.role;
  const editor = isEditorRole(role);

  switch (action) {
    case 'prompt.create':
    case 'prompt.edit':
    case 'prompt.close': {
      return editor ? allow() : deny('forbidden_role');
    }
    case 'prompt.view': {
      if (editor) return allow();
      // Member reader view (guests and non-members already denied above).
      if (isDraftTarget(ctx, action)) return deny('draft');
      const status = ctx.prompt?.status;
      if (status === 'unresolved') return deny('prompt_unresolved');
      if (ctx.isBlockUnlocked !== true) return deny('spoiler_locked');
      return allow();
    }
    case 'prompt.respond': {
      if (editor) return deny('forbidden_role');
      if (role !== 'member') return deny('forbidden_role');
      if (isDraftTarget(ctx, action)) return deny('draft');
      const status = ctx.prompt?.status;
      if (status !== undefined && status !== 'open') {
        return deny(status === 'unresolved' ? 'prompt_unresolved' : 'prompt_not_open');
      }
      if (status === undefined) return deny('missing_target');
      if (ctx.isBlockUnlocked !== true) return deny('spoiler_locked');
      const respondent = ctx.response?.readerId;
      if (respondent !== undefined && respondent !== ctx.actor.userId) {
        return deny('not_respondent');
      }
      return allow();
    }
    case 'response.view': {
      if (editor) return allow();
      const readerId = ctx.response?.readerId;
      if (readerId === undefined) return deny('missing_target');
      return readerId === ctx.actor.userId ? allow() : deny('not_respondent');
    }
    case 'response.triage.view':
    case 'clusters.view': {
      return editor ? allow() : deny('forbidden_role');
    }
    case 'feedback.transition': {
      if (editor) return allow();
      // Narrow respondent exception: confirming their own retest.
      if (
        role === 'member' &&
        ctx.feedback?.readerId === ctx.actor.userId &&
        ctx.feedback?.status === 'retest_requested' &&
        ctx.transitionTo === 'retested'
      ) {
        return allow();
      }
      return deny('forbidden_role');
    }
    case 'digest.create':
    case 'digest.edit':
    case 'digest.publish': {
      return editor ? allow() : deny('forbidden_role');
    }
    case 'digest.view': {
      if (editor) return allow();
      if (isDraftTarget(ctx, action)) return deny('draft');
      const status = ctx.digest?.status;
      if (status === undefined) return deny('missing_target');
      if (status !== 'published') return deny('digest_not_published');
      return allow();
    }
    default:
      return deny('invalid_action');
  }
}

/* Named `can*` helpers — thin, readable wrappers over {@link authorize}. */

export function canCreatePrompt(ctx: AuthorizationContext): boolean {
  return authorize('prompt.create', ctx).allowed;
}
export function canEditPrompt(ctx: AuthorizationContext): boolean {
  return authorize('prompt.edit', ctx).allowed;
}
export function canClosePrompt(ctx: AuthorizationContext): boolean {
  return authorize('prompt.close', ctx).allowed;
}
export function canViewPrompt(ctx: AuthorizationContext): boolean {
  return authorize('prompt.view', ctx).allowed;
}
export function canRespondToPrompt(ctx: AuthorizationContext): boolean {
  return authorize('prompt.respond', ctx).allowed;
}
export function canViewResponse(ctx: AuthorizationContext): boolean {
  return authorize('response.view', ctx).allowed;
}
export function canViewTriageAggregates(ctx: AuthorizationContext): boolean {
  return authorize('response.triage.view', ctx).allowed;
}
/** Alias matching the triage wording of the spec. */
export const canViewTriageResponses = canViewTriageAggregates;
export function canViewClusters(ctx: AuthorizationContext): boolean {
  return authorize('clusters.view', ctx).allowed;
}
export function canTransitionFeedback(ctx: AuthorizationContext): boolean {
  return authorize('feedback.transition', ctx).allowed;
}
export function canCreateDigest(ctx: AuthorizationContext): boolean {
  return authorize('digest.create', ctx).allowed;
}
export function canEditDigest(ctx: AuthorizationContext): boolean {
  return authorize('digest.edit', ctx).allowed;
}
export function canPublishDigest(ctx: AuthorizationContext): boolean {
  return authorize('digest.publish', ctx).allowed;
}
export function canViewDigest(ctx: AuthorizationContext): boolean {
  return authorize('digest.view', ctx).allowed;
}

/**
 * Human-readable rendering of the policy table, exported so servers and
 * tests pin the same documented matrix instead of drifting copies.
 */
export const AUTHOR_FEEDBACK_POLICY_TABLE: readonly {
  action: AuthorFeedbackAction;
  rule: string;
}[] = [
  { action: 'prompt.create', rule: 'author/host, active, not archived' },
  { action: 'prompt.edit', rule: 'author/host, active, not archived' },
  { action: 'prompt.close', rule: 'author/host, active, not archived' },
  {
    action: 'prompt.view',
    rule: 'author/host any status; member only open/closed, not draft, block unlocked; guest never',
  },
  {
    action: 'prompt.respond',
    rule: 'member only, prompt open, not draft, block unlocked, responding as self; editors never respond',
  },
  {
    action: 'response.view',
    rule: 'author/host any response; member only own response; peers never; removed/archived members lose even own access',
  },
  { action: 'response.triage.view', rule: 'author/host only' },
  { action: 'clusters.view', rule: 'author/host only' },
  {
    action: 'feedback.transition',
    rule: 'author/host (graph-valid transitions only); respondent member may only confirm retest_requested -> retested',
  },
  { action: 'digest.create', rule: 'author/host, active, not archived' },
  { action: 'digest.edit', rule: 'author/host, active, not archived; text only, citations preserved' },
  { action: 'digest.publish', rule: 'author/host, active, not archived; idempotent once published' },
  {
    action: 'digest.view',
    rule: 'author/host any status; member only published (never draft/stale), active, not archived; guest never',
  },
] as const;