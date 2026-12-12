import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { beforeLogout } from '../auth/before-logout';
import { meQuery } from '../auth/queries';
import { reconcilePush, releasePushOnLogout } from './push';
import { CHECK_VISIBLE_SESSION, updateAppBadge } from './push-delivery';
import { pushOwner, withPushLock } from './push-owner';
import { useNotifications } from './store';

/**
 * Keep one stream for the whole signed-in layout and answer the push worker
 * about the current SPA route. No worker is installed here on page load.
 *
 * @returns Nothing visible.
 */
export function NotificationHost() {
  const { state, centre } = useNotifications();
  const userId = useQuery(meQuery()).data?.id;
  useEffect(() => centre.start(), [centre]);
  useEffect(() => beforeLogout(releasePushOnLogout), []);
  const unread = state.list?.unreadCount;
  useEffect(() => {
    if (
      userId === undefined ||
      unread === undefined ||
      typeof Notification === 'undefined' ||
      Notification.permission !== 'granted'
    )
      return;
    let active = true;
    void withPushLock(async () => {
      if ((await pushOwner()) === userId && active) await updateAppBadge(navigator, unread);
    }).catch(() => undefined);
    return () => {
      active = false;
    };
  }, [userId, unread]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const workers = navigator.serviceWorker;
    const respond = (event: MessageEvent<unknown>): void => {
      if (event.data !== CHECK_VISIBLE_SESSION) return;
      event.ports[0]?.postMessage({
        path: window.location.pathname + window.location.hash,
        focused: document.visibilityState === 'visible' && document.hasFocus(),
      });
    };
    const sync = (): void => {
      if (userId !== undefined) void reconcilePush(userId).catch(() => undefined);
    };
    workers.addEventListener('message', respond);
    workers.startMessages();
    window.addEventListener('online', sync);
    sync();
    return () => {
      workers.removeEventListener('message', respond);
      window.removeEventListener('online', sync);
    };
  }, [userId]);
  return (
    <p role="status" aria-label="Notification updates" aria-atomic="true" className="sr-only">
      {state.announcement}
    </p>
  );
}
