import { useEffect, useState } from 'react';
import type { Shelf, StoredDocumentWithProgress } from '../workers/rpcTypes';
import { BottomSheet } from './BottomSheet';

interface BookShelfPickerProps {
  open: boolean;
  doc: StoredDocumentWithProgress;
  shelves: Shelf[];
  /** Shelf ids the book is on right now. */
  assigned: string[];
  onClose: () => void;
  onSave: (shelfIds: string[]) => Promise<void> | void;
  onCreateShelf: (name: string) => Promise<Shelf>;
}

/** A compact checklist for putting one book on any number of custom shelves. */
export function BookShelfPicker({
  open,
  doc,
  shelves,
  assigned,
  onClose,
  onSave,
  onCreateShelf,
}: BookShelfPickerProps) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(assigned));
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const assignedKey = assigned.slice().sort().join(',');

  useEffect(() => {
    if (!open) return;
    setSelected(new Set(assignedKey ? assignedKey.split(',') : []));
    setNewName('');
    setBusy(false);
    setError(null);
    setCreating(false);
    // assignedKey captures the assignment without depending on a fresh array each render.
  }, [open, doc.cts_hash, assignedKey]);

  function toggle(shelfId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(shelfId)) next.delete(shelfId);
      else next.add(shelfId);
      return next;
    });
  }

  async function handleCreate() {
    const name = newName.trim();
    if (!name) return;
    setCreating(true);
    setError(null);
    try {
      const shelf = await onCreateShelf(name);
      setSelected((prev) => new Set(prev).add(shelf.id));
      setNewName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create this shelf.');
    } finally {
      setCreating(false);
    }
  }

  async function handleSave() {
    setBusy(true);
    setError(null);
    try {
      await onSave([...selected]);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update shelves.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet open={open} onClose={onClose} title="Add to shelf" subtitle={doc.title}>
      <div className="space-y-4 pb-3">
        {shelves.length === 0 ? (
          <p className="rounded-xl border border-dashed border-stone-300 px-3.5 py-3 text-sm text-stone-600">
            No shelves yet. Create one below to start grouping books.
          </p>
        ) : (
          <ul className="space-y-1">
            {shelves.map((shelf) => {
              const checked = selected.has(shelf.id);
              return (
                <li key={shelf.id}>
                  <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-xl px-2.5 text-sm text-stone-800 hover:bg-stone-50">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(shelf.id)}
                      className="h-4.5 w-4.5 accent-amber-800"
                    />
                    <span className="min-w-0 flex-1 truncate">{shelf.name}</span>
                    {checked && (
                      <span className="text-[11px] font-medium uppercase tracking-wide text-amber-800">
                        On
                      </span>
                    )}
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        <div className="space-y-2 rounded-2xl border border-stone-200 bg-white p-3">
          <span className="block text-xs font-semibold uppercase tracking-wide text-stone-500">
            New shelf
          </span>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
              maxLength={80}
              placeholder="e.g. Favourites"
              className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
            />
            <button
              type="button"
              disabled={creating || !newName.trim()}
              onClick={() => void handleCreate()}
              className="min-h-[40px] shrink-0 rounded-xl border border-stone-300 bg-white px-3 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
            >
              {creating ? 'Adding…' : 'Add'}
            </button>
          </div>
        </div>

        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="min-h-[44px] rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={busy}
            className="min-h-[44px] rounded-xl bg-stone-900 px-4 text-sm font-semibold text-white hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
