import { ArrowRight, BookOpen } from 'lucide-react';

/**
 * Landing-page CTA definitions. Buttons only call the two existing handlers
 * passed down from App: onOpenLibrary and onTrySampleBook.
 */
export interface LandingActionProps {
  bookCount: number;
  loadingSample: boolean;
  onOpenLibrary: () => void;
  onTrySampleBook: () => void;
}

export type LandingCtaKind = 'sample' | 'library';

export interface LandingCta {
  label: string;
  kind: LandingCtaKind;
  onClick: () => void;
  disabled: boolean;
  busy: boolean;
}

export const LANDING_CTA_LABELS = {
  navSample: 'Open Chapter I',
  navLibrary: 'Open your library',
  sample: 'Open Chapter I \u2014 no account',
  shelf: 'Open your shelf',
  library: 'Open your library',
} as const;

function sampleCta(props: LandingActionProps): LandingCta {
  return {
    label: LANDING_CTA_LABELS.sample,
    kind: 'sample',
    onClick: props.onTrySampleBook,
    disabled: props.loadingSample,
    busy: props.loadingSample,
  };
}

function libraryCta(props: LandingActionProps): LandingCta {
  return {
    label: LANDING_CTA_LABELS.library,
    kind: 'library',
    onClick: props.onOpenLibrary,
    disabled: false,
    busy: false,
  };
}

function shelfCta(props: LandingActionProps): LandingCta {
  return {
    label: LANDING_CTA_LABELS.shelf,
    kind: 'library',
    onClick: props.onOpenLibrary,
    disabled: false,
    busy: false,
  };
}

/** New visitor: sample first, shelf second. Returning reader: library first, sample second. */
export function getLandingCtaPair(props: LandingActionProps): {
  primary: LandingCta;
  secondary: LandingCta;
} {
  if (props.bookCount > 0) {
    return { primary: libraryCta(props), secondary: sampleCta(props) };
  }
  return { primary: sampleCta(props), secondary: shelfCta(props) };
}

export function getNavCta(props: LandingActionProps): LandingCta {
  if (props.bookCount > 0) {
    return {
      label: LANDING_CTA_LABELS.navLibrary,
      kind: 'library',
      onClick: props.onOpenLibrary,
      disabled: false,
      busy: false,
    };
  }
  return {
    label: LANDING_CTA_LABELS.navSample,
    kind: 'sample',
    onClick: props.onTrySampleBook,
    disabled: props.loadingSample,
    busy: props.loadingSample,
  };
}

const BUTTON_BASE =
  'inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium transition-colors duration-150 active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100 cursor-pointer';

const PRIMARY_BUTTON_LIGHT = `${BUTTON_BASE} bg-[#1C1917] text-[#FAF8F5] hover:bg-[#332E2A]`;

const SECONDARY_BUTTON_LIGHT =
  'inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 rounded-lg border border-[#D8CFC2] bg-[#FAF8F5] px-4 py-2.5 text-sm font-medium text-[#1C1917] transition-colors duration-150 hover:border-[#B45309]/50 hover:bg-[#F3EFEA] active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100 cursor-pointer';

/** Dark tone (closing finale): paper primary, outlined paper secondary, amber focus rings. */
const FOCUS_RING_DARK =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#d97706] focus-visible:ring-offset-2 focus-visible:ring-offset-[#2A2236]';

const PRIMARY_BUTTON_DARK = `${BUTTON_BASE} ${FOCUS_RING_DARK} bg-[#FAF8F5] text-[#1C1917] hover:bg-[#F3EFEA]`;

const SECONDARY_BUTTON_DARK = `inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 rounded-lg border border-[rgba(250,248,245,0.35)] bg-transparent px-4 py-2.5 text-sm font-medium text-[#FAF8F5] transition-colors duration-150 hover:border-[rgba(250,248,245,0.6)] hover:bg-[rgba(250,248,245,0.08)] active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100 cursor-pointer ${FOCUS_RING_DARK}`;

export type LandingCtaTone = 'light' | 'dark';

interface LandingCtaButtonsProps extends LandingActionProps {
  /** Prefix for stable test ids: `${prefix}-primary` and `${prefix}-secondary`. */
  prefix: string;
  align?: 'center' | 'start';
  /** Colour tone. Default 'light' keeps every existing use unchanged. */
  tone?: LandingCtaTone;
}

/** The approved CTA pair used by the hero, How it starts, and the closing block. */
export function LandingCtaButtons({
  prefix,
  align = 'center',
  tone = 'light',
  ...actionProps
}: LandingCtaButtonsProps) {
  const { primary, secondary } = getLandingCtaPair(actionProps);
  const alignment = align === 'center' ? 'justify-center' : 'justify-start';
  const dark = tone === 'dark';
  const primaryClass = dark ? PRIMARY_BUTTON_DARK : PRIMARY_BUTTON_LIGHT;
  const secondaryClass = dark ? SECONDARY_BUTTON_DARK : SECONDARY_BUTTON_LIGHT;
  return (
    <div
      className={`flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center ${alignment} gap-3.5`}
    >
      <button
        type="button"
        data-testid={`${prefix}-primary`}
        onClick={primary.onClick}
        disabled={primary.disabled}
        aria-busy={primary.busy || undefined}
        className={primaryClass}
      >
        <span>{primary.label}</span>
        <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-testid={`${prefix}-secondary`}
        onClick={secondary.onClick}
        disabled={secondary.disabled}
        aria-busy={secondary.busy || undefined}
        className={secondaryClass}
      >
        <BookOpen
          className={`h-4 w-4 shrink-0 ${dark ? 'text-[#d97706]' : 'text-[#B45309]'}`}
          aria-hidden="true"
        />
        <span>{secondary.label}</span>
      </button>
    </div>
  );
}
