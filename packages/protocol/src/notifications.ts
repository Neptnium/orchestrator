import { z } from 'zod';
import { type BoardTone, PullRequestUrlSchema } from './board.js';
import { cutToLength, IdSchema, TimestampSchema } from './common.js';
import type { ReviewVerdict } from './reviews.js';

/*
 * Notifications: the bell's popover, its live stream, and Web Push. A
 * notification belongs to one user and is a row the server owns; the stream
 * and the push message only carry copies of it. See docs/protocol.md,
 * "Notifications".
 */

/**
 * Types of notification.
 *
 * @remarks
 * - `needs_input`: a session waits for the user (its activity became
 *   `needs_input`).
 * - `review_completed`: a built-in review run completed.
 * - `ci_failed`: the checks of a session's pull request failed on a head
 *   commit.
 * - `pr_opened`: a pull request was opened for a session through the
 *   product.
 * - `merge_requested`: someone asked the people who can merge to merge a
 *   session's pull request (each of them gets one).
 * - `merge_request_declined`, `merge_request_merged`: the person who asked
 *   for a merge learns the decision (the reason of a decline included).
 * - `action_blocked`: in the `auto` approval mode, the agent's own judgement
 *   refused actions it found dangerous (`action.refused`), counted over a
 *   short window.
 */
export const NOTIFICATION_TYPES = [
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
] as const;

/** Schema of a notification type. */
export const NotificationTypeSchema = z.enum(NOTIFICATION_TYPES);

/** Type of a notification, see {@link NOTIFICATION_TYPES}. */
export type NotificationType = z.infer<typeof NotificationTypeSchema>;

/**
 * Colour family of each type's icon: orange for needs input, green for
 * review complete, pink for CI failed, blue for PR opened.
 */
export const NOTIFICATION_TYPE_TONES: Readonly<Record<NotificationType, BoardTone>> = {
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
};

/** Longest notification title, in characters. */
export const MAX_NOTIFICATION_TITLE_LENGTH = 200;

/** Longest notification description, in characters. */
export const MAX_NOTIFICATION_DESCRIPTION_LENGTH = 500;

/** Longest notification context line, in characters. */
export const MAX_NOTIFICATION_CONTEXT_LENGTH = 300;

/**
 * Schema of a notification.
 *
 * @remarks
 * The texts are written by the server when the notification is created
 * ({@link notificationText}, {@link notificationContext}) and never change.
 * `sessionId`, `pullRequest` and `link` say where it leads
 * ({@link notificationTarget}). `readAt` is the read state. Nothing here is
 * a secret, and a text never quotes a tool output or a prompt.
 */
export const NotificationSchema = z.object({
  id: IdSchema,
  type: NotificationTypeSchema,
  /** First line ("Review complete for PR #94"). */
  title: z.string().min(1).max(MAX_NOTIFICATION_TITLE_LENGTH),
  /** Second line ("The reviewer approved this pull request."). */
  description: z.string().max(MAX_NOTIFICATION_DESCRIPTION_LENGTH),
  /** Third line: the project and the session ("cctf-2 · Forensics medium…"); null when none. */
  context: z.string().max(MAX_NOTIFICATION_CONTEXT_LENGTH).nullable(),
  /** Project of the session, or null. */
  projectId: IdSchema.nullable(),
  /** Session it is about; null once that session was deleted. */
  sessionId: IdSchema.nullable(),
  /** Pull request it is about, or null. */
  pullRequest: z.object({ number: z.int().min(1), url: PullRequestUrlSchema }).nullable(),
  /** When the user read it, or null while unread. */
  readAt: TimestampSchema.nullable(),
  /**
   * Page of the app it opens when it is about no session or pull request
   * (a usage alert opens the usage page filtered on its scope); else null or absent.
   */
  link: z.string().startsWith('/').nullable().optional(),
  createdAt: TimestampSchema,
});

/** A notification. */
export type Notification = z.infer<typeof NotificationSchema>;

/**
 * Where a notification leads when clicked.
 *
 * @remarks
 * `pull_request`: the pull request's page on the git host, in a new tab
 * (the title shows the "external" icon). `session`: the session, in the
 * app. `none`: nowhere (its session was deleted).
 */
