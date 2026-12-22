import type { ReactionOp } from './reactionCrdt';

/** The five reader highlight inks. Each maps to a theme-aware CSS variable. */
export type HighlightColor = 'amber' | 'sage' | 'sky' | 'rose' | 'lavender';

export const HIGHLIGHT_COLORS: readonly HighlightColor[] = [
  'amber',
  'sage',
  'sky',
  'rose',
  'lavender',
] as const;

export const DEFAULT_HIGHLIGHT_COLOR: HighlightColor = 'amber';

export const HIGHLIGHT_COLOR_LABELS: Record<HighlightColor, string> = {
  amber: 'Amber',
  sage: 'Sage',
  sky: 'Sky',
  rose: 'Rose',
  lavender: 'Lavender',
};

export type BlockKind =
  | 'heading'
  | 'paragraph'
  | 'blockquote'
  | 'list_item'
  | 'scene_break'
  | 'pre'
  | 'image'
  | 'table';

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'code'; text: string }
  | { type: 'sup'; children: InlineNode[] }
  | { type: 'sub'; children: InlineNode[] }
  | { type: 'br' }
  | { type: 'small_caps'; children: InlineNode[] }
  | { type: 'u'; children: InlineNode[] }
  | { type: 's'; children: InlineNode[] }
  | { type: 'span'; lang: string; children: InlineNode[] }
  | {
      type: 'link';
      href: string;
      target_chapter?: number;
      target_anchor?: string;
      target_block?: number;
      /** The publisher marked this link as a note reference. */
      noteref?: boolean;
      /** Key into CanonicalDocument.notes when the target was lifted out of body flow. */
      note_key?: string;
      children: InlineNode[];
    };

/** One level of list nesting, outermost first. */
export interface ListLevel {
  list_id: number;
  ordered: boolean;
  /** Zero-based index of the <li> within its list. */
  item: number;
  start?: number;
}

export interface TableCell {
  inlines: InlineNode[];
  header?: boolean;
  colspan?: number;
  rowspan?: number;
}

export interface TableData {
  headers: TableCell[][];
  rows: TableCell[][];
}

export interface NoteEntry {
  id: string;
  kind: 'footnote' | 'endnote';
  paragraphs: InlineNode[][];
}

export interface TocEntry {
  label: string;
  href: string;
  chapter_index: number;
  anchor_id?: string;
  block_index: number;
  depth: number;
}

export interface AssetMeta {
  id: string;
  opfs_path: string;
  mime_type: string;
  width?: number;
  height?: number;
}

export interface ChapterMeta {
  chapter_index: number;
  title: string;
  start_block: number;
}

export interface CanonicalBlock {
  block_index: number;
  text: string;
  normalized_text: string;
  chapter_index: number;
  kind?: BlockKind;
  heading_level?: number;
  chapter_title?: string;
  inlines?: InlineNode[];
  anchor_ids?: string[];
  /** Set when the block's language differs from the document language. */
  lang?: string;
  list?: ListLevel[];
  /** Ids of the enclosing blockquotes, outermost first. */
  quote?: { path: number[]; attribution?: boolean };
  /** For table blocks, `text` joins cells with a tab and rows with a newline. */
  table?: TableData;
  image?: {
    asset_id: string;
    alt: string;
    caption?: string;
    width?: number;
    height?: number;
  };
}

export const CTS_SCHEMA_VERSION = 2;

export interface CompileDiagnostics {
  spine_items_total: number;
  spine_items_skipped_frontmatter: number;
  spine_items_empty: number;
  untitled_sections: number;
  unresolved_links: number;
  unresolved_toc_entries: number;
  missing_images: number;
}

export interface CanonicalDocument {
  cts_hash: string;
  shingle_signature: number[];
  title: string;
  language?: string;
  author?: string;
  notes?: Record<string, NoteEntry>;
  total_blocks: number;
  blocks: CanonicalBlock[];
  chapters?: ChapterMeta[];
  toc?: TocEntry[];
  assets?: Record<string, AssetMeta>;
  cover_asset_id?: string;
  cts_version?: number;
  diagnostics?: CompileDiagnostics;
}

export interface SyncedAnnotationAnchor {
  source_cts_hash: string;
  block_index: number;
  start_offset: number;
  end_offset: number;
  relative_progress: number;
  exact: string;
  prefix: string;
  suffix: string;
}

export interface Annotation {
  id: string;
  doc_hash: string;
  group_id: string;
  author_id: string;
  type: 'highlight' | 'comment' | 'voice' | 'scribble';
  /** Ink of a highlight, or the margin colour of a comment. Defaults to amber. */
  highlight_color?: HighlightColor;
  anchor: SyncedAnnotationAnchor;
  /**
   * One anchor per further block of a multi-block passage, in reading order; `anchor` covers
   * only the first. Omitted (never empty) for a single-block annotation.
   */
  continuation?: SyncedAnnotationAnchor[];
  /** Signs `continuation`; `signature` covers the first block only, so older apps still verify it. */
  continuation_signature?: string;
  body_text?: string;
  audio_opfs_path?: string;
  audio_remote_url?: string;
  waveform_peaks?: Uint8Array;
  created_at: number;
  parent_id?: string;
  updated_at?: number;
  hlc?: string;
  reactions?: Record<string, string[]>;
  reaction_ops?: ReactionOp[];
  signature?: string;
  signer_public_jwk?: JsonWebKey;
  transcript_text?: string;
  unlock_at_block?: number;
  unlock_chapter_title?: string;
}

/** Where one further block of a passage sits in a local book. */
export interface ResolvedPiece {
  block_index: number;
  start_offset: number;
  end_offset: number;
}

export interface ResolvedAnchor {
  block_index: number;
  start_offset: number;
  end_offset: number;
  status: 'exact' | 'fuzzy' | 'orphaned';
  continuation?: ResolvedPiece[];
}

export interface TextSpan {
  start: number;
  end: number;
  text: string;
  annotation_ids: string[];
}
