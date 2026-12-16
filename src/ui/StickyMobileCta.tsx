import { BookOpen } from 'lucide-react';

interface StickyMobileCtaProps {
  visible: boolean;
  loadingSample: boolean;
  onTrySampleBook: () => void;
}

/** Thumb-reach call to action on phones, shown once the hero button has scrolled away. */
export function StickyMobileCta({ visible, loadingSample, onTrySampleBook }: StickyMobileCtaProps) {
  return (
    <div
      aria-hidden={!visible}
      className={`fixed inset-x-0 bottom-0 z-40 border-t border-[#E5DFD5] bg-[#FAF8F5]/95 px-4 pt-3 backdrop-blur transition-transform duration-200 md:hidden ${
        visible ? 'translate-y-0' : 'translate-y-full'
      }`}
      style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
    >
      <button
        type="button"
        tabIndex={visible ? 0 : -1}
        disabled={loadingSample}
        onClick={onTrySampleBook}
        className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-lg bg-[#1C1917] px-5 py-3 text-[15px] font-medium text-[#FAF8F5] active:scale-[0.99] disabled:opacity-60 cursor-pointer"
      >
        <BookOpen className="h-4 w-4" aria-hidden="true" />
        <span>{loadingSample ? 'Opening Chapter I...' : 'Read Chapter I free'}</span>
      </button>
    </div>
  );
}
