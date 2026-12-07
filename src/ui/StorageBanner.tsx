import type { StorageReason } from '../workers/rpcTypes';

export const LOCKED_MESSAGE =
  'Marge is already open in another tab. Close the other tab and retry so your books and notes are saved.';
export const UNAVAILABLE_MESSAGE =
  "Local storage is unavailable in this browser context. Changes in this session won't be saved.";

interface StorageBannerProps {
  reason?: StorageReason;
  retrying: boolean;
  onRetry: () => void;
}

/**
 * Stays up for as long as nothing can be saved, so it has no dismiss button.
 * It sits on the shelf, which is always light, so it ignores the reader theme.
 */
export function StorageBanner({ reason, retrying, onRetry }: StorageBannerProps) {
  return (
    <div role="alert" className="border-b border-amber-300 bg-amber-50 text-stone-900">
      <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-2.5 sm:px-6">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-amber-700" />
        <p className="flex-1 text-sm leading-snug">
          {reason === 'locked_by_another_tab' ? LOCKED_MESSAGE : UNAVAILABLE_MESSAGE}
        </p>
        <button
          type="button"
          disabled={retrying}
          onClick={onRetry}
          // The global focus ring takes its colour from this variable.
          className="min-h-[44px] shrink-0 rounded-xl border border-amber-800 bg-white px-4 text-sm font-semibold text-amber-900 [--reader-accent:#92400e] hover:bg-amber-100 disabled:opacity-60 cursor-pointer"
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      </div>
    </div>
  );
}