export type NotificationTarget =
  | {
      /** Opens the pull request's page. */
      kind: 'pull_request';
      /** Page of the pull request. */
      url: string;
    }
  | {
      /** Opens the session. */
      kind: 'session';
      /** The session. */
      sessionId: string;
    }
  | {
      /** Opens a page of the app (a usage alert's filtered usage page). */
      kind: 'app';
      /** Path of the page, with its query. */
      path: string;
    }
  | {
      /** Leads nowhere. */
      kind: 'none';
    };

/**
 * Returns where a notification leads.
 *
 * @param notification - Its pull request and session.
 * @returns The pull request's page when it has one, else its session, else nothing.
 */
export function notificationTarget(
  notification: Pick<Notification, 'pullRequest' | 'sessionId'> &
    Partial<Pick<Notification, 'link'>>,
): NotificationTarget {
  if (notification.pullRequest !== null) {
    return { kind: 'pull_request', url: notification.pullRequest.url };
  }
  if (notification.sessionId !== null)
    return { kind: 'session', sessionId: notification.sessionId };
  if (notification.link != null) return { kind: 'app', path: notification.link };
  return { kind: 'none' };
}

/** What a notification is about, for {@link notificationText}. */
export type NotificationSubject =
  | { type: 'worker_finished' }
  | { type: 'session_transferred' }
  | { type: 'session_handoff_requested'; sender: string }
  | {
      /** A session waits for the user. */
      type: 'needs_input';
      /** The session's name. */
      sessionName: string;
    }
  | {
      /** A built-in review run completed. */
      type: 'review_completed';
      /** Number of the pull request. */
      pullRequestNumber: number;
      /** The review's verdict. */
      verdict: ReviewVerdict;
      /** How many comments it carries. */
      commentCount: number;
    }
  | {
      /** Checks failed. */
      type: 'ci_failed';
      /** Number of the pull request. */
      pullRequestNumber: number;
      /** True when the server sent the worker a prompt to fix them. */
      fixing: boolean;
    }
  | {
      /** A pull request was opened. */
      type: 'pr_opened';
      /** Number of the pull request. */
      pullRequestNumber: number;
      /** Its base branch. */
      baseRef: string;
    }
  | { type: 'resource_requested'; cpus: number; memoryBytes: number }
  | {
      /** Someone asked the people who can merge to merge the session's pull request. */
      type: 'merge_requested';
      /** Number of the pull request. */
      pullRequestNumber: number;
      /** Who asked: a person's name, or "The agent". */
      requester: string;
    }
  | {
      /** The person's merge request was declined. */
      type: 'merge_request_declined';
      /** Number of the pull request. */
      pullRequestNumber: number;
      /** Who declined it. */
      decider: string;
      /** Their reason. */
      reason: string;
    }
  | {
      /** The person's merge request was approved and the pull request merged. */
      type: 'merge_request_merged';
      /** Number of the pull request. */
      pullRequestNumber: number;
      /** Who approved or merged it; null for the agent's merge. */
      decider: string | null;
    }
  | {
      /** A daily or monthly usage limit reached its warning threshold. */
      type: 'budget_threshold';
      /** Organization, project, member or agent account limit. */
      scope: 'organization' | 'project' | 'member' | 'agent_account';
      /** The monthly period in UTC (the month of the day, for a daily limit). */
      month: string;
      /** Configured warning threshold. */
      percent: number;
      /** `day` for a daily limit; absent for a monthly one. */
      window?: 'day';
      /** The UTC day of a daily limit, `YYYY-MM-DD`. */
      day?: string;
    }
  | {
      /** An admin engaged or lifted the organization kill switch. */
      type: 'kill_switch';
      /** `engaged`: every agent stopped; `lifted`: agents may run again. */
      change: 'engaged' | 'lifted';
      /** Display name of the admin. */
      actor: string;
      /** Reason given when engaging it, or null. */
      reason: string | null;
    }
  | {
      /** At the current pace, a scope will pass its monthly limit. */
      type: 'usage_forecast';
      scope: 'organization' | 'project' | 'member' | 'agent_account';
      /** The UTC month, `YYYY-MM`. */
      month: string;
      /** Month-end forecast, formatted ("1.2M tokens", "$412.50"). */
      forecast: string;
      /** The monthly limit, formatted the same way. */
      limit: string;
    }
  | {
      /** The agent refused actions it judged dangerous, in Auto (`action.refused`). */
      type: 'action_blocked';
      /** The session's name. */
      sessionName: string;
      /** How many it refused in the notification's window. */
      count: number;
    }
  | {
      /** A scope's usage today is far above its recent daily average. */
      type: 'usage_spike';
      scope: 'organization' | 'project' | 'member' | 'agent_account';
      /** The UTC day, `YYYY-MM-DD`. */
      day: string;
      /** Tokens that day, formatted. */
      tokens: string;
      /** Average tokens a day over the trailing week, formatted. */
      average: string;
    };

