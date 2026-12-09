// @vitest-environment happy-dom
/** The install invitation: prompt capture, dismissal memory, and the iOS hint. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INSTALL_DISMISSED_KEY,
  resetInstallPromptCapture,
  usePwaInstall,
} from './usePwaInstall';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');

function Probe() {
  const pwa = usePwaInstall();
  return createElement(
    'div',
    null,
    createElement('span', { id: 'can' }, String(pwa.canInstall)),
    createElement('span', { id: 'ios' }, String(pwa.isIosHint)),
    createElement('span', { id: 'standalone' }, String(pwa.isStandalone)),
    createElement('button', { id: 'install', onClick: () => void pwa.install() }, 'Install'),
    createElement('button', { id: 'dismiss', onClick: pwa.dismiss }, 'Dismiss')
  );
}

async function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Probe));
  });
}

function offerPrompt(outcome: 'accepted' | 'dismissed' = 'accepted') {
  const event = new Event('beforeinstallprompt', { cancelable: true });
  const prompt = vi.fn(async () => undefined);
  Object.defineProperty(event, 'prompt', { value: prompt });
  Object.defineProperty(event, 'platforms', { value: ['web'] });
  Object.defineProperty(event, 'userChoice', {
    value: Promise.resolve({ outcome, platform: 'web' }),
  });
  return { event, prompt };
}

const state = (id: string) => document.getElementById(id)?.textContent;

async function click(id: string) {
  await act(async () => {
    document.getElementById(id)!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.localStorage.clear();
  resetInstallPromptCapture();
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  if (originalUserAgent) {
    Object.defineProperty(window.navigator, 'userAgent', originalUserAgent);
  } else {
    delete (window.navigator as { userAgent?: string }).userAgent;
  }
});

describe('usePwaInstall', () => {
  it('offers install only after the browser supplies a prompt', async () => {
    await mount();
    expect(state('can')).toBe('false');

    const { event } = offerPrompt();
    await act(async () => {
      window.dispatchEvent(event);
    });
    expect(state('can')).toBe('true');

    await click('install');
    expect(state('can')).toBe('false');
    expect(state('standalone')).toBe('true');
  });

  it('remembers a dismissal across remounts', async () => {
    await mount();
    const { event } = offerPrompt();
    await act(async () => {
      window.dispatchEvent(event);
    });
    await click('dismiss');

    expect(state('can')).toBe('false');
    expect(Number(window.localStorage.getItem(INSTALL_DISMISSED_KEY))).toBeGreaterThan(0);

    const r = root!;
    root = null;
    document.body.innerHTML = '';
    await act(async () => r.unmount());

    await mount();
    expect(state('can')).toBe('false');
  });

  it('treats an old dismissal as expired', async () => {
    window.localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now() - 90 * 24 * 60 * 60 * 1000));
    await mount();
    await act(async () => {
      window.dispatchEvent(offerPrompt().event);
    });
    expect(state('can')).toBe('true');
  });

  it('shows the manual hint on iOS Safari instead of a button', async () => {
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    await mount();
    expect(state('ios')).toBe('true');
    expect(state('can')).toBe('false');
  });

  it('does not hint inside iOS Chrome, which cannot install', async () => {
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1',
    });
    await mount();
    expect(state('ios')).toBe('false');
  });
});
