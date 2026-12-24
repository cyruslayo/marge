import { useCallback, useState } from 'react';
import { FriendNoteSection } from './FriendNoteSection';
import { HowItStartsSection } from './HowItStartsSection';
import { LandingNav } from './LandingNav';
import { scrollBehavior } from './motion';
import { ParallaxHero } from './ParallaxHero';
import { PrivacyClosingSection } from './PrivacyClosingSection';
import { ShareCardsSection } from './ShareCardsSection';
import './landing.css';

export interface LandingPageProps {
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

  const handleSampleClick = useCallback(() => {
    void handleTrySample();
  }, [handleTrySample]);

  const landingActions = {
    bookCount,
    loadingSample,
    onOpenLibrary,
    onTrySampleBook: handleSampleClick,
  };

  return (
    <div className="marge-theme-paper marge-font-atkinson marge-landing-root min-h-dvh overflow-x-clip bg-[#FAF8F5] text-[#1C1917]">
      <LandingNav
        {...landingActions}
        onNavigateSection={handleNavigateSection}
      />
      <main>
        <ParallaxHero {...landingActions} sampleError={sampleError} />
        <FriendNoteSection />
        <ShareCardsSection />
        <HowItStartsSection {...landingActions} />
        <PrivacyClosingSection {...landingActions} />
      </main>
    </div>
  );
}
