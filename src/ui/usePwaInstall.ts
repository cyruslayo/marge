import { useCallback, useEffect, useMemo, useState } from 'react';

/** Chromium's install prompt event, which TypeScript's DOM lib does not declare. */
export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt: () => Promise<void>;
}

export interface PwaInstall {
  /** True when the browser has offered a native install prompt and it is still wanted. */
  canInstall: boolean;
  /** True on iOS Safari, where installing is a manual "Add to Home Screen" step. */
  canPromptIos: boolean;
  /** True when the calm iOS instructions should be shown instead of a button. */
  isIosHint: boolean;
  /** True once Marge is already running from the home screen. */
  isStandalone: boolean;
  /** Opens the browser's install prompt. Resolves with the reader's choice. */
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  /** Hides the invitation for a while, across reloads. */
  dismiss: () => void;
}

export const INSTALL_DISMISSED_KEY = 'marge:install-dismissed';
/** A dismissal rests for a month before the invitation can return. */
const DISMISS_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Chromium can offer the prompt while the library is still opening its database,
 * so the event is captured at module load and handed to whichever hook mounts next.
 */
let deferredPrompt: BeforeInstallPromptEvent | null = null;
const promptSubscribers = new Set<(event: BeforeInstallPromptEvent) => void>();

function captureInstallPrompt(event: Event) {
  event.preventDefault();
  deferredPrompt = event as BeforeInstallPromptEvent;
  for (const subscriber of promptSubscribers) subscriber(deferredPrompt);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', captureInstallPrompt);
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
  });
}

/** Forgets a captured prompt, so tests can simulate separate browser sessions. */
export function resetInstallPromptCapture() {
  deferredPrompt = null;
}

function readDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(INSTALL_DISMISSED_KEY);
    if (!raw) return false;
    const at = Number(raw);
    if (!Number.isFinite(at) || at <= 0) return false;
    return Date.now() - at < DISMISS_FOR_MS;
  } catch {
    return false;
  }
}

function rememberDismissal() {
  try {
    window.localStorage.setItem(INSTALL_DISMISSED_KEY, String(Date.now()));
  } catch {
    // Private mode without storage: the invitation simply returns next visit.
  }
}

/** True when this page is running as the installed app. */
export function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  } catch {
    // Older browsers without matchMedia fall through to navigator.standalone.
  }
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** iOS (and iPadOS reporting as a Mac) in WebKit Safari, where no prompt event exists. */
function detectIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  const iosDevice =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  if (!iosDevice) return false;
  // Chrome, Firefox, Edge and Opera on iOS cannot add to the home screen.
  return /WebKit/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
}

/**
 * Captures the PWA install prompt, tracks whether Marge already runs standalone,
 * and remembers dismissals so the invitation stays calm.
 */
export function usePwaInstall(): PwaInstall {
  const [promptEvent, setPromptEvent] = useState<BeforeInstallPromptEvent | null>(
    () => deferredPrompt
  );
  const [dismissed, setDismissed] = useState(readDismissed);
  const [isStandalone, setIsStandalone] = useState(detectStandalone);
  const canPromptIos = useMemo(detectIosSafari, []);

  useEffect(() => {
    const onBeforeInstallPrompt = (event: BeforeInstallPromptEvent) => {
      setPromptEvent(event);
    };
    const onInstalled = () => {
      setPromptEvent(null);
      setIsStandalone(true);
    };
    const onDisplayMode = () => setIsStandalone(detectStandalone());

    // The module listener prevents the default mini-infobar; the hook only mirrors it.
    promptSubscribers.add(onBeforeInstallPrompt);
    setPromptEvent((current) => current ?? deferredPrompt);
    window.addEventListener('appinstalled', onInstalled);
    let media: MediaQueryList | null = null;
    try {
      media = window.matchMedia?.('(display-mode: standalone)') ?? null;
      media?.addEventListener?.('change', onDisplayMode);
    } catch {
      media = null;
    }

    return () => {
      promptSubscribers.delete(onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onInstalled);
      media?.removeEventListener?.('change', onDisplayMode);
    };
  }, []);

  const install = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    const prompt = promptEvent;
    if (!prompt) return 'unavailable';
    deferredPrompt = null;
    setPromptEvent(null);
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === 'accepted') {
        try {
          window.localStorage.removeItem(INSTALL_DISMISSED_KEY);
        } catch {
          // Nothing to clean up when storage is unavailable.
        }
        setDismissed(false);
        setIsStandalone(true);
      }
      return choice.outcome;
    } catch {
      return 'unavailable';
    }
  }, [promptEvent]);

  const dismiss = useCallback(() => {
    rememberDismissal();
    setDismissed(true);
  }, []);

  const inviteVisible = !isStandalone && !dismissed;

  return {
    canInstall: inviteVisible && promptEvent !== null,
    canPromptIos,
    isIosHint: inviteVisible && canPromptIos && promptEvent === null,
    isStandalone,
    install,
    dismiss,
  };
}
