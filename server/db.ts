import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createAuthorFeedbackMethods,
  type AuthorFeedbackRepositoryMethods,
} from './authorFeedbackDb';
import { createLibraryStore, type LibraryStore } from './libraryDb';
import { isEncryptedEnvelope } from '../src/core/e2ee';
import { isSameAnchorPosition, sanitizeContinuation } from '../src/core/passage';

export type GroupMode = 'byo_epub' | 'author_beta';
export type PlanTier = 'free' | 'book_club_pro' | 'author_pass';

/** Passwordless account row. Email is stored lower-cased and unique. */
export interface UserRecord {
  id: string;
  email: string;
  google_sub: string | null;
  display_name: string | null;
  color: string | null;
  pro_expires_at: number | null;
  created_at: number;
}

export interface UpsertUserInput {
  email: string;
  google_sub?: string | null;
  display_name?: string | null;
  color?: string | null;
  pro_expires_at?: number | null;
}

export interface AuthOtpRecord {
  id: string;
  email: string;
  attempts: number;
  expires_at: number;
  created_at: number;
}

export type OtpVerifyResult =
  | { ok: true; email: string }
  | {
      ok: false;
      reason: 'not_found' | 'expired' | 'locked' | 'invalid';
      attempts_left: number;
    };

export interface AuthSessionRecord {
  token_hash: string;
  user_id: string;
  expires_at: number;
  created_at: number;
}

/** 10 minutes, per the Sprint 1A auth spec. */
export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
/** 30 days, per the Sprint 1A auth spec. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** OTP codes are stored as SHA-256 hex digests, never in plaintext. */
export function hashOtpCode(code: string): string {
  return crypto.createHash('sha256').update(code, 'utf8').digest('hex');
}

/** Circle calendar-feed tokens are stored as SHA-256 hex digests, never in plaintext. */
export function hashCircleCalendarToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface GroupRecord {
  id: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  author_epub_key: string | null;
  plan_tier: PlanTier;
  plan_expires_at: number | null;
  paystack_reference: string | null;
  host_public_jwk: string | null;
  /** URL-safe token embedded in the invite link. Rotating it invalidates old links. */
  invite_token: string | null;
  /** Epoch ms when the invite token was last rotated. Null means the first token was never shared. */
  invite_rotated_at: number | null;
  /** Epoch ms when the host archived the Circle. Archived Circles reject new joins. */
  archived_at: number | null;
  /**
   * Epoch ms when the host set the book down. The Circle takes no new readers and leaves the host's
   * Free slot, but everyone in it goes on reading and writing. Null while it is open.
   */
  set_down_at: number | null;
  /** True when the Circle is listed in Discover as an Open Book Club. */
  is_public: boolean;
  /** Discover category chosen by the host, or null when unlisted. */
  category: string | null;
  /** One-line public pitch shown in Discover. */
  description: string | null;
  /** Pointer to the live revision row. Null = legacy group; the groups row itself is the current document. */
  current_revision_id: number | null;
  /** Epoch ms when non-host manuscript access closes for this Circle (P2). Null = open-ended. */
  access_until: number | null;
  created_at: number;
}

export interface CreateGroupInput {
  id: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  author_epub_key?: string | null;
  plan_tier?: PlanTier;
  plan_expires_at?: number | null;
  host_public_jwk?: string | null;
  is_public?: boolean;
  category?: string | null;
  description?: string | null;
  created_at?: number;
}

/** The access ladder a single Circle inherits from its host's plan. */
export interface GroupEntitlementsRecord {
  effectiveTier: 'free' | 'book_club_pro' | 'author_pass';
  maxMembers: 3 | 50;
  /** Null means unlimited. */
  maxVoiceMemos: 5 | null;
  liveStageAllowed: boolean;
  editorialAllowed: boolean;
  isExpired: boolean;
}

export interface JoinAttemptRecord {
  id: string;
  group_id: string;
  requester_user_id: string;
  display_name: string | null;
  attempted_at: number;
  dismissed: number;
}

export interface BlockedJoinRequest {
  id: string;
  user_id: string;
  display_name: string | null;
  attempted_at: number;
}

export interface SyncedAnnotationRecord {
  id: string;
  group_id: string;
  doc_hash: string;
  author_id: string;
  payload_json: string;
  created_at: number;
  seq: number;
  hlc: string | null;
  updated_at: number | null;
}

export interface ProgressSnapshotRecord {
  group_id: string;
  user_id: string;
  cts_hash: string | null;
  high_water_block: number;
  total_blocks: number;
  progress_pct: number | null;
  /** Highest chapter index the reader has reached, used for spoiler-safe lounge mentions. */
  high_water_chapter: number | null;
  updated_at: number;
  display_name: string | null;
  color: string | null;
}

export interface MemberRecord {
  group_id: string;
  user_id: string;
  display_name: string | null;
  color: string | null;
  joined_at: number;
  last_seen_at: number;
  progress_pct: number | null;
  high_water_block: number | null;
  total_blocks: number | null;
  /** Highest chapter index the reader has reached, when the client has reported one. */
  high_water_chapter: number | null;
  /** Beta reader role: reader|developmental|sensitivity|proof|target. Defaults to reader. */
  role: string;
  /** Epoch ms of the confidentiality acknowledgement at join, when taken. */
  confidentiality_ack_at: number | null;
}

export interface MemberUpsertInput {
  display_name?: string | null;
  color?: string | null;
  role?: string | null;
  confidentiality_ack_at?: number | null;
}

export interface GroupSummaryRecord {
  member_count: number;
  members: Array<Pick<MemberRecord, 'user_id' | 'display_name' | 'color' | 'progress_pct'>>;
  new_annotation_count: number;
}

export interface GroupRevisionRecord {
  id: number;
  group_id: string;
  revision_number: number;
  cts_hash: string;
  shingle_signature: number[];
  author_epub_key: string;
  label: string | null;
  created_at: number;
}

export type MigrationStatus = 'unchanged' | 'edited' | 'orphaned';

export interface RevisionMigrationItemInput {
  annotation_id: string;
  status: MigrationStatus;
  resolved_block_index: number | null;
  resolved_start_offset?: number | null;
  resolved_end_offset?: number | null;
  score?: number | null;
}

export interface RevisionMigrationRecord {
  id: number;
  group_id: string;
  to_revision_id: number;
  summary: {
    total: number;
    unchanged: number;
    edited: number;
    orphaned: number;
    resolved_or_removed?: number;
  };
  created_by: string | null;
  created_at: number;
}

export interface TelemetryAggRecord {
  group_id: string;
  block_index: number;
  total_dwell_ms: number;
  total_rereads: number;
  sample_count: number;
}

export interface CheckpointRecord {
  id: string;
  group_id: string;
  chapter_index: number;
  prompt_text: string;
  options: string[];
  created_at: number;
  tallies: Record<string, number>;
  total_responses: number;
}

/** A host-set reading goal for a Circle, such as "Week 1: Chapters 1–4". */
export interface GroupMilestoneRecord {
  id: string;
  group_id: string;
  title: string;
  target_chapter_index: number;
  target_block_index: number | null;
  due_at: number;
  created_at: number;
}

export interface CreateMilestoneInput {
  id?: string;
  group_id: string;
  title: string;
  target_chapter_index: number;
  target_block_index?: number | null;
  due_at: number;
  created_at?: number;
}

/**
 * The one active host-authored reading plan for a Circle ("Circle Rhythm").
 * The plan field is the validated ReadingPlan JSON from src/core/circles
 * (stored edition-independently: milestone fractions, labels, due dates);
 * the server never generates plans. Version starts at 1 and increments on
 * every PUT.
 */
export interface GroupReadingPlanRecord {
  group_id: string;
  plan: unknown;
  updated_by: string;
  updated_at: number;
  version: number;
}

/** A host-scheduled timed live session for a Circle. Epoch-ms timestamps. */
export interface ScheduledSessionRecord {
  id: string;
  group_id: string;
  title: string;
  starts_at: number;
  duration_minutes: number;
  /** Fraction of the book covered by the session (0..1), or null when unset. */
  spoiler_scope_fraction: number | null;
  /** Free-form chapter-scope label, or null when unset. */
  scope_label: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** Epoch ms when cancelled; cancelled sessions stay as STATUS:CANCELLED feed events. */
  cancelled_at: number | null;
  /** ICS SEQUENCE: starts at 0, increments on every edit and on cancel. */
  sequence: number;
}

export interface CreateScheduledSessionInput {
  group_id: string;
  title: string;
  starts_at: number;
  duration_minutes: number;
  spoiler_scope_fraction?: number | null;
  scope_label?: string | null;
  created_by: string;
  created_at?: number;
}

export interface UpdateScheduledSessionInput {
  title?: string;
  starts_at?: number;
  duration_minutes?: number;
  spoiler_scope_fraction?: number | null;
  scope_label?: string | null;
  updated_at?: number;
}

/**
 * A revocable per-member calendar-feed credential. Only the SHA-256 hash of
 * the raw token is stored; the raw token is returned once at creation.
 */
export interface CircleCalendarTokenRecord {
  id: string;
  token_hash: string;
  group_id: string;
  user_id: string;
  created_at: number;
  revoked_at: number | null;
}

export interface CreatedCircleCalendarToken {
  id: string;
  /** Raw token — returned to the caller exactly once, never stored. */
  token: string;
  group_id: string;
  user_id: string;
  created_at: number;
  revoked_at: number | null;
}

/** One message in a Circle's spoiler-gated Chapter Lounge. */
export interface GroupMessageRecord {
  id: string;
  group_id: string;
  chapter_index: number;
  author_id: string;
  author_name: string | null;
  author_color: string | null;
  body: string;
  created_at: number;
}

export interface CreateGroupMessageInput {
  id?: string;
  group_id: string;
  chapter_index: number;
  author_id: string;
  author_name?: string | null;
  author_color?: string | null;
  body: string;
  created_at?: number;
}

export interface VaultOpRecord {
  vault_id: string;
  seq: number;
  op_id: string;
  hlc: string;
  ciphertext_json: string;
  created_at: number;
}

export interface PublishedEditionRecord {
  id: string;
  cts_hash: string;
  title: string;
  shingle_signature: number[];
  creator_name: string;
  edition_title: string;
  description: string | null;
  track_kind: 'commentary' | 'study_guide' | 'club_archive';
  blob_key: string;
  annotation_count: number;
  /** Zero means the track is free to attach. */
  price_kobo: number;
  /** Optional Paystack subaccount code for the creator's 85% split. */
  creator_subaccount: string | null;
  /** Discover category chosen by the creator, or null when unlisted. */
  category: string | null;
  created_at: number;
}

export interface PaymentRecord {
  reference: string;
  user_id: string | null;
  group_id: string | null;
  edition_id: string | null;
  sku: string;
  amount_kobo: number;
  currency: string;
  status: string;
  created_at: number;
  paid_at: number | null;
}

export interface CreatePaymentInput {
  reference: string;
  user_id?: string | null;
  group_id?: string | null;
  edition_id?: string | null;
  sku: string;
  amount_kobo: number;
  currency?: string;
  status?: string;
  created_at?: number;
  paid_at?: number | null;
}

export interface PromoCodeRecord {
  code: string;
  sku: string;
  duration_days: number;
  max_uses: number;
  uses: number;
  expires_at: number | null;
}

export type PromoRedeemResult =
  | { ok: true; promo: PromoCodeRecord }
  | { ok: false; reason: 'not_found' | 'exhausted' | 'expired' };

export interface EditionEntitlementRecord {
  user_id: string;
  edition_id: string;
  reference: string | null;
  granted_at: number;
}

/** A browser PushSubscription, stored per signed-in reader. */
export interface PushSubscriptionRecord {
  endpoint: string;
  user_id: string;
  p256dh: string;
  auth: string;
  created_at: number;
}

export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at?: number;
}

/** One stored blob, tracked so a Circle's storage quota can be enforced. */
export interface BlobObjectRecord {
  key: string;
  group_id: string | null;
  owner_user_id: string | null;
  bytes: number;
  content_type: string | null;
  created_at: number;
}

export interface RecordBlobObjectInput {
  key: string;
  group_id?: string | null;
  owner_user_id?: string | null;
  bytes: number;
  content_type?: string | null;
  created_at?: number;
}

export type NotificationKind =
  | 'join_blocked'
  | 'reply'
  | 'annotation'
  | 'live_stage'
  | 'revision'
  | 'milestone'
  | (string & {});

export interface NotificationRecord {
  id: string;
  user_id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  url: string;
  group_id: string | null;
  read_at: number | null;
  created_at: number;
}

export interface CreateNotificationInput {
  id?: string;
  user_id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  url: string;
  group_id?: string | null;
  read_at?: number | null;
  created_at?: number;
}

export interface NotificationPrefsRecord {
  user_id: string;
  replies: boolean;
  circle_activity: boolean;
  live_stage: boolean;
  host_alerts: boolean;
}

export type NotificationPrefsPatch = Partial<Omit<NotificationPrefsRecord, 'user_id'>>;

export interface NotificationListRecord {
  notifications: NotificationRecord[];
  unread_count: number;
}

/** The kinds of content a reader can report from the safety menu. */
export type AbuseTargetKind = 'user' | 'annotation' | 'message' | 'group' | 'edition';

export interface AbuseReportRecord {
  id: string;
  reporter_user_id: string;
  target_kind: string;
  target_id: string;
  group_id: string | null;
  reason: string;
  details: string | null;
  status: string;
  created_at: number;
}

export interface CreateAbuseReportInput {
  id?: string;
  reporter_user_id: string;
  target_kind: AbuseTargetKind | string;
  target_id: string;
  group_id?: string | null;
  reason: string;
  details?: string | null;
  status?: string;
  created_at?: number;
}

