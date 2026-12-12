import { IdSchema, PushMessageSchema, type PushMessage } from '@app/protocol';

/** Link to open the bell when the notification has no remaining session. */
export const NOTIFICATIONS_HASH = 'notifications';

/** Worker message asking a page to report its live session URL and focus. */
export const CHECK_VISIBLE_SESSION = 'notifications:check-visible-session';

/**
 * Reflect the unread count on the installed app icon when supported.
 *
 * @param badge - Browser or service worker navigator with optional badge methods.
 * @param unread - The current unread count.
 */
export async function updateAppBadge(
  badge: Partial<NavigatorBadge>,
  unread: number,
): Promise<void> {
  try {
    if (unread === 0) await badge.clearAppBadge?.();
    else await badge.setAppBadge?.(unread);
  } catch {
    // Platform badge errors never affect the centre or push delivery.
  }
}

/**
 * Convert a validated session id into a same-origin app path.
 *
 * @param sessionId - Session id from the payload or notification data.
 * @returns The session path, or the home bell when the session is absent.
 */
export function pushPath(sessionId: unknown): string {
  const parsed = IdSchema.safeParse(sessionId);
  return parsed.success
    ? `/sessions/${encodeURIComponent(parsed.data)}`
    : `/#${NOTIFICATIONS_HASH}`;
}

/**
 * Validate a push payload and prepare the native notification.
 *
 * @param payload - Decrypted payload from the push event.
 * @returns The payload and display options, or null for malformed input.
 */
export function pushDelivery(payload: unknown): {
  message: PushMessage;
  notification: NotificationOptions;
} | null {
  const parsed = PushMessageSchema.safeParse(payload);
  if (!parsed.success) return null;
  const message = parsed.data;
  return {
    message,
    notification: {
      body: [message.body, message.context].filter(Boolean).join('\n'),
      icon: '/icons/icon-192.png',
      tag: message.notificationId,
      data: message.sessionId,
    },
  };
}

/**
 * Check whether a push's session is already visible to the user.
 *
 * @param sessionId - Session from the push payload.
 * @param windows - Live paths and focus reported by the app windows.
 * @returns True when a focused window is showing the target session.
 */
export function isSessionVisible(
  sessionId: string | null,
  windows: readonly { path: string | null; focused: boolean }[],
): boolean {
  if (sessionId === null) return false;
  const target = pushPath(sessionId);
  return windows.some(({ focused, path }) => focused && path?.split('#')[0] === target);
}

/**
 * Choose a window to reuse, favoring a tab already showing the target.
 *
 * @param clients - App windows in the worker's scope, ordered most recently focused first.
 * @param path - The desired app path, including any hash.
 * @returns The window and whether it needs navigation, or null if the app is closed.
 */
export function pushClickTarget<T extends { path: string | null }>(
  clients: readonly T[],
  path: string,
): { client: T; navigate: boolean } | null {
  const matching = clients.find((client) => client.path === path);
  if (matching !== undefined) return { client: matching, navigate: false };
  const [first] = clients;
  return first === undefined ? null : { client: first, navigate: true };
}