/**
 * Writes the title and description of a notification.
 *
 * @param subject - What the notification is about.
 * @returns The two lines, each within its maximum length.
 */
export function notificationText(subject: NotificationSubject): {
  title: string;
  description: string;
} {
  const text = (title: string, description: string): { title: string; description: string } => ({
    title: cutToLength(title, MAX_NOTIFICATION_TITLE_LENGTH),
    description: cutToLength(description, MAX_NOTIFICATION_DESCRIPTION_LENGTH),
  });
  switch (subject.type) {
    case 'worker_finished':
      return text('Worker finished', 'The worker reported that its task is done.');
    case 'session_transferred':
      return text('Session handed off to you', 'You are now the owner of this session.');
    case 'session_handoff_requested':
      return text(
        'Session handoff requested',
        `${subject.sender} invited you to take over this session.`,
      );
    case 'needs_input':
      return text(
        `${subject.sessionName} needs your input`,
        'Your agent is waiting on you to continue.',
      );
    case 'action_blocked':
      return text(
        `${subject.sessionName}: action blocked`,
        subject.count === 1
          ? 'In Auto, the agent refused an action it judged dangerous.'
          : `In Auto, the agent refused ${String(subject.count)} actions it judged dangerous.`,
      );
    case 'review_completed': {
      const title = `Review complete for PR #${String(subject.pullRequestNumber)}`;
      if (subject.verdict === 'approved') {
        return text(title, 'The reviewer approved this pull request.');
      }
      const count = subject.commentCount;
      return text(
        title,
        count === 0
          ? 'The reviewer requested changes.'
          : `The reviewer requested ${String(count)} change${count === 1 ? '' : 's'}.`,
      );
    }
    case 'ci_failed':
      return text(
        `CI failed on PR #${String(subject.pullRequestNumber)}`,
        subject.fixing ? 'A check failed. The agent is fixing it.' : 'A check failed.',
      );
    case 'resource_requested':
      return text(
        'Sandbox resource approval requested',
        `The session requested ${String(subject.cpus)} CPU cores and ${String(subject.memoryBytes)} bytes of memory.`,
      );
    case 'merge_requested':
      return text(
        `Merge requested for PR #${String(subject.pullRequestNumber)}`,
        `${subject.requester} asked to merge this pull request.`,
      );
    case 'merge_request_declined':
      return text(
        `Merge request declined for PR #${String(subject.pullRequestNumber)}`,
        `${subject.decider} declined it: ${subject.reason}`,
      );
    case 'merge_request_merged':
      return text(
        `PR #${String(subject.pullRequestNumber)} merged`,
        subject.decider === null
          ? 'Your merge request was merged.'
          : `${subject.decider} approved your merge request.`,
      );
    case 'budget_threshold':
      return subject.window === 'day'
        ? text(
            'Daily usage limit warning',
            `The ${subject.scope.replace('_', ' ')} daily limit reached ${String(subject.percent)}% for ${subject.day ?? subject.month} (UTC).`,
          )
        : text(
            'Monthly usage budget warning',
            `The ${subject.scope.replace('_', ' ')} budget reached ${String(subject.percent)}% for ${subject.month} (UTC).`,
          );
    case 'kill_switch':
      return subject.change === 'engaged'
        ? text(
            'All agents stopped',
            `${subject.actor} engaged the kill switch${subject.reason === null ? '.' : `: ${subject.reason}`}`,
          )
        : text(
            'Agents can run again',
            `${subject.actor} lifted the kill switch. Nothing restarts on its own.`,
          );
    case 'usage_forecast':
      return text(
        'Usage forecast over a monthly limit',
        `At the current pace, the ${subject.scope.replace('_', ' ')} will reach ${subject.forecast} by the end of ${subject.month} (UTC), over its limit of ${subject.limit}.`,
      );
    case 'usage_spike':
      return text(
        'Usage spike',
        `The ${subject.scope.replace('_', ' ')} used ${subject.tokens} tokens on ${subject.day} (UTC), more than 3 times its daily average of ${subject.average}.`,
      );
    case 'pr_opened':
      return text(
        `PR #${String(subject.pullRequestNumber)} opened`,
        `A worker opened a pull request against ${subject.baseRef}.`,
      );
  }
}

