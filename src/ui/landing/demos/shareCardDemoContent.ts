// Copy for the share-card demo. Sample text from "The Glass Archipelago", Chapter II (src/ui/sampleBook.ts).
// Chapter II is unused by the hero demo (Chapter I, paragraphs 1 to 4) and the friend-note demo (Chapter I).
// Do not import from src/ui/sampleBook.ts: this demo is a fixed, scripted excerpt.

export const SHARE_CARD_DEMO_BOOK_LINE = 'The Glass Archipelago · Chapter II';

export const SHARE_CARD_DEMO_PARAGRAPHS = {
  p1: 'Beneath the lighthouse floor lay a vaulted cellar lined with cedar chests, each sealed with beeswax and stamped with the emblem of the glassmakers guild.',
  p2: 'When Maren lifted the lid of the third chest, she found not navigational lenses but forty-two bound notebooks chronicling every sunken bell in the archipelago.',
} as const;

/** The quoted clause. It is the opening of paragraph one, so it stays above the bottom sheet. */
export const SHARE_CARD_DEMO_QUOTE =
  'Beneath the lighthouse floor lay a vaulted cellar lined with cedar chests';

/** Card metadata. The author is the sample book's creator from its OPF metadata (src/ui/sampleBook.ts). */
export const SHARE_CARD_DEMO_BOOK = {
  title: 'The Glass Archipelago',
  author: 'Marge Specimen Press',
} as const;

/** Highlight colour dots, in the product's order. */
export const SHARE_CARD_DEMO_COLOURS = [
  '#d97706',
  '#4f7d5c',
  '#3577a8',
  '#b83b67',
  '#7a63b8',
] as const;

export const SHARE_CARD_DEMO_SHEET = {
  title: 'Share this passage',
  subtitle: 'A margin quote, ready to post',
  rendering: 'Rendering your card…',
  primary: 'Share Image',
  secondary: 'Save PNG',
  size: '1080 × 1920 px · PNG',
} as const;

export const SHARE_CARD_DEMO_CAPTION = 'Sample card made by Marge from The Glass Archipelago.';

export const SHARE_CARD_DEMO_LABEL =
  'Sample Marge reader: you select a line, choose Share image, and Marge makes a clean card with the quote and the book.';
