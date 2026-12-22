import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';
import { GIT_TOKEN_AUDIT_ACTIONS } from './git-token-audit.js';
import { KILL_SWITCH_AUDIT_ACTIONS } from './kill-switch.js';
import { MEMORY_AUDIT_ACTIONS } from './memory.js';
import { MERGE_AUDIT_ACTIONS } from './merge-requests.js';
import { PULL_REQUEST_EDIT_AUDIT_ACTIONS } from './pull-request-edit.js';
import { CONTEXT_AUDIT_ACTIONS } from './context.js';
import { INSTALLATION_SETTINGS_AUDIT_ACTIONS } from './installation-settings.js';

/*
 * The audit log (docs/protocol.md, "Audit log"): an append-only record of
 * the security-relevant actions of the instance (logins, setup, password
 * resets, settings, environment variables, agent credentials, source
 * control connections, projects, permission answers, automations, runner
 * token refusals, attachment deletions), read by admins through
 * `GET /api/audit/events` and exported as CSV or JSON lines. Its metadata
 * never holds a secret: variable names, never values; ids and enum values,
 * never free text an agent or a user wrote.
 */

/**
 * Every action the audit log records.
 *
 * @remarks
 * - `auth.*`: logins (successful and refused), logouts, password resets (the
 *   `reset-admin-password` command), first-run setup, and profile changes.
 * - `project.*`: creation, renaming, archiving and its undo, settings
 *   (`project.settings_update`: the names of the changed sections), and the
 *   other fields (`project.update`: default branch, branch prefix, colour,
 *   initial, by name). Projects cannot be deleted today: archiving is the
 *   closest action.
 * - `session.config_update`: the model, effort, approval mode or agent
 *   options of a live session.
 * - `session.collaborator_add` and `session.collaborator_remove`: changes
 *   to an account's collaborator access to a session.
 * - `environment.*`: project and organization environment variables and deliveries, by name.
 * - `agent_credential.issue`: a runner asked a session's agent credential.
 * - `source_control.*`: connections created (a GitHub App stored, a GitLab
 *   application registered), installed (a GitHub App installation, a GitLab
 *   authorization) and removed.
 * - `permission.approve` and `permission.deny`: answers to an agent's
 *   permission request.
 * - `automation.*`: automations created, changed, deleted or run by hand.
 * - `task_sync.*`: Task Sync rules created, changed or deleted.
 * - `sso.*`, `personal_token.*` and `agent_account.*`: identity provider,
 *   personal token and agent account management, plus sign-in outcomes.
 * - `organization.*` and `repository_grant.*`: organization membership,
 *   invitations and repository access.
 * - `issue_tracker.*`, `chat_destination.*`, `webhook.*`, `push.*`,
 *   `model_routing.*`, `cue.*` and registry login actions: settings and
 *   integration changes and explicit test deliveries.
 * - `access.denied`: a protected write refused by the authorization guard.
 * - `runner.token_refused`: a runner token refused on a runner route or the
 *   runner WebSocket.
 * - `attachment.delete`: a composer attachment deleted by its owner.
 * - `audit.export` and `audit.prune`: the audit log itself, exported by an
 *   admin or pruned by the retention job.
 *
 * New actions are appended; a client shows an action it does not know by
 * its code.
 */
