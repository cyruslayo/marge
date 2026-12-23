/** How long the shelf goes on showing the server's last answer before it asks again. */
export const ANSWER_FRESH_MS = 15 * 60_000;

export interface SavedAnswer<T> {
  at: number;
  value: T;
}

/** The server's last answer, kept on this device: shown at once, offline too. */
export function readSavedAnswer<T>(key: string): SavedAnswer<T> | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(key) ?? 'null') as SavedAnswer<T> | null;
    return saved && typeof saved.at === 'number' ? saved : null;
  } catch {
    return null;
  }
}

export function saveAnswer<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ at: Date.now(), value }));
  } catch {
    // Full or blocked storage: the next visit asks again.
  }
}

export function isFresh(saved: SavedAnswer<unknown> | null): boolean {
  const age = saved ? Date.now() - saved.at : Infinity;
  return age >= 0 && age < ANSWER_FRESH_MS;
}
