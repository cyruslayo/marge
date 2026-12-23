import { useCoverUrl } from './useCoverUrl';

/** Muted, earthy tones that keep white type readable. */
const PALETTE = [
  '#7c4a3a',
  '#3f5b4c',
  '#4a4f6b',
  '#8a6a2f',
  '#5b3f5e',
  '#2f5561',
  '#6b4f3a',
  '#56633a',
];

/** Same hash, same colour, on every device and every visit. */
export function coverColorFor(ctsHash: string): string {
  let hash = 0;
  for (let i = 0; i < ctsHash.length; i++) {
    hash = (hash * 31 + ctsHash.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

interface BookCoverProps {
  ctsHash: string;
  title: string;
  author?: string | null;
  coverAssetId?: string | null;
  /** A picture already in hand, for a book that is not on this device. */
  coverUrl?: string;
  /** Sizing comes from the caller, e.g. "w-16 sm:w-20". */
  className?: string;
}

export function BookCover({
  ctsHash,
  title,
  author,
  coverAssetId,
  coverUrl,
  className = '',
}: BookCoverProps) {
  const stored = useCoverUrl(ctsHash, coverUrl ? null : coverAssetId);
  const url = coverUrl ?? stored;
  const base = `aspect-[2/3] shrink-0 overflow-hidden rounded-lg shadow-xs ${className}`;

  if (url) {
    return <img src={url} alt={`Cover of ${title}`} className={`${base} object-cover`} />;
  }

  return (
    <div
      role="img"
      aria-label={`Cover of ${title}`}
      style={{ backgroundColor: coverColorFor(ctsHash) }}
      // Type scales with the cover's own width (container query units), so long titles
      // wrap instead of being clipped on small list/hero covers.
      className={`${base} [container-type:inline-size]`}
    >
      <div className="flex h-full w-full flex-col justify-between p-[9cqw] text-white">
      <p
        lang="en"
        className="marge-serif line-clamp-5 text-[12cqw] font-semibold leading-[1.1] [overflow-wrap:anywhere] [hyphens:auto]"
      >
        {title}
      </p>
      {author && (
        <p className="line-clamp-2 text-[9cqw] leading-snug text-white/80 [overflow-wrap:anywhere]">
          {author}
        </p>
      )}
      </div>
    </div>
  );
}
