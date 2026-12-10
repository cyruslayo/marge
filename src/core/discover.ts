/** The categories a host or creator can pick when listing in Discover. */
export const DISCOVER_CATEGORIES = [
  'Fiction',
  'Non-Fiction',
  'Business',
  'Tech',
  'Faith',
  'Classics',
  'Other',
] as const;

export type DiscoverCategory = (typeof DISCOVER_CATEGORIES)[number];

/** Category chips offered in the Discover sheet (All is the unfiltered state). */
export const DISCOVER_FILTER_CATEGORIES: readonly DiscoverCategory[] = [
  'Fiction',
  'Non-Fiction',
  'Business',
  'Tech',
  'Faith',
  'Classics',
];

export function isDiscoverCategory(value: unknown): value is DiscoverCategory {
  return (
    typeof value === 'string' &&
    (DISCOVER_CATEGORIES as readonly string[]).includes(value)
  );
}
