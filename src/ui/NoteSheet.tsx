import type { InlineNode, NoteEntry } from '../core/types';
import { BottomSheet } from './BottomSheet';

interface NoteSheetProps {
  note: NoteEntry | null;
  language?: string;
  onClose: () => void;
  onJumpToLocation: (
    chapterIndex: number,
    blockIndex?: number,
    anchorId?: string,
    recordReturn?: boolean
  ) => void;
}

export function renderNoteInlines(
  nodes: InlineNode[],
  onJump: NoteSheetProps['onJumpToLocation']
): React.ReactNode {
  return nodes.map((node, i) => {
    if (node.type === 'text') return <span key={i}>{node.text}</span>;
    if (node.type === 'code') return <code key={i}>{node.text}</code>;
    if (node.type === 'br') return <br key={i} />;
    const children = renderNoteInlines(node.children, onJump);
    switch (node.type) {
      case 'small_caps':
        return (
          <span key={i} className="marge-small-caps">
            {children}
          </span>
        );
      case 'span':
        return (
          <span key={i} lang={node.lang}>
            {children}
          </span>
        );
      case 'link':
        if (node.target_chapter !== undefined) {
          return (
            <a
              key={i}
              href={`#${node.target_anchor ?? ''}`}
              className="marge-internal-link"
              onClick={(e) => {
                e.preventDefault();
                onJump(node.target_chapter!, node.target_block, node.target_anchor, true);
              }}
            >
              {children}
            </a>
          );
        }
        return /^(https?:|mailto:)/i.test(node.href) ? (
          <a
            key={i}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            className="marge-internal-link"
          >
            {children}
          </a>
        ) : (
          <span key={i}>{children}</span>
        );
      default: {
        const Tag = node.type;
        return <Tag key={i}>{children}</Tag>;
      }
    }
  });
}

export function NoteSheet({ note, language, onClose, onJumpToLocation }: NoteSheetProps) {
  return (
    <BottomSheet
      open={Boolean(note)}
      onClose={onClose}
      title={note?.kind === 'endnote' ? 'Endnote' : 'Footnote'}
      maxHeightClass="max-h-[60dvh]"
    >
      <div lang={language} className="marge-font-newsreader marge-prose space-y-3 pb-2 text-base leading-relaxed">
        {note?.paragraphs.map((paragraph, i) => (
          <p key={i}>{renderNoteInlines(paragraph, onJumpToLocation)}</p>
        ))}
      </div>
    </BottomSheet>
  );
}