export const AUDIT_ACTIONS = [
  'auth.login',
  'auth.logout',
  'auth.password_reset',
  'auth.setup',
  'project.create',
  'project.access_update',
  'project.rename',
  'project.update',
  'project.archive',
  'project.unarchive',
  'project.settings_update',
  'session.config_update',
  'session.composer_takeover',
  'session.prompt',
  'session.collaborator_add',
  'session.collaborator_remove',
  'team.created',
  'team.renamed',
  'team.deleted',
  'team.member_added',
  'team.member_removed',
  'team.grant_added',
  'team.grant_removed',
  'share_link.created',
  'share_link.revoked',
  'share_link.redeemed',
  'session.transfer',
  'session.handoff_request',
  'session.handoff_accept',
  'session.handoff_decline',
  'session.handoff_cancel',
  'session.handoff_expire',
  'session.continuation_request',
  'session.continuation_start',
  'environment.variable_set',
  'environment.variable_delete',
  'environment.import',
  'environment.delivered',
  'environment.delivery_failed',
  'agent_credential.issue',
  'source_control.connection_create',
  'source_control.connection_install',
  'source_control.connection_remove',
  'permission.approve',
  'permission.deny',
  'automation.create',
  'automation.update',
  'automation.delete',
  'task_sync.rule_create',
  'task_sync.rule_update',
  'task_sync.rule_delete',
  'runner.token_refused',
  'attachment.delete',
  'budget.update',
  'audit.export',
  'audit.prune',
  'project.registry_login_set',
  'project.registry_login_remove',
  'issue_tracker.set',
  'issue_tracker.remove',
  'session.create',
  'automation.run',
  'orchestrator.ensure',
  'orchestrator.open',
  'orchestrator.clear',
  'chat_destination.set',
  'chat_destination.remove',
  'chat_destination.test',
  'sso.provider_create',
  'sso.provider_update',
  'sso.provider_remove',
  'sso.login',
  'personal_token.create',
  'personal_token.revoke',
  'webhook.create',
  'webhook.update',
  'webhook.remove',
  'webhook.test',
  'model_routing.update',
  'access.denied',
  'organization.create',
  'organization.update',
  'organization.delete',
  'organization.member_role_update',
  'organization.member_remove',
  'organization.invitation_create',
  'organization.invitation_revoke',
  'organization.invitation_accept',
  'organization.invitation_register',
  'repository_grant.create',
  'repository_grant.revoke',
  'source_control.connection_check',
  'agent_account.create',
  'agent_account.default_update',
  'agent_account.remove',
  'agent_account.login_result',
  'agent_account.rename',
  'agent_account.grant',
  'agent_account.revoke',
  'agent_account.policy',
  'agent_account.session_use',
  'agent_account.session_select',
  'agent_account.login',
  'push.subscription_set',
  'push.subscription_remove',
  'cue.create',
  'cue.update',
  'cue.delete',
  'organization.policy_update',
  'instance.policy_defaults_update',
  'saml.provider_create',
  'saml.provider_update',
  'saml.provider_delete',
  'scim.credential_issue',
  'scim.credential_revoke',
  'scim.mappings_update',
  'scim.domains_update',
  'scim.authentication_refused',
  'scim.user_create',
  'scim.user_update',
  'scim.user_deactivate',
  'scim.user_delete',
  'scim.group_create',
  'scim.group_update',
  'scim.group_delete',
  'data.retention.update',
  'data.export.request',
  'data.export.link',
  'data.export.download',
  'data.deletion.schedule',
  'data.deletion.cancel',
  'data.deletion.complete',
  'preview.grant_issue',
  'preview.grant_redeem',
  'preview.request',
  'sandbox.idle_stop',
  'sandbox.wake',
  'sandbox.sleep',
  'sandbox.stop',
  'sandbox.reset',
  ...GIT_TOKEN_AUDIT_ACTIONS,
  ...MERGE_AUDIT_ACTIONS,
  ...PULL_REQUEST_EDIT_AUDIT_ACTIONS,
  'sandbox.resources.request',
  'sandbox.resources.decide',
  'sandbox.resources.apply',
  'auth.profile_update',
  'artifact.published',
  'artifact.publication_updated',
  'artifact.publication_revoked',
  // In Auto, the agent's own judgement refused an action (`action.refused`).
  'session.action_refused',
  ...MEMORY_AUDIT_ACTIONS,
  ...KILL_SWITCH_AUDIT_ACTIONS,
  ...CONTEXT_AUDIT_ACTIONS,
  ...INSTALLATION_SETTINGS_AUDIT_ACTIONS,
] as const;

/** Schema of an audit action, see {@link AUDIT_ACTIONS}. */
export const AuditActionSchema = z.enum(AUDIT_ACTIONS);

/** An audit action. */
export type AuditAction = z.infer<typeof AuditActionSchema>;

/**
 * Who did an action.
 *
 * @remarks
 * - `user`: a logged-in account (its id, and its email at the time).
 * - `system`: the server itself (the retention job) or an operator's
 *   command (`reset-admin-password`).
 * - `runner`: the runner of a sandbox, by its sandbox and, when the request
 *   named one, its session.
 * - `anonymous`: a request without an account or token the server knows (a
 *   refused login, an unknown runner token).
 */
export const AUDIT_ACTOR_KINDS = ['user', 'system', 'runner', 'anonymous'] as const;

/** Schema of an actor kind, see {@link AUDIT_ACTOR_KINDS}. */
export const AuditActorKindSchema = z.enum(AUDIT_ACTOR_KINDS);

/** An actor kind. */
export type AuditActorKind = z.infer<typeof AuditActorKindSchema>;

