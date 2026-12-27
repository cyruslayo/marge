import { useEffect, useMemo, useRef, useState } from 'react';
import { FEATURES } from '../config/features';
import { DISCOVER_CATEGORIES } from '../core/discover';
import { extractKeyFromHash, generateGroupKey } from '../core/e2ee';
import { invitePath, MAX_INVITE_LINE, pathWithoutInvite, readInvite } from '../core/inviteLink';
import { generateSigningKeyPair, signPayload } from '../core/signing';
import { jaccardSimilarity } from '../core/textNormalize';
import type { StorageMode, StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  ApiError,
  archiveGroup,
  askIntoNextBook,
  clearSavedGroupForDoc,
  createGroup,
  downloadBlob,
  fetchGroupMembers,
  getGroup,
  getProfile,
  getSavedGroupForDoc,
  type GroupMember,
  type GroupMeta,
  type GroupMode,
  type MeResponse,
  putMember,
  type ReaderProfile,
  removeGroupMember,
  rosterFromMembers,
  rotateGroupInvite,
  saveRevisionBlocks,
  setGroupDown,
  setSavedGroupForDoc,
  uploadBlob,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import {
  circleRhythmClient,
  formatFinishByLabel,
  localTodayCivilDate,
  planWithFinishBy,
} from './circleRhythmClient';
import { BringMargin } from './BringMargin';
import { InviteWelcome } from './InviteWelcome';
import { AskFriends, names, SetDownSection } from './NextBook';
import {
  circleFriends,
  type CircleFriend,
  friendsBetweenBooks,
  keepArchivedMargin,
  readVisit,
  rememberMeta,
  rememberVisit,
} from './circleMemory';
import { setTelemetryConsent } from './useReadingTelemetry';
import { BottomSheet } from './BottomSheet';
import { CopyInviteForApp } from './CopyInviteForApp';
import { indexDocumentText } from './documentIndex';
import { ProfileEditor } from './ProfileEditor';

interface GroupSheetProps {
  open: boolean;
  onClose: () => void;
  userId: string;
  documents: StoredDocumentWithProgress[];
  targetDoc?: StoredDocumentWithProgress | null;
  activeGroupId?: string | null;
  joinGroupId?: string | null;
  /** The reader has just said yes to reading this one with their last circle. */
  askAlong?: boolean;
  /** Where the library can be saved. A non-OPFS reader gets an invite preview, not a dead link. */
  storageMode?: StorageMode | null;
  onGroupCreated?: (group: GroupMeta) => void;
  /** The reader left or was removed from the Circle, or the host archived it. */
  onGroupCleared?: () => void;
  onJoinedBook?: (doc: StoredDocumentWithProgress, groupId: string) => void;
  onDocumentsChanged?: () => Promise<StoredDocumentWithProgress[]>;
  /** Some of the reader's earlier notes now belong to the circle. */
  onNotesBrought?: () => void;
  me?: MeResponse | null;
  onRequireAuth?: (reason?: string) => void;
  onRequireUpgrade?: (
    reason?: string,
    groupId?: string | null,
    tier?: 'book_club_pro' | 'author_pass'
  ) => void;
}

const MATCH_THRESHOLD = 0.85;

/** An answer to a tap should not open below the fold. */
function bringIntoView(element: HTMLElement | null): void {
  element?.scrollIntoView?.({ block: 'nearest' });
}

/** The circles in the way of a Free host starting another, when setting them down would help. */
function circlesInTheWay(err: unknown): { id: string; title: string }[] {
  if (!(err instanceof ApiError) || err.code !== 'FREE_CIRCLE_LIMIT') return [];
  const open = (err.body as { open_circles?: { id: string; title: string }[] } | null)?.open_circles;
  return Array.isArray(open) ? open : [];
}

const INVITE_LINE_KEY = 'marge:invite-line:';
function keepInviteLine(groupId: string, line: string): void {
  try {
    if (line) window.localStorage.setItem(`${INVITE_LINE_KEY}${groupId}`, line);
    else window.localStorage.removeItem(`${INVITE_LINE_KEY}${groupId}`);
  } catch {
    // It still goes into the link on screen.
  }
}
function keptInviteLine(groupId: string): string {
  try {
    return window.localStorage.getItem(`${INVITE_LINE_KEY}${groupId}`) ?? '';
  } catch {
    return '';
  }
}

const SUPPORTED_MANUSCRIPT = /\.(epub|pdf|docx|md|markdown|txt)$/i;

function manuscriptExtension(filename: string): string {
  const extension = filename.toLowerCase().split('.').pop() ?? '';
  return extension === 'markdown' ? 'md' : extension;
}

function manuscriptMimeType(filename: string): string {
  switch (manuscriptExtension(filename)) {
    case 'pdf':
      return 'application/pdf';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'md':
      return 'text/markdown';
    case 'txt':
      return 'text/plain';
    default:
      return 'application/epub+zip';
  }
}

export function GroupSheet({
  open,
  onClose,
  userId,
  documents,
  targetDoc,
  activeGroupId,
  joinGroupId,
  askAlong = false,
  storageMode,
  onGroupCreated,
  onGroupCleared,
  onJoinedBook,
  onDocumentsChanged,
  onNotesBrought,
  me,
  onRequireAuth,
  onRequireUpgrade,
}: GroupSheetProps) {
  const [mode, setMode] = useState<GroupMode>('byo_epub');
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [authorEpubFile, setAuthorEpubFile] = useState<File | null>(null);
  const [creating, setCreating] = useState(false);
  const [createdGroup, setCreatedGroup] = useState<GroupMeta | null>(null);
  const [useE2ee, setUseE2ee] = useState(false);
  /** The key an encrypted Circle's invite must carry. Null until this device's key store answered. */
  const [inviteKey, setInviteKey] = useState<{ groupId: string; keyB64: string | null } | null>(null);
  const [listInDiscover, setListInDiscover] = useState(false);
  const [discoverCategory, setDiscoverCategory] = useState<string>(DISCOVER_CATEGORIES[0]);
  const [discoverDescription, setDiscoverDescription] = useState('');
  // Discover listing is parked (Simplicity audit 4.9): never list a new circle publicly while off.
  const discoverOn = FEATURES.discoverClubs && listInDiscover;
  const [copied, setCopied] = useState(false);
  /** What the sender wants to say beside their invite. Kept on this device for the next friend. */
  const [inviteLine, setInviteLine] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfileState] = useState<ReaderProfile | null>(() => getProfile());
  const [editingProfile, setEditingProfile] = useState(false);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [kickTarget, setKickTarget] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  /** Friends from other circles, as this device knows them, and the ones being asked along. */
  const [friends, setFriends] = useState<CircleFriend[]>([]);
  const [asking, setAsking] = useState<ReadonlySet<string>>(() => new Set());
  const [askedNote, setAskedNote] = useState<string | null>(null);
  /** A Free host's open circles, when one has to be set down first. */
  const [inTheWay, setInTheWay] = useState<{ id: string; title: string }[]>([]);
  const [circleBusy, setCircleBusy] = useState<string | null>(null);
  // "Finish by" is the reading plan's target date (saved through the plan API).
  const [finishBy, setFinishBy] = useState<string | null>(null);
  const [finishByDraft, setFinishByDraft] = useState('');

  // Join-mode state
  const [joinMeta, setJoinMeta] = useState<GroupMeta | null>(null);
  const [joinMemberCount, setJoinMemberCount] = useState<number | null>(null);
  const [joinLoading, setJoinLoading] = useState(false);
  const [joining, setJoining] = useState(false);
  const [betaAck, setBetaAck] = useState(false);
  const [betaTelemetryConsent, setBetaTelemetryConsent] = useState(false);
  const [betaRole, setBetaRole] = useState<'reader' | 'developmental' | 'sensitivity' | 'proof' | 'target'>('target');
  const [dragActive, setDragActive] = useState(false);
  const [joinFull, setJoinFull] = useState<{
    memberCount: number;
    maxMembers: number;
    hostName: string;
  } | null>(null);

  const authorFileRef = useRef<HTMLInputElement | null>(null);
  const joinFileRef = useRef<HTMLInputElement | null>(null);

  const isJoinMode = Boolean(joinGroupId);
  const seatsToOffer = Math.max(1, (me?.entitlements.max_circle_members ?? 3) - 1);
  /** Who sent this invite, when the link says so. Read once: joining cleans the address. */
  const personal = useMemo(() => {
    const invite = typeof window === 'undefined' ? null : readInvite(window.location);
    return joinGroupId && invite?.groupId === joinGroupId ? invite.personal ?? null : null;
  }, [joinGroupId]);
  // The greeting needs nothing from the server, so the server is not asked until it is answered.
  const [answeredInvite, setAnsweredInvite] = useState<string | null>(null);
  const greeting = personal && answeredInvite !== joinGroupId ? personal : null;
  /** Their own copy, when this reader already has a seat and tapped the link again. */
  const seatedDoc = greeting
    ? documents.find((doc) => getSavedGroupForDoc(doc.cts_hash) === joinGroupId) ?? null
    : null;
  const [loadAttempt, setLoadAttempt] = useState(0);
  const greetingOpen = greeting !== null;
  /** The Circle has closed or the link leads nowhere, so there is no seat to promise. */
  const [inviteOver, setInviteOver] = useState(false);
  const canStoreLocally = storageMode === 'opfs';
  // Unknown storage (still booting) shows nothing; a known non-OPFS browser gets the banner.
  const storageWarning = storageMode != null && storageMode !== 'opfs';

  useEffect(() => {
    if (!open) {
      setError(null);
      setCopied(false);
      setJoinFull(null);
      setKickTarget(null);
      setConfirmArchive(false);
      setAskedNote(null);
      setInTheWay([]);
      setListInDiscover(false);
      setDiscoverDescription('');
      return;
    }
    setJoinFull(null);
    setFriends(joinGroupId ? [] : circleFriends(userId));
    const along = askAlong ? friendsBetweenBooks(userId)?.friends ?? [] : [];
    setAsking(new Set(along.slice(0, seatsToOffer).map(({ id }) => id)));
    if (joinGroupId && greetingOpen) return;
    if (joinGroupId) {
      setJoinLoading(true);
      setError(null);
      setJoinMemberCount(null);
      setInviteOver(false);
      getGroup(joinGroupId)
        .then((meta) => {
          const closed = meta.set_down_at != null && !meta.has_seat;
          if (meta.archived_at == null && !closed) return setJoinMeta(meta);
          setInviteOver(true);
          setError(
            meta.archived_at != null
              ? 'This circle has finished reading, so it is not taking new readers.'
              : `This book has been set down, so the circle is not taking new readers.${
                  me?.user ? '' : ' Already have a seat? Sign in, then open this link again.'
                }`
          );
        })
        .catch((err) => {
          if (err instanceof ApiError && err.status === 404) {
            setInviteOver(true);
            setError('This invite no longer leads to a circle. Ask your friend for a new link.');
            return;
          }
          setError(
            err instanceof ApiError && err.code === 'SERVER_RESTING'
              ? err.message
              : 'Marge could not reach this circle just now. Check your connection, then try again.'
          );
          // Back to the welcome, whose button is the way to try again.
          setAnsweredInvite(null);
        })
        .finally(() => setJoinLoading(false));
      fetchGroupMembers(joinGroupId)
        .then((list) => setJoinMemberCount(list.length))
        .catch(() => {
          // Offline: the preview still shows the book title and invite.
        });
    } else if (activeGroupId && activeGroupId !== 'local-circle') {
      getGroup(activeGroupId)
        .then((meta) => setCreatedGroup(meta))
        .catch(() => setCreatedGroup(null));
    } else {
      setCreatedGroup(null);
    }
  }, [open, joinGroupId, activeGroupId, greetingOpen, loadAttempt]);

  /** Invite token from `&t=...`, required once the host has rotated the link. */
  const urlInviteToken = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('t');
  }, [joinGroupId, open]);

  const matchingShelfDoc = useMemo(() => {
    if (!joinMeta) return null;
    for (const doc of documents) {
      if (doc.cts_hash === joinMeta.cts_hash) return doc;
      if (
        doc.shingle_signature.length > 0 &&
        joinMeta.shingle_signature.length > 0 &&
        jaccardSimilarity(doc.shingle_signature, joinMeta.shingle_signature) >= MATCH_THRESHOLD
      ) {
        return doc;
      }
    }
    return null;
  }, [documents, joinMeta]);

  async function ingestBytesAndSave(bytes: Uint8Array, filename: string, fromCircle = false) {
    const ingested = await mediaClient.ingestDocument(bytes, filename);
    await storageClient.upsertDocument({
      cts_hash: ingested.cts_hash,
      title: ingested.title,
      opfs_cts_path: ingested.opfs_cts_path,
      total_blocks: ingested.total_blocks,
      shingle_signature: ingested.shingle_signature,
      from_circle: fromCircle,
    });
    await storageClient.upsertDocumentMeta({
      cts_hash: ingested.cts_hash,
      author: ingested.author ?? null,
      language: ingested.language ?? null,
      cover_asset_id: ingested.cover_asset_id ?? null,
    });
    // Index the new book's text so search finds it without a reload (see sampleBook.ts).
    await mediaClient
      .readCanonicalDocument(ingested.opfs_cts_path)
      .then((canon) => indexDocumentText(storageClient, ingested.cts_hash, canon))
      .catch(() => {});
    const updated = onDocumentsChanged ? await onDocumentsChanged() : await storageClient.listDocuments();
    const doc =
      updated.find((d) => d.cts_hash === ingested.cts_hash) ?? {
        cts_hash: ingested.cts_hash,
        title: ingested.title,
        opfs_cts_path: ingested.opfs_cts_path,
        total_blocks: ingested.total_blocks,
        shingle_signature: ingested.shingle_signature,
        created_at: Date.now(),
        high_water_block: 0,
        high_water_offset: 0,
        progress_updated_at: Date.now(),
        author: ingested.author ?? null,
        language: ingested.language ?? null,
        cover_asset_id: ingested.cover_asset_id ?? null,
        progress_pct: null,
        finished_at: null,
        last_opened_at: null,
      };
    return { doc, ingested };
  }

  /** Asks the chosen friends in, each through the circle they share. Never undoes the new circle. */
  async function askFriends(group: GroupMeta, chosen: CircleFriend[]) {
    const byCircle = new Map<string, string[]>();
    for (const { groupId, id } of chosen) {
      byCircle.set(groupId, [...(byCircle.get(groupId) ?? []), id]);
    }
    const answers = await Promise.all(
      [...byCircle].map(([from, ids]) => askIntoNextBook(from, group.id, ids).catch(() => []))
    );
    const told = new Set(answers.flat());
    const asked = chosen.filter(({ id }) => told.has(id));
    const missed = chosen.filter(({ id }) => !told.has(id));
    setAskedNote(
      [
        asked.length > 0 && `${names(asked)} will find your invite on their shelf.`,
        missed.length > 0 &&
          `Marge could not reach ${names(missed)}, so send them the link yourself.`,
      ]
        .filter(Boolean)
        .join(' ')
    );
  }

  /** `settingDown` are the reader's open circles to set down as this one starts. */
  async function handleCreateGroup(settingDown: string[] = []) {
    if (!targetDoc) return;
    if (!profile) {
      setError('Add your name in this circle first.');
      return;
    }
    setError(null);
    setCreating(true);
    try {
      let authorEpubKey: string | null = null;
      if (mode === 'author_beta') {
        if (!rightsConfirmed) {
          throw new Error('Please confirm you hold the rights to distribute this manuscript.');
        }
        if (!authorEpubFile) {
          throw new Error(
            'Please attach your manuscript (EPUB, PDF, DOCX, or Markdown) for beta readers.'
          );
        }
        if (!SUPPORTED_MANUSCRIPT.test(authorEpubFile.name)) {
          throw new Error('Beta manuscripts must be EPUB, PDF, DOCX, Markdown, or TXT.');
        }
        const buf = await authorEpubFile.arrayBuffer();
        // The attached manuscript must BE the imported book readers will open.
        const probe = await mediaClient.ingestDocument(new Uint8Array(buf.slice(0)), authorEpubFile.name);
        if (probe.cts_hash !== targetDoc.cts_hash) {
          throw new Error('That manuscript does not match the book you imported. Beta readers would open a different text — attach the matching file.');
        }
        const extension = manuscriptExtension(authorEpubFile.name);
        const key = `manuscript_${globalThis.crypto.randomUUID()}.${extension}`;
        await uploadBlob(key, buf, manuscriptMimeType(authorEpubFile.name));
        authorEpubKey = key;
      }

      let hostPublicJwk: string | null = null;
      let hostPrivateJwk: unknown = null;
      if (typeof storageClient.getDeviceIdentity === 'function') {
        try {
          let identity = await storageClient.getDeviceIdentity();
          if (!identity && typeof storageClient.saveDeviceIdentity === 'function') {
            const pair = await generateSigningKeyPair();
            identity = {
              id: 'primary',
              public_jwk: pair.publicJwk,
              private_jwk: pair.privateJwk,
              fingerprint: pair.fingerprint,
              created_at: Date.now(),
            };
            await storageClient.saveDeviceIdentity(identity);
          }
          if (identity) {
            hostPublicJwk = JSON.stringify(identity.public_jwk);
            hostPrivateJwk = identity.private_jwk;
          }
        } catch {
          // Proceed without host signing key if WebCrypto/storage is unavailable
        }
      }

      const group = await createGroup({
        mode,
        title: targetDoc.title,
        cts_hash: targetDoc.cts_hash,
        shingle_signature: targetDoc.shingle_signature,
        host_user_id: userId,
        author_epub_key: authorEpubKey,
        host_public_jwk: hostPublicJwk,
        is_public: discoverOn,
        category: discoverOn ? discoverCategory : null,
        description: discoverOn ? discoverDescription.trim() || null : null,
        ...(settingDown.length > 0 ? { set_down: settingDown } : {}),
      });
      for (const id of settingDown) {
        const { meta } = readVisit(id);
        if (meta) rememberMeta({ ...meta, set_down_at: Date.now() });
      }
      rememberMeta(group);
      setInTheWay([]);
      if (useE2ee) {
        const { keyB64 } = await generateGroupKey();
        if (typeof storageClient.saveGroupKey === 'function') {
          await storageClient.saveGroupKey({ group_id: group.id, key_b64: keyB64 });
        }
        setInviteKey({ groupId: group.id, keyB64 });
      }
      setSavedGroupForDoc(targetDoc.cts_hash, group.id);
      if (mode === 'author_beta') {
        // Upload the block map (chapter + word counts + hashes, no text) so
        // telemetry v2/dossier can attribute reading friction per revision.
        try {
          const canonical = await mediaClient.readCanonicalDocument(targetDoc.opfs_cts_path);
          const blocks = canonical.blocks.map((b) => {
            let hash = 5381;
            for (let i = 0; i < b.text.length; i++) hash = ((hash << 5) + hash + b.text.charCodeAt(i)) >>> 0;
            return {
              block_index: b.block_index,
              chapter_index: b.chapter_index,
              word_count: b.text.trim() ? b.text.trim().split(/\s+/).length : 0,
              block_hash: hash.toString(16),
            };
          });
          const payload = { cts_hash: targetDoc.cts_hash, blocks };
          const sig =
            hostPrivateJwk != null
              ? await signPayload(hostPrivateJwk as Parameters<typeof signPayload>[0], payload).catch(() => null)
              : null;
          await saveRevisionBlocks(group.id, targetDoc.cts_hash, blocks, sig);
        } catch {
          // Block map is best-effort; telemetry still records client-side meta.
        }
      }
      setCreatedGroup(group);
      onGroupCreated?.(group);
      // The key of an encrypted Circle travels only in the link, so nobody is asked without it.
      const chosen = useE2ee ? [] : friends.filter(({ id }) => asking.has(id));
      if (chosen.length > 0) await askFriends(group, chosen);
      // Pick up the new Circle's entitlements and any demand-pull requests.
      void getGroup(group.id)
        .then((fresh) => setCreatedGroup(fresh))
        .catch(() => {});
    } catch (err) {
      const open = circlesInTheWay(err);
      setInTheWay(open);
      if (open.length > 0) return;
      setError(err instanceof Error ? err.message : 'Failed to create reading circle');
    } finally {
      setCreating(false);
    }
  }

  /** Asks the server for a seat. A full Circle gets the warm explanation. */
  async function reserveSeat(): Promise<boolean> {
    if (!joinMeta || !profile) return false;
    try {
      if (joinMeta.mode === 'author_beta' && betaTelemetryConsent) {
        setTelemetryConsent(true);
      }
      await putMember(
        joinMeta.id,
        userId,
        profile,
        urlInviteToken,
        joinMeta.mode === 'author_beta'
          ? {
              role: betaRole,
              ...(betaAck ? { confidentiality_ack_at: Date.now() } : {}),
            }
          : undefined
      );
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CIRCLE_FULL') {
        const body = (err.body ?? {}) as {
          member_count?: number;
          max_members?: number;
          host_name?: string;
        };
        setJoinFull({
          memberCount: body.member_count ?? 3,
          maxMembers: body.max_members ?? 3,
          hostName: body.host_name ?? 'the host',
        });
        return false;
      }
      if (
        err instanceof ApiError &&
        (err.code === 'INVALID_INVITE_TOKEN' || err.code === 'INVITE_TOKEN_REQUIRED')
      ) {
        throw new Error(
          `This invite link has been replaced. Ask ${personal?.from ?? 'your friend'} for the new one. Your copy is safe on your shelf.`
        );
      }
      if (err instanceof ApiError && err.code === 'CIRCLE_SET_DOWN') {
        throw new Error(
          'This circle has just set its book down, so it is not taking new readers. Your copy is safe on your shelf.'
        );
      }
      throw err;
    }
  }

  /**
   * Keeps the key of an encrypted Circle, which travels only in the invite address, then clears
   * the invite from it, so Back does not lead to the key or to what a friend wrote.
   */
  async function putInviteAway(groupId: string) {
    const keyFromUrl = extractKeyFromHash(window.location.hash);
    if (keyFromUrl) {
      if (typeof storageClient.saveGroupKey !== 'function') return;
      await storageClient.saveGroupKey({ group_id: groupId, key_b64: keyFromUrl });
    }
    window.history.replaceState(window.history.state, '', pathWithoutInvite(window.location));
  }

  async function openSeatedCopy(doc: StoredDocumentWithProgress, groupId: string) {
    try {
      await putInviteAway(groupId);
      onJoinedBook?.(doc, groupId);
      onClose();
    } catch {
      setError('Could not open your copy just now. Please try again.');
    }
  }

  async function handleJoinWithFile(file: File) {
    if (!joinMeta) return;
    if (!profile) {
      setError('Add your name in this circle first.');
      return;
    }
    if (!SUPPORTED_MANUSCRIPT.test(file.name)) {
      setError('Please drop a valid EPUB, PDF, DOCX, Markdown, or TXT file.');
      return;
    }
    setJoining(true);
    setError(null);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const { doc, ingested } = await ingestBytesAndSave(bytes, file.name);

      // Matched before a seat is taken: seats are few, and a wrong edition must not use one up.
      if (joinMeta.mode === 'byo_epub') {
        const sim =
          ingested.cts_hash === joinMeta.cts_hash
            ? 1
            : jaccardSimilarity(ingested.shingle_signature, joinMeta.shingle_signature);
        if (sim < MATCH_THRESHOLD) {
          setError(
            `This copy does not match "${joinMeta.title}". Your seat is still free, so try the edition your friends are reading. This copy is on your shelf.`
          );
          return;
        }
      }
      if (!(await reserveSeat())) return;

      await putInviteAway(joinMeta.id);
      setSavedGroupForDoc(doc.cts_hash, joinMeta.id);
      onJoinedBook?.(doc, joinMeta.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to verify and join book');
    } finally {
      setJoining(false);
    }
  }

  async function handleJoinAuthorBeta() {
    if (!joinMeta) return;
    setJoining(true);
    setError(null);
    try {
      if (!(await reserveSeat())) return;
      // Preview payloads hide the manuscript key; after taking a seat the
      // member view carries the LIVE revision key (capability/session attached).
      const fresh = await getGroup(joinMeta.id).catch(() => joinMeta);
      const manuscriptKey = fresh.author_epub_key ?? joinMeta.author_epub_key;
      if (!manuscriptKey) {
        throw new Error('This beta manuscript is not available yet. Ask the host to resend the invite.');
      }
      const buf = await downloadBlob(manuscriptKey, joinMeta.id);
      const bytes = new Uint8Array(buf);
      const filename = manuscriptKey.split('/').pop() || 'manuscript.epub';
      const { doc } = await ingestBytesAndSave(bytes, filename, true);
      if (fresh.cts_hash && doc.cts_hash !== fresh.cts_hash) {
        throw new Error('Downloaded manuscript does not match the current draft. Please try again.');
      }
      await putInviteAway(joinMeta.id);
      setSavedGroupForDoc(doc.cts_hash, joinMeta.id);
      onJoinedBook?.(doc, joinMeta.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download beta manuscript');
    } finally {
      setJoining(false);
    }
  }

  // An encrypted Circle is unreadable without its key, so no link is shown until the key store
  // has said whether there is one.
  const createdGroupId = createdGroup?.id ?? null;
  useEffect(() => {
    if (!open || !createdGroupId || inviteKey?.groupId === createdGroupId) return;
    if (typeof storageClient.getGroupKey !== 'function') {
      setInviteKey({ groupId: createdGroupId, keyB64: null });
      return;
    }
    let active = true;
    storageClient
      .getGroupKey({ group_id: createdGroupId })
      .then((keyB64) => {
        if (active) setInviteKey({ groupId: createdGroupId, keyB64: keyB64 ?? null });
      })
      .catch(() => {
        if (active) setError('Could not prepare the invite link. Close this and open it again.');
      });
    return () => {
      active = false;
    };
  }, [open, createdGroupId, inviteKey]);

  useEffect(() => {
    setInviteLine(createdGroupId ? keptInviteLine(createdGroupId) : '');
  }, [createdGroupId]);

  const inviteUrl =
    createdGroup && inviteKey?.groupId === createdGroup.id && typeof window !== 'undefined'
      ? `${window.location.origin}${invitePath({
          groupId: createdGroup.id,
          token: createdGroup.invite_token ?? null,
          keyB64: inviteKey.keyB64,
          personal:
            profile && createdGroup.mode === 'byo_epub'
              ? { from: profile.display_name, book: createdGroup.title, line: inviteLine }
              : undefined,
        })}`
      : '';

  const circleMeta = createdGroup ?? joinMeta;
  // More seats would not help a circle that takes no one new.
  const blockedJoinRequest =
    circleMeta?.set_down_at == null ? circleMeta?.blocked_join_requests?.[0] ?? null : null;
  const isGuest = !me?.user;
  const guestHostingLocked = !isJoinMode && !createdGroup && isGuest;

  const sharedCircleId = !isJoinMode ? createdGroup?.id ?? null : null;
  const circleArchived = Boolean(createdGroup?.archived_at);
  const circleSetDown = createdGroup?.set_down_at != null;

  // The roster belongs to the active Circle; refresh it whenever the sheet opens.
  useEffect(() => {
    if (!open || !sharedCircleId) {
      setMembers([]);
      return;
    }
    let active = true;
    setMembersLoading(true);
    fetchGroupMembers(sharedCircleId)
      .then((list) => {
        if (active) setMembers(list);
        // So these friends can be asked along when the next book starts.
        rememberVisit(sharedCircleId, { roster: rosterFromMembers(list) });
      })
      .catch(() => {
        // Offline: keep the last known roster.
      })
      .finally(() => {
        if (active) setMembersLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, sharedCircleId, createdGroup?.archived_at]);

  // Any member can read the finish-by date; only the host edits it.
  useEffect(() => {
    if (!open || !sharedCircleId) {
      setFinishBy(null);
      setFinishByDraft('');
      return;
    }
    let active = true;
    circleRhythmClient
      .getReadingPlan(sharedCircleId)
      .then((res) => {
        if (!active) return;
        setFinishBy(res.plan?.targetDate ?? null);
        setFinishByDraft(res.plan?.targetDate ?? '');
      })
      .catch(() => {
        // No plan, or not readable from here: the finish-by line is simply not shown.
      });
    return () => {
      active = false;
    };
  }, [open, sharedCircleId]);

  const accountUserId = me?.user?.id ?? null;
  const isCircleHost = Boolean(
    circleMeta &&
      (circleMeta.host_user_id === userId ||
        (accountUserId != null && circleMeta.host_user_id === accountUserId))
  );
  const currentMemberId = accountUserId ?? userId;

  // The host is a member even before their first socket registers a row.
  const rosterRows = useMemo(() => {
    if (!circleMeta) return members;
    if (members.some((member) => member.user_id === circleMeta.host_user_id)) return members;
    const hostRow: GroupMember = {
      user_id: circleMeta.host_user_id,
      display_name: null,
      color: null,
      joined_at: 0,
      last_seen_at: null,
      progress_pct: null,
      high_water_block: null,
      total_blocks: null,
      online: false,
    };
    return [hostRow, ...members];
  }, [members, circleMeta]);

  /** The words that go beside the link, as the sender would say them. */
  function inviteMessage(): string {
    const seat = `I saved you a seat in ${createdGroup?.title ?? 'my reading circle'}. Read it with me on Marge:`;
    const line = inviteLine.trim();
    return line ? `${line}\n\n${seat}` : seat;
  }

  async function handleCopyInvite() {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy automatically — please copy the link below.');
    }
  }

  async function handleShareInvite() {
    if (!inviteUrl) return;
    const shareData = {
      title: `Read ${createdGroup?.title ?? 'a book'} with me on Marge`,
      text: inviteMessage(),
      url: inviteUrl,
    };
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share(shareData);
        return;
      } catch {
        // The reader cancelled the native sheet; fall back to copying is unnecessary.
        return;
      }
    }
    await handleCopyInvite();
  }

  function handleShareWhatsApp() {
    if (!inviteUrl) return;
    const text = encodeURIComponent(`${inviteMessage()}\n${inviteUrl}`);
    window.open(`https://wa.me/?text=${text}`, '_blank', 'noopener,noreferrer');
  }

  /** Sets (or clears, with null) the finish-by date by re-saving the reading plan. */
  async function handleSaveFinishBy(nextDate: string | null) {
    if (!sharedCircleId || !createdGroup) return;
    setCircleBusy('finish-by');
    setError(null);
    try {
      const current = await circleRhythmClient.getReadingPlan(sharedCircleId);
      const plan = planWithFinishBy(current.plan, nextDate, {
        title: createdGroup.title || 'Whole book',
        weight: 1,
        startDate: localTodayCivilDate(),
      });
      const saved = await circleRhythmClient.putReadingPlan(sharedCircleId, plan);
      setFinishBy(saved.plan?.targetDate ?? null);
      setFinishByDraft(saved.plan?.targetDate ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the finish date');
    } finally {
      setCircleBusy(null);
    }
  }

  async function handleRotateInviteLink() {
    if (!createdGroup) return;
    setCircleBusy('rotate');
    setError(null);
    try {
      const rotated = await rotateGroupInvite(createdGroup.id);
      setCreatedGroup((prev) =>
        prev
          ? {
              ...prev,
              invite_token: rotated.invite_token,
            }
          : prev
      );
      setCopied(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not rotate the invite link'
      );
    } finally {
      setCircleBusy(null);
    }
  }

  async function handleRemoveMember(targetUserId: string, ban: boolean) {
    if (!createdGroup) return;
    setCircleBusy(targetUserId);
    setError(null);
    try {
      await removeGroupMember(createdGroup.id, targetUserId, { ban });
      setMembers((prev) => prev.filter((member) => member.user_id !== targetUserId));
      setKickTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove that reader');
    } finally {
      setCircleBusy(null);
    }
  }

  async function handleLeaveCircle() {
    if (!createdGroup) return;
    setCircleBusy('leave');
    setError(null);
    try {
      await removeGroupMember(createdGroup.id, currentMemberId);
      if (targetDoc) clearSavedGroupForDoc(targetDoc.cts_hash);
      onGroupCleared?.();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not leave this Circle'
      );
    } finally {
      setCircleBusy(null);
    }
  }

  /** Everyone keeps their seat and their margin, the host included, so nothing here is cleared. */
  async function handleSetDown(down: boolean) {
    if (!createdGroup) return;
    setCircleBusy('set-down');
    setError(null);
    try {
      const { set_down_at } = await setGroupDown(createdGroup.id, down);
      const updated = { ...createdGroup, set_down_at };
      setCreatedGroup(updated);
      rememberMeta(updated);
    } catch (err) {
      const open = circlesInTheWay(err);
      setError(
        open.length > 0
          ? `You’re hosting ${open.map(({ title }) => title).join(' and ')} now. Set that down first, then pick this one back up.`
          : err instanceof ApiError
            ? err.message
            : 'Marge could not be reached just now. Nothing has changed, so try again in a moment.'
      );
    } finally {
      setCircleBusy(null);
    }
  }

  async function handleArchiveCircle() {
    if (!createdGroup) return;
    setCircleBusy('archive');
    setError(null);
    try {
      await archiveGroup(createdGroup.id);
      if (targetDoc) {
        keepArchivedMargin(targetDoc.cts_hash, createdGroup.id, rosterFromMembers(members));
      }
      onGroupCleared?.();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not archive this Circle'
      );
    } finally {
      setCircleBusy(null);
    }
  }

  if (joinFull) {
    return (
      <BottomSheet
        open={open}
        onClose={onClose}
        title="This Circle is full"
        subtitle={joinMeta?.title ?? 'Reading Circle'}
      >
        <div className="space-y-4 pb-3">
          <div className="space-y-2 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-relaxed text-amber-950">
            <p className="marge-serif text-lg font-semibold">
              A good problem for {joinFull.hostName}.
            </p>
            <p>
              This Circle is full ({joinFull.memberCount}/{joinFull.maxMembers} on Free). Ask the
              host to upgrade to Book Club Pro (₦2,000/mo) to unlock up to 50 seats.
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              onRequireUpgrade?.(
                'This Circle is full on the Free plan. Book Club Pro unlocks up to 50 seats.',
                joinMeta?.id ?? null,
                'book_club_pro'
              )
            }
            className="min-h-[44px] w-full rounded-xl bg-amber-700 px-4 text-sm font-medium text-white hover:bg-amber-800 cursor-pointer"
          >
            See Book Club Pro
          </button>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-stone-600 hover:bg-stone-100 cursor-pointer"
          >
            Maybe later
          </button>
        </div>
      </BottomSheet>
    );
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={
        seatedDoc
          ? 'Welcome back'
          : personal && !inviteOver
          ? `${personal.from} saved you a seat`
          : isJoinMode
            ? 'Join Reading Circle'
            : 'Reading Circle & Share'
      }
      subtitle={
        isJoinMode
          ? joinMeta?.title ??
            personal?.book ??
            (inviteOver
              ? 'This invite has ended'
              : error
                ? 'Not opened yet'
                : 'Verifying invite...')
          : targetDoc?.title ?? 'Multiplayer margin notes'
      }
    >
      <div className="space-y-4 pb-3">
        {blockedJoinRequest && (
          <section className="flex flex-col gap-2.5 rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-xs leading-relaxed text-amber-950">
            <p>
              <strong>{blockedJoinRequest.display_name?.trim() || 'A reader'}</strong> tried to
              join your Circle — unlock up to 50 seats for ₦2,000/mo
            </p>
            <button
              type="button"
              onClick={() =>
                onRequireUpgrade?.(
                  'A reader tried to join your Circle. Unlock up to 50 seats with Book Club Pro.',
                  circleMeta?.id ?? null,
                  'book_club_pro'
                )
              }
              className="min-h-[38px] self-start rounded-xl bg-amber-700 px-3.5 text-xs font-semibold text-white hover:bg-amber-800 cursor-pointer"
            >
              Upgrade
            </button>
          </section>
        )}

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
            {error}
          </div>
        )}

        {isJoinMode && error && !joinMeta && !personal && !inviteOver && !joinLoading && (
          <button
            type="button"
            onClick={() => setLoadAttempt((n) => n + 1)}
            className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
          >
            Try again
          </button>
        )}

        {isJoinMode && storageWarning && (
          <div
            role="status"
            className="rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-xs leading-relaxed text-amber-950"
          >
            <p className="font-semibold">This browser cannot save books offline.</p>
            <p className="mt-1">
              Open this link in Chrome or Safari to save your book offline and join.
            </p>
          </div>
        )}

        {isJoinMode && !personal && joinMeta && <CopyInviteForApp />}

        {!greeting && !createdGroup && (!isJoinMode || joinMeta) &&
          (profile && !editingProfile ? (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 bg-white/70 px-3.5 py-2.5 text-xs text-stone-800">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ backgroundColor: profile.color }}
                />
                <span className="truncate">
                  Reading as <strong>{profile.display_name}</strong>
                </span>
              </span>
              <button
                type="button"
                onClick={() => setEditingProfile(true)}
                className="min-h-[44px] min-w-[44px] shrink-0 px-2 text-xs font-medium text-amber-800 underline cursor-pointer"
              >
                Edit
              </button>
            </div>
          ) : (
            <div className="rounded-2xl border border-stone-200 bg-white/80 p-3.5 text-stone-900">
              <ProfileEditor
                userId={userId}
                saveLabel={profile ? 'Save name' : 'Save and continue'}
                onSaved={(saved) => {
                  setProfileState(saved);
                  setEditingProfile(false);
                  setError(null);
                }}
                onCancel={profile ? () => setEditingProfile(false) : undefined}
              />
            </div>
          ))}

        {seatedDoc && joinGroupId ? (
          <section className="space-y-4 rounded-2xl border border-stone-200 bg-white/80 p-5 text-stone-900">
            <p className="text-sm leading-relaxed">
              You already have a seat in this circle, and your copy of{' '}
              <cite className="italic">{seatedDoc.title}</cite> is on your shelf.
            </p>
            <button
              type="button"
              onClick={() => void openSeatedCopy(seatedDoc, joinGroupId)}
              className="min-h-[48px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Open my copy
            </button>
          </section>
        ) : greeting ? (
          <>
            <InviteWelcome
              invite={greeting}
              onAccept={() => setAnsweredInvite(joinGroupId ?? null)}
            />
            <CopyInviteForApp />
          </>
        ) : isJoinMode ? (
          joinLoading ? (
            <p role="status" className="py-6 text-center text-sm opacity-70">
              {personal ? 'Finding your seat…' : 'Loading reading circle...'}
            </p>
          ) : joinMeta ? (
            joinMeta.mode === 'author_beta' ? (
              <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900">
                <div className="flex items-center justify-between gap-2">
                  <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900">
                    Author Beta Circle
                  </span>
                  <span className="text-[11px] text-stone-500">Hosted Manuscript</span>
                </div>
                <h3 className="marge-serif text-lg font-semibold">{joinMeta.title}</h3>
                <p className="text-xs leading-relaxed text-stone-600">
                  The author shared this beta manuscript directly with you. Download it to your
                  local device to read and leave margin notes.
                </p>
                <label className="block text-xs font-medium text-stone-700">
                  I am joining as
                  <select
                    value={betaRole}
                    onChange={(e) =>
                      setBetaRole(e.target.value as typeof betaRole)
                    }
                    className="mt-1 min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-base text-stone-900"
                  >
                    <option value="target">Target-genre reader</option>
                    <option value="developmental">Developmental (plot & pacing)</option>
                    <option value="sensitivity">Sensitivity reader</option>
                    <option value="proof">Proofreader</option>
                    <option value="reader">General beta reader</option>
                  </select>
                </label>
                <label className="flex items-start gap-2.5 text-xs leading-relaxed text-stone-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={betaAck}
                    onChange={(e) => setBetaAck(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-amber-700"
                  />
                  <span>
                    I won’t pass this manuscript outside this Circle. Marge can’t stop
                    screenshots or saving a downloaded file — this is a request between
                    readers, not a lock.
                  </span>
                </label>
                {FEATURES.pulseAnalytics && (
                  <label className="flex items-start gap-2.5 text-xs leading-relaxed text-stone-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={betaTelemetryConsent}
                      onChange={(e) => setBetaTelemetryConsent(e.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-amber-700"
                    />
                    <span>
                      Share reading time (optional): counts time per passage and re-reads,
                      aggregated across readers, to show the author where people stumble.
                      Change anytime in Chapter Pulse.
                    </span>
                  </label>
                )}
                <button
                  type="button"
                  disabled={joining || !profile || !betaAck}
                  onClick={() => void handleJoinAuthorBeta()}
                  className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                >
                  {joining ? 'Downloading & Preparing...' : 'Open Beta Manuscript'}
                </button>
              </div>
            ) : (
              <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900">
                <div className="flex items-center justify-between gap-2">
                  <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
                    Book Club
                  </span>
                  <span className="text-[11px] text-stone-500">
                    {joinMemberCount == null
                      ? 'Spoiler-safe margin notes'
                      : `${joinMemberCount} ${joinMemberCount === 1 ? 'reader' : 'readers'}`}
                  </span>
                </div>
                <h3 className="marge-serif text-base font-semibold">{joinMeta.title}</h3>
                <p className="text-xs leading-relaxed text-stone-600">
                  Everyone uses their own copy — notes align automatically across editions.
                  Marge never hosts the book itself.
                </p>

                {matchingShelfDoc && (
                  <button
                    type="button"
                    disabled={joining || !profile}
                    onClick={() => {
                      setJoining(true);
                      void reserveSeat()
                        .then(async (seated) => {
                          if (!seated) return;
                          await putInviteAway(joinMeta.id);
                          setSavedGroupForDoc(matchingShelfDoc.cts_hash, joinMeta.id);
                          onJoinedBook?.(matchingShelfDoc, joinMeta.id);
                          onClose();
                        })
                        .catch((err) =>
                          setError(
                            err instanceof Error ? err.message : 'Failed to join this Circle'
                          )
                        )
                        .finally(() => setJoining(false));
                    }}
                    className="min-h-[44px] w-full rounded-xl bg-amber-700 px-4 text-sm font-medium text-white transition-transform duration-100 active:scale-[0.98] cursor-pointer"
                  >
                    Join with &ldquo;{matchingShelfDoc.title}&rdquo; on Shelf
                  </button>
                )}

                <input
                  ref={joinFileRef}
                  type="file"
                  accept=".epub,.pdf,.docx,.md,.txt,.marge,application/epub+zip,application/pdf,application/octet-stream"
                  className="hidden"
                  disabled={!canStoreLocally}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleJoinWithFile(f);
                    e.target.value = '';
                  }}
                />
                {canStoreLocally ? (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragActive(true);
                    }}
                    onDragLeave={() => setDragActive(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragActive(false);
                      const f = e.dataTransfer.files?.[0];
                      if (f) void handleJoinWithFile(f);
                    }}
                    onClick={() => joinFileRef.current?.click()}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        joinFileRef.current?.click();
                      }
                    }}
                    className={`rounded-xl border-2 border-dashed p-5 text-center transition-colors cursor-pointer ${
                      dragActive
                        ? 'border-amber-600 bg-amber-50'
                        : 'border-stone-300 bg-stone-50 hover:border-stone-400'
                    }`}
                  >
                    <p className="text-xs font-medium text-stone-800">
                      {joining
                        ? 'Matching your edition...'
                        : 'Drop EPUB, PDF, DOCX, or Markdown here or tap to select'}
                    </p>
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-stone-300 bg-stone-50 p-4 text-center">
                    <p className="text-xs font-medium text-stone-800">Preview only</p>
                    <p className="mt-1 text-[11px] leading-relaxed text-stone-500">
                      Open this invite in Chrome or Safari to add your copy and take a seat.
                    </p>
                  </div>
                )}
              </div>
            )
          ) : null
        ) : createdGroup ? (
          <div className="space-y-3">
            {askedNote && (
              <p
                ref={bringIntoView}
                role="status"
                className="rounded-2xl border border-stone-200 bg-white/80 p-4 text-sm leading-relaxed text-stone-900"
              >
                {askedNote}
              </p>
            )}
            {circleArchived ? (
              <div className="rounded-2xl border border-stone-200 bg-stone-100 p-4 text-stone-900">
                <p className="marge-serif text-lg font-semibold">This Circle is archived</p>
                <p className="mt-1 text-xs leading-relaxed text-stone-600">
                  Invite links no longer work and new readers cannot join. The notes you
                  have already received stay in the margin of your book.
                </p>
              </div>
            ) : circleSetDown ? null : (
              <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900">
                <div className="flex items-center justify-between gap-2">
                  <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
                    {createdGroup.mode === 'author_beta'
                      ? 'Author Beta Circle'
                      : 'Book Club'}
                  </span>
                </div>
                {createdGroup.mode === 'byo_epub' && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="invite-line"
                      className="block text-sm font-medium text-stone-900"
                    >
                      Add a line for your friend{' '}
                      <span className="font-normal text-stone-600">(optional)</span>
                    </label>
                    <textarea
                      id="invite-line"
                      rows={2}
                      maxLength={MAX_INVITE_LINE}
                      value={inviteLine}
                      aria-describedby="invite-line-hint"
                      placeholder="This one made me think of you."
                      onChange={(e) => {
                        setInviteLine(e.target.value);
                        setCopied(false);
                        keepInviteLine(createdGroup.id, e.target.value);
                      }}
                      className="w-full resize-none rounded-xl border border-stone-300 bg-white px-3 py-2.5 text-base text-stone-900"
                    />
                    <p id="invite-line-hint" className="text-xs leading-relaxed text-stone-600">
                      The link opens with your name, the book and this line. Anyone you send it to
                      can see them.
                    </p>
                  </div>
                )}
                <p className="text-xs text-stone-600">
                  Share this invite link with your reading circle:
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={inviteUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    className="min-h-[44px] flex-1 rounded-xl border border-stone-200 bg-stone-50 px-3 font-mono text-xs text-stone-800"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyInvite()}
                    className="min-h-[40px] flex-1 rounded-xl bg-stone-900 px-3 text-xs font-medium text-white active:scale-95 cursor-pointer"
                  >
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleShareInvite()}
                    className="min-h-[40px] flex-1 rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-800 hover:bg-stone-50 active:scale-95 cursor-pointer"
                  >
                    Share
                  </button>
                  <button
                    type="button"
                    onClick={handleShareWhatsApp}
                    className="min-h-[40px] flex-1 rounded-xl border border-emerald-300 bg-emerald-50 px-3 text-xs font-medium text-emerald-900 hover:bg-emerald-100 active:scale-95 cursor-pointer"
                  >
                    Share to WhatsApp
                  </button>
                </div>
              </div>
            )}

            {!circleArchived && targetDoc && (
              <BringMargin
                ctsHash={targetDoc.cts_hash}
                groupId={createdGroup.id}
                userId={userId}
                onRequireAuth={
                  isGuest
                    ? () => onRequireAuth?.('Sign in free to leave your notes in a Circle.')
                    : undefined
                }
                onBrought={onNotesBrought}
              />
            )}

            <section className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/80 p-3.5 text-stone-900">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                  Members
                </h3>
                <span className="text-[11px] text-stone-500">
                  {rosterRows.length} {rosterRows.length === 1 ? 'reader' : 'readers'}
                </span>
              </div>
              {membersLoading && rosterRows.length === 0 ? (
                <p className="text-xs text-stone-500">Loading the roster...</p>
              ) : rosterRows.length === 0 ? (
                <p className="text-xs text-stone-500">
                  No one has joined yet. Share the invite link to bring readers in.
                </p>
              ) : (
                <ul className="divide-y divide-stone-100">
                  {rosterRows.map((member) => {
                    const rowIsHost = member.user_id === circleMeta?.host_user_id;
                    const label =
                      member.display_name?.trim() ||
                      (rowIsHost ? 'Host' : 'Reader');
                    const dotColor = member.color ?? '#78716c';
                    const busy = circleBusy === member.user_id;
                    return (
                      <li key={member.user_id} className="flex items-center gap-2.5 py-2">
                        <span
                          aria-hidden="true"
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: dotColor }}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-stone-900">
                              {label}
                            </span>
                            {rowIsHost && (
                              <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                                Host
                              </span>
                            )}
                            <span
                              aria-label={member.online ? 'Online' : 'Offline'}
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                member.online ? 'bg-emerald-500' : 'bg-stone-300'
                              }`}
                            />
                          </div>
                          <p className="text-[11px] text-stone-500">
                            {member.online ? 'Online' : 'Offline'} ·{' '}
                            {member.progress_pct == null
                              ? 'No progress yet'
                              : `${Math.round(member.progress_pct)}% read`}
                          </p>
                        </div>
                        {!circleArchived &&
                          isCircleHost &&
                          !rowIsHost &&
                          kickTarget !== member.user_id && (
                            <button
                              type="button"
                              onClick={() => setKickTarget(member.user_id)}
                              className="min-h-[36px] shrink-0 rounded-lg border border-rose-200 px-2.5 text-[11px] font-medium text-rose-700 hover:bg-rose-50 cursor-pointer"
                            >
                              Remove
                            </button>
                          )}
                        {busy && (
                          <span className="text-[11px] text-stone-500">...</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {kickTarget && (
                <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-900">
                  <p>Remove this reader from the Circle?</p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={circleBusy !== null}
                      onClick={() => void handleRemoveMember(kickTarget, false)}
                      className="min-h-[36px] rounded-lg bg-rose-700 px-3 font-medium text-white disabled:opacity-50 cursor-pointer"
                    >
                      Remove
                    </button>
                    <button
                      type="button"
                      disabled={circleBusy !== null}
                      onClick={() => void handleRemoveMember(kickTarget, true)}
                      className="min-h-[36px] rounded-lg border border-rose-400 px-3 font-medium text-rose-900 disabled:opacity-50 cursor-pointer"
                    >
                      Remove &amp; ban
                    </button>
                    <button
                      type="button"
                      onClick={() => setKickTarget(null)}
                      className="min-h-[36px] rounded-lg px-3 font-medium text-stone-600 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-rose-800">
                    Banning also stops this reader from rejoining with the same account or
                    device.
                  </p>
                </div>
              )}
            </section>

            {!circleArchived && !circleSetDown && (isCircleHost || finishBy) && (
              <section className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/80 p-3.5 text-stone-900">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                  Finish by
                </h3>
                {isCircleHost ? (
                  <>
                    <div className="flex flex-wrap gap-2">
                      <input
                        type="date"
                        aria-label="Finish by date"
                        value={finishByDraft}
                        min={localTodayCivilDate()}
                        disabled={circleBusy !== null}
                        onChange={(e) => setFinishByDraft(e.target.value)}
                        className="min-h-[40px] flex-1 rounded-xl border border-stone-300 bg-white px-3 text-xs text-stone-900"
                      />
                      <button
                        type="button"
                        disabled={
                          circleBusy !== null || !finishByDraft || finishByDraft === (finishBy ?? '')
                        }
                        onClick={() => void handleSaveFinishBy(finishByDraft)}
                        className="min-h-[40px] rounded-xl bg-stone-900 px-3 text-xs font-medium text-white disabled:opacity-50 cursor-pointer"
                      >
                        {circleBusy === 'finish-by' ? 'Saving...' : 'Save'}
                      </button>
                      {finishBy && (
                        <button
                          type="button"
                          disabled={circleBusy !== null}
                          onClick={() => void handleSaveFinishBy(null)}
                          className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-800 disabled:opacity-50 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] leading-relaxed text-stone-500">
                      Optional. Readers see the date on their Circle sheet.
                    </p>
                  </>
                ) : (
                  <p className="text-xs text-stone-700">{formatFinishByLabel(finishBy)}</p>
                )}
              </section>
            )}

            {!circleArchived && createdGroup.mode === 'byo_epub' && (circleSetDown || isCircleHost) && (
              <SetDownSection
                setDown={circleSetDown}
                isHost={isCircleHost}
                busy={circleBusy !== null}
                onSetDown={(down) => void handleSetDown(down)}
              />
            )}

            {!circleArchived && !circleSetDown && isCircleHost && (
              <section className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/80 p-3.5 text-stone-900">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                  Host controls
                </h3>
                <button
                  type="button"
                  disabled={circleBusy !== null}
                  onClick={() => void handleRotateInviteLink()}
                  className="min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
                >
                  {circleBusy === 'rotate' ? 'Rotating invite link...' : 'Rotate invite link'}
                </button>
                <p className="text-[11px] leading-relaxed text-stone-500">
                  Rotating invalidates every invite link you have shared so far.
                </p>
                {createdGroup.mode === 'byo_epub' ? null : confirmArchive ? (
                  <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-900">
                    <p>
                      Archive this Circle? It stops accepting new readers and frees your
                      Free-plan hosting slot. The notes everyone has already received stay in the
                      margin of their book.
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={circleBusy !== null}
                        onClick={() => void handleArchiveCircle()}
                        className="min-h-[36px] rounded-lg bg-rose-700 px-3 font-medium text-white disabled:opacity-50 cursor-pointer"
                      >
                        {circleBusy === 'archive' ? 'Archiving...' : 'Archive Circle'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmArchive(false)}
                        className="min-h-[36px] rounded-lg px-3 font-medium text-stone-600 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmArchive(true)}
                    className="min-h-[40px] w-full rounded-xl border border-rose-200 bg-rose-50 px-3 text-xs font-medium text-rose-800 hover:bg-rose-100 cursor-pointer"
                  >
                    Archive Circle
                  </button>
                )}
              </section>
            )}

            {!circleArchived && !isCircleHost && (
              <button
                type="button"
                disabled={circleBusy !== null}
                onClick={() => void handleLeaveCircle()}
                className="min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-xs font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
              >
                {circleBusy === 'leave' ? 'Leaving Circle...' : 'Leave Circle'}
              </button>
            )}
          </div>
        ) : guestHostingLocked ? (
          <div className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-relaxed text-amber-950">
            <p className="marge-serif text-lg font-semibold">Hosting is a Free-account feature</p>
            <p>
              Sign in free to host your first Circle with up to 3 readers. Book Club Pro unlocks
              unlimited Circles and 50 seats.
            </p>
            <button
              type="button"
              onClick={() => onRequireAuth?.('Sign in free to host a Reading Circle.')}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white cursor-pointer"
            >
              Sign in free to host
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Mode picker: Author Beta Circle is parked (audit 4.x). With the flag off, the
                picker is hidden and every new circle uses Book Club mode. Existing
                author_beta circles still join through the join flow. */}
            {FEATURES.authorBeta && (
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('byo_epub')}
                aria-pressed={mode === 'byo_epub'}
                className={`min-h-[56px] rounded-xl border p-3 text-left transition-all cursor-pointer ${
                  mode === 'byo_epub'
                    ? 'border-amber-700 bg-amber-50/70 text-stone-900'
                    : 'border-stone-200 bg-white/70 text-stone-700'
                }`}
              >
                <div className="text-xs font-semibold">Book Club</div>
                <div className="mt-0.5 text-[11px] opacity-75">
                  Each reader brings their own copy
                </div>
              </button>
              <button
                type="button"
                onClick={() => setMode('author_beta')}
                aria-pressed={mode === 'author_beta'}
                className={`min-h-[56px] rounded-xl border p-3 text-left transition-all cursor-pointer ${
                  mode === 'author_beta'
                    ? 'border-amber-700 bg-amber-50/70 text-stone-900'
                    : 'border-stone-200 bg-white/70 text-stone-700'
                }`}
              >
                <div className="text-xs font-semibold">Author Beta Circle</div>
                <div className="mt-0.5 text-[11px] opacity-75">Host shares the manuscript with the circle</div>
              </button>
            </div>
            )}

            {mode === 'byo_epub' ? (
              <p className="text-xs leading-relaxed opacity-80">
                Everyone uses their own copy of <strong>{targetDoc?.title}</strong>. A private
                text fingerprint keeps notes aligned across editions — no book file is uploaded.
              </p>
            ) : (
              <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-3.5 text-stone-900">
                <input
                  ref={authorFileRef}
                  type="file"
                  accept=".epub,.pdf,.docx,.md,.txt,.marge,application/epub+zip,application/pdf,application/octet-stream"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null;
                    setAuthorEpubFile(f);
                  }}
                />
                <button
                  type="button"
                  onClick={() => authorFileRef.current?.click()}
                  className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-stone-50 px-3 text-xs font-medium text-stone-800 hover:bg-stone-100 cursor-pointer"
                >
                  {authorEpubFile
                    ? `Selected: ${authorEpubFile.name}`
                    : 'Attach Manuscript (EPUB, PDF, DOCX, or Markdown)'}
                </button>
                <label className="flex items-start gap-2.5 text-xs text-stone-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rightsConfirmed}
                    onChange={(e) => setRightsConfirmed(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-amber-700"
                  />
                  <span>
                    I confirm I own or hold distribution rights for this manuscript for private
                    beta reading.
                  </span>
                </label>
              </div>
            )}

            <label className="flex items-start gap-2.5 text-xs text-stone-700 cursor-pointer">
              <input
                type="checkbox"
                checked={useE2ee}
                onChange={(e) => setUseE2ee(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-amber-700"
              />
              <span>
                End-to-end encrypted Circle (the key travels only in the invite link;
                margin notes are encrypted — the manuscript download and any shared
                reading time are not)
              </span>
            </label>

            {FEATURES.discoverClubs && (
              <label className="flex items-start gap-2.5 text-xs text-stone-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={listInDiscover}
                  onChange={(e) => setListInDiscover(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-amber-700"
                />
                <span>List in Discover (Open Book Club)</span>
              </label>
            )}

            {discoverOn && (
              <div className="space-y-2.5 rounded-2xl border border-stone-200 bg-white/80 p-3.5 text-stone-900">
                <label className="block space-y-1">
                  <span className="block text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                    Category
                  </span>
                  <select
                    value={discoverCategory}
                    onChange={(e) => setDiscoverCategory(e.target.value)}
                    className="min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                  >
                    {DISCOVER_CATEGORIES.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="block text-[11px] font-semibold uppercase tracking-wide text-stone-500">
                    One-line description
                  </span>
                  <input
                    type="text"
                    value={discoverDescription}
                    onChange={(e) => setDiscoverDescription(e.target.value)}
                    maxLength={240}
                    placeholder="What is this club reading, and who should join?"
                    className="min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                  />
                  <span className="block text-right text-[10px] text-stone-400">
                    {discoverDescription.length}/240
                  </span>
                </label>
              </div>
            )}

            {mode === 'byo_epub' && friends.length > 0 && (
              <AskFriends
                friends={friends}
                chosen={asking}
                max={seatsToOffer}
                encrypted={useE2ee}
                onChange={setAsking}
              />
            )}

            {inTheWay.length > 0 && (
              <section
                ref={bringIntoView}
                role="status"
                className="space-y-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-stone-900"
              >
                <p className="marge-serif text-lg font-semibold leading-snug">
                  You’re still hosting{' '}
                  {inTheWay.map(({ id, title }, i) => (
                    <span key={id}>
                      {i > 0 && ' and '}
                      <cite className="italic">{title}</cite>
                    </span>
                  ))}
                  .
                </p>
                <p className="text-sm leading-relaxed text-stone-700">
                  A free account hosts one open circle. Set that book down and start this one?
                  Everyone in it keeps their notes, and can go on reading and writing. It just
                  won’t take anyone new.
                </p>
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => void handleCreateGroup(inTheWay.map(({ id }) => id))}
                  className="min-h-[48px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white disabled:opacity-50 cursor-pointer"
                >
                  {creating ? 'Starting…' : 'Set it down and start this one'}
                </button>
                <button
                  type="button"
                  disabled={creating}
                  onClick={() =>
                    onRequireUpgrade?.(
                      'Host several books at once with Book Club Pro.',
                      null,
                      'book_club_pro'
                    )
                  }
                  className="min-h-[44px] w-full rounded-xl px-4 text-sm font-medium text-stone-700 underline cursor-pointer"
                >
                  Host both with Book Club Pro
                </button>
              </section>
            )}

            {inTheWay.length === 0 && (
            <button
              type="button"
              disabled={creating || !targetDoc || !profile}
              onClick={() => void handleCreateGroup()}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
            >
              {creating
                ? 'Creating Circle...'
                : asking.size > 0 && !useE2ee
                  ? `Start, and ask ${names(friends.filter(({ id }) => asking.has(id)))}`
                  : 'Create Circle & Get Invite Link'}
            </button>
            )}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