export interface ServerRepository extends AuthorFeedbackRepositoryMethods {
  createGroup(input: CreateGroupInput): GroupRecord;
  getGroup(id: string): GroupRecord | null;
  getGroupByPaystackReference(reference: string): GroupRecord | null;
  countGroupsHostedBy(hostUserId: string, now?: number): number;
  listGroupsHostedBy(hostUserId: string, now?: number): GroupRecord[];
  /** Non-archived Open Book Clubs, newest first, with optional text/category filters. */
  listPublicGroups(options?: {
    query?: string;
    category?: string;
    limit?: number;
  }): GroupRecord[];
  rotateGroupInviteToken(groupId: string): GroupRecord | null;
  archiveGroup(groupId: string): GroupRecord | null;
  /** Sets the book down, or picks it back up. */
  setGroupDown(groupId: string, down: boolean): GroupRecord | null;
  removeMember(groupId: string, userId: string, ban?: boolean): boolean;
  isBannedFromGroup(groupId: string, userId: string): boolean;
  updateGroupPlan(
    id: string,
    planTier: PlanTier,
    paystackReference?: string | null,
    planExpiresAt?: number | null
  ): GroupRecord | null;
  resolveGroupEntitlements(groupId: string, now?: number): GroupEntitlementsRecord | null;
  recordJoinAttempt(
    groupId: string,
    requesterUserId: string,
    displayName?: string | null,
    now?: number
  ): JoinAttemptRecord;
  listJoinAttempts(groupId: string, includeDismissed?: boolean): JoinAttemptRecord[];
  dismissJoinAttempts(groupId: string, attemptIds?: string[]): number;
  countVoiceMemos(groupId: string): number;
  hasAnnotation(id: string): boolean;
  getAnnotation(id: string): SyncedAnnotationRecord | null;
  upsertAnnotation(
    groupId: string,
    docHash: string,
    authorId: string,
    id: string,
    payload: unknown,
    createdAt?: number,
    hlc?: string | null,
    updatedAt?: number | null
  ): SyncedAnnotationRecord;
  listAnnotations(groupId: string): SyncedAnnotationRecord[];
  listAnnotationsSince(groupId: string, sinceSeq: number): {
    rows: SyncedAnnotationRecord[];
    latest_seq: number;
  };
  upsertProgress(
    groupId: string,
    userId: string,
    highWaterBlock: number,
    totalBlocks: number,
    progressPct?: number | null,
    chapterIndex?: number | null,
    ctsHash?: string | null
  ): ProgressSnapshotRecord;
  upsertTelemetryV2(input: {
    group_id: string;
    reader_key: string;
    batch_id: string;
    session_key: string;
    day_key: string;
    cts_hash: string;
    entries: Array<{
      block_index: number;
      chapter_index: number;
      word_count: number;
      dwell_ms: number;
      reread_count: number;
    }>;
  }): boolean;
  listTelemetryV2(
    groupId: string,
    ctsHash: string
  ): Array<{
    reader_key: string;
    block_index: number;
    chapter_index: number;
    word_count: number;
    dwell_ms: number;
    reread_count: number;
  }>;
  deleteTelemetryForReader(groupId: string, readerKey: string): void;
  saveRevisionBlocks(
    groupId: string,
    ctsHash: string,
    blocks: Array<{
      block_index: number;
      chapter_index: number;
      word_count: number;
      block_hash?: string | null;
    }>
  ): number;
  listRevisionBlocks(
    groupId: string,
    ctsHash: string
  ): Array<{
    block_index: number;
    chapter_index: number;
    word_count: number;
    block_hash: string | null;
  }>;
  createForm(input: {
    id: string;
    group_id: string;
    kind: string;
    chapter_index: number | null;
    title: string | null;
    schema: unknown;
  }): {
    id: string;
    group_id: string;
    kind: string;
    chapter_index: number | null;
    title: string | null;
    schema: unknown;
    created_at: number;
  };
  listForms(
    groupId: string,
    viewerId?: string | null
  ): Array<{
    id: string;
    group_id: string;
    kind: string;
    chapter_index: number | null;
    title: string | null;
    schema: unknown;
    created_at: number;
    response_count: number;
    responded: boolean;
  }>;
  respondForm(formId: string, userId: string, answers: unknown): void;
  listFormResponses(
    groupId: string,
    formId: string
  ): Array<{ user_id: string; answers: unknown; created_at: number }>;
  listProgress(groupId: string): ProgressSnapshotRecord[];
  upsertMember(groupId: string, userId: string, input?: MemberUpsertInput): MemberRecord;
  setAccessUntil(groupId: string, accessUntil: number | null): GroupRecord | null;
  setMemberRole(groupId: string, userId: string, role: string): boolean;
  listMembers(groupId: string): MemberRecord[];
  summarizeGroup(groupId: string, since: number, excludeAuthors?: string[]): GroupSummaryRecord;
  listGroupMessages(
    groupId: string,
    chapterIndex?: number | null,
    limit?: number
  ): GroupMessageRecord[];
  createGroupMessage(input: CreateGroupMessageInput): GroupMessageRecord;
  deleteGroupMessage(groupId: string, messageId: string): boolean;
  createRevision(input: {
    group_id: string;
    cts_hash: string;
    shingle_signature: number[];
    author_epub_key: string;
    label?: string | null;
  }): GroupRevisionRecord;
  listRevisions(groupId: string): GroupRevisionRecord[];
  getCurrentRevision(groupId: string): GroupRevisionRecord | null;
  saveRevisionMigration(input: {
    group_id: string;
    to_revision_id: number;
    summary: RevisionMigrationRecord['summary'];
    items: RevisionMigrationItemInput[];
    created_by?: string | null;
  }): { migration: RevisionMigrationRecord; saved_items: number };
  getRevisionMigration(groupId: string, toRevisionId: number): RevisionMigrationRecord | null;
  /** Host triage on one annotation (sidecars only). Returns false when not found in group. */
  setAnnotationTriage(
    groupId: string,
    annotationId: string,
    patch: { status?: string | null; note?: string | null },
    actorId: string | null
  ): boolean;
  listAnnotationTriage(groupId: string): Array<{
    annotation_id: string;
    author_id: string;
    doc_hash: string;
    migration_status: string | null;
    target_revision_id: number | null;
    resolved_block_index: number | null;
    triage_status: string | null;
    triage_note: string | null;
    triaged_by: string | null;
    triaged_at: number | null;
  }>;
  upsertTelemetry(
    groupId: string,
    entries: Array<{ block_index: number; dwell_ms: number; reread_count: number }>
  ): void;
  listTelemetry(groupId: string): TelemetryAggRecord[];
  createCheckpoint(input: {
    id: string;
    group_id: string;
    chapter_index: number;
    prompt_text: string;
    options: string[];
  }): CheckpointRecord;
  listCheckpoints(groupId: string): CheckpointRecord[];
  respondCheckpoint(checkpointId: string, userId: string, choice: string, noteText?: string | null): void;
  listMilestones(groupId: string): GroupMilestoneRecord[];
  createMilestone(input: CreateMilestoneInput): GroupMilestoneRecord;
  deleteMilestone(groupId: string, milestoneId: string): boolean;
  getReadingPlan(groupId: string): GroupReadingPlanRecord | null;
  putReadingPlan(
    groupId: string,
    plan: unknown,
    updatedBy: string,
    now?: number
  ): GroupReadingPlanRecord;
  deleteReadingPlan(groupId: string): boolean;
  listScheduledSessions(groupId: string): ScheduledSessionRecord[];
  getScheduledSession(groupId: string, sessionId: string): ScheduledSessionRecord | null;
  createScheduledSession(input: CreateScheduledSessionInput): ScheduledSessionRecord;
  /** Applies a validated patch and bumps sequence by 1. Null when missing or already cancelled. */
  updateScheduledSession(
    groupId: string,
    sessionId: string,
    patch: UpdateScheduledSessionInput
  ): ScheduledSessionRecord | null;
  /** Soft-cancel: stamps cancelled_at and bumps sequence. Idempotent when already cancelled. */
  cancelScheduledSession(
    groupId: string,
    sessionId: string,
    now?: number
  ): ScheduledSessionRecord | null;
  /** Mints a calendar token; the raw token is returned once and never stored. */
  createCalendarToken(
    groupId: string,
    userId: string,
    now?: number
  ): CreatedCircleCalendarToken;
  /** Internal lookup by stored hash (feed resolution and tests); never exposed over HTTP. */
  getCalendarTokenByHash(tokenHash: string): CircleCalendarTokenRecord | null;
  getCalendarTokenById(tokenId: string): CircleCalendarTokenRecord | null;
  revokeCalendarToken(groupId: string, tokenId: string, now?: number): boolean;
  revokeAllCalendarTokensForUser(groupId: string, userId: string, now?: number): number;
  pushVaultOp(vaultId: string, opId: string, hlc: string, ciphertextJson: string): VaultOpRecord;
  listVaultOpsSince(vaultId: string, sinceSeq: number): { rows: VaultOpRecord[]; latest_seq: number };
  publishEdition(
    input: Omit<
      PublishedEditionRecord,
      'created_at' | 'price_kobo' | 'creator_subaccount' | 'category'
    > & {
      price_kobo?: number;
      creator_subaccount?: string | null;
      category?: string | null;
      created_at?: number;
    }
  ): PublishedEditionRecord;
  /** Newest first, optionally narrowed by free text and Discover category. */
  listEditions(options?: { query?: string; category?: string }): PublishedEditionRecord[];
  getEdition(id: string): PublishedEditionRecord | null;
  createPayment(input: CreatePaymentInput): PaymentRecord;
  getPayment(reference: string): PaymentRecord | null;
  markPaymentPaid(
    reference: string,
    patch?: Partial<Omit<CreatePaymentInput, 'reference' | 'created_at'>>,
    paidAt?: number
  ): { payment: PaymentRecord; alreadyPaid: boolean } | null;
  listPaymentsForUser(userId: string, limit?: number): PaymentRecord[];
  createPromoCode(input: {
    code: string;
    sku: string;
    duration_days: number;
    max_uses: number;
    uses?: number;
    expires_at?: number | null;
  }): PromoCodeRecord;
  getPromoCode(code: string): PromoCodeRecord | null;
  redeemPromoCode(code: string, now?: number): PromoRedeemResult;
  grantEditionEntitlement(
    userId: string,
    editionId: string,
    reference?: string | null,
    now?: number
  ): EditionEntitlementRecord;
  getEditionEntitlement(userId: string, editionId: string): EditionEntitlementRecord | null;
  listEditionEntitlements(userId: string): EditionEntitlementRecord[];
  upsertUserByEmail(input: UpsertUserInput): UserRecord;
  setUserProExpiresAt(userId: string, expiresAt: number | null): UserRecord | null;
  getUserByEmail(email: string): UserRecord | null;
  getUserById(id: string): UserRecord | null;
  getUserByGoogleSub(googleSub: string): UserRecord | null;
  savePushSubscription(
    userId: string,
    input: PushSubscriptionInput
  ): PushSubscriptionRecord;
  deletePushSubscription(endpoint: string, userId?: string): boolean;
  listPushSubscriptions(userId: string): PushSubscriptionRecord[];
  /** Stores accounting for a blob, replacing the row when the key is overwritten. */
  recordBlobObject(input: RecordBlobObjectInput): BlobObjectRecord;
  /** Every uploaded file, across all circles. */
  sumAllBlobBytes(): number;
  /** Total bytes stored for a Circle, used to enforce its storage quota. */
  sumBlobBytesForGroup(groupId: string): number;
  /** Groups (if any) whose live manuscript, a revision, or the durable blob-key history references this key. */
  findGroupsByBlobKey(key: string): string[];
  /** Backfills blob_objects.group_id for a pre-creation upload now claimed by a Circle. */
  claimBlobKey(key: string, groupId: string): void;
  /** Issues/rotates a member capability token; returns the plaintext token once. */
  issueCapability(groupId: string, userId: string, deviceId?: string): string;
  revokeAllCapabilities(groupId: string): void;
  isMember(groupId: string, userId: string): boolean;
  telemetryPepper(): string;
  getBlobObject(key: string): BlobObjectRecord | null;
  applyCircleSettings(
    groupId: string,
    patch: {
      access_until?: number | null;
      member_roles?: Array<{ user_id: string; role: string }>;
    }
  ): { access_until: number | null; roles_applied: number; roles_rejected: number };
  /** Resolves a capability token (header) to a user_id, or null when invalid/revoked. */
  verifyCapability(groupId: string, token: string): string | null;
  revokeCapability(groupId: string, userId: string): void;
  /** Host-visible checkpoint responses incl. free-text notes (never in generic list). */
  listCheckpointResponses(
    groupId: string,
    checkpointId: string
  ): Array<{ user_id: string; choice: string; note_text: string | null; created_at: number }>;
  createNotification(input: CreateNotificationInput): NotificationRecord;
  listNotifications(userId: string, limit?: number): NotificationListRecord;
  markNotificationsRead(userId: string, ids?: string[] | null, now?: number): number;
  getNotificationPrefs(userId: string): NotificationPrefsRecord;
  updateNotificationPrefs(
    userId: string,
    patch: NotificationPrefsPatch
  ): NotificationPrefsRecord;
  /** Records one reader's block against another. Idempotent. */
  blockUser(blockerUserId: string, blockedUserId: string): void;
  /** Removes a block. Returns true when a row was deleted. */
  unblockUser(blockerUserId: string, blockedUserId: string): boolean;
  listBlockedUserIds(blockerUserId: string): string[];
  createAbuseReport(input: CreateAbuseReportInput): AbuseReportRecord;
  listAbuseReports(limit?: number): AbuseReportRecord[];
  createOtp(
    email: string,
    code: string,
    options?: { ttlMs?: number; now?: number }
  ): AuthOtpRecord;
  verifyOtp(email: string, code: string, now?: number): OtpVerifyResult;
  createSession(
    userId: string,
    tokenHash: string,
    options?: { ttlMs?: number; now?: number }
  ): AuthSessionRecord;
  getSession(tokenHash: string, now?: number): AuthSessionRecord | null;
  deleteSession(tokenHash: string): void;
  linkGuestUser(guestUserId: string, userId: string): void;
  /** Gives the account the seat its guest id still holds in this Circle, if it holds one. */
  adoptGuestSeat(groupId: string, guestUserId: string, userId: string): void;
  /** Whether `guestUserId` is an id this account used before signing in. */
  isGuestIdOf(guestUserId: string, userId: string): boolean;
  /** Synced libraries. Everything in it is sealed by the route layer. */
  library: LibraryStore;
  /** Round-trips a trivial query so /api/health can prove SQLite is alive. */
  ping(): boolean;
  close(): void;
}

