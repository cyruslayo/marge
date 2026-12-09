import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PassageLink, StoredDocumentWithProgress } from '../workers/rpcTypes';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';

interface CommonplaceSheetProps {
  open: boolean;
  onClose: () => void;
  documents: StoredDocumentWithProgress[];
  docHash?: string;
  onJumpToBlock: (docHash: string, blockIndex: number) => void;
}

export function CommonplaceSheet({
  open,
  onClose,
  documents,
  docHash,
  onJumpToBlock,
}: CommonplaceSheetProps) {
  const [links, setLinks] = useState<PassageLink[]>([]);
  const [query, setQuery] = useState('');

  const titleByHash = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of documents) map.set(d.cts_hash, d.title);
    return map;
  }, [documents]);

  const refresh = useCallback(async () => {
    if (typeof storageClient.listPassageLinks !== 'function') return;
    const rows = await storageClient.listPassageLinks({ doc_hash: docHash }).catch(() => []);
    setLinks(rows);
  }, [docHash]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return links;
    return links.filter(
      (l) =>
        l.from_exact.toLowerCase().includes(q) ||
        l.to_exact.toLowerCase().includes(q) ||
        (l.note ?? '').toLowerCase().includes(q) ||
        (titleByHash.get(l.from_doc_hash) ?? '').toLowerCase().includes(q) ||
        (titleByHash.get(l.to_doc_hash) ?? '').toLowerCase().includes(q)
    );
  }, [links, query, titleByHash]);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Commonplace Graph"
      subtitle="Bidirectional passage links across your library"
    >
      <div className="space-y-3">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter linked passages…"
          className="min-h-[40px] w-full rounded-xl border border-stone-200 bg-stone-50 px-3 text-xs text-stone-900"
        />
        {filtered.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-500">
            No passage links yet. Select any passage while reading and choose “Link” to connect books.
          </p>
        ) : (
          filtered.map((link) => (
            <div
              key={link.id}
              className="rounded-2xl border border-stone-200 bg-white p-3.5 space-y-2 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onJumpToBlock(link.from_doc_hash, link.from_block_index);
                    onClose();
                  }}
                  className="text-left hover:underline cursor-pointer"
                >
                  <span className="font-semibold text-stone-900">
                    {titleByHash.get(link.from_doc_hash) ?? 'Book'}
                  </span>
                  <p className="italic text-stone-600 line-clamp-2">&ldquo;{link.from_exact}&rdquo;</p>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void storageClient.deletePassageLink({ id: link.id }).then(() => refresh());
                  }}
                  aria-label="Remove passage link"
                  className="shrink-0 text-stone-400 hover:text-rose-600 cursor-pointer"
                >
                  ✕
                </button>
              </div>
              <div className="border-l-2 border-amber-500 pl-2.5">
                <button
                  type="button"
                  onClick={() => {
                    onJumpToBlock(link.to_doc_hash, link.to_block_index);
                    onClose();
                  }}
                  className="text-left hover:underline cursor-pointer"
                >
                  <span className="font-semibold text-amber-900">
                    ↔ {titleByHash.get(link.to_doc_hash) ?? 'Book'}
                  </span>
                  <p className="italic text-stone-600 line-clamp-2">&ldquo;{link.to_exact}&rdquo;</p>
                </button>
              </div>
              {link.note && <p className="text-stone-700">{link.note}</p>}
            </div>
          ))
        )}
      </div>
    </BottomSheet>
  );
}
