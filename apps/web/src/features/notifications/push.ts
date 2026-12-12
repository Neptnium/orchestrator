import { registerPush, removePush } from './api';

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

/**
 * Enable Web Push with the current browser subscription or a new one.
 *
 * @param manager - The ready service worker's PushManager.
 * @param key - Base64url VAPID public key.
 */
export async function subscribePush(manager: PushManager, key: string): Promise<void> {
  const existing = await manager.getSubscription();
  const subscription =
    existing ??
    (await manager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: Uint8Array.from(
        atob(key.replaceAll('-', '+').replaceAll('_', '/')),
        (character) => character.charCodeAt(0),
      ),
    }));
  try {
    await registerPush(subscription.toJSON());
  } catch (error) {
    // Roll back a new local subscription so the control remains actionable after a failed POST.
    if (existing === null) await subscription.unsubscribe().catch(() => undefined);
    throw error;
  }
}

/**
 * Disable Web Push for this browser. Remove the server registration first
 * so a transient network failure keeps the known endpoint available for retry.
 *
 * @param manager - The service worker's PushManager.
 */
export async function unsubscribePush(manager: PushManager): Promise<void> {
  const subscription = await manager.getSubscription();
  if (subscription === null) return;
  await removePush(subscription.endpoint);
  await subscription.unsubscribe();
}

/**
 * Register the rotated browser subscription and retire the previous endpoint.
 *
 * @param manager - The worker's push manager.
 * @param previous - Old subscription, if the browser supplied one.
 * @param replacement - New subscription, if the browser already renewed it.
 */
export async function rotatePushSubscription(
  manager: Pick<PushManager, 'subscribe'>,
  previous: PushSubscription | null | undefined,
  replacement: PushSubscription | null | undefined,
): Promise<void> {
  const renewed =
    replacement ?? (previous == null ? null : await manager.subscribe(previous.options));
  if (renewed === null) return;
  await registerPush(renewed.toJSON());
  if (previous != null && previous.endpoint !== renewed.endpoint)
    await removePush(previous.endpoint);
}

/**
 * Resynchronize an opted-in browser on launch and when it goes back online.
 * This also covers browsers that cannot send the rotation event to the worker.
 */
export async function reconcilePush(): Promise<void> {
  if (pushPermission() !== 'granted') return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription != null) await registerPush(subscription.toJSON());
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