const SERVER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  mode TEXT CHECK(mode IN ('byo_epub', 'author_beta')) NOT NULL,
  title TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  shingle_signature TEXT NOT NULL,
  host_user_id TEXT NOT NULL,
  author_epub_key TEXT,
  plan_tier TEXT NOT NULL DEFAULT 'free',
  plan_expires_at INTEGER,
  paystack_reference TEXT,
  host_public_jwk TEXT,
  invite_token TEXT,
  invite_rotated_at INTEGER,
  archived_at INTEGER,
  set_down_at INTEGER,
  is_public INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  description TEXT,
  current_revision_id INTEGER,
  access_until INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS synced_annotations (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  doc_hash TEXT NOT NULL,
  author_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  hlc TEXT,
  updated_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_synced_annotations_group
  ON synced_annotations(group_id, created_at);

CREATE TABLE IF NOT EXISTS reading_progress_snapshots (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  cts_hash TEXT,
  high_water_block INTEGER NOT NULL,
  total_blocks INTEGER NOT NULL,
  progress_pct REAL,
  high_water_chapter INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT,
  color TEXT,
  role TEXT NOT NULL DEFAULT 'reader',
  confidentiality_ack_at INTEGER,
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_bans (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  banned_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_group_bans_group ON group_bans(group_id);

CREATE TABLE IF NOT EXISTS group_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  revision_number INTEGER NOT NULL,
  cts_hash TEXT NOT NULL,
  shingle_signature TEXT NOT NULL,
  author_epub_key TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_revisions_group
  ON group_revisions(group_id, revision_number);
CREATE INDEX IF NOT EXISTS idx_group_revisions_author_epub_key
  ON group_revisions(author_epub_key);
CREATE INDEX IF NOT EXISTS idx_groups_author_epub_key
  ON groups(author_epub_key);

-- Durable history of every manuscript blob key a Circle has ever pointed at,
-- so a superseded key still resolves to its Circle (and stays member-only)
-- after the live groups.author_epub_key pointer moves to a new revision.
CREATE TABLE IF NOT EXISTS group_blob_keys (
  key TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_blob_keys_group
  ON group_blob_keys(group_id);

CREATE TABLE IF NOT EXISTS revision_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  to_revision_id INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revision_migrations_group
  ON revision_migrations(group_id, to_revision_id);

CREATE TABLE IF NOT EXISTS reading_telemetry_reader_block (
  group_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  reader_key TEXT NOT NULL,
  session_key TEXT NOT NULL,
  day_key TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  chapter_index INTEGER NOT NULL DEFAULT 0,
  word_count INTEGER NOT NULL DEFAULT 0,
  dwell_ms INTEGER NOT NULL DEFAULT 0,
  reread_count INTEGER NOT NULL DEFAULT 0,
  flush_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, cts_hash, reader_key, session_key, day_key, block_index)
);

CREATE TABLE IF NOT EXISTS reading_telemetry_batches (
  batch_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  reader_key TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS revision_blocks (
  group_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  chapter_index INTEGER NOT NULL DEFAULT 0,
  word_count INTEGER NOT NULL DEFAULT 0,
  block_hash TEXT,
  PRIMARY KEY (group_id, cts_hash, block_index)
);

CREATE TABLE IF NOT EXISTS group_forms (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  chapter_index INTEGER,
  title TEXT,
  schema_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_forms_group ON group_forms(group_id, created_at);

CREATE TABLE IF NOT EXISTS group_form_responses (
  form_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  answers_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (form_id, user_id)
);

CREATE TABLE IF NOT EXISTS reading_telemetry_agg (
  group_id TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  total_dwell_ms INTEGER NOT NULL DEFAULT 0,
  total_rereads INTEGER NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, block_index)
);

CREATE TABLE IF NOT EXISTS group_checkpoints (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  prompt_text TEXT NOT NULL,
  options_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS member_capabilities (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT 'default',
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (group_id, user_id, device_id)
);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoint_responses (
  checkpoint_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  choice TEXT NOT NULL,
  note_text TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (checkpoint_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_milestones (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  title TEXT NOT NULL,
  target_chapter_index INTEGER NOT NULL,
  target_block_index INTEGER,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_milestones_group
  ON group_milestones(group_id, due_at);

-- Circle Rhythm: one active host-authored reading plan per Circle. The plan
-- JSON is validated against the src/core/circles ReadingPlan invariants
-- before it is stored; version increments on every save.
CREATE TABLE IF NOT EXISTS group_reading_plans (
  group_id TEXT PRIMARY KEY,
  plan_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

-- Circle Rhythm: durable monotonic plan version per Circle. Kept when the
-- active plan is deleted so recreating it never reuses a lower version and
-- calendar clients never see milestone SEQUENCE go backwards.
CREATE TABLE IF NOT EXISTS group_reading_plan_versions (
  group_id TEXT PRIMARY KEY,
  last_version INTEGER NOT NULL DEFAULT 0
);

-- Circle Rhythm: host-scheduled timed live sessions. sequence is the ICS
-- SEQUENCE (increments on edit/cancel); cancelled sessions are kept so the
-- feed can publish STATUS:CANCELLED under the stable UID.
CREATE TABLE IF NOT EXISTS group_scheduled_sessions (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  title TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL,
  spoiler_scope_fraction REAL,
  scope_label TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  cancelled_at INTEGER,
  sequence INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_group_scheduled_sessions_group
  ON group_scheduled_sessions(group_id, starts_at);

-- Circle Rhythm: revocable calendar-feed tokens. Only SHA-256 hashes are
-- stored; validity also requires the owner's current membership, so kicked
-- readers and archived Circles lose feed access without token cleanup.
CREATE TABLE IF NOT EXISTS group_calendar_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_group_calendar_tokens_group_user
  ON group_calendar_tokens(group_id, user_id);
CREATE INDEX IF NOT EXISTS idx_group_calendar_tokens_hash
  ON group_calendar_tokens(token_hash);

CREATE TABLE IF NOT EXISTS group_messages (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT,
  author_color TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_messages_chapter
  ON group_messages(group_id, chapter_index, created_at);

CREATE TABLE IF NOT EXISTS vault_ops (
  vault_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  ciphertext_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, op_id)
);

CREATE INDEX IF NOT EXISTS idx_vault_ops_seq ON vault_ops(vault_id, seq);

CREATE TABLE IF NOT EXISTS published_editions (
  id TEXT PRIMARY KEY,
  cts_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  shingle_signature TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  edition_title TEXT NOT NULL,
  description TEXT,
  track_kind TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  annotation_count INTEGER NOT NULL,
  price_kobo INTEGER NOT NULL DEFAULT 0,
  creator_subaccount TEXT,
  category TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS edition_entitlements (
  user_id TEXT NOT NULL,
  edition_id TEXT NOT NULL,
  reference TEXT,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, edition_id)
);

CREATE TABLE IF NOT EXISTS payments (
  reference TEXT PRIMARY KEY,
  user_id TEXT,
  group_id TEXT,
  edition_id TEXT,
  sku TEXT NOT NULL,
  amount_kobo INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payments_group ON payments(group_id, created_at);

CREATE TABLE IF NOT EXISTS promo_codes (
  code TEXT PRIMARY KEY,
  sku TEXT NOT NULL,
  duration_days INTEGER NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  google_sub TEXT UNIQUE,
  display_name TEXT,
  color TEXT,
  pro_expires_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_otps (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_otps_email ON auth_otps(email, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS user_aliases (
  guest_user_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS circle_join_attempts (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  requester_user_id TEXT NOT NULL,
  display_name TEXT,
  attempted_at INTEGER NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0,
  UNIQUE(group_id, requester_user_id)
);

CREATE INDEX IF NOT EXISTS idx_join_attempts_group
  ON circle_join_attempts(group_id, dismissed, attempted_at);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS blob_objects (
  key TEXT PRIMARY KEY,
  group_id TEXT,
  owner_user_id TEXT,
  bytes INTEGER NOT NULL,
  content_type TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blob_objects_group
  ON blob_objects(group_id);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  group_id TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notifications_user
  ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id TEXT PRIMARY KEY,
  replies INTEGER NOT NULL DEFAULT 1,
  circle_activity INTEGER NOT NULL DEFAULT 1,
  live_stage INTEGER NOT NULL DEFAULT 1,
  host_alerts INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_user_id TEXT NOT NULL,
  blocked_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_user_id, blocked_user_id)
);

CREATE INDEX IF NOT EXISTS idx_user_blocks_blocker
  ON user_blocks(blocker_user_id);

-- Author Feedback Loop: anchored passage prompts, private responses,
-- grounded revision digests, and per-reader feedback status + history.
CREATE TABLE IF NOT EXISTS passage_prompts (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  previous_revision_id TEXT,
  source_prompt_id TEXT,
  block_index INTEGER NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  exact TEXT NOT NULL,
  prefix TEXT NOT NULL DEFAULT '',
  suffix TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  response_type TEXT NOT NULL CHECK(response_type IN ('text', 'voice', 'single_choice', 'multi_choice', 'rating')),
  options_json TEXT,
  rating_min REAL,
  rating_max REAL,
  required INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed', 'unresolved')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  migration_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_passage_prompts_group_revision
  ON passage_prompts(group_id, revision_id);
CREATE INDEX IF NOT EXISTS idx_passage_prompts_group_status
  ON passage_prompts(group_id, status);

CREATE TABLE IF NOT EXISTS prompt_responses (
  id TEXT PRIMARY KEY,
  prompt_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  reader_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(prompt_id, reader_id, revision_id)
);

CREATE INDEX IF NOT EXISTS idx_prompt_responses_group_prompt
  ON prompt_responses(group_id, prompt_id);

CREATE TABLE IF NOT EXISTS revision_digests (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  previous_revision_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'published', 'stale')),
  content_json TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  published_at INTEGER,
  published_by TEXT,
  stale_at INTEGER,
  stale_for_revision_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_revision_digests_group_revision
  ON revision_digests(group_id, revision_id);

CREATE TABLE IF NOT EXISTS reader_feedback_status (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  reader_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('prompt_response', 'triage_note', 'retest')),
  target_id TEXT NOT NULL,
  prompt_id TEXT,
  response_id TEXT,
  note_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'addressed', 'retest_requested', 'retested')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(group_id, reader_id, target_kind, target_id)
);

CREATE INDEX IF NOT EXISTS idx_reader_feedback_group_reader
  ON reader_feedback_status(group_id, reader_id);

CREATE TABLE IF NOT EXISTS reader_feedback_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  note TEXT,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reader_feedback_history_record
  ON reader_feedback_history(record_id, id);

CREATE TABLE IF NOT EXISTS abuse_reports (
  id TEXT PRIMARY KEY,
  reporter_user_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  group_id TEXT,
  reason TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_abuse_reports_created
  ON abuse_reports(created_at DESC);
`;

function mapGroupRow(row: Record<string, unknown>): GroupRecord {
  let sig: number[] = [];
  if (typeof row.shingle_signature === 'string') {
    try {
      const parsed = JSON.parse(row.shingle_signature);
      if (Array.isArray(parsed)) {
        sig = parsed.map((n) => Number(n));
      }
    } catch {
      sig = [];
    }
  }
  return {
    id: String(row.id),
    mode: row.mode as GroupMode,
    title: String(row.title),
    cts_hash: String(row.cts_hash),
    shingle_signature: sig,
    host_user_id: String(row.host_user_id),
    author_epub_key: row.author_epub_key != null ? String(row.author_epub_key) : null,
    plan_tier: (row.plan_tier as PlanTier) ?? 'free',
    plan_expires_at: numOrNull(row.plan_expires_at),
    paystack_reference: row.paystack_reference != null ? String(row.paystack_reference) : null,
    host_public_jwk: row.host_public_jwk != null ? String(row.host_public_jwk) : null,
    invite_token: strOrNull(row.invite_token),
    invite_rotated_at: numOrNull(row.invite_rotated_at),
    archived_at: numOrNull(row.archived_at),
    set_down_at: numOrNull(row.set_down_at),
    is_public: Number(row.is_public ?? 0) !== 0,
    category: strOrNull(row.category),
    description: strOrNull(row.description),
    current_revision_id: numOrNull(row.current_revision_id),
    access_until: numOrNull(row.access_until),
    created_at: Number(row.created_at),
  };
}

function numOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function strOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

function mapUserRow(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    google_sub: strOrNull(row.google_sub),
    display_name: strOrNull(row.display_name),
    color: strOrNull(row.color),
    pro_expires_at: numOrNull(row.pro_expires_at),
    created_at: Number(row.created_at),
  };
}

function mapSessionRow(row: Record<string, unknown>): AuthSessionRecord {
  return {
    token_hash: String(row.token_hash),
    user_id: String(row.user_id),
    expires_at: Number(row.expires_at),
    created_at: Number(row.created_at),
  };
}

function mapEditionRow(row: Record<string, unknown>): PublishedEditionRecord {
  return {
    id: String(row.id),
    cts_hash: String(row.cts_hash),
    title: String(row.title),
    shingle_signature: JSON.parse(String(row.shingle_signature || '[]')) as number[],
    creator_name: String(row.creator_name),
    edition_title: String(row.edition_title),
    description: strOrNull(row.description),
    track_kind: String(row.track_kind) as PublishedEditionRecord['track_kind'],
    blob_key: String(row.blob_key),
    annotation_count: Number(row.annotation_count ?? 0),
    price_kobo: Number(row.price_kobo ?? 0),
    creator_subaccount: strOrNull(row.creator_subaccount),
    category: strOrNull(row.category),
    created_at: Number(row.created_at),
  };
}

function mapPaymentRow(row: Record<string, unknown>): PaymentRecord {
  return {
    reference: String(row.reference),
    user_id: strOrNull(row.user_id),
    group_id: strOrNull(row.group_id),
    edition_id: strOrNull(row.edition_id),
    sku: String(row.sku),
    amount_kobo: Number(row.amount_kobo),
    currency: String(row.currency ?? 'NGN'),
    status: String(row.status),
    created_at: Number(row.created_at),
    paid_at: numOrNull(row.paid_at),
  };
}

function mapPromoRow(row: Record<string, unknown>): PromoCodeRecord {
  return {
    code: String(row.code),
    sku: String(row.sku),
    duration_days: Number(row.duration_days),
    max_uses: Number(row.max_uses),
    uses: Number(row.uses ?? 0),
    expires_at: numOrNull(row.expires_at),
  };
}

function mapEntitlementRow(row: Record<string, unknown>): EditionEntitlementRecord {
  return {
    user_id: String(row.user_id),
    edition_id: String(row.edition_id),
    reference: strOrNull(row.reference),
    granted_at: Number(row.granted_at),
  };
}

function mapPushSubscriptionRow(row: Record<string, unknown>): PushSubscriptionRecord {
  return {
    endpoint: String(row.endpoint),
    user_id: String(row.user_id),
    p256dh: String(row.p256dh),
    auth: String(row.auth),
    created_at: Number(row.created_at),
  };
}

function mapNotificationRow(row: Record<string, unknown>): NotificationRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    kind: String(row.kind),
    title: String(row.title),
    body: String(row.body),
    url: String(row.url),
    group_id: strOrNull(row.group_id),
    read_at: numOrNull(row.read_at),
    created_at: Number(row.created_at),
  };
}

function mapNotificationPrefsRow(row: Record<string, unknown>): NotificationPrefsRecord {
  return {
    user_id: String(row.user_id),
    replies: Number(row.replies ?? 1) !== 0,
    circle_activity: Number(row.circle_activity ?? 1) !== 0,
    live_stage: Number(row.live_stage ?? 1) !== 0,
    host_alerts: Number(row.host_alerts ?? 1) !== 0,
  };
}

function mapAbuseReportRow(row: Record<string, unknown>): AbuseReportRecord {
  return {
    id: String(row.id),
    reporter_user_id: String(row.reporter_user_id),
    target_kind: String(row.target_kind),
    target_id: String(row.target_id),
    group_id: strOrNull(row.group_id),
    reason: String(row.reason),
    details: strOrNull(row.details),
    status: String(row.status ?? 'open'),
    created_at: Number(row.created_at),
  };
}

/** True when a stored annotation payload carries a deleted_at tombstone. */
function isTombstone(payloadJson: string): boolean {
  try {
    const parsed = JSON.parse(payloadJson) as { deleted_at?: unknown };
    return Boolean(parsed.deleted_at);
  } catch {
    return false;
  }
}

/** True when an incoming upsert payload (object or JSON string) is a deletion tombstone. */
function payloadIsTombstone(payload: unknown): boolean {
  if (payload && typeof payload === 'object') {
    return Boolean((payload as { deleted_at?: unknown }).deleted_at);
  }
  return typeof payload === 'string' ? isTombstone(payload) : false;
}

/**
 * An older app re-pushes a whole note on a reaction and leaves out the continuation of a
 * multi-block passage. Anchors never change, so the stored one is kept. In an encrypted
 * circle the continuation is an envelope of its own, carried over unread. Nothing is carried
 * into a tombstone, or between plain and encrypted payloads.
 */
function withStoredContinuation(existingJson: string | undefined, payload: unknown): string {
  const incomingJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (!existingJson) return incomingJson;
  try {
    const prev = JSON.parse(existingJson);
    const next = JSON.parse(incomingJson);
    if (next.deleted_at || prev.deleted_at || Boolean(next.e2ee) !== Boolean(prev.e2ee)) {
      return incomingJson;
    }
    if (!isSameAnchorPosition(prev.anchor, next.anchor)) return incomingJson;
    if (next.e2ee) {
      if (!isEncryptedEnvelope(prev.e2ee_continuation) || isEncryptedEnvelope(next.e2ee_continuation)) {
        return incomingJson;
      }
      return JSON.stringify({ ...next, e2ee_continuation: prev.e2ee_continuation });
    }
    const kept = sanitizeContinuation(prev.continuation);
    if (!kept || sanitizeContinuation(next.continuation)) return incomingJson;
    return JSON.stringify({
      ...next,
      continuation: kept,
      ...(typeof prev.continuation_signature === 'string'
        ? { continuation_signature: prev.continuation_signature }
        : {}),
    });
  } catch {
    return incomingJson;
  }
}

/** 10-character URL-safe invite token. Rotation replaces it, invalidating old links. */
export function generateInviteToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let token = '';
  for (const byte of crypto.randomBytes(10)) {
    token += alphabet[byte % alphabet.length];
  }
  return token;
}

/**
 * SQLite file location. The container sets DB_PATH=/data/marge.sqlite, which is
 * the path Litestream replicates to R2; ignoring it would put the live database
 * on ephemeral disk with no backup. Local dev falls back to server/marge-server.db.
 */
export function defaultServerDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DB_PATH?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.resolve(process.cwd(), 'server/marge-server.db');
}

export function createServerRepository(
  dbPath: string = defaultServerDbPath()
): ServerRepository {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  }
  db.exec(SERVER_SCHEMA_SQL);

  // Backfill monotonic plan versions for databases created before the version
  // ledger existed (and keep the max when it already has an entry).
  const existingPlanVersions = db
    .prepare('SELECT group_id, version FROM group_reading_plans')
    .all() as Array<{ group_id: unknown; version: unknown }>;
  if (existingPlanVersions.length > 0) {
    const stmtSeedPlanVersion = db.prepare(`
      INSERT INTO group_reading_plan_versions (group_id, last_version)
      VALUES (?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        last_version = MAX(group_reading_plan_versions.last_version, excluded.last_version)
    `);
    for (const row of existingPlanVersions) {
      const version = Number(row.version);
      stmtSeedPlanVersion.run(String(row.group_id), Number.isFinite(version) ? Math.max(0, Math.trunc(version)) : 0);
    }
  }

  const groupCols = db.prepare('PRAGMA table_info(groups)').all() as Array<{ name: string }>;
  if (!groupCols.some((c) => c.name === 'host_public_jwk')) {
    db.exec('ALTER TABLE groups ADD COLUMN host_public_jwk TEXT');
  }
  if (!groupCols.some((c) => c.name === 'plan_expires_at')) {
    db.exec('ALTER TABLE groups ADD COLUMN plan_expires_at INTEGER');
  }
  if (!groupCols.some((c) => c.name === 'invite_token')) {
    db.exec('ALTER TABLE groups ADD COLUMN invite_token TEXT');
  }
  if (!groupCols.some((c) => c.name === 'invite_rotated_at')) {
    db.exec('ALTER TABLE groups ADD COLUMN invite_rotated_at INTEGER');
  }
  if (!groupCols.some((c) => c.name === 'archived_at')) {
    db.exec('ALTER TABLE groups ADD COLUMN archived_at INTEGER');
  }
  if (!groupCols.some((c) => c.name === 'set_down_at')) {
    db.exec('ALTER TABLE groups ADD COLUMN set_down_at INTEGER');
  }
  if (!groupCols.some((c) => c.name === 'is_public')) {
    db.exec('ALTER TABLE groups ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0');
  }
  if (!groupCols.some((c) => c.name === 'category')) {
    db.exec('ALTER TABLE groups ADD COLUMN category TEXT');
  }
  if (!groupCols.some((c) => c.name === 'description')) {
    db.exec('ALTER TABLE groups ADD COLUMN description TEXT');
  }
  if (!groupCols.some((c) => c.name === 'current_revision_id')) {
    db.exec('ALTER TABLE groups ADD COLUMN current_revision_id INTEGER');
  }
  if (!groupCols.some((c) => c.name === 'access_until')) {
    db.exec('ALTER TABLE groups ADD COLUMN access_until INTEGER');
  }
  // Author Beta: backfill the live-revision pointer (and its denormalised mirror)
  // for Circles that already have revision rows but no pointer yet.
  db.exec(`
    UPDATE groups
    SET
      current_revision_id = (
        SELECT id FROM group_revisions r
        WHERE r.group_id = groups.id
        ORDER BY r.revision_number DESC LIMIT 1
      ),
      cts_hash = COALESCE((
        SELECT cts_hash FROM group_revisions r
        WHERE r.group_id = groups.id
        ORDER BY r.revision_number DESC LIMIT 1
      ), cts_hash),
      shingle_signature = COALESCE((
        SELECT shingle_signature FROM group_revisions r
        WHERE r.group_id = groups.id
        ORDER BY r.revision_number DESC LIMIT 1
      ), shingle_signature),
      author_epub_key = COALESCE((
        SELECT author_epub_key FROM group_revisions r
        WHERE r.group_id = groups.id
        ORDER BY r.revision_number DESC LIMIT 1
      ), author_epub_key)
    WHERE current_revision_id IS NULL
      AND EXISTS (SELECT 1 FROM group_revisions r WHERE r.group_id = groups.id)
  `);
  // Backfill the durable manuscript-key history from every place a key may
  // still be referenced: the live group pointer, every revision row, and
  // claimed blob_objects rows (the upload-then-create flow claims the key at
  // group creation). A pre-migration superseded key that left no trace in any
  // of these — displaced before this table existed, never recorded as a
  // revision, and unclaimed — cannot be recovered.
  db.exec(`
    INSERT OR IGNORE INTO group_blob_keys (key, group_id, created_at)
    SELECT author_epub_key, id, created_at FROM groups
    WHERE author_epub_key IS NOT NULL AND author_epub_key <> '';
    INSERT OR IGNORE INTO group_blob_keys (key, group_id, created_at)
    SELECT author_epub_key, group_id, created_at FROM group_revisions
    WHERE author_epub_key IS NOT NULL AND author_epub_key <> '';
    INSERT OR IGNORE INTO group_blob_keys (key, group_id, created_at)
    SELECT key, group_id, created_at FROM blob_objects
    WHERE group_id IS NOT NULL AND key <> '';
  `);
  // Unique (group, revision_number) backstop — guarded so a legacy DB with
  // duplicate rows cannot crash-loop the container at boot.
  try {
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_group_revisions_unique ON group_revisions(group_id, revision_number)'
    );
  } catch (err) {
    console.error('[marge-db] could not create unique revision index', err);
  }
  // Older Circles predate invite tokens. Backfill one per row so every Circle has a sharable
  // link, while leaving invite_rotated_at null so legacy invitees can still join without it.
  const untokenedGroups = db
    .prepare('SELECT id FROM groups WHERE invite_token IS NULL')
    .all() as Array<{ id: string }>;
  if (untokenedGroups.length > 0) {
    const stmtSetToken = db.prepare('UPDATE groups SET invite_token = ? WHERE id = ?');
    for (const row of untokenedGroups) {
      stmtSetToken.run(generateInviteToken(), String(row.id));
    }
  }

  // Migration: progress_pct was added after the first release. CREATE TABLE above
  // already includes it for new DBs; this covers existing DBs.
  const progressCols = db.prepare('PRAGMA table_info(reading_progress_snapshots)').all() as Array<{
    name: string;
  }>;
  if (!progressCols.some((c) => c.name === 'progress_pct')) {
    db.exec('ALTER TABLE reading_progress_snapshots ADD COLUMN progress_pct REAL');
  }
  if (!progressCols.some((c) => c.name === 'high_water_chapter')) {
    db.exec('ALTER TABLE reading_progress_snapshots ADD COLUMN high_water_chapter INTEGER');
  }
  if (!progressCols.some((c) => c.name === 'cts_hash')) {
    db.exec('ALTER TABLE reading_progress_snapshots ADD COLUMN cts_hash TEXT');
  }

  const annCols = db.prepare('PRAGMA table_info(synced_annotations)').all() as Array<{
    name: string;
  }>;
  if (!annCols.some((c) => c.name === 'seq')) {
    db.exec('ALTER TABLE synced_annotations ADD COLUMN seq INTEGER NOT NULL DEFAULT 0');
  }
  if (!annCols.some((c) => c.name === 'hlc')) {
    db.exec('ALTER TABLE synced_annotations ADD COLUMN hlc TEXT');
  }
  if (!annCols.some((c) => c.name === 'updated_at')) {
    db.exec('ALTER TABLE synced_annotations ADD COLUMN updated_at INTEGER');
  }
  // Author Beta migration/triage sidecars (kept off payload_json so HLC-wins
  // annotation sync can never clobber host triage state).
  for (const [col, ddl] of [
    ['target_revision_id', 'INTEGER'],
    ['migration_status', 'TEXT'],
    ['resolved_block_index', 'INTEGER'],
    ['resolved_start_offset', 'INTEGER'],
    ['resolved_end_offset', 'INTEGER'],
    ['migration_score', 'REAL'],
    ['triage_status', 'TEXT'],
    ['triage_note', 'TEXT'],
    ['triaged_by', 'TEXT'],
    ['triaged_at', 'INTEGER'],
  ] as const) {
    if (!annCols.some((c) => c.name === col)) {
      db.exec(`ALTER TABLE synced_annotations ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_synced_annotations_seq ON synced_annotations(group_id, seq)');

  const memberCols = db.prepare('PRAGMA table_info(group_members)').all() as Array<{ name: string }>;
  if (!memberCols.some((c) => c.name === 'role')) {
    db.exec("ALTER TABLE group_members ADD COLUMN role TEXT NOT NULL DEFAULT 'reader'");
  }
  if (!memberCols.some((c) => c.name === 'confidentiality_ack_at')) {
    db.exec('ALTER TABLE group_members ADD COLUMN confidentiality_ack_at INTEGER');
  }

  const editionCols = db.prepare('PRAGMA table_info(published_editions)').all() as Array<{
    name: string;
  }>;
  if (!editionCols.some((c) => c.name === 'price_kobo')) {
    db.exec('ALTER TABLE published_editions ADD COLUMN price_kobo INTEGER NOT NULL DEFAULT 0');
  }
  if (!editionCols.some((c) => c.name === 'creator_subaccount')) {
    db.exec('ALTER TABLE published_editions ADD COLUMN creator_subaccount TEXT');
  }
  if (!editionCols.some((c) => c.name === 'category')) {
    db.exec('ALTER TABLE published_editions ADD COLUMN category TEXT');
  }

  const stmtInsertGroup = db.prepare(`
    INSERT INTO groups (
      id, mode, title, cts_hash, shingle_signature, host_user_id,
      author_epub_key, plan_tier, plan_expires_at, paystack_reference,
      host_public_jwk, invite_token, is_public, category, description, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtRecordGroupBlobKey = db.prepare(`
    INSERT OR IGNORE INTO group_blob_keys (key, group_id, created_at)
    VALUES (?, ?, ?)
  `);
  const stmtGetGroup = db.prepare('SELECT * FROM groups WHERE id = ?');
  const stmtGetGroupByRef = db.prepare('SELECT * FROM groups WHERE paystack_reference = ?');
  const stmtCountHostedGroups = db.prepare(
    `SELECT COUNT(*) AS total FROM groups
     WHERE host_user_id = ?
       AND archived_at IS NULL
       AND set_down_at IS NULL
       AND (plan_expires_at IS NULL OR plan_expires_at > ?)`
  );
  const stmtListHostedGroups = db.prepare(
    `SELECT * FROM groups
     WHERE host_user_id = ?
       AND archived_at IS NULL
       AND (plan_expires_at IS NULL OR plan_expires_at > ?)
     ORDER BY created_at DESC`
  );
  const stmtUpdatePlan = db.prepare(`
    UPDATE groups
    SET plan_tier = ?,
        plan_expires_at = COALESCE(?, plan_expires_at),
        paystack_reference = COALESCE(?, paystack_reference)
    WHERE id = ?
  `);
  const stmtRecordJoinAttempt = db.prepare(`
    INSERT INTO circle_join_attempts (
      id, group_id, requester_user_id, display_name, attempted_at, dismissed
    ) VALUES (?, ?, ?, ?, ?, 0)
    ON CONFLICT(group_id, requester_user_id) DO UPDATE SET
      display_name = COALESCE(excluded.display_name, circle_join_attempts.display_name),
      attempted_at = excluded.attempted_at,
      dismissed = 0
  `);
  const stmtGetJoinAttempt = db.prepare(
    'SELECT * FROM circle_join_attempts WHERE group_id = ? AND requester_user_id = ?'
  );
  const stmtListJoinAttempts = db.prepare(`
    SELECT * FROM circle_join_attempts
    WHERE group_id = ? AND dismissed = 0
    ORDER BY attempted_at DESC, id ASC
  `);
  const stmtDismissAllJoinAttempts = db.prepare(
    'UPDATE circle_join_attempts SET dismissed = 1 WHERE group_id = ? AND dismissed = 0'
  );
  const stmtDismissJoinAttempt = db.prepare(`
    UPDATE circle_join_attempts SET dismissed = 1
    WHERE group_id = ? AND id = ? AND dismissed = 0
  `);
  const stmtGetAnnotationById = db.prepare(
    'SELECT id, group_id, doc_hash, author_id, payload_json, created_at, seq, hlc, updated_at FROM synced_annotations WHERE id = ?'
  );
  const stmtMaxGroupSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM synced_annotations WHERE group_id = ?'
  );
  const stmtUpsertAnnotation = db.prepare(`
    INSERT INTO synced_annotations (
      id, group_id, doc_hash, author_id, payload_json, created_at, seq, hlc, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      group_id = excluded.group_id,
      doc_hash = excluded.doc_hash,
      author_id = excluded.author_id,
      payload_json = excluded.payload_json,
      created_at = excluded.created_at,
      seq = excluded.seq,
      -- The tombstone HLC is the LWW version: never let a write (in particular a
      -- delete carrying no HLC) erase or downgrade the greatest HLC seen.
      hlc = CASE
        WHEN excluded.hlc IS NULL THEN synced_annotations.hlc
        WHEN synced_annotations.hlc IS NULL THEN excluded.hlc
        WHEN excluded.hlc > synced_annotations.hlc THEN excluded.hlc
        ELSE synced_annotations.hlc
      END,
      updated_at = excluded.updated_at
  `);
  const stmtListAnnotations = db.prepare(`
    SELECT id, group_id, doc_hash, author_id, payload_json, created_at, seq, hlc, updated_at
    FROM synced_annotations
    WHERE group_id = ?
    ORDER BY created_at ASC, id ASC
  `);
  const stmtListAnnotationsSinceSeq = db.prepare(`
    SELECT id, group_id, doc_hash, author_id, payload_json, created_at, seq, hlc, updated_at
    FROM synced_annotations
    WHERE group_id = ? AND seq > ?
    ORDER BY seq ASC, id ASC
  `);
  const stmtListAnnotationsSince = db.prepare(`
    SELECT author_id, payload_json
    FROM synced_annotations
    WHERE group_id = ? AND created_at > ?
  `);
  const stmtAuthorStats = db.prepare(`
    SELECT author_id, MIN(created_at) AS first_at, MAX(created_at) AS last_at
    FROM synced_annotations
    WHERE group_id = ?
    GROUP BY author_id
  `);
  const stmtUpsertProgress = db.prepare(`
    INSERT INTO reading_progress_snapshots (
      group_id, user_id, cts_hash, high_water_block, total_blocks, progress_pct, high_water_chapter, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      cts_hash = COALESCE(excluded.cts_hash, reading_progress_snapshots.cts_hash),
      high_water_block = MAX(reading_progress_snapshots.high_water_block, excluded.high_water_block),
      total_blocks = excluded.total_blocks,
      progress_pct = CASE
        WHEN excluded.progress_pct IS NULL THEN reading_progress_snapshots.progress_pct
        WHEN reading_progress_snapshots.progress_pct IS NULL THEN excluded.progress_pct
        ELSE MAX(reading_progress_snapshots.progress_pct, excluded.progress_pct)
      END,
      high_water_chapter = CASE
        WHEN excluded.high_water_chapter IS NULL THEN reading_progress_snapshots.high_water_chapter
        WHEN reading_progress_snapshots.high_water_chapter IS NULL THEN excluded.high_water_chapter
        ELSE MAX(reading_progress_snapshots.high_water_chapter, excluded.high_water_chapter)
      END,
      updated_at = excluded.updated_at
  `);
  const progressSelectSql = `
    SELECT p.group_id, p.user_id, p.cts_hash, p.high_water_block, p.total_blocks, p.progress_pct,
           p.high_water_chapter, p.updated_at, m.display_name, m.color
    FROM reading_progress_snapshots p
    LEFT JOIN group_members m ON m.group_id = p.group_id AND m.user_id = p.user_id
  `;
  const stmtListProgress = db.prepare(`
    ${progressSelectSql}
    WHERE p.group_id = ?
    ORDER BY p.high_water_block DESC, p.updated_at DESC
  `);
  const stmtGetProgress = db.prepare(`${progressSelectSql} WHERE p.group_id = ? AND p.user_id = ?`);
  const stmtUpsertMember = db.prepare(`
    INSERT INTO group_members (
      group_id, user_id, display_name, color, role, confidentiality_ack_at, joined_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      display_name = COALESCE(excluded.display_name, group_members.display_name),
      color = COALESCE(excluded.color, group_members.color),
      role = COALESCE(excluded.role, group_members.role),
      confidentiality_ack_at = COALESCE(excluded.confidentiality_ack_at, group_members.confidentiality_ack_at),
      last_seen_at = excluded.last_seen_at
  `);
  // Two seats held by one reader become one: the account's, with the earlier join date and the
  // further progress. The account's own name, colour and role win where it has them.
  const stmtMergeSeat = db.prepare(`
    INSERT INTO group_members (
      group_id, user_id, display_name, color, role, confidentiality_ack_at, joined_at, last_seen_at
    ) SELECT group_id, ?, display_name, color, role, confidentiality_ack_at, joined_at, last_seen_at
      FROM group_members WHERE group_id = ? AND user_id = ?
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      display_name = COALESCE(group_members.display_name, excluded.display_name),
      color = COALESCE(group_members.color, excluded.color),
      role = CASE WHEN group_members.role = 'reader' THEN excluded.role ELSE group_members.role END,
      confidentiality_ack_at = COALESCE(group_members.confidentiality_ack_at, excluded.confidentiality_ack_at),
      joined_at = MIN(group_members.joined_at, excluded.joined_at),
      last_seen_at = MAX(group_members.last_seen_at, excluded.last_seen_at)
  `);
  const stmtMergeProgress = db.prepare(`
    INSERT INTO reading_progress_snapshots (
      group_id, user_id, cts_hash, high_water_block, total_blocks, progress_pct,
      high_water_chapter, updated_at
    ) SELECT group_id, ?, cts_hash, high_water_block, total_blocks, progress_pct,
        high_water_chapter, updated_at
      FROM reading_progress_snapshots WHERE group_id = ? AND user_id = ?
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      cts_hash = excluded.cts_hash,
      high_water_block = excluded.high_water_block,
      total_blocks = excluded.total_blocks,
      progress_pct = excluded.progress_pct,
      high_water_chapter = excluded.high_water_chapter,
      updated_at = excluded.updated_at
    WHERE excluded.high_water_block > reading_progress_snapshots.high_water_block
  `);
  const stmtDeleteProgress = db.prepare(
    'DELETE FROM reading_progress_snapshots WHERE group_id = ? AND user_id = ?'
  );
  function mergeSeat(groupId: string, guestUserId: string, userId: string): void {
    stmtMergeSeat.run(userId, groupId, guestUserId);
    stmtMergeProgress.run(userId, groupId, guestUserId);
    stmtDeleteMember.run(groupId, guestUserId);
    stmtDeleteProgress.run(groupId, guestUserId);
  }

  const stmtGetMember = db.prepare(
    'SELECT * FROM group_members WHERE group_id = ? AND user_id = ?'
  );
  const stmtListMembers = db.prepare(
    'SELECT * FROM group_members WHERE group_id = ?'
  );
  const stmtDeleteMember = db.prepare(
    'DELETE FROM group_members WHERE group_id = ? AND user_id = ?'
  );

  // Readers who were signed in used to be seated twice, once under their old guest id. Free the
  // spare seat, which counted against the Circle's limit.
  const spareSeats = db
    .prepare(
      `SELECT guest.group_id, guest.user_id AS guest_id, a.user_id
       FROM user_aliases a
       JOIN group_members guest ON guest.user_id = a.guest_user_id
       JOIN group_members own ON own.group_id = guest.group_id AND own.user_id = a.user_id`
    )
    .all() as Array<{ group_id: string; guest_id: string; user_id: string }>;
  for (const seat of spareSeats) {
    db.exec('BEGIN');
    try {
      mergeSeat(seat.group_id, seat.guest_id, seat.user_id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  const stmtBanMember = db.prepare(`
    INSERT INTO group_bans (group_id, user_id, banned_at)
    VALUES (?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET banned_at = excluded.banned_at
  `);
  const stmtGetBan = db.prepare(
    'SELECT 1 AS banned FROM group_bans WHERE group_id = ? AND user_id = ?'
  );
  const stmtRotateInvite = db.prepare(
    'UPDATE groups SET invite_token = ?, invite_rotated_at = ? WHERE id = ?'
  );
  // Setting down twice keeps the first date.
  const stmtSetGroupDown = db.prepare(
    'UPDATE groups SET set_down_at = CASE WHEN ? THEN COALESCE(set_down_at, ?) END WHERE id = ?'
  );
  const stmtArchiveGroup = db.prepare('UPDATE groups SET archived_at = ? WHERE id = ?');
  const stmtGetProgressFor = db.prepare(
    'SELECT user_id, high_water_block, total_blocks, progress_pct, high_water_chapter FROM reading_progress_snapshots WHERE group_id = ?'
  );
  const stmtListGroupMessages = db.prepare(`
    SELECT * FROM (
      SELECT * FROM group_messages
      WHERE group_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    )
    ORDER BY created_at ASC, id ASC
  `);
  const stmtListGroupMessagesChapter = db.prepare(`
    SELECT * FROM (
      SELECT * FROM group_messages
      WHERE group_id = ? AND chapter_index = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    )
    ORDER BY created_at ASC, id ASC
  `);
  const stmtInsertGroupMessage = db.prepare(`
    INSERT OR REPLACE INTO group_messages (
      id, group_id, chapter_index, author_id, author_name, author_color, body, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteGroupMessage = db.prepare(
    'DELETE FROM group_messages WHERE group_id = ? AND id = ?'
  );
  const stmtSavePushSubscription = db.prepare(`
    INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET
      user_id = excluded.user_id,
      p256dh = excluded.p256dh,
      auth = excluded.auth
  `);
  const stmtDeletePushSubscription = db.prepare(
    'DELETE FROM push_subscriptions WHERE endpoint = ?'
  );
  const stmtDeleteUserPushSubscription = db.prepare(
    'DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?'
  );
  const stmtListPushSubscriptions = db.prepare(
    'SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC'
  );
  const stmtRecordBlobObject = db.prepare(`
    INSERT INTO blob_objects (key, group_id, owner_user_id, bytes, content_type, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      group_id = COALESCE(excluded.group_id, blob_objects.group_id),
      owner_user_id = COALESCE(excluded.owner_user_id, blob_objects.owner_user_id),
      bytes = excluded.bytes,
      content_type = COALESCE(excluded.content_type, blob_objects.content_type),
      created_at = excluded.created_at
  `);
  const stmtGetBlobObject = db.prepare('SELECT * FROM blob_objects WHERE key = ?');
  const stmtSumBlobBytesForGroup = db.prepare(
    'SELECT COALESCE(SUM(bytes), 0) AS total FROM blob_objects WHERE group_id = ?'
  );
  const stmtInsertNotification = db.prepare(`
    INSERT INTO notifications (
      id, user_id, kind, title, body, url, group_id, read_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtListNotifications = db.prepare(`
    SELECT * FROM notifications
    WHERE user_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `);
  const stmtCountUnreadNotifications = db.prepare(
    'SELECT COUNT(*) AS total FROM notifications WHERE user_id = ? AND read_at IS NULL'
  );
  const stmtMarkAllNotificationsRead = db.prepare(
    'UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL'
  );
  const stmtMarkNotificationRead = db.prepare(
    'UPDATE notifications SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL'
  );
  const stmtGetNotificationPrefs = db.prepare(
    'SELECT * FROM notification_prefs WHERE user_id = ?'
  );
  const stmtUpsertNotificationPrefs = db.prepare(`
    INSERT INTO notification_prefs (user_id, replies, circle_activity, live_stage, host_alerts)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      replies = excluded.replies,
      circle_activity = excluded.circle_activity,
      live_stage = excluded.live_stage,
      host_alerts = excluded.host_alerts
  `);
  const stmtBlockUser = db.prepare(`
    INSERT INTO user_blocks (blocker_user_id, blocked_user_id, created_at)
    VALUES (?, ?, ?)
    ON CONFLICT(blocker_user_id, blocked_user_id) DO UPDATE SET
      created_at = excluded.created_at
  `);
  const stmtUnblockUser = db.prepare(
    'DELETE FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?'
  );
  const stmtListBlockedUsers = db.prepare(
    'SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = ? ORDER BY created_at DESC'
  );
  const stmtInsertAbuseReport = db.prepare(`
    INSERT INTO abuse_reports (
      id, reporter_user_id, target_kind, target_id, group_id, reason, details, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtGetAbuseReport = db.prepare('SELECT * FROM abuse_reports WHERE id = ?');
  const stmtListAbuseReports = db.prepare(`
    SELECT * FROM abuse_reports
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `);

  function mapJoinAttemptRow(row: Record<string, unknown>): JoinAttemptRecord {
    return {
      id: String(row.id),
      group_id: String(row.group_id),
      requester_user_id: String(row.requester_user_id),
      display_name: strOrNull(row.display_name),
      attempted_at: Number(row.attempted_at),
      dismissed: Number(row.dismissed ?? 0),
    };
  }

  function mapGroupMessageRow(row: Record<string, unknown>): GroupMessageRecord {
    return {
      id: String(row.id),
      group_id: String(row.group_id),
      chapter_index: Number(row.chapter_index),
      author_id: String(row.author_id),
      author_name: strOrNull(row.author_name),
      author_color: strOrNull(row.author_color),
      body: String(row.body),
      created_at: Number(row.created_at),
    };
  }

  function mapReadingPlanRow(row: Record<string, unknown>): GroupReadingPlanRecord {
    let plan: unknown = null;
    try {
      plan = JSON.parse(String(row.plan_json)) as unknown;
    } catch {
      plan = null;
    }
    return {
      group_id: String(row.group_id),
      plan,
      updated_by: String(row.updated_by),
      updated_at: Number(row.updated_at),
      version: Number(row.version),
    };
  }

  function mapScheduledSessionRow(row: Record<string, unknown>): ScheduledSessionRecord {
    return {
      id: String(row.id),
      group_id: String(row.group_id),
      title: String(row.title),
      starts_at: Number(row.starts_at),
      duration_minutes: Number(row.duration_minutes),
      spoiler_scope_fraction: numOrNull(row.spoiler_scope_fraction),
      scope_label: strOrNull(row.scope_label),
      created_by: String(row.created_by),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      cancelled_at: numOrNull(row.cancelled_at),
      sequence: Number(row.sequence),
    };
  }

  function mapCalendarTokenRow(row: Record<string, unknown>): CircleCalendarTokenRecord {
    return {
      id: String(row.id),
      token_hash: String(row.token_hash),
      group_id: String(row.group_id),
      user_id: String(row.user_id),
      created_at: Number(row.created_at),
      revoked_at: numOrNull(row.revoked_at),
    };
  }

  function mapMemberRow(row: Record<string, unknown>): MemberRecord {
    return {
      group_id: String(row.group_id),
      user_id: String(row.user_id),
      display_name: strOrNull(row.display_name),
      color: strOrNull(row.color),
      joined_at: Number(row.joined_at),
      last_seen_at: Number(row.last_seen_at),
      progress_pct: null,
      high_water_block: null,
      total_blocks: null,
      high_water_chapter: null,
      role: typeof row.role === 'string' && row.role ? String(row.role) : 'reader',
      confidentiality_ack_at: numOrNull(row.confidentiality_ack_at),
    };
  }

  return {
    createGroup(input) {
      const createdAt = input.created_at ?? Date.now();
      // Zero-hosting guarantee: byo_epub groups never store an epub key.
      const epubKey = input.mode === 'byo_epub' ? null : (input.author_epub_key ?? null);
      const planTier = input.plan_tier ?? 'free';

      stmtInsertGroup.run(
        input.id,
        input.mode,
        input.title,
        input.cts_hash,
        JSON.stringify(input.shingle_signature),
        input.host_user_id,
        epubKey,
        planTier,
        input.plan_expires_at ?? null,
        null,
        input.host_public_jwk ?? null,
        generateInviteToken(),
        input.is_public ? 1 : 0,
        input.category ?? null,
        input.description ?? null,
        createdAt
      );
      if (epubKey) {
        stmtRecordGroupBlobKey.run(epubKey, input.id, createdAt);
      }
      return this.getGroup(input.id)!;
    },

    getGroup(id) {
      const row = stmtGetGroup.get(id) as Record<string, unknown> | undefined;
      return row ? mapGroupRow(row) : null;
    },

    getGroupByPaystackReference(reference) {
      const row = stmtGetGroupByRef.get(reference) as Record<string, unknown> | undefined;
      return row ? mapGroupRow(row) : null;
    },

    countGroupsHostedBy(hostUserId, now = Date.now()) {
      const row = stmtCountHostedGroups.get(hostUserId, now) as
        | { total?: number }
        | undefined;
      return Number(row?.total ?? 0);
    },

    listGroupsHostedBy(hostUserId, now = Date.now()) {
      return (stmtListHostedGroups.all(hostUserId, now) as Record<string, unknown>[]).map(
        mapGroupRow
      );
    },

    listPublicGroups(options = {}) {
      const clauses = ['archived_at IS NULL', 'set_down_at IS NULL', 'is_public = 1'];
      const params: Array<string | number> = [];
      const query = options.query?.trim();
      if (query) {
        const like = `%${query.toLowerCase()}%`;
        clauses.push("(LOWER(title) LIKE ? OR LOWER(COALESCE(description, '')) LIKE ?)");
        params.push(like, like);
      }
      const category = options.category?.trim();
      if (category) {
        clauses.push('category = ?');
        params.push(category);
      }
      const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
      params.push(limit);
      const rows = db
        .prepare(
          `SELECT * FROM groups
           WHERE ${clauses.join(' AND ')}
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(...params) as Record<string, unknown>[];
      return rows.map(mapGroupRow);
    },

    rotateGroupInviteToken(groupId) {
      stmtRotateInvite.run(generateInviteToken(), Date.now(), groupId);
      return this.getGroup(groupId);
    },

    archiveGroup(groupId) {
      stmtArchiveGroup.run(Date.now(), groupId);
      return this.getGroup(groupId);
    },

    setGroupDown(groupId, down) {
      stmtSetGroupDown.run(down ? 1 : 0, Date.now(), groupId);
      return this.getGroup(groupId);
    },

    removeMember(groupId, userId, ban = false) {
      const info = stmtDeleteMember.run(groupId, userId);
      if (ban) {
        stmtBanMember.run(groupId, userId, Date.now());
      }
      return Number(info.changes ?? 0) > 0;
    },

    isBannedFromGroup(groupId, userId) {
      return Boolean(stmtGetBan.get(groupId, userId));
    },

    updateGroupPlan(id, planTier, paystackReference = null, planExpiresAt = null) {
      stmtUpdatePlan.run(planTier, planExpiresAt, paystackReference, id);
      return this.getGroup(id);
    },

    setAccessUntil(groupId, accessUntil) {
      db.prepare('UPDATE groups SET access_until = ? WHERE id = ?').run(accessUntil, groupId);
      return this.getGroup(groupId);
    },

    setMemberRole(groupId, userId, role) {
      const res = db
        .prepare('UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?')
        .run(role, groupId, userId);
      return Number(res.changes ?? 0) > 0;
    },

    resolveGroupEntitlements(groupId, now = Date.now()) {
      const group = this.getGroup(groupId);
      if (!group) return null;
      const host = this.getUserById(group.host_user_id);
      const authorActive =
        group.plan_tier === 'author_pass' &&
        (group.plan_expires_at == null || group.plan_expires_at > now);
      const hostProActive = host?.pro_expires_at != null && host.pro_expires_at > now;
      // Legacy Circle-level Pro rows stay active only while the host has no expired timestamp.
      const groupBookClubActive =
        group.plan_tier === 'book_club_pro' &&
        (group.plan_expires_at == null || group.plan_expires_at > now) &&
        (!host || host.pro_expires_at == null || host.pro_expires_at > now);
      const expiredAuthorPass =
        group.plan_tier === 'author_pass' &&
        group.plan_expires_at != null &&
        group.plan_expires_at <= now;
      const expiredGroupPro =
        group.plan_tier === 'book_club_pro' &&
        group.plan_expires_at != null &&
        group.plan_expires_at <= now;
      const expiredHostPro = host?.pro_expires_at != null && host.pro_expires_at <= now;

      const effectiveTier: GroupEntitlementsRecord['effectiveTier'] = authorActive
        ? 'author_pass'
        : hostProActive || groupBookClubActive
          ? 'book_club_pro'
          : 'free';

      return {
        effectiveTier,
        maxMembers: effectiveTier === 'free' ? 3 : 50,
        maxVoiceMemos: effectiveTier === 'free' ? 5 : null,
        liveStageAllowed: effectiveTier !== 'free',
        editorialAllowed: effectiveTier === 'author_pass',
        isExpired: expiredAuthorPass || expiredGroupPro || expiredHostPro,
      };
    },

    recordJoinAttempt(groupId, requesterUserId, displayName = null, now = Date.now()) {
      const existing = stmtGetJoinAttempt.get(groupId, requesterUserId) as
        | Record<string, unknown>
        | undefined;
      const id = existing ? String(existing.id) : crypto.randomUUID();
      stmtRecordJoinAttempt.run(id, groupId, requesterUserId, displayName, now);
      const row = stmtGetJoinAttempt.get(groupId, requesterUserId) as Record<string, unknown>;
      return mapJoinAttemptRow(row);
    },

    listJoinAttempts(groupId, includeDismissed = false) {
      if (includeDismissed) {
        return (
          db
            .prepare(
              'SELECT * FROM circle_join_attempts WHERE group_id = ? ORDER BY attempted_at DESC, id ASC'
            )
            .all(groupId) as Record<string, unknown>[]
        ).map(mapJoinAttemptRow);
      }
      return (stmtListJoinAttempts.all(groupId) as Record<string, unknown>[]).map(
        mapJoinAttemptRow
      );
    },

    dismissJoinAttempts(groupId, attemptIds = []) {
      if (attemptIds.length === 0) {
        const info = stmtDismissAllJoinAttempts.run(groupId);
        return Number(info.changes ?? 0);
      }
      let dismissed = 0;
      for (const id of attemptIds) {
        const info = stmtDismissJoinAttempt.run(groupId, id);
        dismissed += Number(info.changes ?? 0);
      }
      return dismissed;
    },

    countVoiceMemos(groupId) {
      const rows = stmtListAnnotations.all(groupId) as Record<string, unknown>[];
      let count = 0;
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.payload_json)) as {
            type?: unknown;
            deleted_at?: unknown;
          };
          if (parsed.type === 'voice' && !parsed.deleted_at) count++;
        } catch {
          // Ignore malformed payloads; they are not usable memos.
        }
      }
      return count;
    },

    hasAnnotation(id) {
      return Boolean(stmtGetAnnotationById.get(id));
    },

    getAnnotation(id) {
      const row = stmtGetAnnotationById.get(id) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        id: String(row.id),
        group_id: String(row.group_id),
        doc_hash: String(row.doc_hash),
        author_id: String(row.author_id),
        payload_json: String(row.payload_json),
        created_at: Number(row.created_at),
        seq: Number(row.seq ?? 0),
        hlc: strOrNull(row.hlc),
        updated_at: numOrNull(row.updated_at),
      };
    },

    upsertAnnotation(
      groupId,
      docHash,
      authorId,
      id,
      payload,
      createdAt = Date.now(),
      hlc = null,
      updatedAt = null
    ) {
      const existing = stmtGetAnnotationById.get(id) as Record<string, unknown> | undefined;
      const existingRecord = (): SyncedAnnotationRecord => ({
        id: String(existing!.id),
        group_id: String(existing!.group_id),
        doc_hash: String(existing!.doc_hash),
        author_id: String(existing!.author_id),
        payload_json: String(existing!.payload_json),
        created_at: Number(existing!.created_at),
        seq: Number(existing!.seq ?? 0),
        hlc: strOrNull(existing!.hlc),
        updated_at: numOrNull(existing!.updated_at),
      });

      // LWW by HLC, with the tombstone HLC treated as the version of a deletion:
      //  - incoming < existing: stale (a retried upsert after a delete, or a
      //    replayed delete after a newer undo) — reject, no state or seq change.
      //  - incoming == existing: tombstone wins the tie. An equal-HLC tombstone
      //    replaces an upsert; an equal-HLC upsert never resurrects a tombstone.
      //    Equal-HLC same-kind redelivery is a duplicate: keep the stored row.
      //  - incoming > existing: accept.
      // Writes carrying no HLC (older clients) carry no ordering information, so
      // they still land by arrival — but they never erase the greatest HLC seen,
      // so a later HLC-bearing stale retry is still rejected against it. One
      // exception: a tombstone is authoritative against an HLC-less upsert. An
      // HLC-less stale retry (e.g. an old client's queued upsert) must not
      // resurrect a deleted note; an HLC-less *delete* on an upsert still lands
      // by arrival, preserving the greatest HLC.
      const existingHlc = existing ? strOrNull(existing.hlc) : null;
      const incomingHlc = hlc ? String(hlc) : null;
      const incomingTombstone = payloadIsTombstone(payload);
      const existingTombstone = existing
        ? isTombstone(String(existing.payload_json))
        : false;
      if (existing && !incomingHlc && !incomingTombstone && existingTombstone) {
        return existingRecord();
      }
      const effectiveHlc =
        existingHlc && incomingHlc
          ? incomingHlc > existingHlc
            ? incomingHlc
            : existingHlc
          : (incomingHlc ?? existingHlc);
      if (existing && existingHlc && incomingHlc) {
        if (incomingHlc < existingHlc) return existingRecord();
        if (incomingHlc === existingHlc) {
          if (incomingTombstone && !existingTombstone) {
            // Tombstone wins the equal-HLC tie: fall through and store it.
          } else {
            return existingRecord();
          }
        }
      }
      const maxRow = stmtMaxGroupSeq.get(groupId) as { max_seq?: number } | undefined;
      const nextSeq = Number(maxRow?.max_seq ?? 0) + 1;
      const payloadJson = withStoredContinuation(
        existing ? String(existing.payload_json) : undefined,
        payload
      );
      stmtUpsertAnnotation.run(
        id,
        groupId,
        docHash,
        authorId,
        payloadJson,
        createdAt,
        nextSeq,
        effectiveHlc,
        updatedAt
      );
      return {
        id,
        group_id: groupId,
        doc_hash: docHash,
        author_id: authorId,
        payload_json: payloadJson,
        created_at: createdAt,
        seq: nextSeq,
        hlc: effectiveHlc,
        updated_at: updatedAt,
      };
    },

    listAnnotations(groupId) {
      const rows = stmtListAnnotations.all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        group_id: String(row.group_id),
        doc_hash: String(row.doc_hash),
        author_id: String(row.author_id),
        payload_json: String(row.payload_json),
        created_at: Number(row.created_at),
        seq: Number(row.seq ?? 0),
        hlc: strOrNull(row.hlc),
        updated_at: numOrNull(row.updated_at),
      }));
    },

    listAnnotationsSince(groupId, sinceSeq) {
      const rows = stmtListAnnotationsSinceSeq.all(groupId, sinceSeq) as Record<string, unknown>[];
      const maxRow = stmtMaxGroupSeq.get(groupId) as { max_seq?: number } | undefined;
      return {
        rows: rows.map((row) => ({
          id: String(row.id),
          group_id: String(row.group_id),
          doc_hash: String(row.doc_hash),
          author_id: String(row.author_id),
          payload_json: String(row.payload_json),
          created_at: Number(row.created_at),
          seq: Number(row.seq ?? 0),
          hlc: strOrNull(row.hlc),
          updated_at: numOrNull(row.updated_at),
        })),
        latest_seq: Number(maxRow?.max_seq ?? 0),
      };
    },

    upsertProgress(groupId, userId, highWaterBlock, totalBlocks, progressPct = null, chapterIndex = null, ctsHash = null) {
      const updatedAt = Date.now();
      stmtUpsertProgress.run(
        groupId,
        userId,
        ctsHash,
        highWaterBlock,
        totalBlocks,
        progressPct,
        chapterIndex,
        updatedAt
      );
      const row = stmtGetProgress.get(groupId, userId) as Record<string, unknown> | undefined;
      return {
        group_id: groupId,
        user_id: userId,
        cts_hash: row ? strOrNull(row.cts_hash) : ctsHash,
        high_water_block: row ? Number(row.high_water_block) : highWaterBlock,
        total_blocks: row ? Number(row.total_blocks) : totalBlocks,
        progress_pct: row ? numOrNull(row.progress_pct) : progressPct,
        high_water_chapter: row ? numOrNull(row.high_water_chapter) : chapterIndex,
        updated_at: updatedAt,
        display_name: row ? strOrNull(row.display_name) : null,
        color: row ? strOrNull(row.color) : null,
      };
    },

    listProgress(groupId) {
      const rows = stmtListProgress.all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        group_id: String(row.group_id),
        user_id: String(row.user_id),
        cts_hash: strOrNull(row.cts_hash),
        high_water_block: Number(row.high_water_block),
        total_blocks: Number(row.total_blocks),
        progress_pct: numOrNull(row.progress_pct),
        high_water_chapter: numOrNull(row.high_water_chapter),
        updated_at: Number(row.updated_at),
        display_name: strOrNull(row.display_name),
        color: strOrNull(row.color),
      }));
    },

    upsertMember(groupId, userId, input = {}) {
      const now = Date.now();
      // role is NOT NULL: resolve input -> existing -> 'reader' (never clobbers).
      const existing = stmtGetMember.get(groupId, userId) as Record<string, unknown> | undefined;
      const effectiveRole =
        input.role ??
        (existing && typeof existing.role === 'string' && existing.role ? String(existing.role) : 'reader');
      stmtUpsertMember.run(
        groupId,
        userId,
        input.display_name ?? null,
        input.color ?? null,
        effectiveRole,
        input.confidentiality_ack_at ?? null,
        now,
        now
      );
      const row = stmtGetMember.get(groupId, userId) as Record<string, unknown>;
      return mapMemberRow(row);
    },

    listMembers(groupId) {
      const members = new Map<string, MemberRecord>();
      for (const row of stmtListMembers.all(groupId) as Record<string, unknown>[]) {
        const m = mapMemberRow(row);
        members.set(m.user_id, m);
      }

      // Authors of annotations who never registered a member row still count as members.
      for (const row of stmtAuthorStats.all(groupId) as Record<string, unknown>[]) {
        const userId = String(row.author_id);
        if (members.has(userId)) continue;
        members.set(userId, {
          group_id: groupId,
          user_id: userId,
          display_name: null,
          color: null,
          joined_at: Number(row.first_at),
          last_seen_at: Number(row.last_at),
          progress_pct: null,
          high_water_block: null,
          total_blocks: null,
          high_water_chapter: null,
          role: 'reader',
          confidentiality_ack_at: null,
        });
      }

      for (const row of stmtGetProgressFor.all(groupId) as Record<string, unknown>[]) {
        const m = members.get(String(row.user_id));
        if (!m) continue;
        m.high_water_block = Number(row.high_water_block);
        m.total_blocks = Number(row.total_blocks);
        m.progress_pct = numOrNull(row.progress_pct);
        m.high_water_chapter = numOrNull(row.high_water_chapter);
      }

      return [...members.values()].sort(
        (a, b) => b.last_seen_at - a.last_seen_at || a.user_id.localeCompare(b.user_id)
      );
    },

    summarizeGroup(groupId, since, excludeAuthors = []) {
      const members = this.listMembers(groupId);
      const excluded = new Set(excludeAuthors);
      const newRows = stmtListAnnotationsSince.all(groupId, since) as Record<string, unknown>[];
      const newAnnotationCount = newRows.filter(
        (row) =>
          !excluded.has(String(row.author_id)) && !isTombstone(String(row.payload_json))
      ).length;
      return {
        member_count: members.length,
        members: members.slice(0, 5).map((m) => ({
          user_id: m.user_id,
          display_name: m.display_name,
          color: m.color,
          progress_pct: m.progress_pct,
        })),
        new_annotation_count: newAnnotationCount,
      };
    },

    createRevision(input) {
      const createdAt = Date.now();
      const shingleJson = JSON.stringify(input.shingle_signature);
      let created: GroupRevisionRecord | null = null;
      db.exec('BEGIN IMMEDIATE');
      try {
        // Idempotent by (group, cts_hash): a client retry after a lost response
        // returns the existing revision instead of minting a duplicate.
        const existing = db
          .prepare('SELECT * FROM group_revisions WHERE group_id = ? AND cts_hash = ?')
          .get(input.group_id, input.cts_hash) as Record<string, unknown> | undefined;
        if (existing) {
          created = {
            id: Number(existing.id),
            group_id: String(existing.group_id),
            revision_number: Number(existing.revision_number),
            cts_hash: String(existing.cts_hash),
            shingle_signature: JSON.parse(String(existing.shingle_signature || '[]')) as number[],
            author_epub_key: String(existing.author_epub_key),
            label: strOrNull(existing.label),
            created_at: Number(existing.created_at),
          };
          if (existing.author_epub_key) {
            stmtRecordGroupBlobKey.run(
              String(existing.author_epub_key),
              String(existing.group_id),
              createdAt
            );
          }
          db.exec('COMMIT');
          return created;
        }
        const maxRow = db
          .prepare('SELECT COALESCE(MAX(revision_number), 0) AS max_rev FROM group_revisions WHERE group_id = ?')
          .get(input.group_id) as { max_rev?: number } | undefined;
        const revNum = Number(maxRow?.max_rev ?? 0) + 1;
        const info = db
          .prepare(
            `INSERT INTO group_revisions (group_id, revision_number, cts_hash, shingle_signature, author_epub_key, label, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.group_id,
            revNum,
            input.cts_hash,
            shingleJson,
            input.author_epub_key,
            input.label ?? null,
            createdAt
          );
        const revisionId = Number(info.lastInsertRowid);
        // Durable key history (inside this transaction): the displaced current
        // key and the new revision key must both keep resolving to this Circle
        // after the live pointer below moves.
        const supersededRow = db
          .prepare('SELECT author_epub_key FROM groups WHERE id = ?')
          .get(input.group_id) as { author_epub_key?: unknown } | undefined;
        if (supersededRow?.author_epub_key) {
          stmtRecordGroupBlobKey.run(
            String(supersededRow.author_epub_key),
            input.group_id,
            createdAt
          );
        }
        if (input.author_epub_key) {
          stmtRecordGroupBlobKey.run(input.author_epub_key, input.group_id, createdAt);
        }
        // Live pointer + denormalised mirror: old clients, Discover, and join
        // flows keep reading groups.* while current_revision_id is the truth.
        db.prepare(
          `UPDATE groups
           SET current_revision_id = ?, cts_hash = ?, shingle_signature = ?, author_epub_key = ?
           WHERE id = ?`
        ).run(revisionId, input.cts_hash, shingleJson, input.author_epub_key, input.group_id);
        created = {
          id: revisionId,
          group_id: input.group_id,
          revision_number: revNum,
          cts_hash: input.cts_hash,
          shingle_signature: input.shingle_signature,
          author_epub_key: input.author_epub_key,
          label: input.label ?? null,
          created_at: createdAt,
        };
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return created as GroupRevisionRecord;
    },

    getCurrentRevision(groupId) {
      const group = this.getGroup(groupId);
      if (!group) return null;
      if (group.current_revision_id != null) {
        const row = db
          .prepare('SELECT * FROM group_revisions WHERE id = ?')
          .get(group.current_revision_id) as Record<string, unknown> | undefined;
        if (row) {
          return {
            id: Number(row.id),
            group_id: String(row.group_id),
            revision_number: Number(row.revision_number),
            cts_hash: String(row.cts_hash),
            shingle_signature: JSON.parse(String(row.shingle_signature || '[]')) as number[],
            author_epub_key: String(row.author_epub_key),
            label: strOrNull(row.label),
            created_at: Number(row.created_at),
          };
        }
      }
      // Legacy fallback: latest revision row wins if the pointer was never set.
      const latest = db
        .prepare(
          'SELECT * FROM group_revisions WHERE group_id = ? ORDER BY revision_number DESC LIMIT 1'
        )
        .get(groupId) as Record<string, unknown> | undefined;
      if (!latest) return null;
      return {
        id: Number(latest.id),
        group_id: String(latest.group_id),
        revision_number: Number(latest.revision_number),
        cts_hash: String(latest.cts_hash),
        shingle_signature: JSON.parse(String(latest.shingle_signature || '[]')) as number[],
        author_epub_key: String(latest.author_epub_key),
        label: strOrNull(latest.label),
        created_at: Number(latest.created_at),
      };
    },

    listRevisions(groupId) {
      const rows = db
        .prepare('SELECT * FROM group_revisions WHERE group_id = ? ORDER BY revision_number ASC')
        .all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        group_id: String(row.group_id),
        revision_number: Number(row.revision_number),
        cts_hash: String(row.cts_hash),
        shingle_signature: JSON.parse(String(row.shingle_signature || '[]')) as number[],
        author_epub_key: String(row.author_epub_key),
        label: strOrNull(row.label),
        created_at: Number(row.created_at),
      }));
    },

    saveRevisionMigration(input) {
      const createdAt = Date.now();
      let migration: RevisionMigrationRecord | null = null;
      let savedItems = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        // Idempotent replace: a retry after a lost response must not duplicate summaries.
        db.prepare('DELETE FROM revision_migrations WHERE group_id = ? AND to_revision_id = ?').run(
          input.group_id,
          input.to_revision_id
        );
        const info = db
          .prepare(
            `INSERT INTO revision_migrations (group_id, to_revision_id, summary_json, created_by, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(
            input.group_id,
            input.to_revision_id,
            JSON.stringify(input.summary),
            input.created_by ?? null,
            createdAt
          );
        const stmt = db.prepare(
          `UPDATE synced_annotations
           SET target_revision_id = ?, migration_status = ?, resolved_block_index = ?,
               resolved_start_offset = ?, resolved_end_offset = ?, migration_score = ?
           WHERE id = ? AND group_id = ?`
        );
        for (const item of input.items) {
          const res = stmt.run(
            input.to_revision_id,
            item.status,
            item.resolved_block_index,
            item.resolved_start_offset ?? null,
            item.resolved_end_offset ?? null,
            item.score ?? null,
            item.annotation_id,
            input.group_id
          );
          if (Number(res.changes ?? 0) > 0) savedItems++;
        }
        migration = {
          id: Number(info.lastInsertRowid),
          group_id: input.group_id,
          to_revision_id: input.to_revision_id,
          summary: input.summary,
          created_by: input.created_by ?? null,
          created_at: createdAt,
        };
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return { migration: migration as RevisionMigrationRecord, saved_items: savedItems };
    },

    getRevisionMigration(groupId, toRevisionId) {
      const row = db
        .prepare(
          `SELECT * FROM revision_migrations
           WHERE group_id = ? AND to_revision_id = ?
           ORDER BY id DESC LIMIT 1`
        )
        .get(groupId, toRevisionId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        id: Number(row.id),
        group_id: String(row.group_id),
        to_revision_id: Number(row.to_revision_id),
        summary: JSON.parse(String(row.summary_json || '{}')),
        created_by: strOrNull(row.created_by),
        created_at: Number(row.created_at),
      };
    },

    setAnnotationTriage(groupId, annotationId, patch, actorId) {
      const sets: string[] = [];
      const values: unknown[] = [];
      if (patch.status !== undefined) {
        sets.push('triage_status = ?');
        values.push(patch.status);
      }
      if (patch.note !== undefined) {
        sets.push('triage_note = ?');
        values.push(patch.note);
      }
      if (sets.length === 0) return false;
      sets.push('triaged_by = ?', 'triaged_at = ?');
      values.push(actorId, Date.now(), annotationId, groupId);
      const res = db
        .prepare(`UPDATE synced_annotations SET ${sets.join(', ')} WHERE id = ? AND group_id = ?`)
        .run(...(values as never[]));
      return Number(res.changes ?? 0) > 0;
    },

    listAnnotationTriage(groupId) {
      const rows = db
        .prepare(
          `SELECT id, author_id, doc_hash, migration_status, target_revision_id,
                  resolved_block_index, triage_status, triage_note, triaged_by, triaged_at
           FROM synced_annotations
           WHERE group_id = ? AND (migration_status IS NOT NULL OR triage_status IS NOT NULL)
           ORDER BY created_at ASC`
        )
        .all(groupId) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        annotation_id: String(r.id),
        author_id: String(r.author_id),
        doc_hash: String(r.doc_hash),
        migration_status: strOrNull(r.migration_status),
        target_revision_id: numOrNull(r.target_revision_id),
        resolved_block_index: numOrNull(r.resolved_block_index),
        triage_status: strOrNull(r.triage_status),
        triage_note: strOrNull(r.triage_note),
        triaged_by: strOrNull(r.triaged_by),
        triaged_at: numOrNull(r.triaged_at),
      }));
    },

    upsertTelemetry(groupId, entries) {
      const stmt = db.prepare(`
        INSERT INTO reading_telemetry_agg (group_id, block_index, total_dwell_ms, total_rereads, sample_count)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(group_id, block_index) DO UPDATE SET
          total_dwell_ms = reading_telemetry_agg.total_dwell_ms + excluded.total_dwell_ms,
          total_rereads = reading_telemetry_agg.total_rereads + excluded.total_rereads,
          sample_count = reading_telemetry_agg.sample_count + 1
      `);
      for (const e of entries) {
        if (!e || !Number.isFinite(e.block_index)) continue;
        stmt.run(
          groupId,
          Math.min(1_000_000, Math.max(0, Math.trunc(e.block_index))),
          Math.min(900_000, Math.max(0, Math.trunc(e.dwell_ms || 0))),
          Math.min(100, Math.max(0, Math.trunc(e.reread_count || 0)))
        );
      }
    },

    listTelemetry(groupId) {
      const rows = db
        .prepare(
          'SELECT group_id, block_index, total_dwell_ms, total_rereads, sample_count FROM reading_telemetry_agg WHERE group_id = ? ORDER BY total_dwell_ms DESC, total_rereads DESC'
        )
        .all(groupId) as Record<string, unknown>[];
      return rows.map((r) => ({
        group_id: String(r.group_id),
        block_index: Number(r.block_index),
        total_dwell_ms: Number(r.total_dwell_ms),
        total_rereads: Number(r.total_rereads),
        sample_count: Number(r.sample_count),
      }));
    },

    upsertTelemetryV2(input) {
      let applied = false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const insert = db
          .prepare(
            `INSERT INTO reading_telemetry_batches (batch_id, group_id, reader_key, received_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(batch_id) DO NOTHING`
          )
          // Scope the batch id to (group, reader): a client-chosen id from one
          // Circle/reader can never suppress another's batch.
          .run(`${input.group_id}|${input.reader_key}|${input.batch_id}`, input.group_id, input.reader_key, Date.now());
        applied = Number(insert.changes ?? 0) > 0;
        if (applied) {
          const stmt = db.prepare(`
            INSERT INTO reading_telemetry_reader_block (
              group_id, cts_hash, reader_key, session_key, day_key,
              block_index, chapter_index, word_count, dwell_ms, reread_count, flush_count, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT(group_id, cts_hash, reader_key, session_key, day_key, block_index) DO UPDATE SET
              dwell_ms = reading_telemetry_reader_block.dwell_ms + excluded.dwell_ms,
              reread_count = reading_telemetry_reader_block.reread_count + excluded.reread_count,
              chapter_index = excluded.chapter_index,
              word_count = excluded.word_count,
              flush_count = reading_telemetry_reader_block.flush_count + 1,
              updated_at = excluded.updated_at
          `);
          const now = Date.now();
          for (const e of input.entries) {
            stmt.run(
              input.group_id,
              input.cts_hash,
              input.reader_key,
              input.session_key,
              input.day_key,
              Math.min(1_000_000, Math.max(0, Math.trunc(e.block_index))),
              Math.min(10_000, Math.max(0, Math.trunc(e.chapter_index))),
              Math.min(100_000, Math.max(0, Math.trunc(e.word_count))),
              Math.min(900_000, Math.max(0, Math.trunc(e.dwell_ms))),
              Math.min(100, Math.max(0, Math.trunc(e.reread_count))),
              now
            );
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return applied;
    },

    listTelemetryV2(groupId, ctsHash) {
      // Collapse (session, day) multiplicity in SQL: one row per reader+block.
      const rows = db
        .prepare(
          `SELECT reader_key, block_index,
                  MAX(chapter_index) AS chapter_index, MAX(word_count) AS word_count,
                  SUM(dwell_ms) AS dwell_ms, SUM(reread_count) AS reread_count
           FROM reading_telemetry_reader_block
           WHERE group_id = ? AND cts_hash = ?
           GROUP BY reader_key, block_index`
        )
        .all(groupId, ctsHash) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        reader_key: String(r.reader_key),
        block_index: Number(r.block_index),
        chapter_index: Number(r.chapter_index),
        word_count: Number(r.word_count),
        dwell_ms: Number(r.dwell_ms),
        reread_count: Number(r.reread_count),
      }));
    },

    deleteTelemetryForReader(groupId, readerKey) {
      db.prepare('DELETE FROM reading_telemetry_reader_block WHERE group_id = ? AND reader_key = ?').run(
        groupId,
        readerKey
      );
      db.prepare('DELETE FROM reading_telemetry_batches WHERE group_id = ? AND reader_key = ?').run(
        groupId,
        readerKey
      );
    },

    saveRevisionBlocks(groupId, ctsHash, blocks) {
      const stmt = db.prepare(`
        INSERT INTO revision_blocks (group_id, cts_hash, block_index, chapter_index, word_count, block_hash)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, cts_hash, block_index) DO UPDATE SET
          chapter_index = excluded.chapter_index,
          word_count = excluded.word_count,
          block_hash = excluded.block_hash
      `);
      let saved = 0;
      for (const b of blocks) {
        const res = stmt.run(
          groupId,
          ctsHash,
          Math.trunc(b.block_index),
          Math.max(0, Math.trunc(b.chapter_index)),
          Math.max(0, Math.trunc(b.word_count)),
          b.block_hash ?? null
        );
        saved += Number(res.changes ?? 0);
      }
      return saved;
    },

    listRevisionBlocks(groupId, ctsHash) {
      const rows = db
        .prepare(
          `SELECT block_index, chapter_index, word_count, block_hash
           FROM revision_blocks WHERE group_id = ? AND cts_hash = ?
           ORDER BY block_index ASC`
        )
        .all(groupId, ctsHash) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        block_index: Number(r.block_index),
        chapter_index: Number(r.chapter_index),
        word_count: Number(r.word_count),
        block_hash: strOrNull(r.block_hash),
      }));
    },

    createForm(input) {
      const createdAt = Date.now();
      db.prepare(
        `INSERT INTO group_forms (id, group_id, kind, chapter_index, title, schema_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.group_id,
        input.kind,
        input.chapter_index,
        input.title,
        JSON.stringify(input.schema),
        createdAt
      );
      return {
        id: input.id,
        group_id: input.group_id,
        kind: input.kind,
        chapter_index: input.chapter_index,
        title: input.title,
        schema: input.schema,
        created_at: createdAt,
      };
    },

    listForms(groupId, viewerId = null) {
      const rows = db
        .prepare(
          `SELECT f.id, f.group_id, f.kind, f.chapter_index, f.title, f.schema_json, f.created_at,
                  (SELECT COUNT(*) FROM group_form_responses r WHERE r.form_id = f.id) AS response_count,
                  CASE WHEN ? IS NOT NULL AND EXISTS (
                    SELECT 1 FROM group_form_responses r WHERE r.form_id = f.id AND r.user_id = ?
                  ) THEN 1 ELSE 0 END AS responded
           FROM group_forms f WHERE f.group_id = ? ORDER BY f.created_at ASC`
        )
        .all(viewerId, viewerId, groupId) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        id: String(r.id),
        group_id: String(r.group_id),
        kind: String(r.kind),
        chapter_index: numOrNull(r.chapter_index),
        title: strOrNull(r.title),
        schema: JSON.parse(String(r.schema_json || '{}')),
        created_at: Number(r.created_at),
        response_count: Number(r.response_count ?? 0),
        responded: Number(r.responded ?? 0) !== 0,
      }));
    },

    respondForm(formId, userId, answers) {
      db.prepare(
        `INSERT INTO group_form_responses (form_id, user_id, answers_json, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(form_id, user_id) DO UPDATE SET
           answers_json = excluded.answers_json,
           created_at = excluded.created_at`
      ).run(formId, userId, JSON.stringify(answers), Date.now());
    },

    listFormResponses(groupId, formId) {
      const rows = db
        .prepare(
          `SELECT r.user_id, r.answers_json, r.created_at
           FROM group_form_responses r
           JOIN group_forms f ON f.id = r.form_id
           WHERE f.group_id = ? AND r.form_id = ?
           ORDER BY r.created_at ASC`
        )
        .all(groupId, formId) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        user_id: String(r.user_id),
        answers: JSON.parse(String(r.answers_json || '{}')),
        created_at: Number(r.created_at),
      }));
    },

    createCheckpoint(input) {
      const createdAt = Date.now();
      db.prepare(
        `INSERT OR REPLACE INTO group_checkpoints (id, group_id, chapter_index, prompt_text, options_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.group_id,
        input.chapter_index,
        input.prompt_text,
        JSON.stringify(input.options),
        createdAt
      );
      return {
        id: input.id,
        group_id: input.group_id,
        chapter_index: input.chapter_index,
        prompt_text: input.prompt_text,
        options: input.options,
        created_at: createdAt,
        tallies: {},
        total_responses: 0,
      };
    },

    listCheckpoints(groupId) {
      const cps = db
        .prepare('SELECT * FROM group_checkpoints WHERE group_id = ? ORDER BY chapter_index ASC, created_at ASC')
        .all(groupId) as Record<string, unknown>[];
      const respStmt = db.prepare(
        'SELECT choice, COUNT(*) AS cnt FROM checkpoint_responses WHERE checkpoint_id = ? GROUP BY choice'
      );
      return cps.map((cp) => {
        const tallies: Record<string, number> = {};
        let total = 0;
        for (const r of respStmt.all(String(cp.id)) as Array<{ choice: string; cnt: number }>) {
          tallies[r.choice] = Number(r.cnt);
          total += Number(r.cnt);
        }
        return {
          id: String(cp.id),
          group_id: String(cp.group_id),
          chapter_index: Number(cp.chapter_index),
          prompt_text: String(cp.prompt_text),
          options: JSON.parse(String(cp.options_json || '[]')) as string[],
          created_at: Number(cp.created_at),
          tallies,
          total_responses: total,
        };
      });
    },

    respondCheckpoint(checkpointId, userId, choice, noteText = null) {
      db.prepare(
        `INSERT INTO checkpoint_responses (checkpoint_id, user_id, choice, note_text, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(checkpoint_id, user_id) DO UPDATE SET
           choice = excluded.choice,
           note_text = excluded.note_text,
           created_at = excluded.created_at`
      ).run(checkpointId, userId, choice, noteText, Date.now());
    },

    listMilestones(groupId) {
      const rows = db
        .prepare(
          `SELECT * FROM group_milestones
           WHERE group_id = ?
           ORDER BY due_at ASC, created_at ASC, id ASC`
        )
        .all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        group_id: String(row.group_id),
        title: String(row.title),
        target_chapter_index: Number(row.target_chapter_index),
        target_block_index: numOrNull(row.target_block_index),
        due_at: Number(row.due_at),
        created_at: Number(row.created_at),
      }));
    },

    createMilestone(input) {
      const id = input.id?.trim() || crypto.randomUUID().slice(0, 8);
      const createdAt = input.created_at ?? Date.now();
      db.prepare(
        `INSERT INTO group_milestones (
          id, group_id, title, target_chapter_index, target_block_index, due_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        input.group_id,
        input.title,
        input.target_chapter_index,
        input.target_block_index ?? null,
        input.due_at,
        createdAt
      );
      return {
        id,
        group_id: input.group_id,
        title: input.title,
        target_chapter_index: input.target_chapter_index,
        target_block_index: input.target_block_index ?? null,
        due_at: input.due_at,
        created_at: createdAt,
      };
    },

    deleteMilestone(groupId, milestoneId) {
      const info = db
        .prepare('DELETE FROM group_milestones WHERE group_id = ? AND id = ?')
        .run(groupId, milestoneId);
      return Number(info.changes ?? 0) > 0;
    },

    getReadingPlan(groupId) {
      const row = db
        .prepare('SELECT * FROM group_reading_plans WHERE group_id = ?')
        .get(groupId) as Record<string, unknown> | undefined;
      return row ? mapReadingPlanRow(row) : null;
    },

    putReadingPlan(groupId, plan, updatedBy, now = Date.now()) {
      const planJson = JSON.stringify(plan);
      db.exec('BEGIN IMMEDIATE');
      try {
        const active = db
          .prepare('SELECT version FROM group_reading_plans WHERE group_id = ?')
          .get(groupId) as { version?: unknown } | undefined;
        const ledger = db
          .prepare('SELECT last_version FROM group_reading_plan_versions WHERE group_id = ?')
          .get(groupId) as { last_version?: unknown } | undefined;
        const activeVersion = Number(active?.version ?? 0);
        const lastVersion = Number(ledger?.last_version ?? 0);
        const previous = Math.max(
          Number.isFinite(activeVersion) ? activeVersion : 0,
          Number.isFinite(lastVersion) ? lastVersion : 0
        );
        const version = previous + 1;
        db.prepare(
          'INSERT INTO group_reading_plans (group_id, plan_json, updated_by, updated_at, version) ' +
            'VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(group_id) DO UPDATE SET ' +
            'plan_json = excluded.plan_json, updated_by = excluded.updated_by, ' +
            'updated_at = excluded.updated_at, version = excluded.version'
        ).run(groupId, planJson, updatedBy, now, version);
        db.prepare(
          'INSERT INTO group_reading_plan_versions (group_id, last_version) VALUES (?, ?) ' +
            'ON CONFLICT(group_id) DO UPDATE SET ' +
            'last_version = MAX(group_reading_plan_versions.last_version, excluded.last_version)'
        ).run(groupId, version);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      const row = db
        .prepare('SELECT * FROM group_reading_plans WHERE group_id = ?')
        .get(groupId) as Record<string, unknown>;
      return mapReadingPlanRow(row);
    },

    deleteReadingPlan(groupId) {
      const info = db
        .prepare('DELETE FROM group_reading_plans WHERE group_id = ?')
        .run(groupId);
      return Number(info.changes ?? 0) > 0;
    },

    listScheduledSessions(groupId) {
      const rows = db
        .prepare(
          'SELECT * FROM group_scheduled_sessions WHERE group_id = ? ' +
            'ORDER BY starts_at ASC, created_at ASC, id ASC'
        )
        .all(groupId) as Record<string, unknown>[];
      return rows.map(mapScheduledSessionRow);
    },

    getScheduledSession(groupId, sessionId) {
      const row = db
        .prepare('SELECT * FROM group_scheduled_sessions WHERE group_id = ? AND id = ?')
        .get(groupId, sessionId) as Record<string, unknown> | undefined;
      return row ? mapScheduledSessionRow(row) : null;
    },

    createScheduledSession(input) {
      const id = crypto.randomUUID();
      const now = input.created_at ?? Date.now();
      db.prepare(
        'INSERT INTO group_scheduled_sessions (id, group_id, title, starts_at, duration_minutes, ' +
          'spoiler_scope_fraction, scope_label, created_by, created_at, updated_at, cancelled_at, sequence) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)'
      ).run(
        id,
        input.group_id,
        input.title,
        input.starts_at,
        input.duration_minutes,
        input.spoiler_scope_fraction ?? null,
        input.scope_label ?? null,
        input.created_by,
        now,
        now
      );
      const row = db
        .prepare('SELECT * FROM group_scheduled_sessions WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return mapScheduledSessionRow(row);
    },

    updateScheduledSession(groupId, sessionId, patch) {
      const updatedAt = patch.updated_at ?? Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = db
          .prepare('SELECT * FROM group_scheduled_sessions WHERE group_id = ? AND id = ?')
          .get(groupId, sessionId) as Record<string, unknown> | undefined;
        if (!existing || existing.cancelled_at != null) {
          db.exec('ROLLBACK');
          return null;
        }
        const current = mapScheduledSessionRow(existing);
        db.prepare(
          'UPDATE group_scheduled_sessions SET title = ?, starts_at = ?, duration_minutes = ?, ' +
            'spoiler_scope_fraction = ?, scope_label = ?, updated_at = ?, sequence = sequence + 1 ' +
            'WHERE group_id = ? AND id = ?'
        ).run(
          patch.title ?? current.title,
          patch.starts_at ?? current.starts_at,
          patch.duration_minutes ?? current.duration_minutes,
          patch.spoiler_scope_fraction !== undefined
            ? patch.spoiler_scope_fraction
            : current.spoiler_scope_fraction,
          patch.scope_label !== undefined ? patch.scope_label : current.scope_label,
          updatedAt,
          groupId,
          sessionId
        );
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      const row = db
        .prepare('SELECT * FROM group_scheduled_sessions WHERE group_id = ? AND id = ?')
        .get(groupId, sessionId) as Record<string, unknown>;
      return mapScheduledSessionRow(row);
    },

    cancelScheduledSession(groupId, sessionId, now = Date.now()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = db
          .prepare('SELECT * FROM group_scheduled_sessions WHERE group_id = ? AND id = ?')
          .get(groupId, sessionId) as Record<string, unknown> | undefined;
        if (!existing) {
          db.exec('ROLLBACK');
          return null;
        }
        if (existing.cancelled_at == null) {
          db.prepare(
            'UPDATE group_scheduled_sessions SET cancelled_at = ?, updated_at = ?, ' +
              'sequence = sequence + 1 WHERE group_id = ? AND id = ?'
          ).run(now, now, groupId, sessionId);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      const row = db
        .prepare('SELECT * FROM group_scheduled_sessions WHERE group_id = ? AND id = ?')
        .get(groupId, sessionId) as Record<string, unknown>;
      return mapScheduledSessionRow(row);
    },

    createCalendarToken(groupId, userId, now = Date.now()) {
      const token = crypto.randomBytes(32).toString('base64url');
      const id = crypto.randomUUID();
      db.prepare(
        'INSERT INTO group_calendar_tokens (id, token_hash, group_id, user_id, created_at, revoked_at) ' +
          'VALUES (?, ?, ?, ?, ?, NULL)'
      ).run(id, hashCircleCalendarToken(token), groupId, userId, now);
      return {
        id,
        token,
        group_id: groupId,
        user_id: userId,
        created_at: now,
        revoked_at: null,
      };
    },

    getCalendarTokenByHash(tokenHash) {
      const row = db
        .prepare('SELECT * FROM group_calendar_tokens WHERE token_hash = ?')
        .get(tokenHash) as Record<string, unknown> | undefined;
      return row ? mapCalendarTokenRow(row) : null;
    },

    getCalendarTokenById(tokenId) {
      const row = db
        .prepare('SELECT * FROM group_calendar_tokens WHERE id = ?')
        .get(tokenId) as Record<string, unknown> | undefined;
      return row ? mapCalendarTokenRow(row) : null;
    },

    revokeCalendarToken(groupId, tokenId, now = Date.now()) {
      const info = db
        .prepare(
          'UPDATE group_calendar_tokens SET revoked_at = ? ' +
            'WHERE group_id = ? AND id = ? AND revoked_at IS NULL'
        )
        .run(now, groupId, tokenId);
      return Number(info.changes ?? 0) > 0;
    },

    revokeAllCalendarTokensForUser(groupId, userId, now = Date.now()) {
      const info = db
        .prepare(
          'UPDATE group_calendar_tokens SET revoked_at = ? ' +
            'WHERE group_id = ? AND user_id = ? AND revoked_at IS NULL'
        )
        .run(now, groupId, userId);
      return Number(info.changes ?? 0);
    },

    listGroupMessages(groupId, chapterIndex = null, limit = 100) {
      const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 100;
      const rows =
        chapterIndex == null
          ? (stmtListGroupMessages.all(groupId, safeLimit) as Record<string, unknown>[])
          : (stmtListGroupMessagesChapter.all(
              groupId,
              Math.trunc(chapterIndex),
              safeLimit
            ) as Record<string, unknown>[]);
      return rows.map(mapGroupMessageRow);
    },

    createGroupMessage(input) {
      const id = input.id?.trim() || crypto.randomUUID();
      const createdAt = input.created_at ?? Date.now();
      stmtInsertGroupMessage.run(
        id,
        input.group_id,
        Math.trunc(input.chapter_index),
        input.author_id,
        input.author_name ?? null,
        input.author_color ?? null,
        input.body,
        createdAt
      );
      return {
        id,
        group_id: input.group_id,
        chapter_index: Math.trunc(input.chapter_index),
        author_id: input.author_id,
        author_name: input.author_name ?? null,
        author_color: input.author_color ?? null,
        body: input.body,
        created_at: createdAt,
      };
    },

    deleteGroupMessage(groupId, messageId) {
      const info = stmtDeleteGroupMessage.run(groupId, messageId);
      return Number(info.changes ?? 0) > 0;
    },

    pushVaultOp(vaultId, opId, hlc, ciphertextJson) {
      const maxRow = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM vault_ops WHERE vault_id = ?')
        .get(vaultId) as { max_seq?: number } | undefined;
      const nextSeq = Number(maxRow?.max_seq ?? 0) + 1;
      const createdAt = Date.now();
      db.prepare(
        `INSERT INTO vault_ops (vault_id, seq, op_id, hlc, ciphertext_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(vault_id, op_id) DO UPDATE SET
           seq = excluded.seq,
           hlc = CASE WHEN excluded.hlc > vault_ops.hlc THEN excluded.hlc ELSE vault_ops.hlc END,
           ciphertext_json = CASE WHEN excluded.hlc > vault_ops.hlc THEN excluded.ciphertext_json ELSE vault_ops.ciphertext_json END`
      ).run(vaultId, nextSeq, opId, hlc, ciphertextJson, createdAt);
      return {
        vault_id: vaultId,
        seq: nextSeq,
        op_id: opId,
        hlc,
        ciphertext_json: ciphertextJson,
        created_at: createdAt,
      };
    },

    listVaultOpsSince(vaultId, sinceSeq) {
      const rows = db
        .prepare(
          'SELECT vault_id, seq, op_id, hlc, ciphertext_json, created_at FROM vault_ops WHERE vault_id = ? AND seq > ? ORDER BY seq ASC'
        )
        .all(vaultId, sinceSeq) as Record<string, unknown>[];
      const maxRow = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM vault_ops WHERE vault_id = ?')
        .get(vaultId) as { max_seq?: number } | undefined;
      return {
        rows: rows.map((r) => ({
          vault_id: String(r.vault_id),
          seq: Number(r.seq),
          op_id: String(r.op_id),
          hlc: String(r.hlc),
          ciphertext_json: String(r.ciphertext_json),
          created_at: Number(r.created_at),
        })),
        latest_seq: Number(maxRow?.max_seq ?? 0),
      };
    },

    publishEdition(input) {
      const createdAt = input.created_at ?? Date.now();
      const priceKobo = Math.max(0, Math.trunc(input.price_kobo ?? 0));
      const creatorSubaccount = input.creator_subaccount ?? null;
      const category = input.category ?? null;
      db.prepare(
        `INSERT OR REPLACE INTO published_editions (
          id, cts_hash, title, shingle_signature, creator_name, edition_title, description, track_kind, blob_key, annotation_count, price_kobo, creator_subaccount, category, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.cts_hash,
        input.title,
        JSON.stringify(input.shingle_signature),
        input.creator_name,
        input.edition_title,
        input.description ?? null,
        input.track_kind,
        input.blob_key,
        input.annotation_count,
        priceKobo,
        creatorSubaccount,
        category,
        createdAt
      );
      return {
        ...input,
        price_kobo: priceKobo,
        creator_subaccount: creatorSubaccount,
        category,
        created_at: createdAt,
      };
    },

    listEditions(options = {}) {
      const clauses: string[] = [];
      const params: string[] = [];
      const query = options.query?.trim();
      if (query) {
        const like = `%${query.toLowerCase()}%`;
        clauses.push(
          `(LOWER(title) LIKE ? OR LOWER(edition_title) LIKE ? OR LOWER(creator_name) LIKE ?
            OR LOWER(COALESCE(description, '')) LIKE ?)`
        );
        params.push(like, like, like, like);
      }
      const category = options.category?.trim();
      if (category) {
        clauses.push('category = ?');
        params.push(category);
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM published_editions${where} ORDER BY created_at DESC`)
        .all(...params) as Record<string, unknown>[];
      return rows.map(mapEditionRow);
    },

    getEdition(id) {
      const row = db.prepare('SELECT * FROM published_editions WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? mapEditionRow(row) : null;
    },

    createPayment(input) {
      const createdAt = input.created_at ?? Date.now();
      db.prepare(
        `INSERT INTO payments (
          reference, user_id, group_id, edition_id, sku, amount_kobo, currency, status, created_at, paid_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(reference) DO UPDATE SET
          user_id = COALESCE(excluded.user_id, payments.user_id),
          group_id = COALESCE(excluded.group_id, payments.group_id),
          edition_id = COALESCE(excluded.edition_id, payments.edition_id),
          sku = excluded.sku,
          amount_kobo = excluded.amount_kobo,
          currency = excluded.currency`
      ).run(
        input.reference,
        input.user_id ?? null,
        input.group_id ?? null,
        input.edition_id ?? null,
        input.sku,
        input.amount_kobo,
        input.currency ?? 'NGN',
        input.status ?? 'pending',
        createdAt,
        input.paid_at ?? null
      );
      return this.getPayment(input.reference)!;
    },

    getPayment(reference) {
      const row = db.prepare('SELECT * FROM payments WHERE reference = ?').get(reference) as
        | Record<string, unknown>
        | undefined;
      return row ? mapPaymentRow(row) : null;
    },

    markPaymentPaid(reference, patch = {}, paidAt = Date.now()) {
      const existing = this.getPayment(reference);
      if (existing?.status === 'success') {
        return { payment: existing, alreadyPaid: true };
      }
      const sku = patch.sku ?? existing?.sku;
      const amountKobo = patch.amount_kobo ?? existing?.amount_kobo;
      if (!existing && (!sku || amountKobo == null)) return null;

      if (!existing) {
        db.prepare(
          `INSERT INTO payments (
            reference, user_id, group_id, edition_id, sku, amount_kobo, currency, status, created_at, paid_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'success', ?, ?)`
        ).run(
          reference,
          patch.user_id ?? null,
          patch.group_id ?? null,
          patch.edition_id ?? null,
          sku!,
          amountKobo!,
          patch.currency ?? 'NGN',
          paidAt,
          paidAt
        );
      } else {
        db.prepare(
          `UPDATE payments SET
            status = 'success',
            paid_at = COALESCE(paid_at, ?),
            user_id = COALESCE(?, user_id),
            group_id = COALESCE(?, group_id),
            edition_id = COALESCE(?, edition_id),
            sku = ?,
            amount_kobo = ?,
            currency = ?
          WHERE reference = ?`
        ).run(
          paidAt,
          patch.user_id ?? null,
          patch.group_id ?? null,
          patch.edition_id ?? null,
          sku!,
          amountKobo!,
          patch.currency ?? existing.currency,
          reference
        );
      }
      return { payment: this.getPayment(reference)!, alreadyPaid: false };
    },

    listPaymentsForUser(userId, limit = 50) {
      const rows = db
        .prepare(
          `SELECT * FROM payments
           WHERE user_id = ?
              OR group_id IN (SELECT id FROM groups WHERE host_user_id = ?)
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(userId, userId, Math.max(1, limit)) as Record<string, unknown>[];
      return rows.map(mapPaymentRow);
    },

    createPromoCode(input) {
      const code = String(input.code).trim().toUpperCase();
      db.prepare(
        `INSERT INTO promo_codes (code, sku, duration_days, max_uses, uses, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           sku = excluded.sku,
           duration_days = excluded.duration_days,
           max_uses = excluded.max_uses,
           uses = excluded.uses,
           expires_at = excluded.expires_at`
      ).run(
        code,
        input.sku,
        Math.max(1, Math.trunc(input.duration_days)),
        Math.max(1, Math.trunc(input.max_uses)),
        Math.max(0, Math.trunc(input.uses ?? 0)),
        input.expires_at ?? null
      );
      return this.getPromoCode(code)!;
    },

    getPromoCode(code) {
      const row = db
        .prepare('SELECT * FROM promo_codes WHERE code = ?')
        .get(String(code).trim().toUpperCase()) as Record<string, unknown> | undefined;
      return row ? mapPromoRow(row) : null;
    },

    redeemPromoCode(code, now = Date.now()) {
      const normalized = String(code).trim().toUpperCase();
      const promo = this.getPromoCode(normalized);
      if (!promo) return { ok: false, reason: 'not_found' };
      if (promo.expires_at != null && promo.expires_at <= now) {
        return { ok: false, reason: 'expired' };
      }
      const info = db
        .prepare(
          `UPDATE promo_codes SET uses = uses + 1
           WHERE code = ? AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)`
        )
        .run(normalized, now);
      if (Number(info.changes ?? 0) === 0) {
        const fresh = this.getPromoCode(normalized);
        if (fresh && fresh.expires_at != null && fresh.expires_at <= now) {
          return { ok: false, reason: 'expired' };
        }
        return { ok: false, reason: 'exhausted' };
      }
      return { ok: true, promo: this.getPromoCode(normalized)! };
    },

    grantEditionEntitlement(userId, editionId, reference = null, now = Date.now()) {
      db.prepare(
        `INSERT INTO edition_entitlements (user_id, edition_id, reference, granted_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, edition_id) DO UPDATE SET
           reference = COALESCE(excluded.reference, edition_entitlements.reference),
           granted_at = edition_entitlements.granted_at`
      ).run(userId, editionId, reference, now);
      return this.getEditionEntitlement(userId, editionId)!;
    },

    getEditionEntitlement(userId, editionId) {
      const row = db
        .prepare(
          'SELECT * FROM edition_entitlements WHERE user_id = ? AND edition_id = ?'
        )
        .get(userId, editionId) as Record<string, unknown> | undefined;
      return row ? mapEntitlementRow(row) : null;
    },

    listEditionEntitlements(userId) {
      const rows = db
        .prepare(
          'SELECT * FROM edition_entitlements WHERE user_id = ? ORDER BY granted_at DESC'
        )
        .all(userId) as Record<string, unknown>[];
      return rows.map(mapEntitlementRow);
    },

    savePushSubscription(userId, input) {
      const createdAt = input.created_at ?? Date.now();
      stmtSavePushSubscription.run(
        input.endpoint,
        userId,
        input.p256dh,
        input.auth,
        createdAt
      );
      const row = db
        .prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?')
        .get(input.endpoint) as Record<string, unknown>;
      return mapPushSubscriptionRow(row);
    },

    deletePushSubscription(endpoint, userId) {
      const info =
        userId === undefined
          ? stmtDeletePushSubscription.run(endpoint)
          : stmtDeleteUserPushSubscription.run(endpoint, userId);
      return Number(info.changes ?? 0) > 0;
    },

    listPushSubscriptions(userId) {
      const rows = stmtListPushSubscriptions.all(userId) as Record<string, unknown>[];
      return rows.map(mapPushSubscriptionRow);
    },

    recordBlobObject(input) {
      const createdAt = input.created_at ?? Date.now();
      stmtRecordBlobObject.run(
        input.key,
        input.group_id ?? null,
        input.owner_user_id ?? null,
        Math.max(0, Math.trunc(input.bytes)),
        input.content_type ?? null,
        createdAt
      );
      const row = stmtGetBlobObject.get(input.key) as Record<string, unknown>;
      return {
        key: String(row.key),
        group_id: strOrNull(row.group_id),
        owner_user_id: strOrNull(row.owner_user_id),
        bytes: Number(row.bytes),
        content_type: strOrNull(row.content_type),
        created_at: Number(row.created_at),
      };
    },

    sumAllBlobBytes() {
      const row = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM blob_objects').get();
      return Number((row as { total: number }).total);
    },

    sumBlobBytesForGroup(groupId) {
      const row = stmtSumBlobBytesForGroup.get(groupId) as { total?: number } | undefined;
      return Number(row?.total ?? 0);
    },

    findGroupsByBlobKey(key) {
      const rows = db
        .prepare(
          `SELECT id FROM groups WHERE author_epub_key = ?
           UNION
           SELECT group_id FROM group_revisions WHERE author_epub_key = ?
           UNION
           SELECT group_id FROM group_blob_keys WHERE key = ?
           UNION
           SELECT group_id FROM blob_objects WHERE key = ? AND group_id IS NOT NULL`
        )
        .all(key, key, key, key) as Array<{ id: string }>;
      return rows.map((r) => String(r.id));
    },

    claimBlobKey(key, groupId) {
      if (!key) {
        return;
      }
      const existing = db
        .prepare('SELECT group_id FROM blob_objects WHERE key = ?')
        .get(key) as { group_id: unknown } | undefined;
      if (!existing) {
        // Direct-seeded / unclaimed manuscript: no blob_objects row to claim,
        // so the durable history is the only attribution record.
        stmtRecordGroupBlobKey.run(key, groupId, Date.now());
        return;
      }
      const existingGroupId = existing.group_id == null ? null : String(existing.group_id);
      if (existingGroupId !== null && existingGroupId !== groupId) {
        // Already claimed by another Circle: leave blob_objects and
        // group_blob_keys with the existing owner. Recording this group
        // would misattribute the key (first-wins history) and could grant
        // this Circle's members read access to another Circle's manuscript.
        return;
      }
      if (existingGroupId === null) {
        const info = db
          .prepare('UPDATE blob_objects SET group_id = ? WHERE key = ? AND group_id IS NULL')
          .run(groupId, key);
        if (Number(info.changes ?? 0) === 0) {
          return;
        }
      }
      stmtRecordGroupBlobKey.run(key, groupId, Date.now());
    },

    issueCapability(groupId, userId, deviceId = 'default') {
      const token = crypto.randomBytes(32).toString('base64url');
      db.prepare(
        `INSERT INTO member_capabilities (group_id, user_id, device_id, token_hash, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT(group_id, user_id, device_id) DO UPDATE SET
           token_hash = excluded.token_hash,
           created_at = excluded.created_at,
           revoked_at = NULL`
      ).run(groupId, userId, deviceId, hashOtpCode(token), Date.now());
      return token;
    },

    verifyCapability(groupId, token) {
      if (!token) return null;
      const row = db
        .prepare(
          'SELECT user_id, created_at FROM member_capabilities WHERE group_id = ? AND token_hash = ? AND revoked_at IS NULL'
        )
        .get(groupId, hashOtpCode(token)) as { user_id: string; created_at: number } | undefined;
      if (!row) return null;
      // 90-day TTL; putMember re-issue on the same device refreshes it.
      if (Date.now() - Number(row.created_at) > 90 * 24 * 60 * 60 * 1000) return null;
      return String(row.user_id);
    },

    revokeCapability(groupId, userId) {
      db.prepare(
        'UPDATE member_capabilities SET revoked_at = ? WHERE group_id = ? AND user_id = ?'
      ).run(Date.now(), groupId, userId);
    },

    revokeAllCapabilities(groupId) {
      db.prepare(
        'UPDATE member_capabilities SET revoked_at = ? WHERE group_id = ? AND revoked_at IS NULL'
      ).run(Date.now(), groupId);
    },

    isMember(groupId, userId) {
      if (!userId) return false;
      const row = stmtGetMember.get(groupId, userId);
      return row != null;
    },

    telemetryPepper() {
      const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('telemetry_pepper') as
        | { value: string }
        | undefined;
      if (row) return String(row.value);
      const generated = crypto.randomBytes(32).toString('hex');
      db.prepare('INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)').run(
        'telemetry_pepper',
        generated
      );
      const stored = db.prepare('SELECT value FROM app_meta WHERE key = ?').get('telemetry_pepper') as
        | { value: string }
        | undefined;
      return stored ? String(stored.value) : generated;
    },

    getBlobObject(key) {
      const row = stmtGetBlobObject.get(key) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        key: String(row.key),
        group_id: strOrNull(row.group_id),
        owner_user_id: strOrNull(row.owner_user_id),
        bytes: Number(row.bytes),
        content_type: strOrNull(row.content_type),
        created_at: Number(row.created_at),
      };
    },

    applyCircleSettings(groupId, patch) {
      let rolesApplied = 0;
      let rolesRejected = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (patch.access_until !== undefined) {
          db.prepare('UPDATE groups SET access_until = ? WHERE id = ?').run(
            patch.access_until,
            groupId
          );
        }
        const stmt = db.prepare(
          'UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?'
        );
        for (const entry of patch.member_roles ?? []) {
          const res = stmt.run(entry.role, groupId, entry.user_id);
          if (Number(res.changes ?? 0) > 0) rolesApplied++;
          else rolesRejected++;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return {
        access_until: this.getGroup(groupId)?.access_until ?? null,
        roles_applied: rolesApplied,
        roles_rejected: rolesRejected,
      };
    },

    listCheckpointResponses(groupId, checkpointId) {
      const rows = db
        .prepare(
          `SELECT r.user_id AS user_id, r.choice AS choice, r.note_text AS note_text, r.created_at AS created_at
           FROM checkpoint_responses r
           JOIN group_checkpoints c ON c.id = r.checkpoint_id
           WHERE c.group_id = ? AND r.checkpoint_id = ?
           ORDER BY r.created_at ASC`
        )
        .all(groupId, checkpointId) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        user_id: String(r.user_id),
        choice: String(r.choice),
        note_text: strOrNull(r.note_text),
        created_at: Number(r.created_at),
      }));
    },

    createNotification(input) {
      const createdAt = input.created_at ?? Date.now();
      const id = input.id ?? crypto.randomUUID();
      stmtInsertNotification.run(
        id,
        input.user_id,
        input.kind,
        input.title,
        input.body,
        input.url,
        input.group_id ?? null,
        input.read_at ?? null,
        createdAt
      );
      const row = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) as Record<
        string,
        unknown
      >;
      return mapNotificationRow(row);
    },

    listNotifications(userId, limit = 50) {
      const rows = stmtListNotifications.all(
        userId,
        Math.max(1, Math.trunc(limit))
      ) as Record<string, unknown>[];
      const unreadRow = stmtCountUnreadNotifications.get(userId) as
        | { total?: number }
        | undefined;
      return {
        notifications: rows.map(mapNotificationRow),
        unread_count: Number(unreadRow?.total ?? 0),
      };
    },

    markNotificationsRead(userId, ids = null, now = Date.now()) {
      const targets =
        ids === null
          ? null
          : ids.filter((id) => typeof id === 'string' && id.length > 0);
      if (targets === null) {
        const info = stmtMarkAllNotificationsRead.run(now, userId);
        return Number(info.changes ?? 0);
      }
      let marked = 0;
      for (const id of targets) {
        const info = stmtMarkNotificationRead.run(now, userId, id);
        marked += Number(info.changes ?? 0);
      }
      return marked;
    },

    getNotificationPrefs(userId) {
      const row = stmtGetNotificationPrefs.get(userId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        return {
          user_id: userId,
          replies: true,
          circle_activity: true,
          live_stage: true,
          host_alerts: true,
        };
      }
      return mapNotificationPrefsRow(row);
    },

    updateNotificationPrefs(userId, patch) {
      const current = this.getNotificationPrefs(userId);
      const next: NotificationPrefsRecord = {
        user_id: userId,
        replies: patch.replies ?? current.replies,
        circle_activity: patch.circle_activity ?? current.circle_activity,
        live_stage: patch.live_stage ?? current.live_stage,
        host_alerts: patch.host_alerts ?? current.host_alerts,
      };
      stmtUpsertNotificationPrefs.run(
        userId,
        next.replies ? 1 : 0,
        next.circle_activity ? 1 : 0,
        next.live_stage ? 1 : 0,
        next.host_alerts ? 1 : 0
      );
      return this.getNotificationPrefs(userId);
    },

    blockUser(blockerUserId, blockedUserId) {
      if (!blockerUserId || !blockedUserId || blockerUserId === blockedUserId) return;
      stmtBlockUser.run(blockerUserId, blockedUserId, Date.now());
    },

    unblockUser(blockerUserId, blockedUserId) {
      const info = stmtUnblockUser.run(blockerUserId, blockedUserId);
      return Number(info.changes ?? 0) > 0;
    },

    listBlockedUserIds(blockerUserId) {
      const rows = stmtListBlockedUsers.all(blockerUserId) as Array<{ blocked_user_id: string }>;
      return rows.map((row) => String(row.blocked_user_id));
    },

    createAbuseReport(input) {
      const id = input.id?.trim() || crypto.randomUUID();
      const createdAt = input.created_at ?? Date.now();
      const status = input.status ?? 'open';
      stmtInsertAbuseReport.run(
        id,
        input.reporter_user_id,
        input.target_kind,
        input.target_id,
        input.group_id ?? null,
        input.reason,
        input.details ?? null,
        status,
        createdAt
      );
      const row = stmtGetAbuseReport.get(id) as Record<string, unknown>;
      return mapAbuseReportRow(row);
    },

    listAbuseReports(limit = 100) {
      const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 100;
      const rows = stmtListAbuseReports.all(safeLimit) as Record<string, unknown>[];
      return rows.map(mapAbuseReportRow);
    },

    upsertUserByEmail(input) {
      const email = input.email.trim().toLowerCase();
      const now = Date.now();
      const existing = db
        .prepare('SELECT * FROM users WHERE email = ?')
        .get(email) as Record<string, unknown> | undefined;

      if (!existing) {
        const id = crypto.randomUUID();
        db.prepare(
          `INSERT INTO users (id, email, google_sub, display_name, color, pro_expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          email,
          input.google_sub ?? null,
          input.display_name ?? null,
          input.color ?? null,
          input.pro_expires_at ?? null,
          now
        );
        return mapUserRow(
          db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown>
        );
      }

      db.prepare(
        `UPDATE users
         SET google_sub = COALESCE(?, google_sub),
             display_name = COALESCE(?, display_name),
             color = COALESCE(?, color),
             pro_expires_at = COALESCE(?, pro_expires_at)
         WHERE email = ?`
      ).run(
        input.google_sub ?? null,
        input.display_name ?? null,
        input.color ?? null,
        input.pro_expires_at ?? null,
        email
      );
      return mapUserRow(
        db.prepare('SELECT * FROM users WHERE email = ?').get(email) as Record<string, unknown>
      );
    },

    setUserProExpiresAt(userId, expiresAt) {
      db.prepare('UPDATE users SET pro_expires_at = ? WHERE id = ?').run(expiresAt, userId);
      return this.getUserById(userId);
    },

    getUserByEmail(email) {
      const row = db
        .prepare('SELECT * FROM users WHERE email = ?')
        .get(email.trim().toLowerCase()) as Record<string, unknown> | undefined;
      return row ? mapUserRow(row) : null;
    },

    getUserById(id) {
      const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? mapUserRow(row) : null;
    },

    getUserByGoogleSub(googleSub) {
      const row = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(googleSub) as
        | Record<string, unknown>
        | undefined;
      return row ? mapUserRow(row) : null;
    },

    createOtp(email, code, options = {}) {
      const now = options.now ?? Date.now();
      const id = crypto.randomUUID();
      const expiresAt = now + (options.ttlMs ?? OTP_TTL_MS);
      db.prepare(
        `INSERT INTO auth_otps (id, email, code_hash, attempts, expires_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      ).run(id, email, hashOtpCode(code), expiresAt, now);
      // Drop stale codes for this address but keep the one just issued.
      db.prepare('DELETE FROM auth_otps WHERE email = ? AND expires_at <= ? AND id <> ?').run(
        email,
        now,
        id
      );
      return { id, email, attempts: 0, expires_at: expiresAt, created_at: now };
    },

    verifyOtp(email, code, now = Date.now()) {
      const row = db
        .prepare(
          'SELECT * FROM auth_otps WHERE email = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
        )
        .get(email) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false, reason: 'not_found', attempts_left: 0 };
      }

      const id = String(row.id);
      const expiresAt = Number(row.expires_at);
      const attempts = Number(row.attempts ?? 0);

      if (expiresAt <= now) {
        db.prepare('DELETE FROM auth_otps WHERE id = ?').run(id);
        return { ok: false, reason: 'expired', attempts_left: 0 };
      }
      if (attempts >= OTP_MAX_ATTEMPTS) {
        return { ok: false, reason: 'locked', attempts_left: 0 };
      }

      const expected = Buffer.from(String(row.code_hash), 'utf8');
      const provided = Buffer.from(hashOtpCode(code), 'utf8');
      const matches =
        expected.length === provided.length && crypto.timingSafeEqual(expected, provided);

      if (!matches) {
        const nextAttempts = attempts + 1;
        db.prepare('UPDATE auth_otps SET attempts = ? WHERE id = ?').run(nextAttempts, id);
        const attemptsLeft = Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts);
        return {
          ok: false,
          reason: attemptsLeft === 0 ? 'locked' : 'invalid',
          attempts_left: attemptsLeft,
        };
      }

      // A code is single-use: clear every pending code for the address.
      db.prepare('DELETE FROM auth_otps WHERE email = ?').run(email);
      return { ok: true, email };
    },

    createSession(userId, tokenHash, options = {}) {
      const now = options.now ?? Date.now();
      const expiresAt = now + (options.ttlMs ?? SESSION_TTL_MS);
      db.prepare(
        `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(token_hash) DO UPDATE SET
           user_id = excluded.user_id,
           expires_at = excluded.expires_at,
           created_at = excluded.created_at`
      ).run(tokenHash, userId, expiresAt, now);
      return { token_hash: tokenHash, user_id: userId, expires_at: expiresAt, created_at: now };
    },

    getSession(tokenHash, now = Date.now()) {
      const row = db
        .prepare('SELECT * FROM sessions WHERE token_hash = ?')
        .get(tokenHash) as Record<string, unknown> | undefined;
      if (!row) return null;
      const session = mapSessionRow(row);
      if (session.expires_at <= now) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
        return null;
      }
      return session;
    },

    deleteSession(tokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    },

    linkGuestUser(guestUserId, userId) {
      if (!guestUserId || !userId || guestUserId === userId) return;
      const now = Date.now();
      db.exec('BEGIN');
      try {
        db.prepare(
          `INSERT INTO user_aliases (guest_user_id, user_id, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(guest_user_id) DO UPDATE SET user_id = excluded.user_id`
        ).run(guestUserId, userId, now);
        db.prepare('UPDATE groups SET host_user_id = ? WHERE host_user_id = ?').run(
          userId,
          guestUserId
        );
        const seats = db
          .prepare('SELECT group_id FROM group_members WHERE user_id = ?')
          .all(guestUserId) as Array<{ group_id: string }>;
        for (const seat of seats) mergeSeat(seat.group_id, guestUserId, userId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    adoptGuestSeat(groupId, guestUserId, userId) {
      if (guestUserId === userId || !stmtGetMember.get(groupId, guestUserId)) return;
      if (!this.isGuestIdOf(guestUserId, userId)) return;
      db.exec('BEGIN');
      try {
        mergeSeat(groupId, guestUserId, userId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    isGuestIdOf(guestUserId, userId) {
      return (
        db
          .prepare('SELECT 1 AS found FROM user_aliases WHERE guest_user_id = ? AND user_id = ?')
          .get(guestUserId, userId) != null
      );
    },

    ...createAuthorFeedbackMethods(db),

    library: createLibraryStore(db),

    ping() {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      return row?.ok === 1;
    },

    close() {
      db.close();
    },
  };
}
