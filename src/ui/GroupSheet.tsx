import { useEffect, useMemo, useRef, useState } from 'react';
import { jaccardSimilarity } from '../core/textNormalize';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  createGroup,
  defaultProfileColor,
  downloadBlob,
  getGroup,
  getProfile,
  type GroupMeta,
  type GroupMode,
  PROFILE_COLORS,
  type ReaderProfile,
  setProfile,
  setSavedGroupForDoc,
  uploadBlob,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';

const PROFILE_NAME_MAX = 40;

interface ProfileEditorProps {
  userId: string;
  saveLabel?: string;
  onSaved: (profile: ReaderProfile) => void;
  onCancel?: () => void;
}

/** Name and colour for the reader's identity in circles. Shared with the library info sheet. */
export function ProfileEditor({ userId, saveLabel = 'Save name', onSaved, onCancel }: ProfileEditorProps) {
  const existing = getProfile();
  const [name, setName] = useState(existing?.display_name ?? '');
  const [color, setColor] = useState(existing?.color ?? defaultProfileColor(userId));
  const [nameInvalid, setNameInvalid] = useState(false);

  function save() {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > PROFILE_NAME_MAX) {
      setNameInvalid(true);
      return;
    }
    const profile = { display_name: trimmed, color };
    setProfile(profile);
    onSaved(profile);
  }

  return (
    <div className="space-y-3">
      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-stone-800">Your name in this circle</span>
        <input
          type="text"
          required
          maxLength={PROFILE_NAME_MAX}
          value={name}
          placeholder="e.g. Ada"
          aria-invalid={nameInvalid}
          onChange={(e) => {
            setName(e.target.value);
            setNameInvalid(false);
          }}
          className="min-h-[44px] w-full rounded-xl border border-stone-200 bg-stone-50 px-3 text-sm text-stone-900"
        />
      </label>
      {nameInvalid && (
        <p className="text-[11px] text-rose-700">Enter a name between 1 and {PROFILE_NAME_MAX} characters.</p>
      )}
      <div role="radiogroup" aria-label="Your colour" className="flex flex-wrap gap-2">
        {PROFILE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={c === color}
            aria-label={`Colour ${c}`}
            onClick={() => setColor(c)}
            style={{ backgroundColor: c }}
            className={`h-8 w-8 rounded-full border-2 cursor-pointer ${
              c === color ? 'border-stone-900 ring-2 ring-stone-400 ring-offset-2' : 'border-white'
            }`}
          />
        ))}
      </div>
      <div className="flex gap-2">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-xs font-medium text-stone-800 cursor-pointer"
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          onClick={save}
          className="min-h-[44px] flex-1 rounded-xl bg-stone-900 px-4 text-sm font-medium text-white active:scale-[0.98] cursor-pointer"
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );
}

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
}

const MATCH_THRESHOLD = 0.85;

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
}: GroupSheetProps) {
  const [mode, setMode] = useState<GroupMode>('byo_epub');
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [authorEpubFile, setAuthorEpubFile] = useState<File | null>(null);
  const [creating, setCreating] = useState(false);
  const [createdGroup, setCreatedGroup] = useState<GroupMeta | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfileState] = useState<ReaderProfile | null>(() => getProfile());
  const [editingProfile, setEditingProfile] = useState(false);

  // Join-mode state
  const [joinMeta, setJoinMeta] = useState<GroupMeta | null>(null);
  const [joinLoading, setJoinLoading] = useState(false);
  const [joining, setJoining] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const authorFileRef = useRef<HTMLInputElement | null>(null);
  const joinFileRef = useRef<HTMLInputElement | null>(null);

  const isJoinMode = Boolean(joinGroupId);

  useEffect(() => {
    if (!open) {
      setError(null);
      setCopied(false);
      return;
    }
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

  async function ingestBytesAndSave(bytes: Uint8Array) {
    const ingested = await mediaClient.ingestEpub(bytes);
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
          throw new Error('Please attach your .epub manuscript for beta readers.');
        }
        const buf = await authorEpubFile.arrayBuffer();
        const key = `manuscript_${targetDoc.cts_hash.slice(0, 12)}_${Date.now()}.epub`;
        await uploadBlob(key, buf, 'application/epub+zip');
        authorEpubKey = key;
      }

      const group = await createGroup({
        mode,
        title: targetDoc.title,
        cts_hash: targetDoc.cts_hash,
        shingle_signature: targetDoc.shingle_signature,
        host_user_id: userId,
        author_epub_key: authorEpubKey,
      });
      setSavedGroupForDoc(targetDoc.cts_hash, group.id);
      setCreatedGroup(group);
      onGroupCreated?.(group);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create reading circle');
    } finally {
      setCreating(false);
    }
  }

  async function handleJoinWithFile(file: File) {
    if (!joinMeta) return;
    if (!profile) {
      setError('Add your name in this circle first.');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.epub')) {
      setError('Please drop a valid .epub file.');
      return;
    }
    setJoining(true);
    setError(null);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const { doc, ingested } = await ingestBytesAndSave(bytes);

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
      const buf = await downloadBlob(joinMeta.author_epub_key);
      const bytes = new Uint8Array(buf);
      const { doc } = await ingestBytesAndSave(bytes);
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
      ? `${window.location.origin}/?join=${encodeURIComponent(createdGroup.id)}`
      : '';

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
                    Author Beta Pass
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
                  Marge never hosts copyrighted books. Drop your own <code className="font-mono">.epub</code>{' '}
                  copy — we verify text similarity locally (&ge;85%) and sync notes across editions.
                </p>

                {matchingShelfDoc && (
                  <button
                    type="button"
                    disabled={joining || !profile}
                    onClick={() => {
                      setSavedGroupForDoc(matchingShelfDoc.cts_hash, joinMeta.id);
                      onJoinedBook?.(matchingShelfDoc, joinMeta.id);
                      onClose();
                    }}
                    className="min-h-[44px] w-full rounded-xl bg-amber-700 px-4 text-sm font-medium text-white transition-transform duration-100 active:scale-[0.98] cursor-pointer"
                  >
                    Join with &ldquo;{matchingShelfDoc.title}&rdquo; on Shelf
                  </button>
                )}

                <input
                  ref={joinFileRef}
                  type="file"
                  accept=".epub,application/epub+zip"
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
                    {joining ? 'Verifying edition...' : 'Drop .epub here or tap to select'}
                  </p>
                </div>
              </div>
            )
          ) : null
        ) : createdGroup ? (
          <div className="space-y-3 rounded-2xl border border-stone-200 bg-white/80 p-4 text-stone-900">
            <div className="flex items-center justify-between gap-2">
              <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
                {createdGroup.mode === 'author_beta' ? 'Author Beta Pass' : 'BYO-EPUB Circle'}
              </span>
              <span className="text-[11px] font-medium uppercase tracking-wide text-stone-500">
                {createdGroup.plan_tier.replace(/_/g, ' ')}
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
                <div className="mt-0.5 text-[11px] opacity-75">Free · Zero hosting</div>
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
                <div className="text-xs font-semibold">Author Beta Pass</div>
                <div className="mt-0.5 text-[11px] opacity-75">₦15,000 · Hosts EPUB</div>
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
                  accept=".epub,application/epub+zip"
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
                    : 'Attach .epub Manuscript for Beta Readers'}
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
