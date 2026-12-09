import { useEffect, useState } from 'react';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  listPublishedEditions,
  type MeResponse,
  type PublishedEdition,
} from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';
import { EditionCard } from './EditionCard';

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

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    void listPublishedEditions()
      .then(setEditions)
      .catch(() => setEditions([]))
      .finally(() => setLoading(false));
  }, [open]);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Commentary Tracks"
      subtitle="Attach living .marge editions to any matching book on your shelf"
    >
      <div className="space-y-3">
        {loading ? (
          <p className="py-6 text-center text-xs text-stone-500">Loading commentary tracks…</p>
        ) : editions.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-500">
            No published commentary tracks yet. Publish one from any book&apos;s Notebook.
          </p>
        ) : (
          editions.map((edition) => (
            <EditionCard
              key={edition.id}
              edition={edition}
              documents={documents}
              me={me}
              onNeedSignIn={onNeedSignIn}
              onAttached={onAttached}
              onPurchased={onPurchased}
            />
          ))
        )}
      </div>
    </BottomSheet>
  );
}
