import { useEffect, useRef, useState } from 'react';
import { Menu, X } from 'lucide-react';
import { runCompositorWaapi } from './animeMotion';
import { ANIME_PAPER_EASE, ANIME_PAPER_EXIT_EASE, ANIME_TIMING_MS } from './landingParallax';
import { useDeviceMotionProfile } from './useParallaxSection';

interface LandingNavProps {
  loadingSample: boolean;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
  onNavigateSection: (sectionId: string) => void;
}

const NAV_LINKS = [
  { id: 'how', label: 'How it works' },
  { id: 'spoiler-shield', label: 'Spoiler Shield' },
  { id: 'inside-marge', label: 'Features' },
  { id: 'faq', label: 'FAQ' },
] as const;

export function LandingNav({
  loadingSample,
  onOpenLibrary,
  onTrySampleBook,
  onNavigateSection,
}: LandingNavProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const { reducedMotion } = useDeviceMotionProfile();
  const drawerRef = useRef<HTMLElement | null>(null);
  const hasMountedRef = useRef(false);

  useEffect(() => {
    const drawer = drawerRef.current;
    if (!drawer) return;

    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      drawer.style.opacity = '0';
      drawer.style.transform = 'translate3d(0px, -6px, 0px)';
      drawer.style.pointerEvents = 'none';
      return;
    }

    drawer.style.pointerEvents = mobileOpen ? 'auto' : 'none';

    const anim = runCompositorWaapi(
      drawer,
      mobileOpen
        ? {
            opacity: [0, 1],
            transform: ['translate3d(0px, -6px, 0px)', 'translate3d(0px, 0px, 0px)'],
            duration: Math.round(ANIME_TIMING_MS.enter * 0.7),
            ease: ANIME_PAPER_EASE,
          }
        : {
            opacity: 0,
            transform: 'translate3d(0px, -4px, 0px)',
            duration: ANIME_TIMING_MS.exit,
            ease: ANIME_PAPER_EXIT_EASE,
          },
      reducedMotion
    );

    return () => {
      anim?.cancel();
    };
  }, [mobileOpen, reducedMotion]);

  const handleLinkClick = (sectionId: string) => {
    setMobileOpen(false);
    onNavigateSection(sectionId);
  };

  return (
    <header className="sticky top-0 z-30 safe-top border-b border-[#E5DFD5] bg-[#FAF8F5]">
      <div className="mx-auto flex h-14 max-w-[1200px] items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          className="marge-font-source-serif text-2xl font-semibold tracking-tight text-[#1C1917] whitespace-nowrap shrink-0"
        >
          Marge
        </a>

        <nav
          aria-label="Landing page sections"
          className="hidden md:flex items-center gap-8 text-sm font-medium text-[#6B645F]"
        >
          {NAV_LINKS.map((link) => (
            <a
              key={link.id}
              href={`#${link.id}`}
              onClick={(e) => {
                e.preventDefault();
                handleLinkClick(link.id);
              }}
              className="whitespace-nowrap shrink-0 py-1 transition-colors duration-150 hover:text-[#1C1917] hover:underline hover:decoration-[#B45309]/60 hover:underline-offset-4"
            >
              {link.label}
            </a>
          ))}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenLibrary}
            className="hidden lg:inline-flex min-h-[40px] items-center rounded-lg px-3 py-2 text-sm font-medium text-[#6B645F] transition-colors duration-150 hover:text-[#1C1917] whitespace-nowrap shrink-0 cursor-pointer"
          >
            Open your shelf
          </button>
          <button
            type="button"
            disabled={loadingSample}
            onClick={onTrySampleBook}
            className="min-h-[40px] rounded-lg bg-[#1C1917] px-4 py-2 text-sm font-medium text-[#FAF8F5] transition-colors duration-150 hover:bg-[#332E2A] active:scale-[0.98] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {loadingSample ? 'Opening…' : 'Read Chapter I free'}
          </button>
          <button
            type="button"
            onClick={() => setMobileOpen((open) => !open)}
            aria-label={mobileOpen ? 'Close section menu' : 'Open section menu'}
            aria-expanded={mobileOpen}
            className="flex md:hidden min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-[#1C1917] transition-colors hover:bg-[#F3EFEA] cursor-pointer"
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      <nav
        ref={drawerRef}
        aria-label="Mobile sections"
        aria-hidden={!mobileOpen}
        data-open={mobileOpen ? 'true' : 'false'}
        className="absolute left-0 right-0 top-full border-b border-[#E5DFD5] bg-[#FAF8F5] px-4 py-3 shadow-[0_14px_28px_-18px_rgba(28,25,23,0.22)] md:hidden"
        style={{ opacity: 0, pointerEvents: 'none', transform: 'translate3d(0px, -6px, 0px)' }}
      >
        <div className="flex flex-col gap-1">
          {NAV_LINKS.map((link) => (
            <a
              key={link.id}
              href={`#${link.id}`}
              tabIndex={mobileOpen ? 0 : -1}
              onClick={(e) => {
                e.preventDefault();
                handleLinkClick(link.id);
              }}
              className="flex min-h-[44px] items-center rounded-lg px-3 text-sm font-medium text-[#1C1917] hover:bg-[#F3EFEA]"
            >
              {link.label}
            </a>
          ))}
        </div>
      </nav>
    </header>
  );
}
