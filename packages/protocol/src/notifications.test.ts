import { describe, expect, it } from 'vitest';
import {
  usageAlertKey,
  usageAlertLink,
  MarkNotificationsReadRequestSchema,
  MAX_NOTIFICATION_CONTEXT_LENGTH,
  MAX_NOTIFICATION_DESCRIPTION_LENGTH,
  MAX_NOTIFICATION_PAGE_SIZE,
  MAX_NOTIFICATION_TITLE_LENGTH,
  MAX_PUSH_BODY_LENGTH,
  MAX_PUSH_CONTEXT_LENGTH,
  MAX_PUSH_TITLE_LENGTH,
  MAX_STORED_NOTIFICATIONS,
  type Notification,
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_SSE_EVENT_NAMES,
  NOTIFICATION_TYPE_TONES,
  NOTIFICATION_TYPES,
  notificationContext,
  NotificationCountsSchema,
  NotificationFrameSchema,
  NotificationListQuerySchema,
  NotificationListSchema,
  NotificationSchema,
  notificationTarget,
  notificationText,
  PushEndpointSchema,
  PushMessageSchema,
  PushSubscriptionInfoSchema,
  PushSubscriptionRequestSchema,
  PushUnsubscribeRequestSchema,
  toPushMessage,
  WebPushKeySchema,
  WebPushPublicKeySchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const PROJECT = '7c1d6a1d-0000-4000-8000-000000000001';
const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5a';
const TS = '2026-12-10T22:00:00.000Z';
// Public test vectors in the Web Push formats (65 and 16 bytes in base64url); not real keys.
const P256DH = `B${'A'.repeat(86)}`;
const AUTH = 'A'.repeat(22);
const ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB-example';

const reviewComplete: Notification = {
  id: ID,
  type: 'review_completed',
  title: 'Review complete for PR #94',
  description: 'The reviewer approved this pull request.',
  context: 'cctf-2 · Forensics medium : reflet dans la boule de Noël (christmas-bauble)',
  projectId: PROJECT,
  sessionId: SESSION,
  pullRequest: { number: 94, url: 'https://github.com/example/cctf-2/pull/94' },
  readAt: null,
  createdAt: TS,
};
const needsInput: Notification = {
  ...reviewComplete,
  type: 'needs_input',
  title: 'cctf-2-1 needs your input',
  description: 'Your agent is waiting on you to continue.',
  context: 'cctf-2 · IoT easy : port de debug UART (toy-debug-port)',
  pullRequest: null,
  readAt: TS,
};

describe('notifications', () => {
  it('have a colour for every notification type', () => {
    expect(NOTIFICATION_TYPES).toEqual([
      'needs_input',
      'worker_finished',
      'review_completed',
      'ci_failed',
      'pr_opened',
      'budget_threshold',
      'resource_requested',
      'session_transferred',
      'session_handoff_requested',
      'kill_switch',
      'merge_requested',
      'usage_forecast',
      'usage_spike',
      'merge_request_declined',
      'merge_request_merged',
      'action_blocked',
    ]);
    expect(NOTIFICATION_TYPE_TONES).toEqual({
      needs_input: 'attention',
      worker_finished: 'success',
      review_completed: 'success',
      ci_failed: 'fixing',
      pr_opened: 'progress',
      budget_threshold: 'attention',
      resource_requested: 'attention',
      session_transferred: 'progress',
      session_handoff_requested: 'attention',
      kill_switch: 'fixing',
      merge_requested: 'attention',
      usage_forecast: 'attention',
      usage_spike: 'attention',
      merge_request_declined: 'attention',
      merge_request_merged: 'success',
      action_blocked: 'fixing',
    });
  });

  it('tell the requester who declined their merge request and why, or that it merged', () => {
    expect(
      notificationText({
        type: 'merge_request_declined',
        pullRequestNumber: 95,
        decider: 'Ada',
        reason: 'Wait for the e2e run.',
      }),
    ).toEqual({
      title: 'Merge request declined for PR #95',
      description: 'Ada declined it: Wait for the e2e run.',
    });
    expect(
      notificationText({ type: 'merge_request_merged', pullRequestNumber: 95, decider: 'Ada' }),
    ).toEqual({ title: 'PR #95 merged', description: 'Ada approved your merge request.' });
    expect(
      notificationText({ type: 'merge_request_merged', pullRequestNumber: 95, decider: null })
        .description,
    ).toBe('Your merge request was merged.');
  });

  it('say who engaged or lifted the kill switch, and why', () => {
    expect(
      notificationText({ type: 'kill_switch', change: 'engaged', actor: 'Ada', reason: 'Leak' }),
    ).toEqual({ title: 'All agents stopped', description: 'Ada engaged the kill switch: Leak' });
    expect(
      notificationText({ type: 'kill_switch', change: 'engaged', actor: 'Ada', reason: null })
        .description,
    ).toBe('Ada engaged the kill switch.');
    expect(
      notificationText({ type: 'kill_switch', change: 'lifted', actor: 'Ada', reason: null }),
    ).toEqual({
      title: 'Agents can run again',
      description: 'Ada lifted the kill switch. Nothing restarts on its own.',
    });
  });

  it('parse unchanged, read or unread', () => {
    expect(NotificationSchema.parse(reviewComplete)).toEqual(reviewComplete);
    expect(NotificationSchema.parse(needsInput)).toEqual(needsInput);
    const orphan = { ...needsInput, context: null, projectId: null, sessionId: null };
    expect(NotificationSchema.parse(orphan)).toEqual(orphan);
  });

  it.each([
    ['an unknown type', { type: 'pr_merged' }],
    ['an empty title', { title: '' }],
    ['a title past the limit', { title: 't'.repeat(MAX_NOTIFICATION_TITLE_LENGTH + 1) }],
    [
      'a description past the limit',
      { description: 'd'.repeat(MAX_NOTIFICATION_DESCRIPTION_LENGTH + 1) },
    ],
    ['a context past the limit', { context: 'c'.repeat(MAX_NOTIFICATION_CONTEXT_LENGTH + 1) }],
    [
      'an http pull request page',
      { pullRequest: { number: 94, url: 'http://github.com/x/y/pull/94' } },
    ],
    ['a javascript pull request page', { pullRequest: { number: 94, url: 'javascript:alert(1)' } }],
    [
      'a pull request number of 0',
      { pullRequest: { number: 0, url: 'https://github.com/x/y/pull/0' } },
    ],
    ['a read time that is not a time', { readAt: 'yes' }],
    ['a missing read state', { readAt: undefined }],
    ['an id that is not a UUID', { id: 'n-1' }],
  ])('reject %s', (_name, change) => {
    expect(NotificationSchema.safeParse({ ...reviewComplete, ...change }).success).toBe(false);
  });

  it('take a pull request page no longer than a session takes (review of PR 27)', () => {
    const page = (length: number): string =>
      `https://github.com/${'x'.repeat(length - 'https://github.com/'.length)}`;
    const withPage = (length: number) => ({
      ...reviewComplete,
      pullRequest: { number: 94, url: page(length) },
    });
    expect(NotificationSchema.safeParse(withPage(500)).success).toBe(true);
    expect(NotificationSchema.safeParse(withPage(501)).success).toBe(false);
  });

  it('lead to the pull request page when they have one, else to the session', () => {
    expect(notificationTarget(reviewComplete)).toEqual({
      kind: 'pull_request',
      url: 'https://github.com/example/cctf-2/pull/94',
    });
    expect(notificationTarget(needsInput)).toEqual({ kind: 'session', sessionId: SESSION });
    expect(notificationTarget({ pullRequest: null, sessionId: null })).toEqual({ kind: 'none' });
  });
});

describe('notification texts', () => {
  it('write the lines of the design', () => {
    expect(notificationText({ type: 'needs_input', sessionName: 'cctf-2-1' })).toEqual({
      title: 'cctf-2-1 needs your input',
      description: 'Your agent is waiting on you to continue.',
    });
    expect(
      notificationText({
        type: 'review_completed',
        pullRequestNumber: 94,
        verdict: 'approved',
        commentCount: 0,
      }),
    ).toEqual({
      title: 'Review complete for PR #94',
      description: 'The reviewer approved this pull request.',
    });
    expect(
      notificationText({
        type: 'review_completed',
        pullRequestNumber: 95,
        verdict: 'changes_requested',
        commentCount: 2,
      }),
    ).toEqual({
      title: 'Review complete for PR #95',
      description: 'The reviewer requested 2 changes.',
    });
    expect(notificationText({ type: 'ci_failed', pullRequestNumber: 90, fixing: true })).toEqual({
      title: 'CI failed on PR #90',
      description: 'A check failed. The agent is fixing it.',
    });
    expect(notificationText({ type: 'pr_opened', pullRequestNumber: 96, baseRef: 'main' })).toEqual(
      {
        title: 'PR #96 opened',
        description: 'A worker opened a pull request against main.',
      },
    );
  });

  it('agree in number, and say when nothing is being fixed', () => {
    const changes = (commentCount: number) =>
      notificationText({
        type: 'review_completed',
        pullRequestNumber: 1,
        verdict: 'changes_requested',
        commentCount,
      }).description;
    expect(changes(1)).toBe('The reviewer requested 1 change.');
    expect(changes(0)).toBe('The reviewer requested changes.');
    expect(
      notificationText({ type: 'ci_failed', pullRequestNumber: 90, fixing: false }).description,
    ).toBe('A check failed.');
  });

  it('stay within the limits of a notification, whatever the names', () => {
    const long = 'x'.repeat(1000);
    const texts = [
      notificationText({ type: 'needs_input', sessionName: long }),
      notificationText({ type: 'pr_opened', pullRequestNumber: 1, baseRef: long }),
    ];
    for (const text of texts) {
      expect(text.title.length).toBeLessThanOrEqual(MAX_NOTIFICATION_TITLE_LENGTH);
      expect(text.description.length).toBeLessThanOrEqual(MAX_NOTIFICATION_DESCRIPTION_LENGTH);
      expect(NotificationSchema.safeParse({ ...needsInput, ...text }).success).toBe(true);
    }
  });

  it('write the context line', () => {
    expect(notificationContext('cctf-2', 'IoT easy : port de debug UART (toy-debug-port)')).toBe(
      'cctf-2 · IoT easy : port de debug UART (toy-debug-port)',
    );
    expect(notificationContext(null, 'Liste des challenges')).toBe('Liste des challenges');
    expect(notificationContext('p', 'x'.repeat(1000))).toHaveLength(
      MAX_NOTIFICATION_CONTEXT_LENGTH,
    );
  });
});

describe('listing and reading notifications', () => {
  it('default to a page of 50, newest first', () => {
    expect(NotificationListQuerySchema.parse({})).toEqual({ limit: NOTIFICATION_PAGE_SIZE });
    expect(NotificationListQuerySchema.parse({ limit: '20', before: ID })).toEqual({
      limit: 20,
      before: ID,
    });
    expect(NOTIFICATION_PAGE_SIZE).toBe(50);
    expect(MAX_STORED_NOTIFICATIONS).toBeGreaterThanOrEqual(MAX_NOTIFICATION_PAGE_SIZE);
    for (const invalid of [
      { limit: '0' },
      { limit: String(MAX_NOTIFICATION_PAGE_SIZE + 1) },
      { limit: '1.5' },
      { limit: 'all' },
      { before: 'yesterday' },
    ]) {
      expect(NotificationListQuerySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('return a page with both counts', () => {
    const list = {
      notifications: [reviewComplete, needsInput],
      unreadCount: 1,
      total: 10,
      hasMore: true,
    };
    expect(NotificationListSchema.parse(list)).toEqual(list);
    const empty = { notifications: [], unreadCount: 0, total: 0, hasMore: false };
    expect(NotificationListSchema.parse(empty)).toEqual(empty);
    expect(NotificationListSchema.safeParse({ ...empty, unreadCount: -1 }).success).toBe(false);
    expect(
      NotificationListSchema.safeParse({ notifications: [], total: 0, hasMore: false }).success,
    ).toBe(false);
    expect(
      NotificationListSchema.safeParse({
        ...empty,
        notifications: Array.from({ length: MAX_NOTIFICATION_PAGE_SIZE + 1 }, () => needsInput),
      }).success,
    ).toBe(false);
  });

  it('mark some or all as read, never both and never neither', () => {
    expect(MarkNotificationsReadRequestSchema.parse({ ids: [ID] })).toEqual({ ids: [ID] });
    expect(MarkNotificationsReadRequestSchema.parse({ all: true })).toEqual({ all: true });
    expect(MarkNotificationsReadRequestSchema.parse({ sessionId: SESSION })).toEqual({
      sessionId: SESSION,
    });
    expect(
      MarkNotificationsReadRequestSchema.safeParse({ ids: [ID], sessionId: SESSION }).success,
    ).toBe(false);
    for (const invalid of [
      {},
      { ids: [] },
      { ids: ['n-1'] },
      { all: false },
      { ids: [ID], all: true },
      { ids: Array.from({ length: MAX_NOTIFICATION_PAGE_SIZE + 1 }, () => ID) },
    ]) {
      expect(MarkNotificationsReadRequestSchema.safeParse(invalid).success).toBe(false);
    }
    expect(NotificationCountsSchema.parse({ unreadCount: 0, total: 9 })).toEqual({
      unreadCount: 0,
      total: 9,
    });
    expect(NotificationCountsSchema.safeParse({ unreadCount: 0 }).success).toBe(false);
  });
});

describe('notification stream', () => {
  it('has a snapshot and a per-notification frame', () => {
    expect(NOTIFICATION_SSE_EVENT_NAMES).toEqual({
      snapshot: 'snapshot',
      notification: 'notification',
    });
    const frame = { notification: reviewComplete, unreadCount: 3, total: 11 };
    expect(NotificationFrameSchema.parse(frame)).toEqual(frame);
    expect(NotificationFrameSchema.safeParse({ notification: reviewComplete }).success).toBe(false);
    expect(NotificationFrameSchema.safeParse({ unreadCount: 3, total: 11 }).success).toBe(false);
  });
});

describe('Web Push', () => {
  it('publishes the public key, or null when push is not configured', () => {
    expect(WebPushPublicKeySchema.parse({ publicKey: P256DH })).toEqual({ publicKey: P256DH });
    expect(WebPushPublicKeySchema.parse({ publicKey: null })).toEqual({ publicKey: null });
    expect(WebPushPublicKeySchema.safeParse({}).success).toBe(false);
  });

  it.each([
    [P256DH, true],
    [`${P256DH}=`, true],
    [`B${'-_'.repeat(43)}`, true],
    [`A${'A'.repeat(86)}`, false],
    [`B${'A'.repeat(85)}`, false],
    [`B${'A'.repeat(87)}`, false],
    [`B${'+'.repeat(86)}`, false],
    ['', false],
  ])('%j is a P-256 public key: %s', (key, valid) => {
    expect(WebPushKeySchema.safeParse(key).success).toBe(valid);
  });

  it('takes the subscription the browser gives', () => {
    const subscription = {
      endpoint: ENDPOINT,
      expirationTime: null,
      keys: { p256dh: P256DH, auth: AUTH },
    };
    expect(PushSubscriptionRequestSchema.parse(subscription)).toEqual(subscription);
    expect(
      PushSubscriptionRequestSchema.parse({
        endpoint: ENDPOINT,
        keys: { p256dh: P256DH, auth: AUTH },
      }),
    ).toEqual(subscription);
    expect(
      PushSubscriptionRequestSchema.parse({ ...subscription, expirationTime: 1_800_000_000_000 })
        .expirationTime,
    ).toBe(1_800_000_000_000);
    expect(
      PushSubscriptionRequestSchema.parse({
        ...subscription,
        keys: { p256dh: P256DH, auth: `${AUTH}==` },
      }).keys.auth,
    ).toBe(`${AUTH}==`);
  });

  it.each([
    ['an http endpoint', { endpoint: 'http://push.example.com/x' }],
    ['an endpoint on an IP address', { endpoint: 'https://127.0.0.1/x' }],
    ['an endpoint on localhost', { endpoint: 'https://localhost/x' }],
    ['an endpoint past the limit', { endpoint: `https://push.example.com/${'x'.repeat(2000)}` }],
    ['no keys', { keys: undefined }],
    ['a short public key', { keys: { p256dh: 'BAAA', auth: AUTH } }],
    ['a short authentication secret', { keys: { p256dh: P256DH, auth: 'AAAA' } }],
    ['a long authentication secret', { keys: { p256dh: P256DH, auth: 'A'.repeat(23) } }],
    ['a negative expiration', { expirationTime: -1 }],
  ])('rejects %s', (_name, change) => {
    const subscription = {
      endpoint: ENDPOINT,
      expirationTime: null,
      keys: { p256dh: P256DH, auth: AUTH },
    };
    expect(PushSubscriptionRequestSchema.safeParse({ ...subscription, ...change }).success).toBe(
      false,
    );
  });

  it('never returns the endpoint or the keys of a subscription', () => {
    const info = PushSubscriptionInfoSchema.parse({
      id: ID,
      createdAt: TS,
      endpoint: ENDPOINT,
      keys: { p256dh: P256DH, auth: AUTH },
    });
    expect(info).toEqual({ id: ID, createdAt: TS });
  });

  it('unsubscribes by endpoint', () => {
    expect(PushUnsubscribeRequestSchema.parse({ endpoint: ENDPOINT })).toEqual({
      endpoint: ENDPOINT,
    });
    expect(PushUnsubscribeRequestSchema.safeParse({}).success).toBe(false);
    expect(PushEndpointSchema.safeParse(ENDPOINT).success).toBe(true);
    expect(PushEndpointSchema.safeParse('https://user:pw@push.example.com/x').success).toBe(false);
    expect(PushEndpointSchema.safeParse('https://user@push.example.com/x').success).toBe(false);
  });

  it('builds the pushed message from a notification', () => {
    expect(toPushMessage(reviewComplete, 3)).toEqual({
      notificationId: ID,
      type: 'review_completed',
      title: 'Review complete for PR #94',
      body: 'The reviewer approved this pull request.',
      context: 'cctf-2 · Forensics medium : reflet dans la boule de Noël (christmas-bauble)',
      sessionId: SESSION,
      unreadCount: 3,
    });
    expect(toPushMessage({ ...needsInput, context: null, sessionId: null }, 1)).toMatchObject({
      context: null,
      sessionId: null,
    });
    expect(toPushMessage(reviewComplete, 3)).not.toHaveProperty('url');
    expect(PushMessageSchema.parse(toPushMessage(reviewComplete, 3))).toEqual(
      toPushMessage(reviewComplete, 3),
    );
  });

  // A push service takes 4096 bytes per record; aes128gcm leaves 3993 for the message.
  const PUSH_PLAINTEXT_LIMIT = 3993;

  it.each([
    ['three-byte characters', '漢'],
    ['characters JSON escapes with six bytes', '\u0001'],
    ['quotes', '"'],
  ])('cuts the texts so the message always fits a push service: %s', (_name, char) => {
    const longest: Notification = {
      ...reviewComplete,
      title: char.repeat(MAX_NOTIFICATION_TITLE_LENGTH),
      description: char.repeat(MAX_NOTIFICATION_DESCRIPTION_LENGTH),
      context: char.repeat(MAX_NOTIFICATION_CONTEXT_LENGTH),
    };
    const message = toPushMessage(NotificationSchema.parse(longest), 999_999);
    expect(message.title).toHaveLength(MAX_PUSH_TITLE_LENGTH);
    expect(message.body).toHaveLength(MAX_PUSH_BODY_LENGTH);
    expect(message.context).toHaveLength(MAX_PUSH_CONTEXT_LENGTH);
    expect(PushMessageSchema.safeParse(message).success).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThan(
      PUSH_PLAINTEXT_LIMIT,
    );
  });

  it('does not split a surrogate pair when it cuts', () => {
    const title = `${'a'.repeat(MAX_PUSH_TITLE_LENGTH - 1)}😀 and more`;
    const message = toPushMessage({ ...reviewComplete, title }, 0);
    expect(message.title).toBe('a'.repeat(MAX_PUSH_TITLE_LENGTH - 1));
  });

  it('rejects a pushed message with a text past the push limits', () => {
    const message = toPushMessage(reviewComplete, 0);
    for (const invalid of [
      { ...message, title: 't'.repeat(MAX_PUSH_TITLE_LENGTH + 1) },
      { ...message, title: '' },
      { ...message, body: 'b'.repeat(MAX_PUSH_BODY_LENGTH + 1) },
      { ...message, context: 'c'.repeat(MAX_PUSH_CONTEXT_LENGTH + 1) },
      { ...message, notificationId: 'n-1' },
      { ...message, unreadCount: -1 },
      { ...message, type: 'pr_merged' },
    ]) {
      expect(PushMessageSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('usage alerts', () => {
  const usage = '/settings/organization/usage';
  const key = (scope: 'organization' | 'project' | 'member' | 'agent_account', id: string) =>
    usageAlertKey({ organizationId: 'org', scope, id, period: '2026-12', kind: 'forecast' });

  it('link to the usage page filtered on their scope', () => {
    expect(usageAlertLink('usage_forecast', key('member', 'm-1'), usage)).toBe(
      `${usage}?member=m-1`,
    );
    expect(usageAlertLink('usage_spike', key('agent_account', 'a 1'), usage)).toBe(
      `${usage}?account=a%201`,
    );
    expect(usageAlertLink('usage_spike', key('project', 'p-1'), usage)).toBe(
      `${usage}?project=p-1`,
    );
    expect(usageAlertLink('usage_spike', key('organization', 'org'), usage)).toBe(usage);
    expect(usageAlertLink('usage_spike', 'not json', usage)).toBe(usage);
    expect(usageAlertLink('budget_threshold', key('member', 'm-1'), usage)).toBeNull();
  });

  it('open their link when they are about no session or pull request', () => {
    expect(
      notificationTarget({ pullRequest: null, sessionId: null, link: `${usage}?member=m-1` }),
    ).toEqual({ kind: 'app', path: `${usage}?member=m-1` });
    expect(notificationTarget({ pullRequest: null, sessionId: null, link: null })).toEqual({
      kind: 'none',
    });
  });

  it('say what passes which limit, or how far a day is above its average', () => {
    expect(
      notificationText({
        type: 'usage_forecast',
        scope: 'agent_account',
        month: '2026-12',
        forecast: '$43.20',
        limit: '$25.00',
      }).description,
    ).toBe(
      'At the current pace, the agent account will reach $43.20 by the end of 2026-12 (UTC), over its limit of $25.00.',
    );
    expect(
      notificationText({
        type: 'usage_spike',
        scope: 'project',
        day: '2026-12-11',
        tokens: '612K',
        average: '150K',
      }).title,
    ).toBe('Usage spike');
  });
});
