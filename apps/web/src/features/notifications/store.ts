import {
  NOTIFICATION_SSE_EVENT_NAMES,
  NotificationFrameSchema,
  NotificationListSchema,
  type MarkNotificationsReadRequest,
  type Notification,
  type NotificationList,
} from '@app/protocol';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  clearNotifications,
  isUnavailable,
  listNotifications,
  markNotificationsRead,
  NOTIFICATION_STREAM,
} from './api';
import { EMPTY_NOTIFICATIONS, foldNotifications, type NotificationChange } from './fold';

interface CentreState {
  list: NotificationList | null;
  loading: boolean;
  paging: boolean;
  clearing: boolean;
  unavailable: boolean;
  error: string | null;
  announcement: string;
  retry: 'refresh' | 'more' | 'clear' | 'read';
}

const INITIAL_STATE: CentreState = {
  list: null,
  loading: true,
  paging: false,
  clearing: false,
  unavailable: false,
  error: null,
  announcement: '',
  retry: 'refresh',
};

/**
 * Create the centre state for one signed-in app, independent of top bar remounts.
 *
 * @returns The observable state, lifecycle and actions.
 */
function createCentre() {
  let state = INITIAL_STATE;
  const listeners = new Set<() => void>();
  let lifetime: AbortController | undefined;
  let source: EventSource | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let refreshing = false;
  let failedRead: MarkNotificationsReadRequest | undefined;
  let failedClear: string | undefined;
  let onArrival: ((notification: Notification) => void) | undefined;

  const patch = (update: Partial<CentreState>): void => {
    state = { ...state, ...update };
    for (const listener of listeners) listener();
  };
  const publish = (change: NotificationChange): void => {
    const previous = state.list;
    const list = foldNotifications(previous ?? EMPTY_NOTIFICATIONS, change);
    const added = previous !== null && list.total > previous.total;
    const announcement =
      added && (change.kind === 'notification' || change.kind === 'snapshot')
        ? `New notifications. ${list.unreadCount} unread, ${list.total} total.`
        : state.announcement;
    patch({ list, announcement, unavailable: false });
  };

  function connect(): void {
    if (source !== undefined) return;
    if (typeof EventSource === 'undefined') {
      fallback = setTimeout(() => {
        void refresh();
      }, 15_000);
      return;
    }
    const stream = new EventSource(NOTIFICATION_STREAM);
    source = stream;
    stream.addEventListener(
      NOTIFICATION_SSE_EVENT_NAMES.snapshot,
      (event: MessageEvent<string>) => {
        if (source !== stream) return;
        const parsed = NotificationListSchema.safeParse(decode(event.data));
        if (!parsed.success) return;
        const arrivals = new Set(parsed.data.arrivals);
        const known = new Set(state.list?.notifications.map((row) => row.id));
        publish({ kind: 'snapshot', list: parsed.data });
        for (const row of parsed.data.notifications) {
          if (arrivals.has(row.id) && !known.has(row.id) && row.readAt === null) onArrival?.(row);
        }
      },
    );
    stream.addEventListener(
      NOTIFICATION_SSE_EVENT_NAMES.notification,
      (event: MessageEvent<string>) => {
        if (source !== stream) return;
        const parsed = NotificationFrameSchema.safeParse(decode(event.data));
        if (!parsed.success) return;
        const { notification, arrived } = parsed.data;
        const known = state.list?.notifications.some((row) => row.id === notification.id);
        publish({ kind: 'notification', frame: parsed.data });
        if (arrived !== false && !known && notification.readAt === null) onArrival?.(notification);
      },
    );
    stream.addEventListener('error', () => {
      // CONNECTING is the browser's own retry. Keep the last counts until its snapshot.
      if (source !== stream || stream.readyState !== EventSource.CLOSED) return;
      stream.close();
      source = undefined;
      fallback = setTimeout(() => {
        void refresh();
      }, 15_000);
    });
  }

  async function refresh(): Promise<void> {
    const signal = lifetime?.signal;
    if (signal === undefined || refreshing) return;
    clearTimeout(fallback);
    refreshing = true;
    const previous = state.list;
    patch({ loading: previous === null, error: null, unavailable: false });
    try {
      const list = await listNotifications();
      if (signal.aborted) return;
      if (state.list === previous) publish({ kind: 'snapshot', list });
      connect();
    } catch (error) {
      if (signal.aborted) return;
      const unavailable = isUnavailable(error);
      patch({
        unavailable,
        error: unavailable ? null : 'Could not load notifications.',
        retry: 'refresh',
      });
      if (!unavailable && source === undefined) {
        fallback = setTimeout(() => {
          void refresh();
        }, 15_000);
      }
    } finally {
      if (!signal.aborted) {
        refreshing = false;
        patch({ loading: false });
      }
    }
  }

  async function more(): Promise<void> {
    const signal = lifetime?.signal;
    const list = state.list;
    const before = list?.notifications.at(-1)?.id;
    if (signal === undefined || state.paging || list?.hasMore !== true || before === undefined)
      return;
    patch({ paging: true, error: null });
    try {
      const page = await listNotifications(before);
      if (!signal.aborted && state.list === list) publish({ kind: 'page', page });
    } catch {
      if (!signal.aborted && state.list === list) {
        patch({ error: 'Could not load older notifications.', retry: 'more' });
      }
    } finally {
      if (!signal.aborted) patch({ paging: false });
    }
  }

  async function read(selection: MarkNotificationsReadRequest): Promise<void> {
    const signal = lifetime?.signal;
    const previous = state.list;
    if (signal === undefined) return;
    try {
      const counts = await markNotificationsRead(selection);
      if (signal.aborted) return;
      if (state.list !== previous || previous === null) {
        void refresh();
        return;
      }
      const readAt = new Date().toISOString();
      const groupCounts =
        previous.groupCounts === undefined ? undefined : { ...previous.groupCounts };
      const notifications = previous.notifications.map((row) => {
        if (
          row.readAt !== null ||
          !(
            selection.all === true ||
            selection.sessionId === row.sessionId ||
            selection.ids?.includes(row.id)
          )
        )
          return row;
        if (groupCounts !== undefined && row.sessionId !== null) {
          const group = groupCounts[row.sessionId];
          if (group !== undefined)
            groupCounts[row.sessionId] = {
              ...group,
              unreadCount: Math.max(0, group.unreadCount - 1),
            };
        }
        return { ...row, readAt };
      });
      if (groupCounts !== undefined) {
        for (const [id, group] of Object.entries(groupCounts)) {
          if (selection.all === true || selection.sessionId === id)
            groupCounts[id] = { ...group, unreadCount: 0 };
        }
      }
      patch({ list: { ...previous, ...counts, notifications, groupCounts } });
    } catch {
      if (!signal.aborted) {
        failedRead = selection;
        patch({ error: 'Could not mark notifications as read.', retry: 'read' });
      }
    }
  }

  async function clear(sessionId?: string): Promise<void> {
    const signal = lifetime?.signal;
    const previous = state.list;
    if (signal === undefined || state.clearing) return;
    patch({ clearing: true, error: null });
    try {
      await clearNotifications(sessionId);
      if (signal.aborted) return;
      if (sessionId === undefined && state.list === previous) publish({ kind: 'cleared' });
      else if (sessionId !== undefined || state.list?.total !== 0) await refresh();
      patch({
        announcement:
          sessionId === undefined ? 'Notifications cleared.' : 'Session notifications cleared.',
      });
    } catch {
      if (!signal.aborted) {
        failedClear = sessionId;
        patch({ error: 'Could not clear notifications.', retry: 'clear' });
      }
    } finally {
      if (!signal.aborted) patch({ clearing: false });
    }
  }

  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start(arrive: (notification: Notification) => void) {
      onArrival = arrive;
      lifetime = new AbortController();
      void refresh();
      return () => {
        lifetime?.abort();
        lifetime = undefined;
        source?.close();
        source = undefined;
        clearTimeout(fallback);
        refreshing = false;
        failedRead = undefined;
        failedClear = undefined;
        onArrival = undefined;
        state = INITIAL_STATE;
      };
    },
    refresh,
    more,
    read,
    clear,
    retry() {
      const action = state.retry;
      patch({ error: null });
      switch (action) {
        case 'read':
          if (failedRead !== undefined) void read(failedRead);
          break;
        case 'more':
          void more();
          break;
        case 'clear':
          void clear(failedClear);
          break;
        case 'refresh':
          void refresh();
          break;
      }
    },
  };
}

/**
 * Decode an SSE frame without logging malformed input.
 *
 * @param data - JSON frame text.
 * @returns Parsed data or undefined.
 */
function decode(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

const centres = new WeakMap<QueryClient, ReturnType<typeof createCentre>>();

/**
 * Get the centre for this app's query client, shared with the signed-in host.
 *
 * @returns The observable centre.
 */
function useNotificationCentre() {
  const client = useQueryClient();
  let centre = centres.get(client);
  if (centre === undefined) {
    centre = createCentre();
    centres.set(client, centre);
  }
  return centre;
}

/**
 * Subscribe to the centre without tying its lifecycle to a specific page.
 *
 * @returns The current state and its actions.
 */
export function useNotifications() {
  const centre = useNotificationCentre();
  return {
    state: useSyncExternalStore(centre.subscribe, centre.snapshot, centre.snapshot),
    centre,
  };
}
