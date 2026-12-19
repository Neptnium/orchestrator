import type { Notification, NotificationFrame, NotificationList } from '@app/protocol';

/** Authoritative empty snapshot after a successful Clear all. */
export const EMPTY_NOTIFICATIONS: NotificationList = {
  notifications: [],
  total: 0,
  unreadCount: 0,
  hasMore: false,
};

/** The received changes to the notification centre. */
export type NotificationChange =
  | { kind: 'snapshot'; list: NotificationList }
  | { kind: 'notification'; frame: NotificationFrame }
  | { kind: 'page'; page: NotificationList }
  | { kind: 'cleared' };

/**
 * Return whether a row belongs after another one (the server uses created time and id).
 *
 * @param row - Candidate row.
 * @param other - Row to compare against.
 * @returns True for an older row or a lower id at the same instant.
 */
function older(row: Notification, other: Notification): boolean {
  const time = Date.parse(row.createdAt) - Date.parse(other.createdAt);
  return time === 0 ? row.id < other.id : time < 0;
}

/**
 * Fold a notification frame or page. A snapshot replaces even the loaded older
 * pages, since bulk changes and reconnects can invalidate their read state or cursor.
 *
 * @param current - The loaded pages and latest counts.
 * @param change - A validated update.
 * @returns The new list and counts.
 */
export function foldNotifications(
  current: NotificationList,
  change: NotificationChange,
): NotificationList {
  switch (change.kind) {
    case 'snapshot':
      return change.list;
    case 'cleared':
      return EMPTY_NOTIFICATIONS;
    case 'page': {
      const known = new Set(current.notifications.map(({ id }) => id));
      return {
        ...change.page,
        notifications: [
          ...current.notifications,
          ...change.page.notifications.filter(({ id }) => !known.has(id)),
        ],
      };
    }
    case 'notification': {
      const { notification, unreadCount, total } = change.frame;
      const rows = current.notifications.filter(({ id }) => id !== notification.id);
      const isLoaded = rows.length !== current.notifications.length;
      const last = rows.at(-1);
      const notifications =
        current.hasMore && !isLoaded && last !== undefined && older(notification, last)
          ? rows
          : [...rows, notification].sort((a, b) => (older(a, b) ? 1 : older(b, a) ? -1 : 0));
      return {
        notifications: notifications.slice(0, total),
        unreadCount,
        total,
        groupCounts: change.frame.groupCounts,
        hasMore: total > notifications.length,
      };
    }
  }
}

/** A session's loaded notices or a single notice without a session. */
export interface NotificationGroup {
  key: string;
  sessionId: string | null;
  latest: Notification;
  rows: Notification[];
  unreadCount: number;
  total: number;
}

/**
 * Fold newest-first rows by session while keeping standalone notices distinct.
 * @param list - Loaded pages and optional counts across all pages.
 * @returns Groups ordered by their latest notice.
 */
export function groupNotifications(list: NotificationList): NotificationGroup[] {
  const groups = new Map<string, NotificationGroup>();
  for (const row of list.notifications) {
    const key = row.sessionId === null ? `notice:${row.id}` : `session:${row.sessionId}`;
    const group = groups.get(key) ?? {
      key,
      sessionId: row.sessionId,
      latest: row,
      rows: [],
      unreadCount: 0,
      total: 0,
    };
    group.rows.push(row);
    group.total++;
    if (row.readAt === null) group.unreadCount++;
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    ...(group.sessionId === null ? undefined : list.groupCounts?.[group.sessionId]),
  }));
}
