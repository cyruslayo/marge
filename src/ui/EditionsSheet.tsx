import { useEffect, useState } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import { importMargeArchive } from '../core/margeArchive';
import { jaccardSimilarity } from '../core/textNormalize';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  downloadEditionBlob,
  initializePaystack,
  listPublishedEditions,
  type MeResponse,
  type PublishedEdition,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';
import { formatKobo } from './billingFormat';

interface EditionsSheetProps {
  open: boolean;
  onClose: () => void;
  documents: StoredDocumentWithProgress[];
  onAttached?: (doc: StoredDocumentWithProgress) => void;
  me?: MeResponse | null;
  onNeedSignIn?: (reason?: string) => void;
  onPurchased?: () => void;
}

export function EditionsSheet({
  open,
  onClose,
  documents,
  onAttached,
  me,
  onNeedSignIn,
  onPurchased,
}: EditionsSheetProps) {
  const [editions, setEditions] = useState<PublishedEdition[]>([]);
  const [loading, setLoading] = useState(false);
  const [attachingId, setAttachingId] = useState<string | null>(null);
  const [unlockingId, setUnlockingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refreshEditions() {
    const list = await listPublishedEditions();
    setEditions(list);
    return list;
  }

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setNotice(null);
    setError(null);
    void refreshEditions()
      .catch(() => setEditions([]))
      .finally(() => setLoading(false));
    // refreshEditions is stable enough for this open transition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function findMatchingBook(ed: PublishedEdition): StoredDocumentWithProgress | undefined {
    return (
      documents.find((d) => d.cts_hash === ed.cts_hash) ??
      documents.find((d) => jaccardSimilarity(d.shingle_signature, ed.shingle_signature) >= 0.85)
    );
  }

  function isLocked(ed: PublishedEdition): boolean {
    return ed.price_kobo > 0 && !ed.owned;
  }

  async function handleUnlock(ed: PublishedEdition) {
    if (!me?.user) {
      onNeedSignIn?.('Sign in free to unlock this paid commentary track.');
      return;
    }
    setUnlockingId(ed.id);
    setError(null);
    setNotice(null);
    try {
      const result = await initializePaystack({
        sku: 'edition_purchase',
        editionId: ed.id,
        email: me.user.email,
        callbackUrl:
          typeof window !== 'undefined'
            ? `${window.location.origin}${window.location.pathname}`
            : undefined,
      });
      if (result.authorization_url) {
        window.location.assign(result.authorization_url);
        return;
      }
      await refreshEditions();
      setNotice(`Unlocked “${ed.edition_title}” in development mode.`);
      onPurchased?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not unlock this track');
    } finally {
      setUnlockingId(null);
    }
  }

  async function attachEdition(ed: PublishedEdition, targetDoc: StoredDocumentWithProgress) {
    setAttachingId(ed.id);
    setNotice(null);
    setError(null);
    try {
      const buf = await downloadEditionBlob(ed.id);
      const archive = importMargeArchive(new Uint8Array(buf));
      const canon = await mediaClient.readCanonicalDocument(targetDoc.opfs_cts_path);
      let count = 0;
      for (const raw of archive.annotations) {
        const resolved = resolveEditionAnchor(raw.anchor, canon);
        let audioOpfsPath = raw.audio_opfs_path;
        const safeId = raw.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const audioBytes = archive.audioBlobs[raw.id] ?? archive.audioBlobs[safeId];
        if (raw.type === 'voice' && audioBytes) {
          const copy = new Uint8Array(audioBytes.byteLength);
          copy.set(audioBytes);
          const written = await mediaClient.writeAudioBlob(raw.id, copy.buffer);
          audioOpfsPath = written.audio_opfs_path;
        }
        await storageClient.saveAnnotation({
          ...raw,
          waveform_peaks: raw.waveform_peaks ? new Uint8Array(raw.waveform_peaks) : undefined,
          audio_opfs_path: audioOpfsPath,
          local_doc_hash: targetDoc.cts_hash,
          local_block_index: resolved.block_index,
          local_start_offset: resolved.start_offset,
          local_end_offset: resolved.end_offset,
          resolution_status: resolved.status,
          sync_status: 'local',
        });
        count++;
      }
      setNotice(`Attached “${ed.edition_title}” (${count} notes) to ${targetDoc.title}.`);
      onAttached?.(targetDoc);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to attach commentary track');
    } finally {
      setAttachingId(null);
    }
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Commentary Tracks"
      subtitle="Attach living .marge editions to any matching book on your shelf"
    >
      <div className="space-y-3">
        {notice && (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">{notice}</p>
        )}
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {error}
          </p>
        )}
        {loading ? (
          <p className="py-6 text-center text-xs text-stone-500">Loading commentary tracks…</p>
        ) : editions.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-500">
            No published commentary tracks yet. Publish one from any book&apos;s Notebook.
          </p>
        ) : (
          editions.map((ed) => {
            const matched = findMatchingBook(ed);
            const locked = isLocked(ed);
            const priceLabel = ed.price_kobo > 0 ? formatKobo(ed.price_kobo) : 'Free';
            return (
              <div
                key={ed.id}
                className="rounded-2xl border border-stone-200 bg-white p-3.5 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-stone-900 truncate">
                      {ed.edition_title}
                    </p>
                    <p className="text-xs text-stone-600">
                      by {ed.creator_name} · {ed.title} ({ed.annotation_count} notes)
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        ed.price_kobo > 0
                          ? 'border-amber-200 bg-amber-50 text-amber-900'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-900'
                      }`}
                    >
                      {priceLabel}
                    </span>
                    <span className="rounded-full border border-stone-200 px-2 py-0.5 text-[10px] uppercase text-stone-600">
                      {ed.track_kind.replace('_', ' ')}
                    </span>
                  </div>
                </div>
                {ed.description && (
                  <p className="text-xs text-stone-600 leading-relaxed">{ed.description}</p>
                )}
                {locked ? (
                  <button
                    type="button"
                    disabled={unlockingId === ed.id}
                    onClick={() => void handleUnlock(ed)}
                    className="min-h-[38px] w-full rounded-xl bg-amber-700 px-3 text-xs font-medium text-white hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
                  >
                    {unlockingId === ed.id
                      ? 'Starting checkout…'
                      : `Unlock — ${formatKobo(ed.price_kobo)}`}
                  </button>
                ) : matched ? (
                  <button
                    type="button"
                    disabled={attachingId === ed.id}
                    onClick={() => void attachEdition(ed, matched)}
                    className="min-h-[38px] w-full rounded-xl bg-stone-900 px-3 text-xs font-medium text-white disabled:opacity-50 cursor-pointer"
                  >
                    {attachingId === ed.id ? 'Attaching…' : `Attach to “${matched.title}”`}
                  </button>
                ) : (
                  <p className="text-[11px] text-stone-500">
                    Import your own EPUB of “{ed.title}” to attach this track.
                  </p>
                )}
              </div>
            );
          })
        )}
      </div>
    </BottomSheet>
  );
}
