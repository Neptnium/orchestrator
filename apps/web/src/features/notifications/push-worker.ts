/// <reference lib="webworker" />

import { rotatePushSubscription } from './push';
import {
  CHECK_VISIBLE_SESSION,
  isSessionVisible,
  pushClickTarget,
  pushDelivery,
  pushPath,
  updateAppBadge,
} from './push-delivery';
import { pushOwner, withPushLock } from './push-owner';

const worker = self as unknown as ServiceWorkerGlobalScope;
const navigator = worker.navigator as WorkerNavigator & {
  userAgentData?: { brands: readonly { brand: string }[] };
};

interface ClientState {
  path: string | null;
  focused: boolean;
}

/**
 * Get the live route from a window. WindowClient.url reflects the last
 * document navigation and can lag behind the SPA router.
 *
 * @param client - A window of this origin.
 * @returns The reported route and focus, or an unknown route when there is no reply.
 */
function clientState(client: WindowClient): Promise<ClientState> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (state: ClientState): void => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(state);
    };
    const timer = setTimeout(() => {
      finish({ path: null, focused: false });
    }, 250);
    channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data !== 'object' || data === null || !('path' in data) || !('focused' in data))
        return;
      if (typeof data.path !== 'string' || typeof data.focused !== 'boolean') return;
      finish({ path: data.path, focused: data.focused });
    };
    try {
      client.postMessage(CHECK_VISIBLE_SESSION, [channel.port2]);
    } catch {
      finish({ path: null, focused: false });
    }
  });
}

/**
 * Reflect the unread count and present a valid push according to the browser's
 * foreground notification requirements.
 *
 * @param payload - JSON payload from the push service.
 */
async function deliver(payload: unknown): Promise<void> {
  const delivery = pushDelivery(payload);
  if (delivery === null) return;
  const { message, notification } = delivery;
  const owner = await pushOwner();
  if (owner === null) return;
  const clients =
    message.sessionId === null
      ? []
      : (await worker.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter(
          (client) => client.focused && client.visibilityState === 'visible',
        );
  const states = await Promise.all(clients.map(clientState));
  const foreground = isSessionVisible(message.sessionId, states);
  const badge = updateAppBadge(navigator, message.unreadCount);

  // Chromium exempts visible tabs. WebKit requires a displayed notification
  // and can revoke subscriptions after silent pushes, so request quiet display
  // whenever the visible-tab exemption is unknown.
  if (foreground && navigator.userAgentData?.brands.some(({ brand }) => brand === 'Chromium')) {
    await badge;
    return;
  }

  await Promise.all([
    badge,
    worker.registration.showNotification(message.title, {
      ...notification,
      data: { owner, sessionId: message.sessionId },
      ...(foreground ? { silent: true } : {}),
    }),
  ]);
}

/**
 * Focus the matching app window, navigate another app window, or launch the PWA.
 *
 * @param data - Account and session stored with the displayed notification.
 */
async function openNotification(data: unknown): Promise<void> {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('owner' in data) ||
    !('sessionId' in data) ||
    typeof data.owner !== 'string' ||
    (await pushOwner()) !== data.owner
  ) {
    return;
  }
  const path = pushPath(data.sessionId);
  const clients = (
    await worker.clients.matchAll({ type: 'window', includeUncontrolled: true })
  ).filter(({ frameType }) => frameType === 'top-level' || frameType === 'auxiliary');
  const states = await Promise.all(
    clients.map(async (window) => ({
      ...(await clientState(window)),
      window,
    })),
  );
  const target = pushClickTarget(states, path);
  if (target !== null) {
    try {
      const window = target.navigate
        ? await target.client.window.navigate(path)
        : target.client.window;
      if (window !== null) {
        await window.focus();
        return;
      }
    } catch {
      // The window can have closed during the click.
    }
  }
  await worker.clients.openWindow(path);
}

worker.addEventListener('install', (event) => {
  event.waitUntil(worker.skipWaiting());
});
worker.addEventListener('activate', (event) => {
  event.waitUntil(worker.clients.claim());
});
worker.addEventListener('push', (event) => {
  try {
    const payload: unknown = event.data?.json();
    event.waitUntil(withPushLock(() => deliver(payload)));
  } catch {
    // Invalid payload. Never include it in diagnostics.
  }
});
worker.addEventListener('notificationclick', (event) => {
  const data: unknown = event.notification.data;
  event.notification.close();
  event.waitUntil(withPushLock(() => openNotification(data)));
});
worker.addEventListener('pushsubscriptionchange', (event) => {
  const { oldSubscription, newSubscription } = event;
  event.waitUntil(
    rotatePushSubscription(worker.registration, oldSubscription, newSubscription).catch(
      () => undefined,
    ),
  );
});
