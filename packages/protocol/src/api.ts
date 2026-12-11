import { z } from 'zod';
import {
  AgentEffortSchema,
  AgentModelSchema,
  ApprovalModeSchema,
  DEFAULT_APPROVAL_MODE,
  MAX_AGENT_MODELS,
  ModelIdSchema,
  ModelListSourceSchema,
} from './agent.js';
import { AttachmentDownloadErrorCodeSchema, MAX_ATTACHMENTS_PER_PROMPT } from './attachments.js';
import { SessionPullRequestSchema } from './board.js';
import {
  AgentDriverIdSchema,
  hasDefinedField,
  IdSchema,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  RepoUrlSchema,
  TimestampSchema,
} from './common.js';
import { SessionEventSchema } from './events.js';
import { ProjectScopeSchema } from './projects.js';
import { SessionActivitySchema, SessionRoleSchema } from './session-meta.js';
import { SandboxStatusSchema, SessionStatusSchema } from './status.js';
import { WorkspaceErrorCodeSchema } from './workspace.js';

/*
 * REST API request and response bodies. All routes live under `/api`.
 *
 * Compatibility: a field added to a request body has a default (older
 * clients omit it); a field added to a response has a default too, so a
 * client still parses an older server's answer. Servers always send every
 * field.
 */

/** Maximum length of a session title, in characters. */
export const MAX_SESSION_TITLE_LENGTH = 200;

/** Schema of a session title in requests. */
export const SessionTitleSchema = z.string().trim().min(1).max(MAX_SESSION_TITLE_LENGTH);

/**
 * Turns `undefined` into `null`, for optional nullable request fields.
 *
 * @param value - Parsed value.
 * @returns The value, or null.
 */
const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

/** Schema of `POST /api/auth/login`. */
export const LoginRequestSchema = z.object({
  email: z.email().max(320),
  password: z.string().min(1).max(1024),
});

/** Body of `POST /api/auth/login`. */
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** Schema of the authenticated user returned by `GET /api/auth/me` and login. */
export const MeSchema = z.object({ id: IdSchema, email: z.string() });

/** The authenticated user. */
export type Me = z.infer<typeof MeSchema>;

/**
 * Schema of `POST /api/sessions`.
 *
 * @remarks
 * `name` is short (it becomes the worker branch's slug, see
 * {@link sessionSlug}); `title` is what lists show, the name when null. With
 * a `projectId`, the session clones the project's repository: `repoUrl` must
 * then be absent or equal to it. `parentSessionId` is the orchestrator that
 * spawned the session.
 */
export const CreateSessionRequestSchema = z.object({
  name: z.string().trim().min(1).max(MAX_SESSION_NAME_LENGTH),
  repoUrl: RepoUrlSchema.nullish().transform(orNull),
  driver: AgentDriverIdSchema.default('fake'),
  projectId: IdSchema.nullish().transform(orNull),
  role: SessionRoleSchema.default('worker'),
  title: SessionTitleSchema.nullish().transform(orNull),
  parentSessionId: IdSchema.nullish().transform(orNull),
  /** Model; null: the driver's default. */
  model: ModelIdSchema.nullish().transform(orNull),
  /** Effort; null: the default. */
  effort: AgentEffortSchema.nullish().transform(orNull),
  approvalMode: ApprovalModeSchema.default(DEFAULT_APPROVAL_MODE),
});

/** Body of `POST /api/sessions`. */
export type CreateSessionRequest = z.input<typeof CreateSessionRequestSchema>;

/**
 * Schema of `PATCH /api/sessions/:id`: the fields to change, at least one.
 *
 * @remarks
 * Server-side metadata only, answered with the updated `SessionDetail`:
 * `title` (null: show the name again), `pinned` and `archived` (set or
 * clear `pinnedAt` and `archivedAt`). Archiving does not stop the session.
 */
