/** Rebuild list and blockquote nesting from the flat canonical block stream. */
import type { CanonicalBlock, ListLevel } from '../core/types';

export interface ListItemNode {
  key: string;
  value: number;
  children: BlockNode[];
}

export type BlockNode =
  | { type: 'block'; block: CanonicalBlock; index: number }
  | { type: 'quote'; key: string; children: BlockNode[] }
  | { type: 'list'; key: string; ordered: boolean; start?: number; items: ListItemNode[] };

interface Entry {
  block: CanonicalBlock;
  index: number;
  list: ListLevel[];
}

function runLength(entries: Entry[], from: number, id: (e: Entry) => number | undefined): number {
  const first = id(entries[from]);
  if (first === undefined) return 0;
  let end = from + 1;
  while (end < entries.length && id(entries[end]) === first) end++;
  return end - from;
}

function group(entries: Entry[], listDepth: number, quoteDepth: number): BlockNode[] {
  const nodes: BlockNode[] = [];
  const listId = (e: Entry) => e.list[listDepth]?.list_id;
  const quoteId = (e: Entry) => e.block.quote?.path[quoteDepth];

  for (let i = 0; i < entries.length; ) {
    const listRun = runLength(entries, i, listId);
    const quoteRun = runLength(entries, i, quoteId);
    if (listRun === 0 && quoteRun === 0) {
      nodes.push({ type: 'block', block: entries[i].block, index: entries[i].index });
      i++;
      continue;
    }

    const key = `g${entries[i].block.block_index}-${listDepth}-${quoteDepth}`;
    // The outer container is the one that spans more blocks.
    if (quoteRun >= listRun) {
      const slice = entries.slice(i, i + quoteRun);
      nodes.push({ type: 'quote', key, children: group(slice, listDepth, quoteDepth + 1) });
      i += quoteRun;
      continue;
    }

    const slice = entries.slice(i, i + listRun);
    const level = slice[0].list[listDepth];
    const items: ListItemNode[] = [];
    for (let j = 0; j < slice.length; ) {
      const item = slice[j].list[listDepth].item;
      const length = runLength(slice, j, (e) => e.list[listDepth].item);
      items.push({
        key: `${key}-i${item}`,
        value: (level.start ?? 1) + item,
        children: group(slice.slice(j, j + length), listDepth + 1, quoteDepth),
      });
      j += length;
    }
    nodes.push({ type: 'list', key, ordered: level.ordered, start: level.start, items });
    i += listRun;
  }
  return nodes;
}

export function groupBlocks(blocks: CanonicalBlock[]): BlockNode[] {
  let legacyItem = 0;
  return group(
    blocks.map((block, index) => ({
      block,
      index,
      // Books imported before list metadata existed render as one flat bulleted list.
      list:
        block.list ??
        (block.kind === 'list_item'
          ? [{ list_id: 0, ordered: false, item: legacyItem++ }]
          : []),
    })),
    0,
    0
  );
}
