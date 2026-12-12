import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import {
  type Notification,
  NotificationListSchema,
  type PushMessage,
  type PushSubscriptionInfo,
  toPushMessage,
} from '@app/protocol';
import { sql } from 'kysely';
import { expect, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import type { Db } from '../src/db/database.js';
import { PushTransport } from '../src/notifications/push-transport.js';
import { ApiClient, waitFor } from './harness.js';

/**
 * Reads a session's entries from the signed-in user's notification centre.
 * @param api - Signed-in client.
 * @param sessionId - Session that caused the notifications.
 * @returns The matching entries.
 */
export async function notificationsFor(api: ApiClient, sessionId: string): Promise<Notification[]> {
  const list = NotificationListSchema.parse(await api.json('GET', '/api/notifications'));
  return list.notifications.filter((notice) => notice.sessionId === sessionId);
}

/**
 * Logs in as a fresh user for notification isolation checks.
 * @param owner - Client on the server under test.
 * @param db - Database of that server.
 * @returns Signed-in client for the other user.
 */
export async function notificationObserver(owner: ApiClient, db: Db): Promise<ApiClient> {
  const email = `${randomUUID()}@example.test`;
  const password = randomUUID();
  await db
    .insertInto('users')
    .values({ id: randomUUID(), email, password_hash: await hashPassword(password) })
    .execute();
  const observer = new ApiClient(owner.baseUrl);
  expect((await observer.login(email, password)).status).toBe(200);
  return observer;
}

/**
 * Registers a test subscription and intercepts outgoing delivery, including across a restart.
 * @param api - Signed-in recipient.
 * @returns Helpers to check the persisted job and its payload and to unregister the subscription.
 */
export async function subscribeToTestPush(api: ApiClient) {
  const endpoint = `https://push.example.test/${randomUUID()}`;
  const client = createECDH('prime256v1');
  const validate = vi.spyOn(PushTransport.prototype, 'validate').mockResolvedValue(undefined);
  const { id } = await api
    .json<PushSubscriptionInfo>('POST', '/api/push/subscriptions', {
      endpoint,
      keys: {
        p256dh: client.generateKeys().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    })
    .finally(() => {
      validate.mockRestore();
    });
  const send = vi.spyOn(PushTransport.prototype, 'send').mockResolvedValue(201);
  return {
    async expectOne(db: Db, notification: Notification) {
      const { rows } = await sql<{ subscription_id: string }>`
        select data->>'subscriptionId' as subscription_id from pgboss.job
        where name = 'notifications.push' and data->>'notificationId' = ${notification.id}
      `.execute(db);
      expect(rows).toEqual([{ subscription_id: id }]);
      const message = await waitFor(
        () =>
          send.mock.calls
            .filter(([subscription]) => subscription.endpoint === endpoint)
            .map(([, payload]) => JSON.parse(payload.toString()) as PushMessage)
            .find((payload) => payload.notificationId === notification.id),
        'the notification push payload',
      );
      expect(message).toEqual(toPushMessage(notification, message.unreadCount));
      expect(message.unreadCount).toBeGreaterThan(0);
    },
    async close(current: ApiClient) {
      try {
        expect((await current.request('POST', '/api/push/unsubscribe', { endpoint })).status).toBe(
          204,
        );
      } finally {
        send.mockRestore();
      }
    },
  };
}
