import { useEffect, useMemo, useRef, useState } from 'react';
import { extractKeyFromHash, generateGroupKey, stripKeyFromHash } from '../core/e2ee';
import { generateSigningKeyPair } from '../core/signing';
import { jaccardSimilarity } from '../core/textNormalize';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  ApiError,
  createGroup,
  downloadBlob,
  getGroup,
  getProfile,
  type GroupMeta,
  type GroupMode,
  type MeResponse,
  putMember,
  type ReaderProfile,
  setSavedGroupForDoc,
  uploadBlob,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import { ProfileEditor } from './ProfileEditor';

interface GroupSheetProps {
  open: boolean;
  onClose: () => void;
  userId: string;
  documents: StoredDocumentWithProgress[];
  targetDoc?: StoredDocumentWithProgress | null;
  activeGroupId?: string | null;
  joinGroupId?: string | null;
  onGroupCreated?: (group: GroupMeta) => void;
  onJoinedBook?: (doc: StoredDocumentWithProgress, groupId: string) => void;
  onDocumentsChanged?: () => Promise<StoredDocumentWithProgress[]>;
  me?: MeResponse | null;
  onRequireAuth?: (reason?: string) => void;
  onRequireUpgrade?: (
    reason?: string,
    groupId?: string | null,
    tier?: 'book_club_pro' | 'author_pass'
  ) => void;
}

