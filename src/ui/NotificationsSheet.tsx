import { useCallback, useEffect, useState } from 'react';
import {
  deletePushSubscription,
  getNotificationPrefs,
  getNotifications,
  getPushVapidKey,
  markNotificationsRead,
  savePushSubscription,
  updateNotificationPrefs,
  type AppNotification,
  type MeResponse,
  type NotificationPrefs,
} from '../workers/syncClient';
import { FEATURES } from '../config/features';
import { BottomSheet } from './BottomSheet';
import { countVisibleUnread, isVisibleNotification } from './notificationVisibility';

interface NotificationsSheetProps {
  open: boolean;
  onClose: () => void;
  me: MeResponse | null;
  onNeedSignIn: () => void;
  /** Deep-links into the app; the shelf owns the routing. */
  onOpenNotification: (notification: AppNotification) => void;
  onUnreadChange?: (count: number) => void;
}

type PushState = 'unknown' | 'unsupported' | 'blocked' | 'off' | 'on' | 'working';

// Simplicity audit 4.10: keep only replies and invites. Live Stage (4.3) and
// author beta drafts (Author Beta Circle) are hidden while their flags are off.
const PREF_ROWS: Array<{
  key: 'replies' | 'circle_activity' | 'live_stage' | 'host_alerts';
  label: string;
  hint: string;
}> = [
  { key: 'replies', label: 'Replies', hint: 'Someone answers a note you wrote' },
  { key: 'circle_activity', label: 'Circle activity', hint: 'New notes in your Circles' },
  { key: 'live_stage', label: 'Live Stage', hint: 'A Circle starts reading together live' },
  { key: 'host_alerts', label: 'Host alerts', hint: 'Join requests to your Circles' },
];

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(normalized);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function relativeTime(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return 'just now';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

const PUSH_UNSUPPORTED =
  typeof window === 'undefined' ||
  !('serviceWorker' in navigator) ||
  !('PushManager' in window);

export function NotificationsSheet({
  open,
  onClose,
  me,
  onNeedSignIn,
  onOpenNotification,
  onUnreadChange,
}: NotificationsSheetProps) {
  const [items, setItems] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null);
  const [pushState, setPushState] = useState<PushState>('unknown');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const signedIn = Boolean(me?.user);
  const visibleItems = items.filter(isVisibleNotification);

  const publishUnread = useCallback(
    (count: number) => {
      setUnread(count);
      onUnreadChange?.(count);
    },
    [onUnreadChange]
  );

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setNotice(null);
    setError(null);
    if (!signedIn) {
      setItems([]);
      publishUnread(0);
      setPrefs(null);
      return () => {
        cancelled = true;
      };
    }
    setLoading(true);
    void Promise.all([getNotifications(), getNotificationPrefs()])
      .then(([list, nextPrefs]) => {
        if (cancelled) return;
        setItems(list.notifications);
        publishUnread(countVisibleUnread(list.notifications));
        setPrefs(nextPrefs);
      })
      .catch(() => {
        if (!cancelled) setError('Could not load your notifications right now.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, signedIn, publishUnread]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    async function detect() {
      if (!signedIn) {
        if (!cancelled) setPushState('off');
        return;
      }
      if (PUSH_UNSUPPORTED) {
        if (!cancelled) setPushState('unsupported');
        return;
      }
      if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
        if (!cancelled) setPushState('blocked');
        return;
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (!registration) {
          if (!cancelled) setPushState('off');
          return;
        }
        const subscription = await registration.pushManager.getSubscription();
        if (!cancelled) setPushState(subscription ? 'on' : 'off');
      } catch {
        if (!cancelled) setPushState('off');
      }
    }
    void detect();
    return () => {
      cancelled = true;
    };
  }, [open, signedIn]);

  async function enablePush() {
    if (!signedIn) {
      onNeedSignIn();
      return;
    }
    if (PUSH_UNSUPPORTED) {
      setNotice('This browser cannot receive push notifications.');
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const permission =
        typeof Notification !== 'undefined' && Notification.permission === 'granted'
          ? 'granted'
          : await Notification.requestPermission();
      if (permission !== 'granted') {
        setPushState(permission === 'denied' ? 'blocked' : 'off');
        setNotice('Notifications are blocked. Allow them in this site’s settings.');
        return;
      }
      const { publicKey } = await getPushVapidKey();
      if (!publicKey) {
        setNotice('Push is not configured on this server yet. The inbox still works.');
        setPushState('off');
        return;
      }
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) throw new Error('Service worker is not ready');
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }
      const json = subscription.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!p256dh || !auth) throw new Error('Push subscription is missing its keys');
      await savePushSubscription({
        endpoint: subscription.endpoint,
        keys: { p256dh, auth },
      });
      setPushState('on');
      setNotice('Push notifications are on for this device.');
    } catch {
      setNotice('Could not enable push notifications on this device.');
    } finally {
      setBusy(false);
    }
  }

  async function disablePush() {
    setBusy(true);
    setNotice(null);
    try {
      if (!PUSH_UNSUPPORTED) {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = registration
          ? await registration.pushManager.getSubscription()
          : null;
        if (subscription) {
          await deletePushSubscription(subscription.endpoint).catch(() => {});
          await subscription.unsubscribe().catch(() => {});
        }
      }
      setPushState('off');
      setNotice('Push notifications are off for this device.');
    } catch {
      setNotice('Could not turn off push notifications.');
    } finally {
      setBusy(false);
    }
  }

  async function togglePref(key: (typeof PREF_ROWS)[number]['key']) {
    if (!prefs) return;
    const previous = prefs;
    const next = { ...prefs, [key]: !prefs[key] };
    setPrefs(next);
    setNotice(null);
    try {
      setPrefs(await updateNotificationPrefs({ [key]: next[key] }));
    } catch {
      setPrefs(previous);
      setNotice('Could not save that setting.');
    }
  }

  async function markAllRead() {
    if (!signedIn || unread === 0) return;
    try {
      await markNotificationsRead({ all: true });
      const readAt = Date.now();
      setItems((current) =>
        current.map((item) => (item.read_at == null ? { ...item, read_at: readAt } : item))
      );
      // "All" covers hidden kinds too, so nothing visible or hidden stays unread.
      publishUnread(0);
    } catch {
      setNotice('Could not mark notifications read.');
    }
  }

  function openItem(notification: AppNotification) {
    onOpenNotification(notification);
    if (notification.read_at != null) return;
    const readAt = Date.now();
    setItems((current) =>
      current.map((item) =>
        item.id === notification.id ? { ...item, read_at: readAt } : item
      )
    );
    publishUnread(Math.max(0, unread - 1));
    void markNotificationsRead({ id: notification.id }).catch(() => {});
  }

  const pushOn = pushState === 'on';
  const pushDisabled = busy || PUSH_UNSUPPORTED || pushState === 'unknown';

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Notifications"
      subtitle={
        signedIn
          ? unread > 0
            ? `${unread} unread`
            : 'You are all caught up'
          : 'Sign in to see your inbox'
      }
    >
      {!signedIn ? (
        <div className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
          <p className="text-sm leading-relaxed text-stone-700">
            Notifications are tied to your Marge account. Sign in to get spoiler-safe
            alerts from your Circles.
          </p>
          <button
            type="button"
            onClick={onNeedSignIn}
            className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-stone-800 active:scale-[0.98] cursor-pointer"
          >
            Sign in
          </button>
        </div>
      ) : (
        <div className="space-y-4 pb-2">
          <div className="rounded-2xl border border-stone-200 bg-white p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-stone-800">Enable Push Notifications</p>
                <p className="mt-0.5 text-xs leading-relaxed text-stone-500">
                  {pushState === 'unsupported'
                    ? 'This browser does not support push. Your inbox still works.'
                    : pushState === 'blocked'
                      ? 'Notifications are blocked in this browser’s site settings.'
                      : 'Get alerts even when Marge is closed. Titles stay spoiler-safe.'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={pushOn}
                aria-label="Enable Push Notifications"
                disabled={pushDisabled || pushState === 'blocked'}
                onClick={() => (pushOn ? void disablePush() : void enablePush())}
                className={`relative mt-0.5 h-6 w-11 shrink-0 rounded-full border transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${
                  pushOn ? 'border-amber-700 bg-amber-700' : 'border-stone-300 bg-stone-200'
                }`}
              >
                <span
                  className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-xs transition-transform duration-150 ${
                    pushOn ? 'translate-x-[22px]' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {prefs && (
              <fieldset className="space-y-1 border-t border-stone-100 pt-3">
                <legend className="sr-only">Notification categories</legend>
                {PREF_ROWS.filter((row) => row.key !== 'live_stage' || FEATURES.liveStage).map((row) => (
                  <label
                    key={row.key}
                    className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 rounded-lg px-1 hover:bg-stone-50"
                  >
                    <span className="min-w-0">
                      <span className="block text-sm text-stone-800">{row.label}</span>
                      <span className="block text-xs text-stone-500">{row.hint}</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={prefs[row.key]}
                      onChange={() => void togglePref(row.key)}
                      className="h-4 w-4 shrink-0 accent-amber-700"
                    />
                  </label>
                ))}
              </fieldset>
            )}
            {notice && <p className="text-xs text-amber-800">{notice}</p>}
          </div>

          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-stone-500">
              Recent
            </h3>
            <button
              type="button"
              onClick={() => void markAllRead()}
              disabled={unread === 0 || loading}
              className="min-h-[36px] rounded-xl px-2 text-xs font-medium text-amber-800 underline-offset-2 hover:underline disabled:opacity-40 cursor-pointer"
            >
              Mark all read
            </button>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {error}
            </div>
          )}

          {loading ? (
            <p className="py-8 text-center text-sm text-stone-500">Loading notifications…</p>
          ) : visibleItems.length === 0 ? (
            <div className="rounded-2xl border border-stone-200 bg-white p-6 text-center">
              <p className="text-sm text-stone-700">No notifications yet.</p>
              <p className="mt-1 text-xs text-stone-500">
                Replies and Circle notes will appear here.
              </p>
            </div>
          ) : (
            <ul className="space-y-2">
              {visibleItems.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => openItem(item)}
                    className={`flex min-h-[56px] w-full items-start gap-3 rounded-2xl border px-4 py-3 text-left transition-colors cursor-pointer ${
                      item.read_at == null
                        ? 'border-amber-200 bg-amber-50/70 hover:bg-amber-50'
                        : 'border-stone-200 bg-white hover:bg-stone-50'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                        item.read_at == null ? 'bg-amber-600' : 'bg-transparent'
                      }`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium leading-snug text-stone-900">
                        {item.title}
                      </span>
                      <span className="mt-0.5 block text-xs leading-relaxed text-stone-600">
                        {item.body}
                      </span>
                      <span className="mt-1 block text-[11px] text-stone-400">
                        {relativeTime(item.created_at)}
                      </span>
                    </span>
                    <span className="mt-1 shrink-0 text-stone-400" aria-hidden="true">
                      →
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </BottomSheet>
  );
}
