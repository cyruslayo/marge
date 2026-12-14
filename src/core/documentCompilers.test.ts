import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { flattenInlineText } from './contentParser';
import {
  compileDocxDocument,
  compilePdfDocument,
  compileTextDocument,
} from './documentCompilers';
import { CTS_SCHEMA_VERSION } from './types';

const encoder = new TextEncoder();

function assertCanonical(doc: Awaited<ReturnType<typeof compileTextDocument>>): void {
  expect(doc.cts_version).toBe(CTS_SCHEMA_VERSION);
  expect(doc.cts_hash).toMatch(/^[0-9a-f]{64}$/);
  expect(doc.shingle_signature).toHaveLength(128);
  expect(doc.total_blocks).toBe(doc.blocks.length);
  expect(doc.chapters?.length).toBeGreaterThan(0);
  expect(doc.toc?.length).toBeGreaterThan(0);
  doc.blocks.forEach((block, index) => {
    expect(block.block_index).toBe(index);
    expect(block.normalized_text).toBeTruthy();
    if (block.inlines) {
      expect(flattenInlineText(block.inlines)).toBe(block.text);
    }
  });
}

const MARKDOWN = `# The Salt Road

An opening paragraph with **strong** words and *soft* emphasis.

## Chapter One

A first chapter paragraph.

> A quoted line with **weight**.
> It continues here.

- First item
- Second item

\`\`\`ts
const tide = 1;
\`\`\`

### A Subsection

1. Ordered one
2. Ordered two

## Chapter Two

The closing paragraph with a [link](https://example.com).
`;

function buildDocx(): Uint8Array {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;
  const packageRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
</w:styles>`;
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter One</w:t></w:r></w:p>
    <w:p><w:r><w:t>First paragraph.</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:t> in text.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Second Chapter</w:t></w:r></w:p>
    <w:p><w:r><w:t>Another paragraph.</w:t></w:r></w:p>
    <w:sectPr/>
  </w:body>
</w:document>`;

  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(packageRels),
    'word/document.xml': strToU8(document),
    'word/_rels/document.xml.rels': strToU8(documentRels),
    'word/styles.xml': strToU8(styles),
  });
}

function buildBlankPdf(): Uint8Array {
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
  ]);
}

function buildTextPdf(): Uint8Array {
  const content = [
    'BT /F1 24 Tf 72 700 Td (Chapter One) Tj ET',
    'BT /F1 11 Tf 72 660 Td (First paragraph line one.) Tj ET',
    'BT /F1 11 Tf 72 646 Td (First paragraph line two.) Tj ET',
  ].join('\n');
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]);
}

function buildPdf(objects: string[]): Uint8Array {
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return encoder.encode(pdf);
}

describe('compileTextDocument (Markdown)', () => {
  it('parses headings, chapters, quotes, lists, code, and stable hashes', async () => {
    const doc = await compileTextDocument(encoder.encode(MARKDOWN), 'salt-road.md', 'md');
    assertCanonical(doc);

    expect(doc.title).toBe('The Salt Road');
    expect(doc.chapters?.map((chapter) => chapter.title)).toEqual([
      'The Salt Road',
      'Chapter One',
      'Chapter Two',
    ]);
    expect(doc.blocks[0]).toMatchObject({
      kind: 'heading',
      heading_level: 1,
      text: 'The Salt Road',
      chapter_index: 0,
    });

    const kinds = new Set(doc.blocks.map((block) => block.kind));
    expect(kinds).toContain('paragraph');
    expect(kinds).toContain('blockquote');
    expect(kinds).toContain('list_item');
    expect(kinds).toContain('pre');

    const quote = doc.blocks.find((block) => block.kind === 'blockquote');
    expect(quote?.text).toContain('A quoted line with weight.');
    expect(quote?.quote?.path).toHaveLength(1);

    const nestedLists = doc.blocks.filter((block) => block.kind === 'list_item');
    expect(nestedLists.some((block) => block.list?.[0]?.ordered === false)).toBe(true);
    expect(nestedLists.some((block) => block.list?.[0]?.ordered === true)).toBe(true);

    expect(doc.toc?.map((entry) => entry.label)).toEqual([
      'The Salt Road',
      'Chapter One',
      'A Subsection',
      'Chapter Two',
    ]);
    expect(doc.toc?.find((entry) => entry.label === 'A Subsection')?.depth).toBe(2);

    const again = await compileTextDocument(encoder.encode(MARKDOWN), 'other-name.md', 'md');
    expect(again.cts_hash).toBe(doc.cts_hash);
    expect(again.shingle_signature).toEqual(doc.shingle_signature);

    const crlf = await compileTextDocument(
      encoder.encode(MARKDOWN.replace(/\n/g, '\r\n')),
      'salt-road.md',
      'md'
    );
    expect(crlf.cts_hash).toBe(doc.cts_hash);
  });

  it('rejects an empty file', async () => {
    await expect(compileTextDocument(encoder.encode('   \n\n'), 'empty.md', 'md')).rejects.toThrow(
      /empty/i
    );
  });
});

