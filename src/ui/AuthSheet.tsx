import { FEATURES } from '../config/features';
import { useEffect, useState } from 'react';
import {
  entitlementsForUser,
  getCachedMe,
  getClientUserId,
  getProfile,
  logout,
  requestEmailOtp,
  signInWithGoogle,
  verifyEmailOtp,
  type AuthUser,
  type MeResponse,
} from '../workers/syncClient';
import { BottomSheet } from './BottomSheet';

interface AuthSheetProps {
  open: boolean;
  onClose: () => void;
  /** The current account, or null while signed out. */
  me: MeResponse | null;
  /** Context shown above the email field, e.g. why sign-in unlocks this action. */
  reason?: string | null;
  onSignedIn: (me: MeResponse) => void;
  onSignedOut: () => void;
}

type Step = 'email' | 'code';

interface GoogleCredentialResponse {
  credential?: string;
}

interface GooglePromptNotification {
  isNotDisplayed?: () => boolean;
  isSkippedMoment?: () => boolean;
  isDismissedMoment?: () => boolean;
}

interface GoogleIdentityServices {
  accounts: {
    id: {
      initialize(config: {
        client_id: string;
        callback: (response: GoogleCredentialResponse) => void;
      }): void;
      prompt(listener?: (notification: GooglePromptNotification) => void): void;
      cancel(): void;
    };
  };
}

type GoogleWindow = Window & { google?: GoogleIdentityServices };

let gisLoader: Promise<void> | null = null;

function loadGoogleIdentityServices(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Google sign-in is unavailable here.'));
  }
  if ((window as GoogleWindow).google?.accounts?.id) return Promise.resolve();
  if (gisLoader) return gisLoader;
  gisLoader = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisLoader = null;
      reject(new Error('Could not load Google sign-in. Check your connection.'));
    };
    document.head.appendChild(script);
  });
  return gisLoader;
}

function promptGoogleCredential(clientId: string): Promise<string> {
  return loadGoogleIdentityServices().then(
    () =>
      new Promise<string>((resolve, reject) => {
        const google = (window as GoogleWindow).google;
        if (!google) {
          reject(new Error('Google sign-in is unavailable.'));
          return;
        }
        let settled = false;
        const finish = (credential?: string) => {
          if (settled) return;
          settled = true;
          if (credential) resolve(credential);
          else reject(new Error('Google did not return a sign-in token.'));
        };
        google.accounts.id.initialize({
          client_id: clientId,
          callback: (response) => finish(response.credential),
        });
        google.accounts.id.prompt((notification) => {
          if (settled) return;
          if (
            notification.isNotDisplayed?.() ||
            notification.isSkippedMoment?.() ||
            notification.isDismissedMoment?.()
          ) {
            settled = true;
            google.accounts.id.cancel();
            reject(new Error('Google sign-in was dismissed. Try your email instead.'));
          }
        });
      })
  );
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong. Try again.';
}

function planLabel(me: MeResponse | null): string {
  if (!me?.user) return 'Guest';
  return me.entitlements.tier === 'book_club_pro' ? 'Book Club Pro' : 'Free plan';
}

function GoogleGlyph() {
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true" className="h-4 w-4">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z"
      />
      <path
        fill="#FBBC05"
        d="M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.82.96 4.05l3.01-2.33Z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A8.97 8.97 0 0 0 9 0 9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z"
      />
    </svg>
  );
}

