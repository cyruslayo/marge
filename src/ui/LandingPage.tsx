import { useCallback, useEffect, useState } from 'react';
import { GettingStartedFooter } from './GettingStartedFooter';
import { InsideMargeSection } from './InsideMargeSection';
import { InteractiveSolutionsSection } from './InteractiveSolutionsSection';
import { LandingFaq } from './LandingFaq';
import { LandingNav } from './LandingNav';
import { LandingStory } from './LandingStory';
import { scrollBehavior } from './motion';
import { ParallaxHero } from './ParallaxHero';
import { StickyMobileCta } from './StickyMobileCta';

interface LandingPageProps {
  bookCount: number;
  onOpenLibrary: () => void;
  onTrySampleBook: () => Promise<void>;
}

export function LandingPage({
  bookCount,
  onOpenLibrary,
  onTrySampleBook,
}: LandingPageProps) {
  const [loadingSample, setLoadingSample] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [heroVisible, setHeroVisible] = useState(true);
  const [closingVisible, setClosingVisible] = useState(false);

  // The sticky phone CTA shows only between the hero and the closing call to action.
  useEffect(() => {
    if (typeof IntersectionObserver !== 'function') return;
    const watch = (id: string, set: (visible: boolean) => void) => {
      const el = document.getElementById(id);
      if (!el) return null;
      const observer = new IntersectionObserver(
        (entries) => entries.forEach((entry) => set(entry.isIntersecting)),
        { threshold: 0.05 }
      );
      observer.observe(el);
      return observer;
    };
    const heroObserver = watch('top', setHeroVisible);
    const closingObserver = watch('closing-cta', setClosingVisible);
    return () => {
      heroObserver?.disconnect();
      closingObserver?.disconnect();
    };
  }, []);

  const handleNavigateSection = useCallback((sectionId: string) => {
    const target = document.getElementById(sectionId);
    if (!target) return;
    target.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  }, []);

  const handleTrySample = useCallback(async () => {
    if (loadingSample) return;
    setLoadingSample(true);
    setSampleError(null);
    try {
      await onTrySampleBook();
    } catch (err) {
      setSampleError(
        err instanceof Error ? err.message : 'Unable to open the sample book right now.'
      );
    } finally {
      setLoadingSample(false);
    }
  }, [loadingSample, onTrySampleBook]);

  return (
    <div className="marge-theme-paper marge-font-atkinson min-h-dvh bg-[#FAF8F5] text-[#1C1917]">
      <LandingNav
        loadingSample={loadingSample}
        onOpenLibrary={onOpenLibrary}
        onTrySampleBook={() => void handleTrySample()}
        onNavigateSection={handleNavigateSection}
      />
      <main>
        <ParallaxHero
          bookCount={bookCount}
          loadingSample={loadingSample}
          sampleError={sampleError}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
          onScrollToStory={() => handleNavigateSection('problem')}
        />
        <LandingStory
          loadingSample={loadingSample}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
        />
        <InteractiveSolutionsSection />
        <InsideMargeSection
          loadingSample={loadingSample}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
        />
        <LandingFaq />
        <GettingStartedFooter
          loadingSample={loadingSample}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
          onNavigateSection={handleNavigateSection}
        />
      </main>
      <StickyMobileCta
        visible={!heroVisible && !closingVisible}
        loadingSample={loadingSample}
        onTrySampleBook={() => void handleTrySample()}
      />
    </div>
  );
}
