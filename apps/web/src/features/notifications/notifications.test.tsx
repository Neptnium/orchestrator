// @vitest-environment jsdom
import { NotificationListSchema } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, waitFor } from '../../../test/app';
import { button, cleanup, click, press } from '../../../test/dom';
import {
  emptyNotifications,
  incoming,
  initialNotifications,
  needsInputNotification,
  reviewNotification,
} from '../../../test/fixtures/v2/notifications/fixtures';
import { error, json } from '../../../test/fixtures/v2/responses';
import { project } from '../../../test/fixtures/v2/shared/project';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions';
import { NOTIFICATION_STREAM } from './api';

const route = `/projects/${project.id}/board`;
const bellSelector = 'button[aria-label^="Notifications"][aria-haspopup="dialog"]';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Finds the notification bell in the current top bar. */
function bell(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>(bellSelector);
  if (found === null) throw new Error('Notification bell is missing');
  return found;
}

/** Finds the notification overlay when open. */
function dialog(): HTMLElement | null {
  return document.querySelector('[role="dialog"][aria-label="Notifications"]');
}

describe('notification centre', () => {
  it('moves focus through rows, closes on Escape and gives focus back to the bell', async () => {
    await renderApp({ route });
    const trigger = bell();
    expect(trigger.getAttribute('aria-label')).toBe('Notifications, 2 unread');
    trigger.focus();
    click(trigger);

    const list = document.activeElement;
    expect(list?.getAttribute('aria-label')).toBe('Notification list');
    if (list === null) throw new Error('The list was not focused');
    press(list, 'ArrowDown');
    expect(document.activeElement?.getAttribute('data-notification-row')).toBe(
      needsInputNotification.id,
    );
    press(document.activeElement ?? list, 'ArrowDown');
    expect(document.activeElement?.getAttribute('data-notification-row')).toBe(
      reviewNotification.id,
    );
    press(document.activeElement ?? list, 'ArrowUp');
    expect(document.activeElement?.getAttribute('data-notification-row')).toBe(
      needsInputNotification.id,
    );
    press(document.activeElement ?? list, 'Escape');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('marks a selected row read, navigates to its session and keeps the same stream', async () => {
    const app = await renderApp({ route });
    const stream = app.eventStreams[NOTIFICATION_STREAM];
    expect(stream).toBeDefined();
    click(bell());
    const row = document.querySelector<HTMLAnchorElement>(
      `[data-notification-row="${needsInputNotification.id}"]`,
    );
    expect(row?.getAttribute('href')).toBe(fixtureSessionPath('toy-debug-port'));
    if (row === null) throw new Error('The worker row is missing');
    click(row);
    await waitFor(
      () => app.router.state.location.pathname === fixtureSessionPath('toy-debug-port'),
    );
    await waitFor(() => bell().getAttribute('aria-label') === 'Notifications, 1 unread');
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: '/api/notifications/read',
      body: { ids: [needsInputNotification.id] },
    });
    expect(dialog()).toBeNull();
    expect(app.eventStreams[NOTIFICATION_STREAM]).toBe(stream);
    expect(stream?.closed()).toBe(false);
  });

  it('expands clipped notification text without opening or reading the notification', async () => {
    try {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.title.startsWith('This worker is waiting for your input on a long session')
          ? 80
          : 0;
      });
      const { requests, router } = await renderApp({
        route,
        mobile: true,
        mock: { notifications: 'long' },
      });
      click(bell());
      const expand = button('Show full text');
      expect(expand.getAttribute('aria-expanded')).toBe('false');
      click(expand);
      expect(expand.getAttribute('aria-expanded')).toBe('true');
      const row = document.getElementById(expand.getAttribute('aria-controls')!);
      expect(row?.textContent).toContain('and a descriptive title.');
      expect(row?.textContent).toContain('while leaving the other rows visible.');
      expect(router.state.location.pathname).toBe(route);
      expect(requests.some((request) => request.path === '/api/notifications/read')).toBe(false);
      click(button('Show less'));
      expect(expand.getAttribute('aria-expanded')).toBe('false');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('uses the pull request URL in a new tab', async () => {
    await renderApp({ route });
    click(bell());
    const row = document.querySelector<HTMLAnchorElement>(
      `[data-notification-row="${reviewNotification.id}"]`,
    );
    expect(row?.getAttribute('href')).toBe(reviewNotification.pullRequest?.url);
    expect(row?.getAttribute('target')).toBe('_blank');
    expect(row?.getAttribute('rel')).toContain('noopener');
  });

  it('folds new and read frames, retains count during reconnect, then replaces it from a snapshot', async () => {
    const { eventStreams } = await renderApp({ route });
    const stream = eventStreams[NOTIFICATION_STREAM];
    expect(stream).toBeDefined();
    const status = document.querySelector('[role="status"][aria-label="Notification updates"]');
    expect(status?.textContent).toBe('');
    act(() => stream?.send('notification', incoming));
    expect(status?.textContent).toBe('New notifications. 3 unread, 11 total.');
    click(bell());
    expect(bell().getAttribute('aria-label')).toBe('Notifications, 3 unread');
    expect(
      dialog()?.querySelector('[data-notification-row]')?.getAttribute('data-notification-row'),
    ).toBe(incoming.notification.id);
    act(() =>
      stream?.send('notification', {
        ...incoming,
        unreadCount: 2,
        notification: { ...incoming.notification, readAt: incoming.notification.createdAt },
      }),
    );
    expect(bell().getAttribute('aria-label')).toBe('Notifications, 2 unread');
    expect(dialog()?.querySelector('[data-notification-row]')?.textContent).not.toContain(
      'Unread.',
    );

    act(() => stream?.disconnect());
    expect(bell().getAttribute('aria-label')).toBe('Notifications, 2 unread');
    expect(hasText(incoming.notification.title)).toBe(true);
    act(() => stream?.send('snapshot', emptyNotifications));
    expect(bell().getAttribute('aria-label')).toBe('Notifications');
    expect(hasText('No notifications yet.')).toBe(true);
    expect(button('Clear all').disabled).toBe(true);
  });

  it('updates the live region for a second arrival with the same unread count', async () => {
    const { eventStreams } = await renderApp({ route });
    const stream = eventStreams[NOTIFICATION_STREAM];
    const status = document.querySelector('[aria-label="Notification updates"]');
    act(() => stream?.send('notification', incoming));
    const first = status?.textContent;
    act(() =>
      stream?.send('notification', {
        ...incoming,
        unreadCount: 2,
        notification: { ...incoming.notification, readAt: incoming.notification.createdAt },
      }),
    );
    expect(status?.textContent).toBe(first);
    act(() =>
      stream?.send('notification', {
        ...incoming,
        total: incoming.total + 1,
        notification: { ...incoming.notification, id: '0000000d-0000-4000-8000-0000000000ff' },
      }),
    );
    expect(status?.textContent).not.toBe(first);
    expect(status?.textContent).toContain('3 unread');
  });

  it('loads older rows and clears the notifications in the centre', async () => {
    const cursors: string[] = [];
    const app = await renderApp({
      route,
      mock: { notifications: 'paged' },
      respond: ({ pathname, searchParams, method }) => {
        if (pathname === '/api/notifications' && method === 'GET') {
          const cursor = searchParams.get('before');
          if (cursor !== null) cursors.push(cursor);
        }
        return undefined;
      },
    });
    click(bell());
    expect(dialog()?.querySelectorAll('[data-notification-row]')).toHaveLength(3);
    click(button('Load older notifications'));
    await waitFor(() => dialog()?.querySelectorAll('[data-notification-row]').length === 6);
    expect(cursors).toEqual([initialNotifications.notifications[2]?.id]);
    const status = document.querySelector('[role="status"][aria-label="Notification updates"]');
    expect(status?.textContent).toBe('');
    click(button('Clear all'));
    await waitFor(() => hasText('No notifications yet.'));
    expect(status?.textContent).toBe('Notifications cleared.');
    expect(app.requests).toContainEqual({ method: 'DELETE', path: '/api/notifications', body: {} });
    expect(bell().getAttribute('aria-label')).toBe('Notifications');
  });

  it('discards an old page after a bulk snapshot during the request', async () => {
    let finish: (() => void) | undefined;
    const { eventStreams } = await renderApp({
      route,
      mock: { notifications: 'paged' },
      respond: ({ pathname, searchParams }) => {
        if (pathname !== '/api/notifications' || !searchParams.has('before')) return undefined;
        return new Promise((resolve) => {
          finish = () => {
            resolve(
              json(
                200,
                NotificationListSchema.parse({
                  ...initialNotifications,
                  notifications: initialNotifications.notifications.slice(3),
                }),
              ),
            );
          };
        });
      },
    });
    click(bell());
    click(button('Load older notifications'));
    expect(finish).toBeDefined();
    await act(() => {
      eventStreams[NOTIFICATION_STREAM]?.send('snapshot', emptyNotifications);
      finish?.();
      return Promise.resolve();
    });
    expect(hasText('No notifications yet.')).toBe(true);
    expect(dialog()?.querySelectorAll('[data-notification-row]')).toHaveLength(0);
  });

  it('renders loading, retries an error and recovers when the list is available', async () => {
    let fail: (() => void) | undefined;
    let attempts = 0;
    await renderApp({
      route,
      respond: ({ pathname }) => {
        if (pathname !== '/api/notifications' || ++attempts > 1) return undefined;
        return new Promise((resolve) => {
          fail = () => {
            resolve(error(503, 'Unavailable', 'Temporary failure'));
          };
        });
      },
    });
    click(bell());
    expect(hasText('Loading notifications')).toBe(true);
    expect(fail).toBeDefined();
    await act(() => {
      fail?.();
      return Promise.resolve();
    });
    expect(hasText('Could not load notifications.')).toBe(true);
    click(button('Retry'));
    await waitFor(() => hasText(needsInputNotification.title));
  });

  it('recovers from a transient first load failure with the bell closed', async () => {
    let failFirstLoad: (() => void) | undefined;
    let attempts = 0;
    const { eventStreams } = await renderApp({
      route,
      respond: ({ pathname }) => {
        if (pathname !== '/api/notifications' || ++attempts > 1) return undefined;
        return new Promise((resolve) => {
          failFirstLoad = () => {
            resolve(error(503, 'Unavailable', 'Temporary failure'));
          };
        });
      },
    });
    expect(failFirstLoad).toBeDefined();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(() => {
        failFirstLoad?.();
        return Promise.resolve();
      });
      expect(eventStreams[NOTIFICATION_STREAM]).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_001);
      });
      expect(attempts).toBe(2);
      expect(dialog()).toBeNull();
      expect(bell().getAttribute('aria-label')).toBe('Notifications, 2 unread');

      const stream = eventStreams[NOTIFICATION_STREAM];
      expect(stream).toBeDefined();
      act(() => stream?.send('notification', incoming));
      expect(bell().getAttribute('aria-label')).toBe('Notifications, 3 unread');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens a modal sheet on a phone and closes it from the keyboard', async () => {
    await renderApp({ route: '/', mobile: true });
    const trigger = bell();
    trigger.focus();
    click(trigger);
    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    const close = named<HTMLButtonElement>('[role="dialog"] button', 'Close');
    expect(document.activeElement).toBe(close);
    if (close === null) throw new Error('Missing close button');
    press(close, 'Escape');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('opens the bell directly when a push has no session', async () => {
    const { router } = await renderApp({ route: '/#notifications' });
    expect(dialog()).not.toBeNull();
    press(document.activeElement ?? document.body, 'Escape');
    await waitFor(() => router.state.location.hash === '');
    expect(dialog()).toBeNull();
  });

  it('degrades cleanly against a server without the feature routes', async () => {
    const app = await renderApp({ route, mock: { notifications: 'missing' } });
    click(bell());
    expect(hasText('Notifications are unavailable on this server.')).toBe(true);
    expect(button('Clear all').disabled).toBe(true);
    expect(app.eventStreams[NOTIFICATION_STREAM]).toBeUndefined();
  });
});
