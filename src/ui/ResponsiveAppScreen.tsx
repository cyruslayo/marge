import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BookOpen } from 'lucide-react';

const DESKTOP_QUERY = '(min-width: 640px)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function useMediaQuery(query: string): boolean {
  const read = () => globalThis.window?.matchMedia?.(query).matches ?? false;
  const [matches, setMatches] = useState(read);
  useEffect(() => {
    const mql = globalThis.window?.matchMedia?.(query);
    if (!mql) return;
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, [query]);
  return matches;
}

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
 * Displays genuine viewport-matched looping Marge demo videos (muted MP4 loops):
 * - Desktop & Tablet (>=640px): 1360×780 wide interactive demo loop
 * - Mobile (<640px): 390×760 portrait interactive demo loop
 * Only the variant for the current viewport is downloaded, and only once the frame is
 * near the viewport (unless `priority`). Playback pauses while it is off screen.
 * Shows the static PNG capture as the poster, and in place of the video when
 * prefers-reduced-motion is enabled.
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
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [nearViewport, setNearViewport] = useState(priority);

  const videoSrc = isDesktop ? desktopSrc : mobileSrc;
  const posterSrc = isDesktop ? desktopReducedSrc : mobileReducedSrc;
  const showStill = reducedMotion && Boolean(posterSrc);

  // Load when the frame comes near the viewport; play only while it is on screen.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || showStill) return;
    // React does not reflect `muted` as an attribute; iOS only autoplays muted video.
    video.muted = true;
    video.defaultMuted = true;
    if (typeof IntersectionObserver !== 'function') {
      setNearViewport(true);
      return;
    }
    const loadObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNearViewport(true);
          loadObserver.disconnect();
        }
      },
      { rootMargin: '300px 0px' }
    );
    const playObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          void video.play().catch(() => {
            // Autoplay can be refused (e.g. Low Power Mode); the poster stays visible.
          });
        } else {
          video.pause();
        }
      }
    });
    loadObserver.observe(video);
    playObserver.observe(video);
    return () => {
      loadObserver.disconnect();
      playObserver.disconnect();
    };
  }, [showStill, videoSrc]);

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
        {failed ? null : showStill ? (
          <img
            src={posterSrc}
            alt={alt}
            loading={priority ? 'eager' : 'lazy'}
            decoding="async"
            fetchPriority={priority ? 'high' : 'auto'}
            onError={() => setFailed(true)}
            className="h-full w-full object-contain bg-[#FAF8F5]"
          />
        ) : (
          <video
            ref={videoRef}
            key={videoSrc}
            src={nearViewport ? videoSrc : undefined}
            poster={nearViewport ? posterSrc : undefined}
            aria-label={alt}
            role="img"
            muted
            loop
            playsInline
            autoPlay={nearViewport}
            preload={priority ? 'auto' : 'none'}
            disablePictureInPicture
            onError={() => setFailed(true)}
            className="h-full w-full object-contain bg-[#FAF8F5]"
          />
        )}
        {failed && (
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
