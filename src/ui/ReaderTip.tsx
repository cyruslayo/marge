import type { ReaderReadingMode } from './readerPrefs';

function hasMouse(): boolean {
  return Boolean(window.matchMedia?.('(hover: hover) and (pointer: fine)').matches);
}

function tipFor(mode: ReaderReadingMode): string {
  if (mode === 'paginated') {
    return hasMouse()
      ? 'Scroll, or press Space or an arrow key, to turn the page. Click the middle for the bars, or drag across a phrase to annotate.'
      : 'Swipe or tap an edge to turn the page. Tap the middle for the bars, or hold a phrase to annotate.';
  }
  return hasMouse()
    ? 'Drag across a phrase to annotate, or click the page for the bars. Scroll past the end for the next chapter.'
    : 'Hold a phrase to annotate, or tap the page for the bars. Scroll past the end for the next chapter.';
}

/** The first-time tip. It sits below the book's text, in the room read-aloud's bar also uses. */
export function ReaderTip({ mode, onDismiss }: { mode: ReaderReadingMode; onDismiss: () => void }) {
  return (
    <div
      role="note"
      data-interactive="true"
      style={{
        bottom: 'calc(2rem + env(safe-area-inset-bottom, 0px))',
        backgroundColor: 'var(--reader-surface)',
        borderColor: 'var(--reader-border)',
        color: 'var(--reader-muted)',
      }}
      className="fixed inset-x-3 z-20 mx-auto flex max-w-xl items-center justify-between gap-1 rounded-2xl border py-1 pl-3.5 pr-1 text-xs leading-snug"
    >
      <span>{tipFor(mode)}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss tip"
        className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl opacity-70 hover:opacity-100 active:scale-95 cursor-pointer"
      >
        ✕
      </button>
    </div>
  );
}
