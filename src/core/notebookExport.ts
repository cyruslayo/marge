import type { HighlightColor } from './types';

/**
 * A note as the exporters need it. The notebook maps its visible annotations into this shape,
 * which keeps the exporters free of storage, chapter lookups, and React.
 */
export interface NotebookExportNote {
  /** Chapter title, or any human-readable group name. */
  chapter: string;
  type: 'highlight' | 'comment' | 'voice' | 'scribble';
  color?: HighlightColor | string | null;
  /** The passage the note is attached to. */
  quote: string;
  /** The margin note itself. */
  note?: string | null;
  /** Voice memo transcript, when one was recorded. */
  transcript?: string | null;
  created_at: number;
}

const COLOR_BADGES: Record<string, { emoji: string; label: string }> = {
  amber: { emoji: '🟡', label: 'Amber' },
  sage: { emoji: '🟢', label: 'Sage' },
  sky: { emoji: '🔵', label: 'Sky' },
  rose: { emoji: '🔴', label: 'Rose' },
  lavender: { emoji: '🟣', label: 'Lavender' },
};

function colorInfo(color: string | null | undefined): { emoji: string; label: string } {
  if (!color) return { emoji: '⚪', label: 'Unmarked' };
  return COLOR_BADGES[color] ?? { emoji: '⚪', label: color };
}

function typeLabel(type: NotebookExportNote['type']): string {
  switch (type) {
    case 'highlight':
      return 'Highlight';
    case 'comment':
      return 'Note';
    case 'voice':
      return 'Voice memo';
    case 'scribble':
      return 'Scribble';
  }
}

function chapterOf(note: NotebookExportNote): string {
  return note.chapter.trim() || 'Uncategorized';
}

function groupByChapter(notes: NotebookExportNote[]): Array<[string, NotebookExportNote[]]> {
  const groups = new Map<string, NotebookExportNote[]>();
  for (const note of notes) {
    const chapter = chapterOf(note);
    const list = groups.get(chapter) ?? [];
    list.push(note);
    groups.set(chapter, list);
  }
  return [...groups.entries()];
}

function isoDate(millis: number): string {
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/** YAML double-quoted scalar. Newlines and quotes are escaped, not left to break the block. */
function yamlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
}

/** Quote every line of a passage so a multi-paragraph selection stays a blockquote. */
function blockquote(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'));
}

/**
 * Obsidian/Notion-ready Markdown: YAML frontmatter, chapters, colour badges, quoted passages,
 * margin notes, and voice transcripts.
 */
export function exportNotebookMarkdown(
  bookTitle: string,
  author: string | null | undefined,
  notes: NotebookExportNote[]
): string {
  const exportedAt = new Date().toISOString();
  const lines: string[] = [
    '---',
    `title: ${yamlString(bookTitle)}`,
    `author: ${yamlString(author ?? '')}`,
    `exported_at: ${exportedAt}`,
    `note_count: ${notes.length}`,
    '---',
    '',
    `# ${bookTitle || 'Reading notes'}`,
    '',
  ];

  if (author) lines.push(`*by ${author}*`, '');
  lines.push(`Exported ${exportedAt} · ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`, '');

  if (notes.length === 0) {
    lines.push('_No notes to export._', '');
    return lines.join('\n');
  }

  for (const [chapter, chapterNotes] of groupByChapter(notes)) {
    lines.push(`## ${chapter}`, '');
    for (const note of chapterNotes) {
      const color = colorInfo(note.color);
      lines.push(
        `**${typeLabel(note.type)}** · ${color.emoji} ${color.label} · ${isoDate(note.created_at)}`,
        ''
      );
      lines.push(...blockquote(note.quote || '—'), '');
      if (note.note?.trim()) lines.push(note.note.trim(), '');
      if (note.transcript?.trim()) {
        lines.push('**Voice transcript**', '');
        lines.push(...blockquote(note.transcript.trim()), '');
      }
    }
  }

  return lines.join('\n');
}

