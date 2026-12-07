import { useEffect, useRef } from 'react';
import { useFocusTrap } from './useFocusTrap';

interface ImageLightboxProps {
  src: string | null;
  alt: string;
  caption?: string;
  onClose: () => void;
}

export function ImageLightbox({ src, alt, caption, onClose }: ImageLightboxProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(Boolean(src), dialogRef);

  useEffect(() => {
    if (!src) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [src, onClose]);

  if (!src) return null;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={alt || 'Image preview'}
      data-interactive="true"
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-stone-950/92 p-4 safe-top safe-bottom backdrop-blur-sm animate-fade-in"
      onClick={onClose}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close image preview"
        className="absolute right-4 top-4 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-white/15 text-white transition-transform duration-100 active:scale-95 cursor-pointer"
      >
        <svg viewBox="0 0 20 20" className="h-5 w-5 stroke-current" fill="none" strokeWidth="1.8">
          <path d="M5 5l10 10M15 5L5 15" strokeLinecap="round" />
        </svg>
      </button>

      <div
        className="flex max-h-[82dvh] max-w-full flex-col items-center gap-3"
        onClick={(e) => e.stopPropagation()}
      >
        <img
          src={src}
          alt={alt}
          className="max-h-[75dvh] max-w-full rounded-xl object-contain shadow-2xl"
        />
        {(caption || alt) && (
          <p className="max-w-lg text-center text-xs leading-relaxed text-stone-300">
            {caption || alt}
          </p>
        )}
      </div>
    </div>
  );
}
