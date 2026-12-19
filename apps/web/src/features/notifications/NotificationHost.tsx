import { useQuery } from '@tanstack/react-query';
import type { Notification as InboxNotification } from '@app/protocol';
import { Link, useRouter } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { beforeLogout } from '../auth/before-logout';
import { meQuery } from '../auth/queries';
import { reconcilePush, releasePushOnLogout } from './push';
import { CHECK_VISIBLE_SESSION, isSessionVisible, updateAppBadge } from './push-delivery';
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
  const router = useRouter();
  const [toast, setToast] = useState<InboxNotification | null>(null);
  useEffect(
    () =>
      centre.start((notification) => {
        const visible = isSessionVisible(notification.sessionId, [
          {
            path: router.state.location.pathname,
            focused: document.visibilityState === 'visible',
          },
        ]);
        if (visible) {
          if (notification.type !== 'needs_input') void centre.read({ ids: [notification.id] });
          return;
        }
        setToast(notification);
      }),
    [centre, router],
  );
  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => {
      setToast(null);
    }, 6_000);
    return () => {
      clearTimeout(timer);
    };
  }, [toast]);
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
    <>
      <p role="status" aria-label="Notification updates" aria-atomic="true" className="sr-only">
        {state.announcement}
      </p>
      {toast !== null && (
        <aside
          aria-label="New notification"
          className="fixed right-4 bottom-4 z-40 w-80 max-w-[calc(100%-2rem)] rounded-control border border-line bg-surface-2 p-3 shadow-lg"
        >
          <p className="m-0 line-clamp-2 text-ui font-medium [overflow-wrap:anywhere]">
            {toast.title}
          </p>
          <div className="mt-1 flex items-center justify-between gap-2 text-secondary">
            {toast.sessionId === null ? (
              <Link
                to="/"
                hash="notifications"
                className="inline-flex items-center mobile:min-h-10"
                onClick={() => {
                  setToast(null);
                }}
              >
                Open inbox
              </Link>
            ) : (
              <Link
                to="/sessions/$sessionId"
                params={{ sessionId: toast.sessionId }}
                className="inline-flex items-center mobile:min-h-10"
                onClick={() => {
                  void centre.read({ ids: [toast.id] });
                  setToast(null);
                }}
              >
                Open session
              </Link>
            )}
            <Button
              touchTarget
              onClick={() => {
                setToast(null);
              }}
            >
              Dismiss
            </Button>
          </div>
        </aside>
      )}
    </>
  );
}
