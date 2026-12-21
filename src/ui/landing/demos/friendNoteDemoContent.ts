// Copy for the friend-note demo. Sample text from "The Glass Archipelago", Chapter I (src/ui/sampleBook.ts).
// Paragraphs are real and unused by the hero demo (which shows paragraphs two to four).
// Do not import from src/ui/sampleBook.ts: this demo is a fixed, scripted excerpt.

export const FRIEND_NOTE_DEMO_BOOK_LINE = 'The Glass Archipelago · Chapter I';

export const FRIEND_NOTE_DEMO_PARAGRAPHS = {
  p1: 'At low tide the causeway between the two sea-stacks emerged like a spine of wet slate, and every lantern along the harbor wall seemed to lean toward the open water.',
  p2: 'She unrolled the vellum ledger across the cedar table and traced the margin notes left by her grandfather three decades earlier in faded iron-gall ink.',
  p3: 'Before midnight, the bell at the breakwater struck twice\u2014a signal that the courier skiff had crossed the outer shoals despite the rising swell.',
} as const;

/** Phrases the scripted demo marks. Each occurs exactly once in its paragraph. */
export const FRIEND_NOTE_DEMO_PHRASES = {
  /** Clara's rose mark, in paragraph two. */
  claraAnchor: 'traced the margin notes left by her grandfather',
  /** Marcus's sky mark, in paragraph three. */
  marcusAnchor: 'the courier skiff had crossed the outer shoals',
} as const;

export const FRIEND_NOTE_DEMO_NOTES = {
  clara: {
    author: 'Clara',
    type: 'Comment',
    time: '09:38',
    body: "I gasped here. Don't skip ahead to the north pier.",
  },
  marcus: {
    author: 'Marcus',
    type: 'Voice',
    time: '09:41',
    duration: '0:07',
  },
} as const;

export const FRIEND_NOTE_DEMO_CAPTION = 'Sample notes from The Glass Archipelago.';

export const FRIEND_NOTE_DEMO_LABEL =
  "Sample Marge reader: as you read past a line, a friend's note appears beside it, then a short voice note plays.";
