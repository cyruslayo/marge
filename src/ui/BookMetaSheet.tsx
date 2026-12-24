import { useEffect, useRef, useState } from 'react';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { mediaClient, storageClient } from '../workers/workerClient';
import { BookCover } from './BookCover';
import { BottomSheet } from './BottomSheet';

const MAX_COVER_BYTES = 5 * 1024 * 1024;

/** The accepted image types, plus the extension fallback for files with no MIME type. */
function coverMimeType(file: File): string | null {
  if (file.type === 'image/jpeg' || file.type === 'image/png' || file.type === 'image/webp') {
    return file.type;
  }
  const name = file.name.toLowerCase();
  if (/\.jpe?g$/.test(name)) return 'image/jpeg';
  if (/\.png$/.test(name)) return 'image/png';
  if (/\.webp$/.test(name)) return 'image/webp';
  return null;
}

interface BookMetaSheetProps {
  open: boolean;
  doc: StoredDocumentWithProgress;
  onClose: () => void;
  /** Re-reads the shelf so the new title, author, and cover show at once. */
  onChanged: () => Promise<void> | void;
}

/** Edit a book's title and author, and replace its cover with a local image. */
export function BookMetaSheet({ open, doc, onClose, onChanged }: BookMetaSheetProps) {
  const [title, setTitle] = useState(doc.title);
  const [author, setAuthor] = useState(doc.author ?? '');
  const [coverAssetId, setCoverAssetId] = useState<string | null>(doc.cover_asset_id);
  const [busy, setBusy] = useState<'cover' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const coverInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(doc.title);
    setAuthor(doc.author ?? '');
    setCoverAssetId(doc.cover_asset_id);
    setBusy(null);
    setError(null);
    setNotice(null);
  }, [open, doc.cts_hash, doc.title, doc.author, doc.cover_asset_id]);

  async function handleCoverFile(file: File) {
    const mimeType = coverMimeType(file);
    if (!mimeType) {
      setError('Choose a JPG, PNG, or WebP image.');
      return;
    }
    if (file.size > MAX_COVER_BYTES) {
      setError('Cover images must be 5 MB or smaller.');
      return;
    }

    setBusy('cover');
    setError(null);
    setNotice(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const written = await mediaClient.writeCoverImage(doc.cts_hash, bytes, mimeType);
      await storageClient.upsertDocumentMeta({
        cts_hash: doc.cts_hash,
        author: doc.author,
        language: doc.language,
        cover_asset_id: written.asset_id,
        edited: true,
      });
      setCoverAssetId(written.asset_id);
      setNotice('Cover updated.');
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the cover image.');
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    const nextTitle = title.trim();
    if (!nextTitle) {
      setError('Give the book a title.');
      return;
    }

    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      const nextAuthor = author.trim() || null;
      const titleChanged = nextTitle !== doc.title;
      const authorChanged = nextAuthor !== (doc.author ?? null);

      if (titleChanged) {
        await storageClient.updateDocumentTitle({ cts_hash: doc.cts_hash, title: nextTitle });
      }
      if (authorChanged) {
        await storageClient.upsertDocumentMeta({
          cts_hash: doc.cts_hash,
          author: nextAuthor,
          language: doc.language,
          cover_asset_id: coverAssetId,
          edited: true,
        });
      }
      await onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save these details.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <BottomSheet open={open} onClose={onClose} title="Edit details" subtitle="Title, author & cover">
      <div className="space-y-5 pb-3">
        <div className="flex items-start gap-4">
          <BookCover
            ctsHash={doc.cts_hash}
            title={title.trim() || doc.title}
            author={author.trim() || null}
            coverAssetId={coverAssetId}
            className="w-20"
          />
          <div className="min-w-0 flex-1 space-y-2">
            <input
              ref={coverInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleCoverFile(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => coverInputRef.current?.click()}
              className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-3.5 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
            >
              {busy === 'cover' ? 'Uploading…' : 'Change cover'}
            </button>
            <p className="text-xs leading-relaxed text-stone-500">
              JPG, PNG, or WebP · up to 5 MB. Saved with your copy of the book.
            </p>
          </div>
        </div>

        <label className="block space-y-1.5">
          <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Title</span>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={300}
            className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
          />
        </label>

        <label className="block space-y-1.5">
          <span className="text-xs font-semibold uppercase tracking-wide text-stone-500">Author</span>
          <input
            type="text"
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            maxLength={200}
            placeholder="Unknown author"
            className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
          />
        </label>

        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
            {error}
          </p>
        )}
        {notice && (
          <p className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy !== null}
            className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={busy !== null}
            className="min-h-[44px] rounded-xl bg-stone-900 px-4 text-sm font-semibold text-white hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
          >
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
