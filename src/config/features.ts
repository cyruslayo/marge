// Parked features (Simplicity audit, December 2026).
// The code stays; a false flag hides the feature's entry points.
export type FeatureName =
  | 'authorBeta'
  | 'editionsMarketplace'
  | 'liveStage'
  | 'chapterLounge'
  | 'checkpoints'
  | 'pulseAnalytics'
  | 'captureAnywhere'
  | 'resurfacing'
  | 'discoverClubs'
  | 'smartSearch'
  | 'circleRhythmSchedule';

export const FEATURES: Readonly<Record<FeatureName, boolean>> = {
  authorBeta: false,
  editionsMarketplace: false,
  liveStage: false,
  chapterLounge: false,
  checkpoints: false,
  pulseAnalytics: false,
  captureAnywhere: false,
  resurfacing: false,
  discoverClubs: false,
  smartSearch: false,
  circleRhythmSchedule: false,
};
