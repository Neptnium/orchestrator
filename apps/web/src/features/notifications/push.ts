import { fetchMe } from '../auth/api';
import { isUnauthorized } from '../../lib/http';
import { registerPush, removePush } from './api';
import { updateAppBadge } from './push-delivery';
import { pushOwner, setPushOwner, withPushLock } from './push-owner';

/** Same-origin service worker entry, scoped to the app root. */
export const PUSH_WORKER_URL = '/push-worker.js';

/** Capability and permission states that determine the device's opt-in control. */
export type PushState =
  'unsupported' | 'unconfigured' | 'denied' | 'default' | 'granted' | 'subscribed';

/**
 * Resolve the push control's state.
 *
 * @param permission - Browser permission, or null when push is unsupported.
 * @param publicKey - Configured server key, if available.
 * @param subscribed - Whether the browser already has a subscription.
 * @returns The state to show in the push settings.
 */
export function pushState(
  permission: NotificationPermission | null,
  publicKey: string | null,
  subscribed: boolean,
): PushState {
  if (permission === null) return 'unsupported';
  if (permission === 'denied') return 'denied';
  if (publicKey === null) return 'unconfigured';
  if (permission === 'default') return 'default';
  return subscribed ? 'subscribed' : 'granted';
}

/**
 * Read browser permission on platforms with the required push capabilities.
 *
 * @returns The browser permission, or null when push is unsupported.
 */
export function pushPermission(): NotificationPermission | null {
  return typeof Notification === 'undefined' ||
    typeof PushManager === 'undefined' ||
    !('serviceWorker' in navigator)
    ? null
    : Notification.permission;
}

interface PushRegistration {
  pushManager: Pick<PushManager, 'subscribe' | 'getSubscription'>;
  getNotifications: () => Promise<readonly Pick<Notification, 'close'>[]>;
}

/**
 * Drop an endpoint and any local alerts, even when the previous account
 * no longer has a cookie that can remove its server registration.
 *
 * @param registration - The app's worker registration.
 * @param subscription - The endpoint to invalidate in the browser, if any.
 */
async function discardLocalPush(
  registration: PushRegistration,
  subscription: PushSubscription | null,
): Promise<void> {
  const results = await Promise.allSettled([
    setPushOwner(null),
    subscription?.unsubscribe(),
    registration.getNotifications().then((notifications) => {
      for (const notification of notifications) notification.close();
    }),
    updateAppBadge(navigator, 0),
  ]);
  if (results.some(({ status }) => status === 'rejected')) {
    throw new Error('Could not clear this device’s push state.');
  }
}

/**
 * Enable Web Push for the account that selected Enable.
 *
 * @param registration - The ready app worker registration.
 * @param key - Base64url VAPID public key.
 * @param userId - Account initiating opt-in.
 */
export async function subscribePush(
  registration: PushRegistration,
  key: string,
  userId: string,
): Promise<void> {
  await withPushLock(async () => {
    if ((await fetchMe()).id !== userId) throw new Error('The active account changed.');
    const { pushManager } = registration;
    const owner = await pushOwner();
    const existing = await pushManager.getSubscription();
    if (owner !== userId && (owner !== null || existing !== null)) {
      await discardLocalPush(registration, existing);
    }
    const subscription =
      (owner === userId ? existing : null) ??
      (await pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: Uint8Array.from(
          atob(key.replaceAll('-', '+').replaceAll('_', '/')),
          (character) => character.charCodeAt(0),
        ),
      }));
    try {
      await registerPush(subscription.toJSON());
      await setPushOwner(userId);
    } catch (error) {
      await removePush(subscription.endpoint).catch(() => undefined);
      await discardLocalPush(registration, subscription).catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Remove the endpoint with the live cookie, then retire it on the device.
 * Local cleanup still runs when the API fails or the cookie has expired.
 *
 * @param registration - The app worker registration.
 */
export async function unsubscribePush(registration: PushRegistration): Promise<void> {
  await withPushLock(async () => {
    const subscription = await registration.pushManager.getSubscription();
    try {
      if (subscription !== null) await removePush(subscription.endpoint);
    } finally {
      await discardLocalPush(registration, subscription);
    }
  });
}

/** Release this device's Web Push subscription before logout. */
export async function releasePushOnLogout(): Promise<void> {
  const registration =
    'serviceWorker' in navigator && typeof PushManager !== 'undefined'
      ? await navigator.serviceWorker.getRegistration('/')
      : undefined;
  if (registration === undefined) await updateAppBadge(navigator, 0);
  else await unsubscribePush(registration);
}

/**
 * Read the account associated with the current cookie, including expiry.
 *
 * @returns The authenticated account ID, or null once the session expires.
 */
async function currentAccount(): Promise<string | null> {
  try {
    return (await fetchMe()).id;
  } catch (error) {
    if (isUnauthorized(error)) return null;
    throw error;
  }
}

/**
 * Register a rotated subscription only for its opted-in, authenticated owner.
 *
 * @param registration - The worker's registration.
 * @param previous - Old subscription, if the browser supplied one.
 * @param replacement - New subscription, if the browser already renewed it.
 */
export async function rotatePushSubscription(
  registration: PushRegistration,
  previous: PushSubscription | null | undefined,
  replacement: PushSubscription | null | undefined,
): Promise<void> {
  await withPushLock(async () => {
    const owner = await pushOwner();
    if (owner === null || (await currentAccount()) !== owner) {
      const current = replacement ?? (await registration.pushManager.getSubscription());
      await discardLocalPush(registration, current);
      return;
    }
    const renewed =
      replacement ??
      (previous == null ? null : await registration.pushManager.subscribe(previous.options));
    if (renewed === null) return;
    await registerPush(renewed.toJSON());
    if (previous != null && previous.endpoint !== renewed.endpoint)
      await removePush(previous.endpoint);
  });
}

/**
 * Resynchronize an opted-in browser on launch and when it goes back online.
 * A leftover endpoint from another account is retired on the device.
 *
 * @param userId - Account loaded by the signed-in layout.
 */
export async function reconcilePush(userId: string): Promise<void> {
  if (pushPermission() === null) return;
  await withPushLock(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (registration === undefined) return;
    const subscription = await registration.pushManager.getSubscription();
    const owner = await pushOwner();
    if (owner === null && subscription === null) return;
    const activeAccount = await currentAccount();
    if (
      owner === null ||
      activeAccount !== owner ||
      subscription === null ||
      Notification.permission !== 'granted'
    ) {
      await discardLocalPush(registration, subscription);
      return;
    }
    if (activeAccount === userId) await registerPush(subscription.toJSON());
  });
}

/**
 * Start the push-only worker and await its active registration.
 *
 * @returns A worker registration with a ready PushManager.
 */
export async function preparePush(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register(PUSH_WORKER_URL, { type: 'module', scope: '/' });
  return navigator.serviceWorker.ready;
}
