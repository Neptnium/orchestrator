import {
  MarkNotificationsReadRequestSchema,
  NotificationCountsSchema,
  NotificationListQuerySchema,
  NotificationListSchema,
  PushSubscriptionInfoSchema,
  PushSubscriptionRequestSchema,
  PushUnsubscribeRequestSchema,
  WebPushPublicKeySchema,
  type MarkNotificationsReadRequest,
  type NotificationList,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid, type HttpMethod } from '../../lib/http';

/** Authenticated stream, sending a new snapshot whenever the browser reconnects. */
export const NOTIFICATION_STREAM = '/api/notifications/stream';

/**
 * Decode notification data without including the response or validation error in logs.
 *
 * @param method - HTTP method.
 * @param path - API route.
 * @param schema - Protocol response validator.
 * @param body - Optional request body.
 * @returns The validated response.
 * @throws ApiRequestError when the request or validation fails.
 */
async function request<T>(
  method: HttpMethod,
  path: string,
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } },
  body?: unknown,
): Promise<T> {
  const value = await apiJson(method, path, { parse: (input) => input }, body);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiRequestError('Unexpected notification response.', 0);
  return parsed.data;
}

/**
 * Get the newest or an older page.
 *
 * @param before - The last id of the currently loaded page.
 * @returns A validated page and counts.
 */
export function listNotifications(before?: string): Promise<NotificationList> {
  const query = NotificationListQuerySchema.parse({ before });
  const search = new URLSearchParams({ groupCounts: 'true' });
  if (query.before !== undefined) search.set('before', query.before);
  return request('GET', `/api/notifications?${search.toString()}`, NotificationListSchema);
}

/**
 * Mark selected notifications read.
 *
 * @param body - Ids or the protocol's bulk flag.
 * @returns The counts after the change.
 */
export function markNotificationsRead(body: MarkNotificationsReadRequest) {
  return request(
    'POST',
    '/api/notifications/read',
    NotificationCountsSchema,
    MarkNotificationsReadRequestSchema.parse(body),
  );
}

/**
 * Clear the caller's inbox or one session group.
 * @param sessionId - Session group to clear, or omit to clear the whole inbox.
 */
export async function clearNotifications(sessionId?: string): Promise<void> {
  const path =
    sessionId === undefined
      ? '/api/notifications'
      : `/api/notifications/groups/${encodeURIComponent(sessionId)}`;
  await apiVoid('DELETE', path);
}

/**
 * Whether a feature route is unavailable on this installation.
 *
 * @param error - Error returned by the API client.
 * @returns True when the feature is missing or disabled.
 */
export function isUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.status === 404 || /\bnot configured\b/i.test(error.message))
  );
}

/**
 * Read the server's Web Push key. Older installations may omit the route.
 *
 * @returns Base64url public key or null when push is unavailable.
 */
export async function pushPublicKey(): Promise<string | null> {
  try {
    return (await request('GET', '/api/push/public-key', WebPushPublicKeySchema)).publicKey;
  } catch (error) {
    if (isUnavailable(error)) return null;
    throw error;
  }
}

/**
 * Register or update the browser subscription.
 *
 * @param subscription - The browser's serialized subscription.
 */
export async function registerPush(subscription: PushSubscriptionJSON): Promise<void> {
  await request(
    'POST',
    '/api/push/subscriptions',
    PushSubscriptionInfoSchema,
    PushSubscriptionRequestSchema.parse(subscription),
  );
}

/**
 * Remove the endpoint from the server. An unavailable route has nothing to remove.
 *
 * @param endpoint - The browser subscription endpoint.
 */
export async function removePush(endpoint: string): Promise<void> {
  try {
    await apiVoid(
      'POST',
      '/api/push/unsubscribe',
      PushUnsubscribeRequestSchema.parse({ endpoint }),
    );
  } catch (error) {
    if (!isUnavailable(error)) throw error;
  }
}
