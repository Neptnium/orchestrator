import { useEffect } from 'react';
import { reconcilePush } from './push';
import { CHECK_VISIBLE_SESSION, updateAppBadge } from './push-delivery';
import { useNotifications } from './store';

/**
 * Keep one stream for the whole signed-in layout and answer the push worker
 * about the current SPA route. No worker is installed here on page load.
 *
 * @returns Nothing visible.
 */
export function NotificationHost() {
  const { state, centre } = useNotifications();
  useEffect(() => centre.start(), [centre]);
  const unread = state.list?.unreadCount;
  useEffect(() => {
    if (
      unread === undefined ||
      typeof Notification === 'undefined' ||
      Notification.permission !== 'granted'
    )
      return;
    void updateAppBadge(navigator, unread);
  }, [unread]);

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
      void reconcilePush().catch(() => undefined);
    };
    workers.addEventListener('message', respond);
    workers.startMessages();
    window.addEventListener('online', sync);
    sync();
    return () => {
      workers.removeEventListener('message', respond);
      window.removeEventListener('online', sync);
    };
  }, []);
  return null;
}