describe('compileTextDocument (TXT)', () => {
  it('groups plain paragraphs into part-sized chapters', async () => {
    const paragraphs = Array.from(
      { length: 95 },
      (_, index) => `Paragraph ${index + 1} carries a small piece of the plain text book.`
    );
    const source = paragraphs.join('\n\n');
    const doc = await compileTextDocument(encoder.encode(source), 'notes-export.txt', 'txt');
    assertCanonical(doc);

    expect(doc.title).toBe('notes export');
    expect(doc.total_blocks).toBe(95);
    expect(doc.chapters).toHaveLength(3);
    expect(doc.chapters?.map((chapter) => chapter.title)).toEqual(['Part 1', 'Part 2', 'Part 3']);
    expect(doc.chapters?.[2].start_block).toBe(80);
    expect(doc.blocks.every((block) => block.kind === 'paragraph')).toBe(true);
  });

  it('keeps wrapped lines together and separates paragraphs on blank lines', async () => {
    const doc = await compileTextDocument(
      encoder.encode('One wrapped line\ncontinues here.\n\nA second paragraph.'),
      'sample.txt',
      'txt'
    );
    expect(doc.blocks.map((block) => block.text)).toEqual([
      'One wrapped line continues here.',
      'A second paragraph.',
    ]);
  });
});

describe('compileDocxDocument', () => {
  // Load-sensitive double mammoth compile under parallel suites; timeout only, assertions unchanged.
  it('converts Word headings, paragraphs, and inline emphasis into canonical blocks', async () => {
    const bytes = buildDocx();
    const doc = await compileDocxDocument(bytes, 'manuscript.docx');
    assertCanonical(doc);

    expect(doc.title).toBe('Chapter One');
    expect(doc.chapters?.map((chapter) => chapter.title)).toEqual([
      'Chapter One',
      'Second Chapter',
    ]);
    expect(doc.chapters?.[1].start_block).toBe(3);
    expect(doc.blocks.map((block) => block.text)).toContain('First paragraph.');
    expect(doc.blocks.map((block) => block.text)).toContain('Another paragraph.');

    const emphasized = doc.blocks.find((block) => block.text === 'Bold in text.');
    expect(emphasized?.kind).toBe('paragraph');
    expect(
      emphasized?.inlines?.some(
        (inline) =>
          inline.type === 'strong' && flattenInlineText(inline.children) === 'Bold'
      )
    ).toBe(true);

    const again = await compileDocxDocument(bytes, 'manuscript.docx');
    expect(again.cts_hash).toBe(doc.cts_hash);
  }, 60_000);

  it('rejects a file that is not a Word document', async () => {
    await expect(
      compileDocxDocument(encoder.encode('not a docx'), 'broken.docx')
    ).rejects.toThrow(/Could not read/i);
  });
});

describe('compilePdfDocument', () => {
  it('reconstructs selectable text, headings, and page chapters', async () => {
    const doc = await compilePdfDocument(buildTextPdf(), 'tide-tables.pdf');
    assertCanonical(doc);

    expect(doc.title).toBe('tide tables');
    expect(doc.chapters?.[0].title).toBe('Page 1');
    expect(doc.blocks[0]).toMatchObject({ kind: 'heading', text: 'Chapter One' });
    expect(doc.blocks[1].text).toBe(
      'First paragraph line one. First paragraph line two.'
    );
  });

  it('rejects empty and invalid PDF input', async () => {
    await expect(compilePdfDocument(new Uint8Array(), 'empty.pdf')).rejects.toThrow(/empty/i);
    await expect(compilePdfDocument(new Uint8Array([1, 2, 3]), 'bad.pdf')).rejects.toThrow();
  });

  it('explains that a scanned, text-free PDF has no selectable text', async () => {
    await expect(compilePdfDocument(buildBlankPdf(), 'scan.pdf')).rejects.toThrow(
      'This PDF appears to be scanned images with no selectable text.'
    );
  });
});
