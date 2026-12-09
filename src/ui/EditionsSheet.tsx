import { useEffect, useState } from 'react';
import { resolveEditionAnchor } from '../core/editionMatcher';
import { importMargeArchive } from '../core/margeArchive';
import { jaccardSimilarity } from '../core/textNormalize';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { downloadBlob, listPublishedEditions, type PublishedEdition } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';

interface EditionsSheetProps {
  open: boolean;
  onClose: () => void;
  documents: StoredDocumentWithProgress[];
  onAttached?: (doc: StoredDocumentWithProgress) => void;
}

export function EditionsSheet({ open, onClose, documents, onAttached }: EditionsSheetProps) {
  const [editions, setEditions] = useState<PublishedEdition[]>([]);
  const [loading, setLoading] = useState(false);
  const [attachingId, setAttachingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setNotice(null);
    void listPublishedEditions()
      .then((list) => setEditions(list))
      .catch(() => setEditions([]))
      .finally(() => setLoading(false));
  }, [open]);

  function findMatchingBook(ed: PublishedEdition): StoredDocumentWithProgress | undefined {
    return (
      documents.find((d) => d.cts_hash === ed.cts_hash) ??
      documents.find((d) => jaccardSimilarity(d.shingle_signature, ed.shingle_signature) >= 0.85)
    );
  }

  async function attachEdition(ed: PublishedEdition, targetDoc: StoredDocumentWithProgress) {
    setAttachingId(ed.id);
    setNotice(null);
    try {
      const buf = await downloadBlob(ed.blob_key);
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
      setNotice(err instanceof Error ? err.message : 'Failed to attach commentary track');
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
        {loading ? (
          <p className="py-6 text-center text-xs text-stone-500">Loading commentary tracks…</p>
        ) : editions.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-500">
            No published commentary tracks yet. Publish one from any book&apos;s Notebook.
          </p>
        ) : (
          editions.map((ed) => {
            const matched = findMatchingBook(ed);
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
                  <span className="shrink-0 rounded-full border border-stone-200 px-2 py-0.5 text-[10px] uppercase text-stone-600">
                    {ed.track_kind.replace('_', ' ')}
                  </span>
                </div>
                {ed.description && (
                  <p className="text-xs text-stone-600 leading-relaxed">{ed.description}</p>
                )}
                {matched ? (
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
