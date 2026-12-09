import { describe, expect, it } from 'vitest';
import {
  exportNotebookCsv,
  exportNotebookMarkdown,
  exportStudyGuideHtml,
  type NotebookExportNote,
} from './notebookExport';

const NOTES: NotebookExportNote[] = [
  {
    chapter: 'Chapter One',
    type: 'highlight',
    color: 'sage',
    quote: 'The sea was calm.',
    created_at: Date.UTC(2026, 0, 2, 3, 4, 5),
  },
  {
    chapter: 'Chapter One',
    type: 'comment',
    color: 'amber',
    quote: 'A line\nwith a break',
    note: 'A margin thought.',
    created_at: Date.UTC(2026, 0, 2, 4, 0, 0),
  },
  {
    chapter: 'Chapter Two',
    type: 'voice',
    color: 'rose',
    quote: 'Another passage.',
    transcript: 'Spoken aloud on the train.',
    created_at: Date.UTC(2026, 0, 3, 8, 0, 0),
  },
];

describe('notebook markdown export', () => {
  it('writes YAML frontmatter with title, author, exported_at, and note_count', () => {
    const markdown = exportNotebookMarkdown('The Quiet Sea', 'Ada Reader', NOTES);
    expect(markdown.startsWith('---\n')).toBe(true);
    expect(markdown).toContain('title: "The Quiet Sea"');
    expect(markdown).toContain('author: "Ada Reader"');
    expect(markdown).toMatch(/exported_at: \d{4}-\d{2}-\d{2}T/);
    expect(markdown).toContain('note_count: 3');
  });

  it('groups notes by chapter and keeps quotes as blockquotes', () => {
    const markdown = exportNotebookMarkdown('The Quiet Sea', 'Ada Reader', NOTES);
    const one = markdown.indexOf('## Chapter One');
    const two = markdown.indexOf('## Chapter Two');
    expect(one).toBeGreaterThan(-1);
    expect(two).toBeGreaterThan(one);
    expect(markdown).toContain('> The sea was calm.');
    expect(markdown).toContain('> A line\n> with a break');
    expect(markdown).toContain('A margin thought.');
    expect(markdown).toContain('Spoken aloud on the train.');
    expect(markdown).toContain('🟢 Sage');
    expect(markdown).toContain('🔴 Rose');
  });

  it('escapes YAML scalars so a quote in the title cannot break the frontmatter', () => {
    const markdown = exportNotebookMarkdown('A "quoted" title', 'An\\author', []);
    expect(markdown).toContain('title: "A \\"quoted\\" title"');
    expect(markdown).toContain('author: "An\\\\author"');
    expect(markdown).toContain('note_count: 0');
  });
});

describe('notebook CSV export', () => {
  it('has the expected header and one row per note', () => {
    const csv = exportNotebookCsv('The Quiet Sea', NOTES);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('chapter,type,color,quote,note,transcript,created_at');
    expect(lines.filter(Boolean)).toHaveLength(4);
    expect(csv.startsWith('chapter,type,color,quote,note,transcript,created_at\r\n')).toBe(true);
  });

  it('quotes and doubles values containing commas, quotes, or newlines (RFC 4180)', () => {
    const csv = exportNotebookCsv('Book', [
      {
        chapter: 'Chapter, One',
        type: 'comment',
        color: 'amber',
        quote: 'He said "hi", then left',
        note: 'line one\nline two',
        transcript: null,
        created_at: 0,
      },
    ]);
    expect(csv).toContain('"Chapter, One"');
    expect(csv).toContain('"He said ""hi"", then left"');
    expect(csv).toContain('"line one\nline two"');
  });
});

describe('study guide HTML export', () => {
  it('escapes note text and titles against XSS', () => {
    const html = exportStudyGuideHtml('<script>alert(1)</script>', 'A & B', [
      {
        chapter: '<img src=x onerror=alert(2)>',
        type: 'comment',
        color: 'amber',
        quote: '<script>alert("quote")</script>',
        note: "<b onclick='steal()'>note</b>",
        transcript: '<svg onload=alert(3)>',
        created_at: 0,
      },
    ]);

    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain("<b onclick=");
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('A &amp; B');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(html).toContain('&lt;script&gt;alert(&quot;quote&quot;)&lt;/script&gt;');
  });

  it('is self-contained, print-optimised, and offers a print button', () => {
    const html = exportStudyGuideHtml('The Quiet Sea', 'Ada Reader', NOTES);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('@media print');
    expect(html).toContain('window.print()');
    expect(html).toContain('Print / Save as PDF');
    expect(html).toContain('<h2>Chapter One</h2>');
    expect(html).toContain('<h2>Chapter Two</h2>');
    expect(html).toContain('The sea was calm.');
  });
});