/** RFC-4180 cell: quote when the value contains a comma, quote, CR, or LF. */
function csvCell(value: unknown): string {
  const text = value == null ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** A spreadsheet export with one row per note. The caller supplies the book title in the filename. */
export function exportNotebookCsv(bookTitle: string, notes: NotebookExportNote[]): string {
  void bookTitle;
  const rows = [['chapter', 'type', 'color', 'quote', 'note', 'transcript', 'created_at']];
  for (const note of notes) {
    rows.push([
      chapterOf(note),
      typeLabel(note.type),
      note.color ?? '',
      note.quote ?? '',
      note.note ?? '',
      note.transcript ?? '',
      isoDate(note.created_at),
    ]);
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlText(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, '<br>');
}

const STUDY_GUIDE_STYLES = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #FAF8F4;
    color: #1C1917;
    font-family: Georgia, 'Iowan Old Style', 'Palatino Linotype', 'Book Antiqua', serif;
    line-height: 1.65;
  }
  .page { max-width: 46rem; margin: 0 auto; padding: 3rem 1.5rem 5rem; }
  h1, h2 { font-family: Georgia, 'Iowan Old Style', 'Palatino Linotype', serif; line-height: 1.2; }
  h1 { font-size: 2rem; margin: 0 0 .35rem; }
  h2 { font-size: 1.15rem; margin: 2.5rem 0 .9rem; padding-bottom: .35rem; border-bottom: 1px solid #E7E5E4; }
  .byline { color: #78716C; margin: 0 0 1.5rem; font-style: italic; }
  .summary { color: #78716C; font-size: .85rem; margin-bottom: 2rem; }
  .note { border: 1px solid #E7E5E4; background: #FFFDF9; border-radius: .75rem; padding: 1rem 1.1rem; margin: 0 0 1rem; break-inside: avoid; }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; font-family: system-ui, sans-serif; font-size: .72rem; letter-spacing: .03em; text-transform: uppercase; color: #78716C; margin-bottom: .6rem; }
  .badge { display: inline-flex; align-items: center; gap: .3rem; border-radius: 999px; padding: .1rem .5rem; background: #F5F5F4; color: #44403C; }
  blockquote { margin: .2rem 0 .8rem; padding: .15rem 0 .15rem .9rem; border-left: 3px solid #C7B299; color: #57534E; font-style: italic; }
  blockquote p { margin: 0; }
  .margin-note { margin: .5rem 0 0; }
  .transcript { margin: .75rem 0 0; padding-top: .6rem; border-top: 1px dashed #E7E5E4; font-size: .92rem; }
  .transcript strong { font-family: system-ui, sans-serif; font-size: .72rem; letter-spacing: .04em; text-transform: uppercase; color: #78716C; }
  .empty { color: #78716C; font-style: italic; }
  .print-bar { position: sticky; top: 0; z-index: 2; display: flex; justify-content: flex-end; padding: .75rem 1.5rem; background: rgba(250, 248, 244, .92); backdrop-filter: blur(6px); border-bottom: 1px solid #E7E5E4; }
  .print-button { min-height: 2.5rem; border: 0; border-radius: .65rem; background: #1C1917; color: #FAFAF9; padding: 0 1rem; font: 600 .85rem system-ui, sans-serif; cursor: pointer; }
  .print-button:hover { background: #292524; }
  @media print {
    :root { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { background: #FFF; }
    .page { max-width: none; padding: 0; }
    .print-bar { display: none; }
    .note { border-color: #D6D3D1; background: #FFF; }
    h2 { break-after: avoid; }
    a { color: inherit; text-decoration: none; }
    @page { margin: 18mm 16mm; }
  }
`;

/** A self-contained, print-optimised study guide. Every piece of note text is escaped. */
export function exportStudyGuideHtml(
  bookTitle: string,
  author: string | null | undefined,
  notes: NotebookExportNote[]
): string {
  const exportedAt = new Date().toISOString();
  const title = bookTitle.trim() || 'Reading notes';
  const sections: string[] = [];

  if (notes.length === 0) {
    sections.push('<p class="empty">No notes to export.</p>');
  } else {
    for (const [chapter, chapterNotes] of groupByChapter(notes)) {
      const cards = chapterNotes.map((note) => {
        const color = colorInfo(note.color);
        const parts: string[] = [
          `<article class="note">`,
          `<div class="meta">`,
          `<span>${escapeHtml(typeLabel(note.type))}</span>`,
          `<span class="badge"><span aria-hidden="true">${color.emoji}</span>${escapeHtml(color.label)}</span>`,
          `<span>${escapeHtml(isoDate(note.created_at))}</span>`,
          `</div>`,
          `<blockquote><p>${htmlText(note.quote || '—')}</p></blockquote>`,
        ];
        if (note.note?.trim()) {
          parts.push(`<p class="margin-note">${htmlText(note.note.trim())}</p>`);
        }
        if (note.transcript?.trim()) {
          parts.push(
            `<div class="transcript"><strong>Voice transcript</strong><p>${htmlText(
              note.transcript.trim()
            )}</p></div>`
          );
        }
        parts.push('</article>');
        return parts.join('');
      });
      sections.push(
        `<section><h2>${escapeHtml(chapter)}</h2>${cards.join('')}</section>`
      );
    }
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Study Guide</title>
<style>${STUDY_GUIDE_STYLES}</style>
</head>
<body>
<div class="print-bar"><button type="button" class="print-button" onclick="window.print()">Print / Save as PDF</button></div>
<main class="page">
<h1>${escapeHtml(title)}</h1>
${author ? `<p class="byline">by ${escapeHtml(author)}</p>` : ''}
<p class="summary">Study guide · ${notes.length} ${notes.length === 1 ? 'note' : 'notes'} · exported ${escapeHtml(exportedAt)}</p>
${sections.join('\n')}
</main>
</body>
</html>
`;
}