/**
 * Writes the context line of a notification: the project and the session.
 *
 * @param projectName - Name of the session's project, or null for a project-less session.
 * @param sessionTitle - The session's display title.
 * @returns For example `cctf-2 · Forensics medium : reflet…`, within its maximum length.
 */
export function notificationContext(projectName: string | null, sessionTitle: string): string {
  return cutToLength(
    projectName === null ? sessionTitle : `${projectName} · ${sessionTitle}`,
    MAX_NOTIFICATION_CONTEXT_LENGTH,
  );
}

/** Notifications one list request returns by default. */
export const NOTIFICATION_PAGE_SIZE = 50;

/** Most notifications one list request returns. */
export const MAX_NOTIFICATION_PAGE_SIZE = 100;

/** Most notifications the server keeps per user; it drops the oldest beyond. */
export const MAX_STORED_NOTIFICATIONS = 500;

/**
 * Schema of the query of `GET /api/notifications`.
 *
 * @remarks
 * Newest first. `before` is the id of the last notification of the previous
 * page; absent: from the newest.
 */
export const NotificationListQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_NOTIFICATION_PAGE_SIZE)
    .default(NOTIFICATION_PAGE_SIZE),
  before: IdSchema.optional(),
  /** Include counts by session across every page. */
  groupCounts: z.literal('true').optional(),
});

/** Query of `GET /api/notifications`. */
export type NotificationListQuery = z.input<typeof NotificationListQuerySchema>;

/** Fields that count a user's notifications. */
const countsShape = {
  /** Notifications the user has not read: the bell's badge. */
  unreadCount: z.int().min(0),
  /** Every notification of the user: the count next to the popover's title. */
  total: z.int().min(0),
};

/** Counts of the stored notices in one session group, including older pages. */
const groupCountsSchema = z.record(IdSchema, z.object(countsShape));

/**
 * Schema of `GET /api/notifications` and of the `snapshot` frame of the
 * notification stream: one page of the user's notifications, newest first,
 * with the counts.
 */
export const NotificationListSchema = z.object({
  notifications: z.array(NotificationSchema).max(MAX_NOTIFICATION_PAGE_SIZE),
  ...countsShape,
  /** True when older notifications exist after this page. */
  hasMore: z.boolean(),
  groupCounts: groupCountsSchema.optional(),
  /** Newly raised unread rows included in a live (non-reconnect) snapshot. */
  arrivals: z.array(IdSchema).max(MAX_NOTIFICATION_PAGE_SIZE).optional(),
});

/** A page of notifications with the counts. */
export type NotificationList = z.infer<typeof NotificationListSchema>;

/** Schema of the counts of a user's notifications, the answer of `POST /api/notifications/read`. */
export const NotificationCountsSchema = z.object(countsShape);

/** The counts of a user's notifications. */
export type NotificationCounts = z.infer<typeof NotificationCountsSchema>;

/**
 * Schema of `POST /api/notifications/read`: marks notifications as read,
 * by notification IDs, by session ID, or all at once.
 *
 * @remarks
 * Ids of other users, unknown ids and notifications already read are
 * ignored. Answered with the {@link NotificationCountsSchema} afterwards.
 */
export const MarkNotificationsReadRequestSchema = z
  .object({
    ids: z.array(IdSchema).min(1).max(MAX_NOTIFICATION_PAGE_SIZE).optional(),
    all: z.literal(true).optional(),
    sessionId: IdSchema.optional(),
  })
  .refine(
    ({ ids, all, sessionId }) =>
      [ids, all, sessionId].filter((value) => value !== undefined).length === 1,
    'Give exactly one of ids, all or sessionId',
  );

/** Body of `POST /api/notifications/read`. */
export type MarkNotificationsReadRequest = z.infer<typeof MarkNotificationsReadRequestSchema>;

/**
 * SSE event names of the notification stream, `GET /api/notifications/stream`.
 *
 * @remarks
 * One stream per signed-in user keeps the bell live:
 * - `snapshot` ({@link NotificationList}): first frame on every connection,
 *   and again after a change to many notifications at once (mark all read,
 *   clear all, old ones dropped);
 * - `notification` ({@link NotificationFrame}): one notification was
 *   created or changed (read). Upsert by id.
 *
 * As on the project stream, frames carry data the server read from Postgres
 * after a bus signal, have no id and are never replayed: a client that
 * reconnects gets a new `snapshot`. A comment line every 15 s keeps proxies
 * from closing the stream.
 */
