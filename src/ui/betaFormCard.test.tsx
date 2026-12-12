// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BetaForm } from '../workers/syncClient';
import { BetaFormCard } from './BetaFormCard';

const respondBetaForm = vi.hoisted(() => vi.fn());
vi.mock('../workers/syncClient', () => ({
  respondBetaForm,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FORM: BetaForm = {
  id: 'form-1',
  group_id: 'g1',
  kind: 'chapter',
  chapter_index: 0,
  title: 'Chapter 1 feedback',
  schema: {
    questions: [
      { id: 'never_lost', label: 'I never felt lost', type: 'scale', required: true },
      { id: 'carrying_question', label: 'What are you wondering now?', type: 'text' },
    ],
  },
  created_at: 1,
  response_count: 0,
};

describe('BetaFormCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    respondBetaForm.mockReset();
    respondBetaForm.mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function buttonByText(text: string): HTMLButtonElement {
    const btn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(text)
    );
    return btn as HTMLButtonElement;
  }

  it('blocks submit until required scales are answered, then saves + marks done', async () => {
    await act(async () => {
      root.render(<BetaFormCard groupId="g1" userId="u1" form={FORM} />);
    });
    // Stepped wizard: required scale gates Continue on step 1.
    expect(buttonByText('Continue').disabled).toBe(true);
    await act(async () => {
      buttonByText('4').click();
    });
    expect(buttonByText('Continue').disabled).toBe(false);

    await act(async () => {
      buttonByText('Continue').click();
    });
    expect(container.textContent).toContain('Question 2 of 2');

    await act(async () => {
      buttonByText('Send feedback').click();
    });
    expect(respondBetaForm).toHaveBeenCalledWith('g1', 'form-1', 'u1', { never_lost: 4 });
    expect(window.localStorage.getItem('marge:beta-form-done:form-1:u1')).toBe('1');
    expect(container.textContent).toContain('Thanks — your feedback is saved.');
  });

  it('autosaves text drafts to localStorage', async () => {
    await act(async () => {
      root.render(<BetaFormCard groupId="g1" userId="u1" form={FORM} />);
    });
    await act(async () => {
      buttonByText('4').click();
    });
    await act(async () => {
      buttonByText('Continue').click();
    });
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setter?.call(textarea, 'Who sent the letter?');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const raw = window.localStorage.getItem('marge:beta-form:form-1:u1');
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)).toMatchObject({
      carrying_question: 'Who sent the letter?',
    });
  });
});
