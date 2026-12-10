import { useEffect, useState, type ReactNode } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import { importMargeArchive } from '../core/margeArchive';
import { jaccardSimilarity } from '../core/textNormalize';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  downloadEditionBlob,
  initializePaystack,
  type MeResponse,
  type PublishedEdition,
} from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { formatKobo } from './billingFormat';

interface EditionCardProps {
  edition: PublishedEdition;
  documents: StoredDocumentWithProgress[];
  me?: MeResponse | null;
  onNeedSignIn?: (reason?: string) => void;
  onAttached?: (doc: StoredDocumentWithProgress) => void;
  onPurchased?: () => void;
  /** Show the Discover category pill next to the track kind. */
  showCategory?: boolean;
  /** Optional safety ⋯ menu supplied by Discover. */
  menu?: ReactNode;
}

const MATCH_THRESHOLD = 0.85;

/**
 * One Living Edition card: price, matching shelf book, unlock via Paystack and
 * attach. Shared by the Commentary Tracks shelf and the Discover marketplace.
 */
export function EditionCard({
  edition,
  documents,
  me,
  onNeedSignIn,
  onAttached,
  onPurchased,
  showCategory = false,
  menu,
}: EditionCardProps) {
  const [owned, setOwned] = useState(Boolean(edition.owned));
  const [attaching, setAttaching] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOwned(Boolean(edition.owned));
  }, [edition.id, edition.owned]);

  const matched = documents.find((d) => d.cts_hash === edition.cts_hash) ??
    documents.find(
      (d) => jaccardSimilarity(d.shingle_signature, edition.shingle_signature) >= MATCH_THRESHOLD
    );

  const locked = edition.price_kobo > 0 && !owned;
  const priceLabel = edition.price_kobo > 0 ? formatKobo(edition.price_kobo) : 'Free';

  async function handleUnlock() {
    if (!me?.user) {
      onNeedSignIn?.('Sign in free to unlock this paid commentary track.');
      return;
    }
    setUnlocking(true);
    setError(null);
    setNotice(null);
    try {
      const result = await initializePaystack({
        sku: 'edition_purchase',
        editionId: edition.id,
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
      setOwned(true);
      setNotice(`Unlocked “${edition.edition_title}” in development mode.`);
      onPurchased?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not unlock this track');
    } finally {
      setUnlocking(false);
    }
  }

  async function attachEdition(targetDoc: StoredDocumentWithProgress) {
    setAttaching(true);
    setNotice(null);
    setError(null);
    try {
      const buf = await downloadEditionBlob(edition.id);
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
      setNotice(`Attached “${edition.edition_title}” (${count} notes) to ${targetDoc.title}.`);
      onAttached?.(targetDoc);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to attach commentary track');
    } finally {
      setAttaching(false);
    }
  }

  return (
    <div className="rounded-2xl border border-stone-200 bg-white p-3.5 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-stone-900 truncate">
            {edition.edition_title}
          </p>
          <p className="text-xs text-stone-600">
            by {edition.creator_name} · {edition.title} ({edition.annotation_count} notes)
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          {menu}
          <span
            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
              edition.price_kobo > 0
                ? 'border-amber-200 bg-amber-50 text-amber-900'
                : 'border-emerald-200 bg-emerald-50 text-emerald-900'
            }`}
          >
            {priceLabel}
          </span>
          <span className="rounded-full border border-stone-200 px-2 py-0.5 text-[10px] uppercase text-stone-600">
            {edition.track_kind.replace('_', ' ')}
          </span>
        </div>
      </div>
      {edition.description && (
        <p className="text-xs text-stone-600 leading-relaxed">{edition.description}</p>
      )}
      {showCategory && edition.category && (
        <span className="inline-flex rounded-full border border-stone-200 bg-stone-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-stone-600">
          {edition.category}
        </span>
      )}
      {notice && (
        <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">{notice}</p>
      )}
      {error && (
        <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </p>
      )}
      {locked ? (
        <button
          type="button"
          disabled={unlocking}
          onClick={() => void handleUnlock()}
          className="min-h-[38px] w-full rounded-xl bg-amber-700 px-3 text-xs font-medium text-white hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
        >
          {unlocking
            ? 'Starting checkout…'
            : `Unlock — ${formatKobo(edition.price_kobo)}`}
        </button>
      ) : matched ? (
        <button
          type="button"
          disabled={attaching}
          onClick={() => void attachEdition(matched)}
          className="min-h-[38px] w-full rounded-xl bg-stone-900 px-3 text-xs font-medium text-white disabled:opacity-50 cursor-pointer"
        >
          {attaching ? 'Attaching…' : `Attach to “${matched.title}”`}
        </button>
      ) : (
        <p className="text-[11px] text-stone-500">
          Import your own EPUB of “{edition.title}” to attach this track.
        </p>
      )}
    </div>
  );
}
