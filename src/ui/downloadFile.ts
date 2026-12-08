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