export const NOTIFICATION_SSE_EVENT_NAMES = {
  snapshot: 'snapshot',
  notification: 'notification',
} as const;

/** Schema of the `notification` frame: one notification, and the counts after the change. */
export const NotificationFrameSchema = z.object({
  notification: NotificationSchema,
  ...countsShape,
  groupCounts: groupCountsSchema.optional(),
  /** Whether this frame represents a newly raised notice. */
  arrived: z.boolean().optional(),
});

/** Data of the `notification` frame. */
export type NotificationFrame = z.infer<typeof NotificationFrameSchema>;

/**
 * Schema of a P-256 public key as Web Push writes it: the 65 bytes of the
 * uncompressed point in base64url (87 characters starting with `B`, padding
 * optional).
 */
export const WebPushKeySchema = z.string().regex(/^B[A-Za-z0-9_-]{86}=?$/, 'Invalid P-256 key');

/**
 * Schema of `GET /api/push/public-key`: the server's VAPID public key, which
 * the browser passes as `applicationServerKey` when it subscribes.
 *
 * @remarks
 * A public key: the private one never leaves the server. Null when Web Push
 * is not configured on this server; the app then offers no push.
 */
export const WebPushPublicKeySchema = z.object({ publicKey: WebPushKeySchema.nullable() });

/** The server's Web Push public key. */
export type WebPushPublicKey = z.infer<typeof WebPushPublicKeySchema>;

/**
 * Schema of the endpoint of a push subscription: the push service's URL for
 * one browser.
 *
 * @remarks
 * `https` with a domain name and no credentials. The server posts to it, so
 * it must also refuse an endpoint that resolves to a private address.
 */
export const PushEndpointSchema = z
  .url({ protocol: /^https$/, hostname: z.regexes.domain })
  .max(2000)
  .refine((value) => {
    // Checks run even after a failed format check, so parse defensively.
    const url = URL.parse(value);
    return url !== null && url.username === '' && url.password === '';
  }, 'Push endpoint must not contain credentials');

/**
 * Schema of `POST /api/push/subscriptions`: registers the browser's push
 * subscription for the signed-in user. The body is what
 * `PushSubscription.toJSON()` returns.
 *
 * @remarks
 * `keys.p256dh` is the browser's public key and `keys.auth` its
 * authentication secret (16 bytes in base64url), which only the server
 * needs to encrypt messages: no response ever returns them. Subscribing the
 * same endpoint again replaces its keys. Answered with a
 * {@link PushSubscriptionInfoSchema} (201).
 */
export const PushSubscriptionRequestSchema = z.object({
  endpoint: PushEndpointSchema,
  /** When the subscription expires, in milliseconds since the epoch; null or absent: never. */
  expirationTime: z
    .number()
    .min(0)
    .nullish()
    .transform((value) => value ?? null),
  keys: z.object({
    p256dh: WebPushKeySchema,
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}(?:==)?$/, 'Invalid authentication secret'),
  }),
});

/** Body of `POST /api/push/subscriptions`. */
export type PushSubscriptionRequest = z.input<typeof PushSubscriptionRequestSchema>;

/** Schema of a registered push subscription, as the API returns it: no endpoint, no key. */
export const PushSubscriptionInfoSchema = z.object({
  id: IdSchema,
  createdAt: TimestampSchema,
});

/** A registered push subscription. */
export type PushSubscriptionInfo = z.infer<typeof PushSubscriptionInfoSchema>;

/**
 * Schema of `POST /api/push/unsubscribe`: removes the subscription of an
 * endpoint (the browser knows its endpoint, not the server's id). 204, also
 * when the endpoint was not registered.
 */
export const PushUnsubscribeRequestSchema = z.object({ endpoint: PushEndpointSchema });

/** Body of `POST /api/push/unsubscribe`. */
export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequestSchema>;

/** Longest title of a push message, in characters. */
export const MAX_PUSH_TITLE_LENGTH = 120;

/** Longest body of a push message, in characters. */
export const MAX_PUSH_BODY_LENGTH = 240;

/** Longest context line of a push message, in characters. */
export const MAX_PUSH_CONTEXT_LENGTH = 160;

