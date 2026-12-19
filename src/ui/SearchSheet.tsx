import { useEffect, useState } from 'react';
import type { SearchHit } from '../workers/rpcTypes';
import { getClientUserId, getOwnUserIds } from '../workers/syncClient';
import { storageClient } from '../workers/workerClient';
import { BottomSheet } from './BottomSheet';

interface SearchSheetProps {
  open: boolean;
  onClose: () => void;
  /** When set, scopes search to one book; when omitted, searches the whole library. */
  ctsHash?: string;
  title?: string;
  /** Prefills the query, e.g. from the shelf's "Search your notes for" row. Optional. */
  initialQuery?: string;
  onJumpToBlock: (ctsHash: string, blockIndex: number) => void;
}

function renderSnippet(snippet: string) {
  const parts = snippet.split(/(<<.*?>>)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('<<') && part.endsWith('>>')) {
      return (
        <mark
          key={idx}
          className="rounded px-0.5 font-semibold"
          style={{
            backgroundColor: 'var(--reader-highlight, #FDE68A)',
            color: 'var(--reader-text, #1C1917)',
          }}
        >
          {part.slice(2, -2)}
        </mark>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function SearchSheet({
  open,
  onClose,
  ctsHash,
  title,
  initialQuery,
  onJumpToBlock,
}: SearchSheetProps) {
  const [query, setQuery] = useState(initialQuery ?? '');
  // Each time the sheet opens, start from the query it was given.
  useEffect(() => {
    if (open) setQuery(initialQuery ?? '');
  }, [open, initialQuery]);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSearching(true);
      const viewerIds = [getClientUserId(), ...getOwnUserIds()];
      void storageClient
        .searchLibrary({
          query: trimmed,
          cts_hash: ctsHash,
          limit: 25,
          viewer_ids: viewerIds,
        })
        .then((res) => {
          if (!cancelled) setHits(res);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, ctsHash]);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={title ?? (ctsHash ? 'Search in book' : 'Search library & notes')}
    >
      <div className="space-y-3">
        <input
          type="search"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search passages, highlights, notes, transcripts…"
          aria-label="Search query"
          style={{
            backgroundColor: 'var(--reader-bg, #FAF8F5)',
            borderColor: 'var(--reader-border, #E7E5E4)',
            color: 'var(--reader-text, #1C1917)',
          }}
          className="min-h-[44px] w-full rounded-xl border px-3.5 text-sm"
        />

        {searching && (
          <p style={{ color: 'var(--reader-muted, #78716C)' }} className="text-xs">
            Searching…
          </p>
        )}

        {!searching && query.trim() && hits.length === 0 && (
          <p style={{ color: 'var(--reader-muted, #78716C)' }} className="py-4 text-center text-xs">
            No matching passages or notes found.
          </p>
        )}

        <div className="space-y-2">
          {hits.map((hit, idx) => (
            <button
              key={`${hit.kind}-${hit.cts_hash}-${hit.block_index}-${hit.annotation_id ?? idx}`}
              type="button"
              onClick={() => {
                onJumpToBlock(hit.cts_hash, hit.block_index);
                onClose();
              }}
              style={{
                backgroundColor: 'var(--reader-surface, #FFFFFF)',
                borderColor: 'var(--reader-border, #E7E5E4)',
                color: 'var(--reader-text, #1C1917)',
              }}
              className="w-full rounded-xl border p-3 text-left transition-transform active:scale-[0.99] cursor-pointer space-y-1"
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold truncate">{hit.doc_title}</span>
                <span
                  style={{ color: 'var(--reader-muted, #78716C)' }}
                  className="shrink-0 rounded-full border px-2 py-0.5 capitalize"
                >
                  {hit.kind === 'note' ? 'Note' : `Ch. ${(hit.chapter_index ?? 0) + 1}`}
                </span>
              </div>
              <p className="text-xs leading-relaxed opacity-90">{renderSnippet(hit.snippet)}</p>
            </button>
          ))}
        </div>
      </div>
    </BottomSheet>
  );
}
