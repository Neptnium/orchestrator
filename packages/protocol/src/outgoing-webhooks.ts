import { z } from 'zod';
import { IdSchema, LocalIdSchema, TimestampSchema, hasDefinedField } from './common.js';

/** Events project webhooks may subscribe to. */
export const WEBHOOK_EVENTS = [
  'session.started',
  'session.finished',
  'session.failed',
  'permission.requested',
  'pull_request.opened',
  'pull_request.merged',
  'ci.failed',
  'ci.passed',
] as const;

/** A subscribable webhook event. */
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** A subscribable event or an explicit test delivery. */
export type WebhookDeliveryEvent = WebhookEvent | 'webhook.test';

/** Signature timestamp tolerance recommended for receivers, in seconds. */
export const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;

/** Body delivered to an outgoing webhook receiver. */
export const WebhookPayloadSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    occurredAt: TimestampSchema,
  })
  .and(
    z.discriminatedUnion('event', [
      z.object({
        event: z.enum(['session.started', 'session.finished', 'session.failed']),
        sessionId: IdSchema,
      }),
      z.object({
        event: z.literal('permission.requested'),
        sessionId: IdSchema,
        requestId: LocalIdSchema,
      }),
      z.object({
        event: z.enum(['pull_request.opened', 'pull_request.merged', 'ci.failed', 'ci.passed']),
        sessionId: IdSchema,
        pullRequestNumber: z.number().int().positive(),
        headSha: z.string().nullable(),
      }),
      z.object({ event: z.literal('webhook.test') }),
    ]),
  );

/** The body of a signed delivery. Its id is stable across retries. */
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

const webhookConfig = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  secret: z.string().min(32).max(256),
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1)
    .max(WEBHOOK_EVENTS.length)
    .refine((events) => new Set(events).size === events.length, 'Choose distinct events'),
  allowPrivate: z.boolean().optional(),
});

/** Input for creating a webhook. */
export const CreateProjectWebhookSchema = webhookConfig;

/** Input for editing a webhook. Omit write-only fields to keep their values. */
export const UpdateProjectWebhookSchema = webhookConfig
  .partial()
  .refine(hasDefinedField, 'Provide a change');

/** Input for creating a webhook. */
export type CreateProjectWebhook = z.infer<typeof CreateProjectWebhookSchema>;

/** Input for editing a webhook. */
export type UpdateProjectWebhook = z.infer<typeof UpdateProjectWebhookSchema>;

/** Safe webhook settings with only the origin of the write-only destination URL. */
export const ProjectWebhookSchema = z.object({
  id: IdSchema,
  origin: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENTS)),
  allowPrivate: z.boolean(),
  createdAt: TimestampSchema,
});

/** Webhook settings that can be read by the caller. */
export type ProjectWebhook = z.infer<typeof ProjectWebhookSchema>;

/** Webhook settings available to a project owner. */
export const ProjectWebhookListSchema = z.object({
  webhooks: z.array(ProjectWebhookSchema),
  encryptionAvailable: z.boolean(),
});

/** Fixed delivery failure codes suitable for the delivery log. */
export const WebhookFailureSchema = z.enum([
  'unsafe_destination',
  'credential_unavailable',
  'network_error',
  'timeout',
  'http_status',
  'interrupted',
]);

/** Failure recorded for one delivery attempt. */
export type WebhookFailure = z.infer<typeof WebhookFailureSchema>;

/** A log row for one attempt, from claim until the result is committed. */
export const WebhookAttemptSchema = z.object({
  deliveryId: IdSchema,
  event: z.enum([...WEBHOOK_EVENTS, 'webhook.test']),
  attempt: z.number().int().positive(),
  startedAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
  statusCode: z.number().int().nullable(),
  failure: WebhookFailureSchema.nullable(),
  nextAttemptAt: TimestampSchema.nullable(),
});

/** Response containing the latest attempts for one webhook. */
export const WebhookAttemptListSchema = z.array(WebhookAttemptSchema);

/** Receipt returned when a test delivery is queued. */
export const WebhookTestReceiptSchema = z.object({ deliveryId: IdSchema });

/** Safe delivery attempt metadata. */
export type WebhookAttempt = z.infer<typeof WebhookAttemptSchema>;