/** Schema of the actor of an audit event, see {@link AUDIT_ACTOR_KINDS}. */
export const AuditActorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    userId: IdSchema,
    /** The account's email when the event was recorded; null when unknown. */
    label: z.string().max(320).nullable(),
  }),
  z.object({ kind: z.literal('system') }),
  z.object({
    kind: z.literal('runner'),
    /** The sandbox of the runner token; null when the token named none. */
    sandboxId: IdSchema.nullable(),
    /** The session the request named, when it named one. */
    sessionId: IdSchema.nullable(),
  }),
  z.object({ kind: z.literal('anonymous') }),
]);

/** The actor of an audit event. */
export type AuditActor = z.infer<typeof AuditActorSchema>;

/**
 * What an action was done to. `instance` is the server as a whole (the
 * first-run setup); `audit_log` is the audit log itself (its export and
 * pruning).
 */
export const AUDIT_TARGET_KINDS = [
  'user',
  'instance',
  'project',
  'session',
  'sandbox',
  'source_control_connection',
  'automation',
  'attachment',
  'audit_log',
  'organization',
  'repository_grant',
  'cue',
  'agent_account',
  'review',
  'artifact',
  'identity_provider',
  'provisioning',
  'scim_group',
  'team',
  'data_export',
] as const;

/** Schema of a target kind, see {@link AUDIT_TARGET_KINDS}. */
export const AuditTargetKindSchema = z.enum(AUDIT_TARGET_KINDS);

/** A target kind. */
export type AuditTargetKind = z.infer<typeof AuditTargetKindSchema>;

/** Longest target id, in characters. */
export const MAX_AUDIT_TARGET_ID_LENGTH = 200;

/**
 * Schema of the target of an audit event.
 *
 * @remarks
 * `kind` is one of {@link AUDIT_TARGET_KINDS}, read as any short string so
 * a client keeps parsing the events of a newer server (it shows an unknown
 * kind by its code).
 */
export const AuditTargetSchema = z.object({
  kind: z.string().min(1).max(64),
  /** The target's id; null when there is none (a refused login for an unknown email). */
  id: z.string().min(1).max(MAX_AUDIT_TARGET_ID_LENGTH).nullable(),
});

/** The target of an audit event. */
export type AuditTarget = z.infer<typeof AuditTargetSchema>;

/**
 * How an action ended: `success`; `denied`, refused for who asked (wrong
 * credentials, a refused token, a missing right, a quota); `failure`, any
 * other refusal or error (an invalid request, a conflict, a provider that
 * failed).
 */
export const AUDIT_OUTCOMES = ['success', 'denied', 'failure'] as const;

/** Schema of an outcome, see {@link AUDIT_OUTCOMES}. */
export const AuditOutcomeSchema = z.enum(AUDIT_OUTCOMES);

/** The outcome of an audited action. */
export type AuditOutcome = z.infer<typeof AuditOutcomeSchema>;

/** Most entries in an event's metadata. */
export const MAX_AUDIT_METADATA_KEYS = 32;

/** Longest string in an event's metadata, list items included, in characters. */
export const MAX_AUDIT_METADATA_STRING_LENGTH = 1024;

/** Most items in a list of an event's metadata. */
export const MAX_AUDIT_METADATA_LIST_LENGTH = 200;

/** Schema of a metadata value: a scalar or a list of strings (names). */
export const AuditMetadataValueSchema = z.union([
  z.string().max(MAX_AUDIT_METADATA_STRING_LENGTH),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string().max(MAX_AUDIT_METADATA_STRING_LENGTH)).max(MAX_AUDIT_METADATA_LIST_LENGTH),
]);

/** A metadata value. */
export type AuditMetadataValue = z.infer<typeof AuditMetadataValueSchema>;

/**
 * Schema of an event's metadata: flat details of the action (a variable's
 * name, the changed fields, a refusal's code). Never a secret: the server
 * redacts every known secret value and replaces the value of a key that
 * names a credential (see {@link isSecretAuditMetadataKey}).
 */
export const AuditMetadataSchema = z
  .record(z.string().min(1).max(64), AuditMetadataValueSchema)
  .refine((value) => Object.keys(value).length <= MAX_AUDIT_METADATA_KEYS, {
    error: `At most ${String(MAX_AUDIT_METADATA_KEYS)} metadata entries`,
  });

/** An event's metadata. */
export type AuditMetadata = z.infer<typeof AuditMetadataSchema>;

/**
 * Tells whether a metadata key names a credential: its value is replaced
 * before the event is stored, whatever it is.
 *
 * @remarks
 * A safety net under the rule that metadata holds names and codes only: a
 * key such as `password`, `token`, `secret`, `privateKey`, `credential` or
 * `value` never keeps its value.
 *
 * @param key - A metadata key.
 * @returns True when its value must not be stored.
 */
