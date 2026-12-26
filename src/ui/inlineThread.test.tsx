// @vitest-environment happy-dom
/** What a thread offers depends on whose note it is, and whether the open circle holds it. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { VisibleAnnotation } from '../workers/rpcTypes';

vi.mock('../workers/workerClient', () => ({ storageClient: {}, mediaClient: {} }));
import { InlineThread, ThreadActionsContext } from './InlineThread';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

async function show(author_id: string, group_id: string) {
  const note = {
    id: 'n',
    group_id,
    author_id,
    type: 'comment',
    body_text: 'Words',
    created_at: 1,
    anchor: { exact: 'Quote' },
  } as unknown as VisibleAnnotation;
  const canAnswer = (ann: VisibleAnnotation) => ann.group_id === 'circle';
  const canDelete = (ann: VisibleAnnotation) => ann.author_id === 'me';
  await act(async () =>
    root.render(
      <ThreadActionsContext.Provider
        value={{
          canDelete,
          canAnswer,
          outsideCircle: (ann) => {
            if (canAnswer(ann) || !canDelete(ann)) return null;
            return ann.group_id === 'local-circle' ? 'private' : 'other-circle';
          },
          onDelete: () => {},
          onReply: async () => true,
          onToggleReaction: async () => {},
          onShareCard: () => {},
          currentUserId: 'me',
        }}
      >
        <InlineThread annotations={[note]} onClose={() => {}} />
      </ThreadActionsContext.Provider>
    )
  );
  const text = document.body.textContent ?? '';
  return {
    card: Boolean(document.querySelector('[aria-label="Share this margin note as a card"]')),
    reactions: text.includes('👍'),
    reply: /Reply/.test(text),
    onlyYou: text.includes('Only you see this'),
  };
}

it('lets readers answer a friend’s note but never put it on a card', async () => {
  expect(await show('friend', 'circle')).toEqual({ card: false, reactions: true, reply: true, onlyYou: false });
});
it('lets readers put their own note on a card', async () => {
  expect(await show('me', 'circle')).toEqual({ card: true, reactions: true, reply: true, onlyYou: false });
});
it('says a private note is private, and takes no answers that would leave it', async () => {
  expect(await show('me', 'local-circle')).toEqual({ card: true, reactions: false, reply: false, onlyYou: true });
});
it('does not call a note private when friends from another circle already have it', async () => {
  expect(await show('me', 'left')).toEqual({ card: true, reactions: false, reply: false, onlyYou: false });
  expect(document.body.textContent).toContain('From another circle. It is not shared here.');
});
it('shows a friend’s note from an archived circle without a way to answer it', async () => {
  expect(await show('friend', 'archived')).toEqual({ card: false, reactions: false, reply: false, onlyYou: false });
});