/**
 * Schema of the message the server pushes, encrypted, to a browser's
 * service worker for one notification.
 *
 * @remarks
 * The texts are shorter than the notification's and the message carries no
 * URL, so its JSON stays under the 4 KiB a push service accepts whatever
 * the characters (at most about 3.3 KiB, when every one needs a six-byte
 * escape). The service worker shows `title`, `body` and `context`, sets the
 * app badge to `unreadCount`, and on click opens the app on the session
 * (on its notifications when `sessionId` is null); the pull request's link
 * is in the notification itself. Nothing here is a secret.
 */
export const PushMessageSchema = z.object({
  notificationId: IdSchema,
  type: NotificationTypeSchema,
  title: z.string().min(1).max(MAX_PUSH_TITLE_LENGTH),
  body: z.string().max(MAX_PUSH_BODY_LENGTH),
  context: z.string().max(MAX_PUSH_CONTEXT_LENGTH).nullable(),
  /** Session to open, or null. */
  sessionId: IdSchema.nullable(),
  /** The user's unread notifications after this one. */
  unreadCount: z.int().min(0),
});

/** The message pushed for one notification. */
export type PushMessage = z.infer<typeof PushMessageSchema>;

/**
 * Builds the push message of a notification.
 *
 * @param notification - The notification.
 * @param unreadCount - The user's unread notifications, this one included.
 * @returns The message, with its texts cut to the push maxima.
 */
export function toPushMessage(notification: Notification, unreadCount: number): PushMessage {
  return {
    notificationId: notification.id,
    type: notification.type,
    title: cutToLength(notification.title, MAX_PUSH_TITLE_LENGTH),
    body: cutToLength(notification.description, MAX_PUSH_BODY_LENGTH),
    context:
      notification.context === null
        ? null
        : cutToLength(notification.context, MAX_PUSH_CONTEXT_LENGTH),
    sessionId: notification.sessionId,
    unreadCount,
  };
}

/**
 * Counts notifications in each session from a complete inbox snapshot.
 * @param rows - Stored notices visible to the caller.
 * @returns Counts keyed by session ID, excluding standalone notifications.
 */
export function notificationGroupCounts(
  rows: readonly Notification[],
): Record<string, NotificationCounts> {
  const groups = new Map<string, NotificationCounts>();
  for (const { sessionId, readAt } of rows) {
    if (sessionId === null) continue;
    const counts = groups.get(sessionId) ?? { total: 0, unreadCount: 0 };
    counts.total++;
    if (readAt === null) counts.unreadCount++;
    groups.set(sessionId, counts);
  }
  return Object.fromEntries(groups);
}

/** Usage-page filter parameter of each scope an alert can be about. */
const USAGE_ALERT_PARAMS = {
  member: 'member',
  agent_account: 'account',
  project: 'project',
} as const;

/**
 * Builds the dedupe key of a usage alert, which also names the page it opens.
 * @param alert - Organization, scope and its id, the period and the alert kind.
 * @returns A JSON array, unique per scope, period and kind.
 */
export function usageAlertKey(alert: {
  organizationId: string;
  scope: 'organization' | 'project' | 'member' | 'agent_account';
  id: string;
  period: string;
  kind: 'forecast' | 'spike';
}): string {
  return JSON.stringify([alert.organizationId, alert.scope, alert.id, alert.period, alert.kind]);
}

/**
 * Names the usage page, filtered on its scope, that a usage alert opens.
 * @param type - Notification type.
 * @param dedupeKey - Its key, from {@link usageAlertKey}.
 * @param usagePath - The usage page's path.
 * @returns The path with `?member=`, `?account=` or `?project=`, the page
 *   alone for the organization, or null for other notifications.
 */
export function usageAlertLink(type: string, dedupeKey: string, usagePath: string): string | null {
  if (type !== 'usage_forecast' && type !== 'usage_spike') return null;
  let parts: unknown;
  try {
    parts = JSON.parse(dedupeKey);
  } catch {
    return usagePath;
  }
  if (!Array.isArray(parts)) return usagePath;
  const [, scope, id] = parts as unknown[];
  const param =
    typeof scope === 'string' && scope in USAGE_ALERT_PARAMS
      ? USAGE_ALERT_PARAMS[scope as keyof typeof USAGE_ALERT_PARAMS]
      : null;
  return param === null || typeof id !== 'string'
    ? usagePath
    : `${usagePath}?${param}=${encodeURIComponent(id)}`;
}
