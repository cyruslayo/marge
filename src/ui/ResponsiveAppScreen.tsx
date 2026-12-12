import { useState, type ReactNode } from 'react';
import { BookOpen } from 'lucide-react';

interface ResponsiveAppScreenProps {
  desktopSrc: string;
  mobileSrc: string;
  desktopReducedSrc?: string;
  mobileReducedSrc?: string;
  alt: string;
  windowTitle: string;
  metaRight?: ReactNode;
  fallbackTitle: string;
  fallbackDetail: string;
  priority?: boolean;
  testId?: string;
}

/**
 * Displays genuine viewport-matched looping Marge demo GIFs:
 * - Desktop & Tablet (>=640px): 1360×780 wide interactive demo loop
 * - Mobile (<640px): 390×760 portrait interactive demo loop
 * Falls back to static PNG captures when prefers-reduced-motion is enabled.
 */
export function ResponsiveAppScreen({
  desktopSrc,
  mobileSrc,
  desktopReducedSrc,
  mobileReducedSrc,
  alt,
  windowTitle,
  metaRight,
  fallbackTitle,
  fallbackDetail,
  priority = false,
  testId,
}: ResponsiveAppScreenProps) {
  const [failed, setFailed] = useState(false);

  return (
    <div
      data-testid={testId}
      className="mx-auto w-full max-w-[348px] sm:max-w-[760px] lg:max-w-none overflow-hidden rounded-[26px] sm:rounded-2xl border border-[#DCD3C5] bg-[#FAF8F5] shadow-[0_24px_56px_-34px_rgba(28,25,23,0.28)]"
    >
      {/* Mobile subtle device header (<640px) */}
      <div className="flex sm:hidden items-center justify-between gap-3 border-b border-[#EAE3D8] bg-[#F3EFEA] px-4 py-2.5 text-[11px] text-[#6B645F]">
        <span className="truncate font-medium text-[#1C1917]">{windowTitle}</span>
        <span className="shrink-0 text-[#B45309]">Mobile demo</span>
      </div>

      {/* Tablet & Desktop app frame header (>=640px) */}
      <div className="hidden sm:flex items-center justify-between gap-4 border-b border-[#EAE3D8] bg-[#F3EFEA] px-5 py-3 text-xs text-[#6B645F]">
        <span className="truncate font-medium text-[#1C1917]">{windowTitle}</span>
        <div className="shrink-0">
          {metaRight ?? (
            <>
              <span className="hidden lg:inline">Interactive demo</span>
              <span className="lg:hidden">Tablet demo</span>
            </>
          )}
        </div>
      </div>

      <div className="relative w-full aspect-[390/760] sm:aspect-[1360/780] bg-[#FAF8F5]">
        {!failed ? (
          <picture className="block h-full w-full">
            {desktopReducedSrc && (
              <source
                media="(prefers-reduced-motion: reduce) and (min-width: 640px)"
                srcSet={desktopReducedSrc}
              />
            )}
            {mobileReducedSrc && (
              <source
                media="(prefers-reduced-motion: reduce)"
                srcSet={mobileReducedSrc}
              />
            )}
            <source media="(min-width: 640px)" srcSet={desktopSrc} />
            <img
              src={mobileSrc}
              alt={alt}
              loading={priority ? 'eager' : 'lazy'}
              decoding="async"
              fetchPriority={priority ? 'high' : 'auto'}
              referrerPolicy="no-referrer"
              onError={() => setFailed(true)}
              className="h-full w-full object-contain bg-[#FAF8F5]"
            />
          </picture>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center bg-[#F3EFEA] p-8 text-center">
            <BookOpen className="h-6 w-6 text-[#B45309]" aria-hidden="true" />
            <p className="marge-font-source-serif mt-3 text-xl font-semibold text-[#1C1917]">
              {fallbackTitle}
            </p>
            <p className="mt-1.5 max-w-md text-sm text-[#5C554F]">{fallbackDetail}</p>
          </div>
        )}
      </div>
    </div>
  );
}
