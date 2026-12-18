import {
  MarkNotificationsReadRequestSchema,
  NotificationCountsSchema,
  NotificationFrameSchema,
  NotificationListQuerySchema,
  NotificationListSchema,
  NotificationSchema,
  PushMessageSchema,
  PushSubscriptionInfoSchema,
  PushSubscriptionRequestSchema,
  PushUnsubscribeRequestSchema,
  WebPushPublicKeySchema,
  notificationContext,
  notificationText,
  toPushMessage,
  type Notification,
  type NotificationSubject,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts';
import { error, json, noContent } from '../responses';
import { FIXTURE_NOW, FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../shared/ids';
import { project } from '../shared/project';
import { workerBySlug } from '../shared/sessions';

declare module '../contracts' {
  interface MockApiOptions {
    /** Notification list and stream scenario. */
    notifications?:
      'empty' | 'error' | 'missing' | 'loading' | 'long' | 'paged' | 'live' | 'handoff';
    /** Public-key route availability. */
    webPush?: 'configured' | 'missing';
  }
}

/**
 * Use the shared board sessions and production notification copy.
 *
 * @param index - Stable notification index.
 * @param slug - The shared session this row refers to.
 * @param minutesAgo - Age relative to the fixture clock.
 * @param subject - Information used to generate the text.
 * @param unread - Whether it has been read.
 * @returns A validated notification.
 */
function row(
  index: number,
  slug: string,
  minutesAgo: number,
  subject: NotificationSubject,
  unread = false,
) {
  const { summary } = workerBySlug(slug);
  return NotificationSchema.parse({
    ...notificationText(subject),
    context: notificationContext(project.name, summary.title ?? summary.name),
    id: fixtureId(43, index),
    type: subject.type,
    projectId: project.id,
    sessionId: summary.id,
    pullRequest: !('pullRequestNumber' in subject)
      ? null
      : {
          number: subject.pullRequestNumber,
          url: `https://git.example.com/you/cctf-2/pull/${subject.pullRequestNumber}`,
        },
    readAt: unread ? null : FIXTURE_NOW,
    createdAt: fixtureTime(FIXTURE_NOW_MINUTES - minutesAgo),
  });
}

const needsInput = { type: 'needs_input', sessionName: 'cctf-2-1' } as const;
const approved = { type: 'review_completed', verdict: 'approved', commentCount: 0 } as const;
const opened = { type: 'pr_opened', baseRef: 'main' } as const;

const rows = [
  row(1, 'toy-debug-port', 21, needsInput, true),
  row(2, 'christmas-bauble', 60, { ...approved, pullRequestNumber: 94 }),
  row(3, 'reindeer-tracker', 65, { type: 'ci_failed', pullRequestNumber: 90, fixing: true }),
  row(4, 'star-trails', 120, { ...approved, pullRequestNumber: 96 }),
  row(5, 'speed-trap', 125, {
    ...approved,
    pullRequestNumber: 95,
    verdict: 'changes_requested',
    commentCount: 2,
  }),
  row(6, 'star-trails', 180, { ...opened, pullRequestNumber: 96 }),
  row(7, 'speed-trap', 181, { ...opened, pullRequestNumber: 95 }),
  row(8, 'christmas-bauble', 190, { ...opened, pullRequestNumber: 94 }, true),
  row(9, 'reindeer-tracker', 200, { ...opened, pullRequestNumber: 90 }),
  row(10, 'sleigh-bus', 220, { ...opened, pullRequestNumber: 87 }),
] as const;

const longText = NotificationSchema.parse({
  ...rows[0],
  title:
    'This worker is waiting for your input on a long session with several pending tasks and a descriptive title.',
  description:
    'The worker has reached a step that needs your input before it can continue working on this task.',
  context: notificationContext(
    project.name,
    'A long session title with enough detail to show where the notification came from while leaving the other rows visible.',
  ),
});

/** One unread worker notification with a session route. */
export const needsInputNotification = rows[0];

/** One read notification pointing at a provider tab. */
export const reviewNotification = rows[1];

/** An unread notification used for live updates and synthetic pushes. */
export const incoming = NotificationFrameSchema.parse({
  notification: row(11, 'elf-run', 0, { type: 'needs_input', sessionName: 'cctf-2-2' }, true),
  unreadCount: 3,
  total: 11,
});

/** A configured push installation's public key and synthetic browser subscription. */
export const pushFixture = {
  key: WebPushPublicKeySchema.parse({ publicKey: 'B' + 'A'.repeat(86) }),
  subscription: PushSubscriptionRequestSchema.parse({
    endpoint: 'https://push.example.com/device',
    expirationTime: null,
    keys: { p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22) },
  }),
  answer: PushSubscriptionInfoSchema.parse({ id: fixtureId(44, 1), createdAt: FIXTURE_NOW }),
  message: PushMessageSchema.parse(toPushMessage(incoming.notification, incoming.unreadCount)),
};

/**
 * Build a schema-checked response. The cursor is applied before the page is cut.
 *
 * @param notifications - All rows in the scenario.
 * @param limit - Page size.
 * @param before - Cursor from the previous page.
 * @returns One page and the centre's counts.
 */
function page(notifications: readonly Notification[], limit = 50, before?: string) {
  const start = before === undefined ? 0 : notifications.findIndex(({ id }) => id === before) + 1;
  return NotificationListSchema.parse({
    notifications: notifications.slice(start, start + limit),
    total: notifications.length,
    unreadCount: notifications.filter(({ readAt }) => readAt === null).length,
    hasMore: start + limit < notifications.length,
  });
}

/** First snapshot from the notifications mock. */
export const initialNotifications = page(rows);

/** Empty snapshot after Clear all. */
export const emptyNotifications = page([]);

/**
 * Pick which notifications a mock scenario serves.
 *
 * @param options - Fixture options.
 * @returns The scenario's stored notifications.
 */
function scenarioRows(options: Readonly<MockApiOptions>) {
  if (options.notifications === 'empty') return [];
  if (options.notifications === 'long') return [longText, ...rows.slice(1)];
  if (options.notifications === 'handoff')
    return [
      row(
        40,
        'star-trails',
        2,
        { type: 'session_handoff_requested', sender: 'teammate@example.test' },
        true,
      ),
      ...rows,
    ];
  return rows;
}

export default {
  routes: [
    {
      method: 'GET',
      path: '/api/notifications',
      respond: ({ searchParams }, options) => {
        if (options.notifications === 'missing')
          return error(404, 'Not Found', 'Notification routes unavailable');
        if (options.notifications === 'error')
          return error(503, 'Unavailable', 'Temporary failure');
        const { limit, before } = NotificationListQuerySchema.parse(
          Object.fromEntries(searchParams),
        );
        return json(
          200,
          page(scenarioRows(options), options.notifications === 'paged' ? 3 : limit, before),
        );
      },
    },
    {
      method: 'POST',
      path: '/api/notifications/read',
      respond: ({ body }, options) => {
        const { ids, all } = MarkNotificationsReadRequestSchema.parse(body);
        const notifications = scenarioRows(options);
        return json(
          200,
          NotificationCountsSchema.parse({
            total: notifications.length,
            unreadCount: notifications.filter(
              ({ id, readAt }) => readAt === null && all !== true && !ids?.includes(id),
            ).length,
          }),
        );
      },
    },
    { method: 'DELETE', path: '/api/notifications', respond: noContent },
    {
      method: 'GET',
      path: '/api/push/public-key',
      respond: (_request, options) =>
        options.webPush === 'missing'
          ? error(404, 'Not Found', 'Push routes unavailable')
          : json(
              200,
              options.webPush === 'configured'
                ? pushFixture.key
                : WebPushPublicKeySchema.parse({ publicKey: null }),
            ),
    },
    {
      method: 'POST',
      path: '/api/push/subscriptions',
      respond: ({ body }) => {
        PushSubscriptionRequestSchema.parse(body);
        return json(201, pushFixture.answer);
      },
    },
    {
      method: 'POST',
      path: '/api/push/unsubscribe',
      respond: ({ body }) => {
        PushUnsubscribeRequestSchema.parse(body);
        return noContent();
      },
    },
  ],
  eventStreams: (options) => {
    const data = page(scenarioRows(options), options.notifications === 'paged' ? 3 : 50);
    return {
      '/api/notifications/stream': [
        { event: 'snapshot', data },
        ...(options.notifications === 'live' ? [{ event: 'notification', data: incoming }] : []),
      ],
    };
  },
  samples: [
    { name: 'notification snapshot', schema: NotificationListSchema, value: initialNotifications },
    {
      name: 'notification empty snapshot',
      schema: NotificationListSchema,
      value: emptyNotifications,
    },
    { name: 'notification long row', schema: NotificationSchema, value: longText },
    { name: 'notification paged list', schema: NotificationListSchema, value: page(rows, 3) },
    { name: 'notification delta', schema: NotificationFrameSchema, value: incoming },
    { name: 'push public key', schema: WebPushPublicKeySchema, value: pushFixture.key },
    {
      name: 'push subscription request',
      schema: PushSubscriptionRequestSchema,
      value: pushFixture.subscription,
    },
    {
      name: 'push subscription response',
      schema: PushSubscriptionInfoSchema,
      value: pushFixture.answer,
    },
    { name: 'push message', schema: PushMessageSchema, value: pushFixture.message },
  ],
} satisfies FixtureContribution;
