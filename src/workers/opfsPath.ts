export function splitOpfsPath(opfsPath: string): { dirs: string[]; fileName: string } {
  const parts = opfsPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p.length > 0 && p !== '.');
  if (parts.length === 0) {
    throw new Error(`Invalid OPFS path: "${opfsPath}"`);
  }
  const fileName = parts[parts.length - 1];
  const dirs = parts.slice(0, -1);
  return { dirs, fileName };
}

/** Rejects with `NotFoundError` when the file is already gone. */
export async function removeOpfsFile(opfsPath: string): Promise<void> {
  const { dirs, fileName } = splitOpfsPath(opfsPath);
  let dir = await navigator.storage.getDirectory();
  for (const segment of dirs) {
    dir = await dir.getDirectoryHandle(segment);
  }
  await dir.removeEntry(fileName);
}
