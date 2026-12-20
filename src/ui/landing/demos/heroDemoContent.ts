// Copy for the hero demo. Sample text from "The Glass Archipelago", Chapter I.
// Do not import from src/ui/sampleBook.ts: this demo is a fixed, scripted excerpt.

export const HERO_DEMO_BOOK_LINE = 'The Glass Archipelago · Chapter I';

export const HERO_DEMO_PARAGRAPHS = {
  p1: 'At low tide the causeway between the two sea-stacks emerged like a spine of wet slate, and every lantern along the harbor wall seemed to lean toward the open water.',
  p2: 'Maren carried the brass astrolabe in her coat pocket, wrapped in oiled linen so the salt spray would not pit the vernier scale before she reached the north pier.',
  p3: 'Nobody in the village spoke of the winter charts anymore, yet every fisherman still knew how to read the double reflection on the horizon when the fog began to lift.',
  p4: 'Inside the observatory dome, the chronometer clicked with a dry, unhurried precision that made the storm outside feel like a rumor from another century.',
} as const;

/** Phrases the scripted demo marks, matched exactly inside the paragraphs above. */
export const HERO_DEMO_PHRASES = {
  /** The reader's highlight (amber sweep), then Clara's rose mark lands on the same words. */
  readerHighlight: 'a rumor from another century',
  /** Clara's faint rose mark only. */
  claraMark: 'wrapped in oiled linen so the salt spray would not pit the vernier scale',
  /** Anchor for Marcus's margin note. */
  marcusAnchor: 'the chronometer clicked with a dry, unhurried precision',
} as const;

export const HERO_DEMO_CHIP_TEXT = 'Clara highlighted this too';

export const HERO_DEMO_NOTES = {
  clara: {
    author: 'Clara',
    initial: 'C',
    time: '5h ago',
    body: 'Love this tactile detail—the oiled linen around the brass astrolabe sets the whole mood.',
  },
  marcus: {
    author: 'Marcus',
    initial: 'M',
    body: 'Notice how time inside the dome contrasts with the weather outside. Classic lighthouse motif.',
  },
} as const;

export const HERO_DEMO_CAPTION = 'Sample notes from The Glass Archipelago.';

export const HERO_DEMO_LABEL =
  "Sample demo: a reader highlights a line in The Glass Archipelago and sees that their friend Clara highlighted the same line. Clara's and Marcus's margin notes appear beside the text.";