export function isSecretAuditMetadataKey(key: string): boolean {
  return /pass(word|phrase)?|secret|token|private|credential|cookie|authorization|^values?$/i.test(
    key,
  );
}

/** The largest audit event id: Postgres's `bigint` maximum, as text. */
const MAX_AUDIT_EVENT_ID = '9223372036854775807';

/**
 * Schema of an audit event id: a positive decimal integer, increasing with
 * each event, at most Postgres's `bigint` maximum (compared as text, never
 * as a JavaScript number, which would lose digits).
 */
export const AuditEventIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => value.length < MAX_AUDIT_EVENT_ID.length || value <= MAX_AUDIT_EVENT_ID, {
    error: 'Beyond the largest event id',
  });

/** Longest stored user agent, in characters. */
export const MAX_AUDIT_USER_AGENT_LENGTH = 512;

/** Schema of an audit event as the API answers it. */
export const AuditEventSchema = z.object({
  id: AuditEventIdSchema,
  occurredAt: TimestampSchema,
  /** The organization the action belongs to; null until organizations exist. */
  organizationId: IdSchema.nullable(),
  actor: AuditActorSchema,
  /** One of {@link AUDIT_ACTIONS}; any short string, as for the target's kind. */
  action: z.string().min(1).max(64),
  target: AuditTargetSchema,
  outcome: AuditOutcomeSchema,
  /** Client address of an HTTP action (from the socket, or `X-Real-IP` from a trusted proxy). */
  ip: z.string().max(64).nullable(),
  /** `User-Agent` of an HTTP action, cut to {@link MAX_AUDIT_USER_AGENT_LENGTH}. */
  userAgent: z.string().max(MAX_AUDIT_USER_AGENT_LENGTH).nullable(),
  metadata: AuditMetadataSchema,
});

/** An audit event. */
export type AuditEvent = z.infer<typeof AuditEventSchema>;

/** Events per page by default. */
export const AUDIT_PAGE_SIZE = 50;

/** Most events per page. */
export const MAX_AUDIT_PAGE_SIZE = 200;

/**
 * Reads a query value that may be given once, repeated, or as a
 * comma-separated list.
 *
 * @param value - The raw query value.
 * @returns The list, or undefined when absent or empty.
 */
function queryList(value: unknown): unknown {
  const items = (Array.isArray(value) ? value : [value])
    .flatMap((item: unknown) => (typeof item === 'string' ? item.split(',') : [item]))
    .map((item: unknown) => (typeof item === 'string' ? item.trim() : item))
    .filter((item: unknown) => item !== '' && item !== undefined);
  return items.length === 0 ? undefined : items;
}

/**
 * Reads a single query value: an empty string reads as absent, so a form
 * can send every field.
 *
 * @param value - The raw query value.
 * @returns The value, or undefined.
 */
function queryValue(value: unknown): unknown {
  return value === '' ? undefined : value;
}

/**
 * Schema of the filters of the audit log, shared by the list and the export.
 *
 * @remarks
 * Every filter is optional and they combine with "and". `from` is
 * inclusive, `to` exclusive. `actorId` is a user id or a sandbox id (a
 * runner); `action` and `outcome` take one value, several repeated, or a
 * comma-separated list. `targetId` needs `targetKind`.
 */
export const AuditEventFilterSchema = z
  .object({
    from: z.preprocess(queryValue, TimestampSchema.optional()),
    to: z.preprocess(queryValue, TimestampSchema.optional()),
    actorKind: z.preprocess(queryValue, AuditActorKindSchema.optional()),
    actorId: z.preprocess(queryValue, IdSchema.optional()),
    action: z.preprocess(
      queryList,
      z.array(AuditActionSchema).max(AUDIT_ACTIONS.length).optional(),
    ),
    targetKind: z.preprocess(queryValue, AuditTargetKindSchema.optional()),
    targetId: z.preprocess(
      queryValue,
      z.string().min(1).max(MAX_AUDIT_TARGET_ID_LENGTH).optional(),
    ),
    outcome: z.preprocess(
      queryList,
      z.array(AuditOutcomeSchema).max(AUDIT_OUTCOMES.length).optional(),
    ),
    organizationId: z.preprocess(queryValue, IdSchema.optional()),
  })
  .refine((filter) => filter.targetId === undefined || filter.targetKind !== undefined, {
    error: 'targetId needs targetKind',
    path: ['targetId'],
  })
  .refine(
    (filter) =>
      filter.from === undefined ||
      filter.to === undefined ||
      Date.parse(filter.from) < Date.parse(filter.to),
    { error: 'from must be before to', path: ['to'] },
  );

/** The filters of the audit log. */
export type AuditEventFilter = z.output<typeof AuditEventFilterSchema>;