/** Passwordless sign-in sheet: email OTP, optional Google, and account sign-out. */
export function AuthSheet({
  open,
  onClose,
  me,
  reason,
  onSignedIn,
  onSignedOut,
}: AuthSheetProps) {
  const [step, setStep] = useState<Step>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const googleClientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim();

  useEffect(() => {
    if (!open) {
      setStep('email');
      setCode('');
      setDevCode(null);
      setNotice(null);
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const signedInUser: AuthUser | null = me?.user ?? null;

  async function sendCode(target: string): Promise<boolean> {
    const normalized = target.trim().toLowerCase();
    if (!normalized) {
      setError('Enter your email address.');
      return false;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await requestEmailOtp(normalized);
      setEmail(normalized);
      setDevCode(result.devCode ?? null);
      setCode('');
      setStep('code');
      return true;
    } catch (err) {
      setError(describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleEmailSubmit(e: React.FormEvent) {
    e.preventDefault();
    await sendCode(email);
  }

  async function handleCodeSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = code.trim();
    if (trimmed.length !== 6) {
      setError('Enter the 6-digit code from your email.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const profile = getProfile();
      const session = await verifyEmailOtp({
        email,
        code: trimmed,
        guestUserId: getClientUserId(),
        displayName: profile?.display_name,
        color: profile?.color,
      });
      const me =
        getCachedMe() ?? {
          user: session.user,
          entitlements: entitlementsForUser(session.user),
        };
      onSignedIn(me);
      onClose();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleGoogle() {
    if (!googleClientId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const credential = await promptGoogleCredential(googleClientId);
      const session = await signInWithGoogle(credential, getClientUserId());
      const me =
        getCachedMe() ?? {
          user: session.user,
          entitlements: entitlementsForUser(session.user),
        };
      onSignedIn(me);
      onClose();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOut() {
    setBusy(true);
    setError(null);
    try {
      await logout();
      onSignedOut();
      onClose();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={signedInUser ? 'Your account' : 'Sign in to Marge'}
      subtitle={signedInUser ? 'Synced circles and plan' : 'No passwords, just email'}
    >
      {signedInUser ? (
        <div className="space-y-4 pb-2">
          <div className="flex items-center gap-3 rounded-2xl border border-stone-200 bg-white p-4">
            <span
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-base font-semibold text-white"
              style={{ backgroundColor: signedInUser.color ?? '#92400e' }}
              aria-hidden="true"
            >
              {(signedInUser.display_name ?? signedInUser.email).slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-stone-900">
                {signedInUser.display_name ?? signedInUser.email}
              </p>
              <p className="truncate text-xs text-stone-500">{signedInUser.email}</p>
            </div>
            <span
              className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                me?.entitlements.tier === 'book_club_pro'
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : 'border-stone-200 bg-stone-50 text-stone-700'
              }`}
            >
              {planLabel(me)}
            </span>
          </div>

          {me?.entitlements.tier === 'book_club_pro' &&
            me.entitlements.pro_expires_at != null && (
              <p className="text-xs text-stone-600">
                Pro renews or ends{' '}
                {new Date(me.entitlements.pro_expires_at).toLocaleDateString(undefined, {
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                })}
                .
              </p>
            )}

          <p className="text-xs leading-relaxed text-stone-600">
            Signing out leaves your books and notes on this device. It forgets this session here but
            keeps your circles on the server for next time.
          </p>

          {error && (
            <p role="alert" className="text-xs font-medium text-rose-700">
              {error}
            </p>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSignOut()}
            className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
          >
            {busy ? 'Signing out...' : 'Sign out'}
          </button>
        </div>
      ) : (
        <div className="space-y-4 pb-2">
          {reason && (
            <div
              role="status"
              className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-900"
            >
              {reason}
            </div>
          )}

          {step === 'email' ? (
            <form className="space-y-4" onSubmit={(e) => void handleEmailSubmit(e)}>
              <div className="space-y-1.5">
                <h3 className="marge-serif text-xl font-semibold text-stone-900">
                  Sign in free
                </h3>
                <p className="text-sm leading-relaxed text-stone-600">
                  We&rsquo;ll email you a 6-digit code. No password to remember.
                </p>
              </div>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-stone-800">Email address</span>
                <input
                  type="email"
                  required
                  autoComplete="email"
                  inputMode="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setError(null);
                  }}
                  placeholder="you@example.com"
                  className="min-h-[44px] w-full rounded-xl border border-stone-200 bg-stone-50 px-3 text-sm text-stone-900"
                />
              </label>

              {error && (
                <p role="alert" className="text-xs font-medium text-rose-700">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
              >
                {busy ? 'Sending code...' : 'Email me a code'}
              </button>

              {googleClientId && (
                <>
                  <div className="flex items-center gap-3 text-[11px] uppercase tracking-wider text-stone-400">
                    <span className="h-px flex-1 bg-stone-200" />
                    or
                    <span className="h-px flex-1 bg-stone-200" />
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleGoogle()}
                    className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 transition-transform duration-100 ease-out hover:bg-stone-50 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                  >
                    <GoogleGlyph />
                    Continue with Google
                  </button>
                </>
              )}

              <p className="text-[11px] leading-relaxed text-stone-500">
                Signing in links your reading circles and plan to this email.{' '}
                {FEATURES.librarySync
                  ? 'Your books stay on this device unless you turn on library sync.'
                  : 'Your EPUB files never leave this device.'}
              </p>
              <p className="text-[11px] leading-relaxed text-stone-500">
                By continuing you agree to the{' '}
                <a href="/terms.html" target="_blank" rel="noopener" className="underline hover:text-stone-800">
                  Terms
                </a>{' '}
                and{' '}
                <a href="/privacy.html" target="_blank" rel="noopener" className="underline hover:text-stone-800">
                  Privacy Policy
                </a>
                .
              </p>
            </form>
          ) : (
            <form className="space-y-4" onSubmit={(e) => void handleCodeSubmit(e)}>
              <div className="space-y-1.5">
                <h3 className="marge-serif text-xl font-semibold text-stone-900">
                  Check your email
                </h3>
                <p className="text-sm leading-relaxed text-stone-600">
                  Enter the 6-digit code we sent to <strong>{email}</strong>.
                </p>
              </div>

              {devCode && (
                <p className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                  Development mode: your code is <strong className="tracking-widest">{devCode}</strong>
                </p>
              )}

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-stone-800">6-digit code</span>
                <input
                  type="text"
                  required
                  autoFocus
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={code}
                  onChange={(e) => {
                    setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                    setError(null);
                  }}
                  placeholder="000000"
                  className="min-h-[44px] w-full rounded-xl border border-stone-200 bg-stone-50 px-3 text-center text-lg font-semibold tracking-[0.4em] text-stone-900"
                />
              </label>

              {error && (
                <p role="alert" className="text-xs font-medium text-rose-700">
                  {error}
                </p>
              )}
              {notice && !error && (
                <p role="status" className="text-xs font-medium text-emerald-800">
                  {notice}
                </p>
              )}

              <button
                type="submit"
                disabled={busy || code.length !== 6}
                className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white shadow-xs transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
              >
                {busy ? 'Verifying...' : 'Verify and sign in'}
              </button>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setStep('email');
                    setCode('');
                    setDevCode(null);
                    setError(null);
                    setNotice(null);
                  }}
                  className="min-h-[44px] rounded-xl px-2 text-xs font-medium text-stone-600 underline cursor-pointer"
                >
                  Use a different email
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setNotice(null);
                    void sendCode(email).then((ok) => {
                      if (ok) setNotice('A new code is on its way.');
                    });
                  }}
                  className="min-h-[44px] rounded-xl px-2 text-xs font-medium text-amber-800 underline disabled:opacity-50 cursor-pointer"
                >
                  Resend code
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </BottomSheet>
  );
}