export const UpdateSessionRequestSchema = z
  .object({
    title: SessionTitleSchema.nullable().optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine(hasDefinedField, 'Nothing to update');

/** Body of `PATCH /api/sessions/:id`. */
export type UpdateSessionRequest = z.input<typeof UpdateSessionRequestSchema>;

/**
 * Schema of `POST /api/sessions/:id/config`: agent settings to change on a
 * running session, at least one.
 *
 * @remarks
 * Becomes a `session.configure` command (202 with its id); the change shows
 * in the session once the runner writes `session.configured`. Absent fields
 * keep their value; `null` resets model or effort to the default. The
 * driver cannot change (start another session instead).
 */
export const SessionConfigRequestSchema = z
  .object({
    model: ModelIdSchema.nullable().optional(),
    effort: AgentEffortSchema.nullable().optional(),
    approvalMode: ApprovalModeSchema.optional(),
  })
  .refine(hasDefinedField, 'Nothing to change');

/** Body of `POST /api/sessions/:id/config`. */
export type SessionConfigRequest = z.input<typeof SessionConfigRequestSchema>;

/**
 * Schema of the query of `GET /api/sessions`.
 *
 * @remarks
 * `projectId`: a project id, or `none` for project-less sessions; absent:
 * every session. `archived`: `true` lists archived sessions only, `false`
 * (the default) the others.
 */
export const SessionListQuerySchema = z.object({
  projectId: ProjectScopeSchema.optional(),
  archived: z.stringbool().default(false),
});

/** Query of `GET /api/sessions`. */
export type SessionListQuery = z.input<typeof SessionListQuerySchema>;

/**
 * Schema of `POST /api/sessions/:id/prompts`.
 *
 * @remarks
 * `attachmentIds` name files uploaded before (see `AttachmentRef`); the
 * server checks they belong to the user and copies their references into
 * the prompt command. The text stays required.
 */
export const PromptRequestSchema = z.object({
  text: z.string().trim().min(1).max(MAX_PROMPT_LENGTH),
  attachmentIds: z
    .array(IdSchema)
    .max(MAX_ATTACHMENTS_PER_PROMPT)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate attachment')
    .default([]),
});

/** Body of `POST /api/sessions/:id/prompts`. */
export type PromptRequest = z.infer<typeof PromptRequestSchema>;

/** Schema of `POST /api/sessions/:id/permissions/:requestId`. */
export const PermissionAnswerRequestSchema = z.object({
  decision: z.enum(['allow', 'deny']),
  /** Option chosen among the request's options; defaults to the first matching one. */
  optionId: z
    .string()
    .min(1)
    .nullish()
    .transform((value) => value ?? null),
});

/** Body of `POST /api/sessions/:id/permissions/:requestId`. */
export type PermissionAnswerRequest = z.input<typeof PermissionAnswerRequestSchema>;

/** Schema of a sandbox as returned by the API. */
export const SandboxSummarySchema = z.object({
  id: IdSchema,
  status: SandboxStatusSchema,
  provider: z.string(),
  /** Provider resource name (the Docker container name for the Docker provider). */
  providerRef: z.string().nullable(),
  runnerConnected: z.boolean(),
  statusReason: z.string().nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** A sandbox as returned by the API. */
export type SandboxSummary = z.infer<typeof SandboxSummarySchema>;

/** Schema of a session as returned by the API. */
export const SessionSummarySchema = z.object({
  id: IdSchema,
  name: z.string(),
  status: SessionStatusSchema,
  driver: AgentDriverIdSchema,
  repoUrl: z.string().nullable(),
  sandboxId: IdSchema.nullable(),
  /** Highest seq stored for this session. */
  lastSeq: z.int().min(0),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /** Project, or null for a project-less chat. */
  projectId: IdSchema.nullable().default(null),
  role: SessionRoleSchema.default('worker'),
  /** Title shown in lists, or null to show `name` (see `sessionDisplayTitle`). */
  title: z.string().nullable().default(null),
  /** Worker branch (`<prefix>/<slug>/root`), or null. */
  branch: z.string().nullable().default(null),
  /** Orchestrator session that spawned this one, or null. */
  parentSessionId: IdSchema.nullable().default(null),
  /** When the session was pinned, or null. */
  pinnedAt: TimestampSchema.nullable().default(null),
  /** When the session was archived, or null. */
  archivedAt: TimestampSchema.nullable().default(null),
  /** Model; null: the driver's default. */
  model: z.string().nullable().default(null),
  /** Effort; null: the default. */
  effort: AgentEffortSchema.nullable().default(null),
  approvalMode: ApprovalModeSchema.default(DEFAULT_APPROVAL_MODE),
  /** Sidebar state, see `nextSessionActivity`. */
  activity: SessionActivitySchema.default('idle'),
  /** Time of the session's last event or status change; null from older servers. */
  lastActivityAt: TimestampSchema.nullable().default(null),
  /** The session's pull request, or null. */
  pullRequest: SessionPullRequestSchema.nullable().default(null),
});

/** A session as returned by the API. */
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** Schema of `GET /api/sessions/:id`: a session with its sandbox. */
export const SessionDetailSchema = SessionSummarySchema.extend({
  sandbox: SandboxSummarySchema.nullable(),
});

/** A session with its sandbox. */
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

/** Schema of `GET /api/sessions/:id/events?after=&limit=`. */
export const EventsPageSchema = z.object({
  events: z.array(SessionEventSchema),
  /** Pass as `after` to get the next page; equals the last returned seq. */
  nextAfter: z.int().min(0),
  /** True when more events exist after this page. */
  hasMore: z.boolean(),
});

/** A page of session events. */
export type EventsPage = z.infer<typeof EventsPageSchema>;

/** Schema of the response to `POST /api/sessions/:id/prompts` and other commands. */
export const CommandAcceptedSchema = z.object({ commandId: IdSchema });

/** Response to a request that queued a runner command. */
export type CommandAccepted = z.infer<typeof CommandAcceptedSchema>;

/** Schema of an API error body. */
export const ApiErrorSchema = z.object({
  statusCode: z.int(),
  error: z.string(),
  message: z.string(),
});

/** An API error body. */
export type ApiError = z.infer<typeof ApiErrorSchema>;

/**
 * Schema of the error body of the workspace routes
 * (`GET /api/sessions/:id/workspace/...`): the usual API error, plus the
 * workspace error code (its HTTP status is `WORKSPACE_ERROR_HTTP_STATUS`).
 */
export const WorkspaceApiErrorSchema = ApiErrorSchema.extend({ code: WorkspaceErrorCodeSchema });

/** Error body of a workspace route. */
export type WorkspaceApiError = z.infer<typeof WorkspaceApiErrorSchema>;

/**
 * Schema of the error body of the runner's attachment download route
 * (`runnerAttachmentPath`): the usual API error, plus the download error
 * code (its HTTP status is `ATTACHMENT_DOWNLOAD_HTTP_STATUS`).
 */
export const AttachmentDownloadErrorSchema = ApiErrorSchema.extend({
  code: AttachmentDownloadErrorCodeSchema,
});

/** Error body of the attachment download route. */
export type AttachmentDownloadError = z.infer<typeof AttachmentDownloadErrorSchema>;

/**
 * SSE event names used by `GET /api/sessions/:id/stream`.
 *
 * @remarks
 * `session-event` frames carry `id: <seq>` and a {@link SessionEvent} JSON
 * body; they are replayed after `Last-Event-ID`. `status` frames carry a
 * {@link SessionDetail} snapshot and have no id: they are sent on connect and
 * whenever the session or its sandbox changes, and are never replayed.
 */
export const SSE_EVENT_NAMES = { sessionEvent: 'session-event', status: 'status' } as const;

/**
 * Schema of an entry of `GET /api/drivers`.
 *
 * @remarks
 * `models` is what the model picker lists: the last list a runner reported
 * for this driver (`agent.models`, `modelsSource: reported`), or the
 * server's static fallback before any report (`static`, possibly empty).
 * Effort levels are per model (`supportedEfforts`).
 */
export const DriverInfoSchema = z.object({
  id: AgentDriverIdSchema,
  /** Whether new sessions can use this driver on this server. */
  available: z.boolean(),
  /** Why the driver is unavailable, or null. */
  reason: z.string().nullable(),
  models: z.array(AgentModelSchema).max(MAX_AGENT_MODELS).default([]),
  modelsSource: ModelListSourceSchema.default('static'),
});

/** An agent driver and whether this server can use it. */
export type DriverInfo = z.infer<typeof DriverInfoSchema>;