/**
 * Schema of the query of `GET /api/audit/events`: the filters, a page size
 * and the cursor of the previous page (its `nextCursor`).
 */
export const AuditEventListQuerySchema = z.intersection(
  AuditEventFilterSchema,
  z.object({
    limit: z.preprocess(
      queryValue,
      z.coerce.number().int().min(1).max(MAX_AUDIT_PAGE_SIZE).default(AUDIT_PAGE_SIZE),
    ),
    cursor: z.preprocess(queryValue, AuditEventIdSchema.optional()),
  }),
);

/** Query of `GET /api/audit/events`. */
export type AuditEventListQuery = z.input<typeof AuditEventListQuerySchema>;

/** Schema of `GET /api/audit/events`: a page of events, newest first. */
export const AuditEventPageSchema = z.object({
  events: z.array(AuditEventSchema).max(MAX_AUDIT_PAGE_SIZE),
  /** The `cursor` of the next (older) page; null on the last page. */
  nextCursor: AuditEventIdSchema.nullable(),
});

/** A page of audit events. */
export type AuditEventPage = z.infer<typeof AuditEventPageSchema>;

/** Formats of the audit export: CSV, or one JSON event per line. */
export const AUDIT_EXPORT_FORMATS = ['csv', 'jsonl'] as const;

/** Schema of an export format, see {@link AUDIT_EXPORT_FORMATS}. */
export const AuditExportFormatSchema = z.enum(AUDIT_EXPORT_FORMATS);

/** An export format. */
export type AuditExportFormat = z.infer<typeof AuditExportFormatSchema>;

/** Schema of the query of `GET /api/audit/events/export`: the filters and a format. */
export const AuditExportQuerySchema = z.intersection(
  AuditEventFilterSchema,
  z.object({ format: AuditExportFormatSchema }),
);

/** Query of `GET /api/audit/events/export`. */
export type AuditExportQuery = z.input<typeof AuditExportQuerySchema>;

/**
 * Columns of the CSV export, in order. `metadata` is the event's metadata
 * as JSON. A cell that a spreadsheet would read as a formula (it starts
 * with `=`, `+`, `-`, `@`, a tab or a carriage return) is prefixed with `'`.
 */
export const AUDIT_CSV_COLUMNS = [
  'id',
  'occurred_at',
  'organization_id',
  'actor_kind',
  'actor_id',
  'actor_label',
  'actor_session_id',
  'action',
  'target_kind',
  'target_id',
  'outcome',
  'ip',
  'user_agent',
  'metadata',
] as const;

/** Root of the audit routes. */
export const AUDIT_EVENTS_PATH = '/api/audit/events';

/** The export route. */
export const AUDIT_EXPORT_PATH = `${AUDIT_EVENTS_PATH}/export`;

/** The web app's page of the audit log, in the instance settings. */
export const AUDIT_LOG_SETTINGS_PAGE_PATH = '/settings/audit-log';

/**
 * Error codes of the audit routes: `admin_required` (403, the account is
 * not an admin) and `unavailable` (503, the export could not be recorded,
 * so it is refused).
 */
export const AUDIT_ERROR_CODES = ['admin_required', 'unavailable'] as const;

/** Schema of an audit route error code, see {@link AUDIT_ERROR_CODES}. */
export const AuditErrorCodeSchema = z.enum(AUDIT_ERROR_CODES);

/** An audit route error code. */
export type AuditErrorCode = z.infer<typeof AuditErrorCodeSchema>;

/** HTTP status of each audit route error code. */
export const AUDIT_ERROR_HTTP_STATUS: Readonly<Record<AuditErrorCode, number>> = {
  admin_required: 403,
  unavailable: 503,
};

/** Schema of the error body of an audit route. */
export const AuditApiErrorSchema = z.object({
  statusCode: z.int(),
  error: z.string(),
  message: z.string(),
  code: AuditErrorCodeSchema,
});

/** The error body of an audit route. */
export type AuditApiError = z.infer<typeof AuditApiErrorSchema>;

/**
 * Builds the query string of the audit filters, in the form the routes
 * read (repeated keys become comma-separated lists).
 *
 * @param filter - The filters; absent fields are left out.
 * @returns `URLSearchParams` for the list or the export.
 */
export function auditFilterSearch(filter: Partial<AuditEventFilter>): URLSearchParams {
  const search = new URLSearchParams();
  const entries = Object.entries(filter) as [string, string | string[] | undefined][];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    if (typeof value === 'string') search.set(key, value);
    else if (value.length > 0) search.set(key, value.join(','));
  }
  return search;
}
