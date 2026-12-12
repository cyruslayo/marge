import { useCallback, useState } from 'react';
import { GettingStartedFooter } from './GettingStartedFooter';
import { InsideMargeSection } from './InsideMargeSection';
import { InteractiveSolutionsSection } from './InteractiveSolutionsSection';
import { LandingNav } from './LandingNav';
import { scrollBehavior } from './motion';
import { ParallaxHero } from './ParallaxHero';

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
        onOpenLibrary={onOpenLibrary}
        onNavigateSection={handleNavigateSection}
      />
      <main>
        <ParallaxHero
          bookCount={bookCount}
          loadingSample={loadingSample}
          sampleError={sampleError}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
          onScrollToStory={() => handleNavigateSection('inside-marge')}
        />
        <InsideMargeSection
          loadingSample={loadingSample}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
        />
        <InteractiveSolutionsSection />
        <GettingStartedFooter
          loadingSample={loadingSample}
          onOpenLibrary={onOpenLibrary}
          onTrySampleBook={() => void handleTrySample()}
          onNavigateSection={handleNavigateSection}
        />
      </main>
    </div>
  );
}
