/** Save text as a file through a temporary object URL. */
export function downloadTextFile(filename: string, text: string, mimeType: string): void {
  const blob = new Blob([text], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Save a Markdown document, such as a report or a notebook export. */
export function downloadMarkdown(filename: string, markdown: string): void {
  downloadTextFile(filename, markdown, 'text/markdown');
}

/** Save a comma-separated spreadsheet. */
export function downloadCsv(filename: string, csv: string): void {
  downloadTextFile(filename, csv, 'text/csv');
}

/** Save a self-contained HTML page, such as a printable study guide. */
export function downloadHtml(filename: string, html: string): void {
  downloadTextFile(filename, html, 'text/html');
}

/** Save a ready-made Blob, such as a rendered share card. */
export function downloadBlobFile(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Save binary bytes (such as a .marge archive) through a temporary object URL. */
export function downloadBinaryFile(
  filename: string,
  bytes: Uint8Array,
  mimeType = 'application/octet-stream'
): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
