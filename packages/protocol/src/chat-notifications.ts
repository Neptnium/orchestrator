import { z } from 'zod';

/** External providers for notification delivery. */
export const ChatProviderSchema = z.enum(['slack', 'teams']);

/** External provider for a notification destination. */
export type ChatProvider = z.infer<typeof ChatProviderSchema>;

const secret = z.string().trim().min(1).max(4096);
const slackId = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9]{2,31}$/, 'Enter a Slack ID');

/** Slack identities authorized to answer buttons on a destination. */
export const SlackApprovalSettingsSchema = z.strictObject({
  signingSecret: secret.pipe(z.string().min(16)),
  workspaceId: slackId,
  userId: slackId,
});

/** Write-only credentials and delivery options for one chat destination. */
export const ChatDestinationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('slack_webhook'),
    webhookUrl: secret,
    approvals: SlackApprovalSettingsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('slack_bot'),
    botToken: secret,
    channelId: slackId,
    approvals: SlackApprovalSettingsSchema.optional(),
  }),
  z.strictObject({ kind: z.literal('teams_webhook'), webhookUrl: secret }),
]);

/** Write-only configuration for one chat destination. */
export type ChatDestination = z.infer<typeof ChatDestinationSchema>;

/** Replaces a destination or explicitly disables a provider for one project. */
export const SetChatDestinationSchema = z.union([
  ChatDestinationSchema,
  z.strictObject({ kind: z.literal('disabled') }),
]);

/** A replacement configuration or a project-level routing opt-out. */
export type SetChatDestination = z.infer<typeof SetChatDestinationSchema>;

const status = z.union([
  z.literal('unconfigured'),
  z.literal('inherited'),
  z.literal('disabled'),
  z.strictObject({
    kind: z.enum(['slack_webhook', 'slack_bot', 'teams_webhook']),
    approvals: z.boolean(),
  }),
]);

/** Read-only settings status. Delivery credentials are never returned. */
export const ChatNotificationSettingsSchema = z.strictObject({
  available: z.boolean(),
  interactionUrl: z.url().nullable(),
  slack: status,
  teams: status,
});

/** Connection status and public callback URL for one settings scope. */
export type ChatNotificationSettings = z.infer<typeof ChatNotificationSettingsSchema>;
