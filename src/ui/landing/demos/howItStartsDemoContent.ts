/** Copy and timings for the "how it starts" demo. Every string here is product UI, copied from the app. */

export const HOW_IT_STARTS_DEMO_LABEL =
  'Sample Marge shelf: you tap Circle on a book, create a reading circle, copy the invite link, and a friend joins.';

export const HOW_IT_STARTS_DEMO_CAPTION = 'Sample circle for The Glass Archipelago.';

export const HOW_IT_STARTS_SHELF_LABEL = 'Your shelf';

/** The sample book on the shelf. Its cover is drawn in CSS (no image asset exists for it). */
export const HOW_IT_STARTS_BOOK = {
  title: 'The Glass Archipelago',
  author: 'Marge Specimen Press',
  progressPct: 12,
  progressLabel: '12% · Read today',
} as const;

/** Plain placeholder books, shown to make the shelf look real. */
export const HOW_IT_STARTS_PLACEHOLDERS = [
  { title: 'Persuasion', author: 'Jane Austen', progressPct: 0, progressLabel: 'Not started' },
  { title: 'The Time Machine', author: 'H. G. Wells', progressPct: 0, progressLabel: 'Not started' },
] as const;

export const HOW_IT_STARTS_SHEET = {
  title: 'Reading Circle & Share',
  subtitle: 'The Glass Archipelago',
  body:
    'Everyone uses their own copy of The Glass Archipelago. A private text fingerprint keeps notes aligned across editions — no book file is uploaded.',
  checkboxLabel: 'End-to-end encrypted Circle',
  checkboxDetail:
    '(the key travels only in the invite link; margin notes are encrypted — the manuscript download and any shared reading time are not)',
  create: 'Create Circle & Get Invite Link',
  badge: 'Book Club',
  inviteIntro: 'Share this invite link with your reading circle:',
  copy: 'Copy',
  copied: 'Copied',
  share: 'Share',
  whatsapp: 'Share to WhatsApp',
  readers: 'READERS',
} as const;

export const HOW_IT_STARTS_ROSTER = {
  host: 'You · Host · Online',
  member: 'Clara · Reader · Online',
  memberInitial: 'C',
} as const;

/** Sample invite token. Not a secret: it only appears in this demo. */
const SAMPLE_INVITE_PATH = '/?join=glass-archipelago-7f3k&t=k2Rx9Qm4';

/** The invite URL, built at runtime from the page's own host (the spec's `${window.location.host}/?join=…`). */
export function buildInviteUrl(host: string): string {
  return `${host}${SAMPLE_INVITE_PATH}`;
}

/** Beat boundaries in ms: beat 1 0–3 s, beat 2 3–7.5 s, beat 3 7.5–10 s, reset 10–11 s. */
export const HOW_IT_STARTS_TIMING = {
  step2: 3000,
  step3: 7500,
  reset: 10000,
  end: 11000,
} as const;