const MATCH_THRESHOLD = 0.85;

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
  onGroupCreated,
  onJoinedBook,
  onDocumentsChanged,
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
  const [createdKeyB64, setCreatedKeyB64] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfileState] = useState<ReaderProfile | null>(() => getProfile());
  const [editingProfile, setEditingProfile] = useState(false);

  // Join-mode state
  const [joinMeta, setJoinMeta] = useState<GroupMeta | null>(null);
  const [joinLoading, setJoinLoading] = useState(false);
  const [joining, setJoining] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [joinFull, setJoinFull] = useState<{
    memberCount: number;
    maxMembers: number;
    hostName: string;
  } | null>(null);

  const authorFileRef = useRef<HTMLInputElement | null>(null);
  const joinFileRef = useRef<HTMLInputElement | null>(null);

  const isJoinMode = Boolean(joinGroupId);

  useEffect(() => {
    if (!open) {
      setError(null);
      setCopied(false);
      setJoinFull(null);
      return;
    }
    setJoinFull(null);
    if (joinGroupId) {
      setJoinLoading(true);
      setError(null);
      getGroup(joinGroupId)
        .then((meta) => setJoinMeta(meta))
        .catch((err) =>
          setError(err instanceof Error ? err.message : 'Unable to load reading circle')
        )
        .finally(() => setJoinLoading(false));
    } else if (activeGroupId && activeGroupId !== 'local-circle') {
      getGroup(activeGroupId)
        .then((meta) => setCreatedGroup(meta))
        .catch(() => setCreatedGroup(null));
    } else {
      setCreatedGroup(null);
    }
  }, [open, joinGroupId, activeGroupId]);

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

  async function ingestBytesAndSave(bytes: Uint8Array, filename: string) {
    const ingested = await mediaClient.ingestDocument(bytes, filename);
    await storageClient.upsertDocument({
      cts_hash: ingested.cts_hash,
      title: ingested.title,
      opfs_cts_path: ingested.opfs_cts_path,
      total_blocks: ingested.total_blocks,
      shingle_signature: ingested.shingle_signature,
    });
    await storageClient.upsertDocumentMeta({
      cts_hash: ingested.cts_hash,
      author: ingested.author ?? null,
      language: ingested.language ?? null,
      cover_asset_id: ingested.cover_asset_id ?? null,
    });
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

  async function handleCreateGroup() {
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
        const extension = manuscriptExtension(authorEpubFile.name);
        const key = `manuscript_${targetDoc.cts_hash.slice(0, 12)}_${Date.now()}.${extension}`;
        await uploadBlob(key, buf, manuscriptMimeType(authorEpubFile.name));
        authorEpubKey = key;
      }

      let hostPublicJwk: string | null = null;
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
      });
      if (useE2ee) {
        const { keyB64 } = await generateGroupKey();
        if (typeof storageClient.saveGroupKey === 'function') {
          await storageClient.saveGroupKey({ group_id: group.id, key_b64: keyB64 });
        }
        setCreatedKeyB64(keyB64);
      } else {
        setCreatedKeyB64(null);
      }
      setSavedGroupForDoc(targetDoc.cts_hash, group.id);
      setCreatedGroup(group);
      onGroupCreated?.(group);
      // Pick up the new Circle's entitlements and any demand-pull requests.
      void getGroup(group.id)
        .then((fresh) => setCreatedGroup(fresh))
        .catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create reading circle');
    } finally {
      setCreating(false);
    }
  }

  /** Asks the server for a seat before importing, so a full Circle gets the warm explanation. */
  async function reserveSeat(): Promise<boolean> {
    if (!joinMeta || !profile) return false;
    try {
      await putMember(joinMeta.id, userId, profile);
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
      throw err;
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
      if (!(await reserveSeat())) return;
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const { doc, ingested } = await ingestBytesAndSave(bytes, file.name);

      if (joinMeta.mode === 'byo_epub') {
        const sim =
          ingested.cts_hash === joinMeta.cts_hash
            ? 1
            : jaccardSimilarity(ingested.shingle_signature, joinMeta.shingle_signature);
        if (sim < MATCH_THRESHOLD) {
          setError(
            `This copy does not match "${joinMeta.title}" (similarity ${Math.round(sim * 100)}%, requires >= 85%).`
          );
          return;
        }
      }

      if (typeof window !== 'undefined') {
        const keyFromUrl = extractKeyFromHash(window.location.hash);
        if (keyFromUrl && typeof storageClient.saveGroupKey === 'function') {
          await storageClient.saveGroupKey({ group_id: joinMeta.id, key_b64: keyFromUrl });
          const cleanHash = stripKeyFromHash(window.location.hash);
          window.history.replaceState(
            window.history.state,
            '',
            `${window.location.pathname}${window.location.search}${cleanHash}`
          );
        }
      }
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
    if (!joinMeta?.author_epub_key) return;
    setJoining(true);
    setError(null);
    try {
      if (!(await reserveSeat())) return;
      const buf = await downloadBlob(joinMeta.author_epub_key);
      const bytes = new Uint8Array(buf);
      const filename = joinMeta.author_epub_key.split('/').pop() || 'manuscript.epub';
      const { doc } = await ingestBytesAndSave(bytes, filename);
      if (typeof window !== 'undefined') {
        const keyFromUrl = extractKeyFromHash(window.location.hash);
        if (keyFromUrl && typeof storageClient.saveGroupKey === 'function') {
          await storageClient.saveGroupKey({ group_id: joinMeta.id, key_b64: keyFromUrl });
          const cleanHash = stripKeyFromHash(window.location.hash);
          window.history.replaceState(
            window.history.state,
            '',
            `${window.location.pathname}${window.location.search}${cleanHash}`
          );
        }
      }
      setSavedGroupForDoc(doc.cts_hash, joinMeta.id);
      onJoinedBook?.(doc, joinMeta.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download beta manuscript');
    } finally {
      setJoining(false);
    }
  }

  const inviteUrl =
    createdGroup && typeof window !== 'undefined'
      ? `${window.location.origin}/?join=${encodeURIComponent(createdGroup.id)}${createdKeyB64 ? `#k=${createdKeyB64}` : ''}`
      : '';

  const circleMeta = createdGroup ?? joinMeta;
  const blockedJoinRequest = circleMeta?.blocked_join_requests?.[0] ?? null;
  const isGuest = !me?.user;
  const guestHostingLocked = !isJoinMode && !createdGroup && isGuest;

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
      title={isJoinMode ? 'Join Reading Circle' : 'Reading Circle & Share'}
      subtitle={
        isJoinMode
          ? joinMeta?.title ?? 'Verifying invite...'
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

        {!createdGroup && (!isJoinMode || joinMeta) &&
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
                className="min-h-[44px] shrink-0 px-2 text-xs font-medium text-amber-800 underline cursor-pointer"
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

        {isJoinMode ? (
          joinLoading ? (
            <p className="py-6 text-center text-sm opacity-70">Loading reading circle...</p>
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
                <button
                  type="button"
                  disabled={joining || !profile}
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
                    BYO-EPUB Circle
                  </span>
                  <span className="text-[11px] text-stone-500">Zero-Hosting Verified</span>
                </div>
                <h3 className="marge-serif text-base font-semibold">
                  Drop your copy of {joinMeta.title} to join.
                </h3>
                <p className="text-xs leading-relaxed text-stone-600">
                  Marge never hosts copyrighted books. Drop your own EPUB, PDF, DOCX, or Markdown
                  copy — we verify text similarity locally (&ge;85%) and sync notes across editions.
                </p>

                {matchingShelfDoc && (
                  <button
                    type="button"
                    disabled={joining || !profile}
                    onClick={() => {
                      setJoining(true);
                      void reserveSeat()
                        .then((seated) => {
                          if (!seated) return;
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
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleJoinWithFile(f);
                    e.target.value = '';
                  }}
                />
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
                      ? 'Verifying edition...'
                      : 'Drop EPUB, PDF, DOCX, or Markdown here or tap to select'}
                  </p>
                </div>
              </div>
            )
          ) : null
        ) : createdGroup ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900">
            <div className="flex items-center justify-between gap-2">
              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
                {createdGroup.mode === 'author_beta' ? 'Author Beta Circle' : 'BYO-EPUB Circle'}
              </span>
            </div>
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
              <button
                type="button"
                onClick={() => void handleCopyInvite()}
                className="min-h-[44px] shrink-0 rounded-xl bg-stone-900 px-4 text-xs font-medium text-white active:scale-95 cursor-pointer"
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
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
                <div className="text-xs font-semibold">BYO-EPUB Club</div>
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

            {mode === 'byo_epub' ? (
              <p className="text-xs leading-relaxed opacity-80">
                Only a cryptographic text fingerprint is saved on the relay. Friends join with
                their own copy of <strong>{targetDoc?.title}</strong> and notes align across
                editions automatically.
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
                End-to-end encrypted circle (zero-knowledge key stays in the invite link)
              </span>
            </label>

            <button
              type="button"
              disabled={creating || !targetDoc || !profile}
              onClick={() => void handleCreateGroup()}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
            >
              {creating ? 'Creating Circle...' : 'Create Circle & Get Invite Link'}
            </button>
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
