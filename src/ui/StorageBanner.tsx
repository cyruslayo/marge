import type { StorageReason } from '../workers/rpcTypes';
import { loadReaderPrefs } from './readerPrefs';

export const LOCKED_MESSAGE =
  'Marge is already open in another tab. Close the other tab and retry so your books and notes are saved.';
export const UNAVAILABLE_MESSAGE =
  "Local storage is unavailable in this browser context. Changes in this session won't be saved.";

interface StorageBannerProps {
  reason?: StorageReason;
  retrying: boolean;
  onRetry: () => void;
}

/** Stays up for as long as nothing can be saved, so it has no dismiss button. */
export function StorageBanner({ reason, retrying, onRetry }: StorageBannerProps) {
  return (
    <div className={`marge-theme-${loadReaderPrefs().theme}`}>
      <div
        role="alert"
        style={{
          backgroundColor: 'var(--reader-surface)',
          borderColor: 'var(--reader-border)',
          color: 'var(--reader-text)',
        }}
        className="border-b"
      >
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-2.5 sm:px-6">
          <span
            aria-hidden="true"
            style={{ backgroundColor: 'var(--reader-accent)' }}
            className="h-2 w-2 shrink-0 rounded-full"
          />
          <p className="flex-1 text-sm leading-snug">
            {reason === 'locked_by_another_tab' ? LOCKED_MESSAGE : UNAVAILABLE_MESSAGE}
          </p>
          <button
            type="button"
            disabled={retrying}
            onClick={onRetry}
            style={{ borderColor: 'var(--reader-accent)', color: 'var(--reader-accent)' }}
            className="min-h-[44px] shrink-0 rounded-xl border px-4 text-sm font-semibold marge-hover disabled:opacity-50 cursor-pointer"
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      </div>
    </div>
  );
}
