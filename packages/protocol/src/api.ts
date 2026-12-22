import { ShareLinkSubjectSchema } from './share-links.js';
import { ResourceTeamGrantSchema } from './teams.js';
import { ResourceRequestSchema, SandboxComputeLimitsSchema } from './resource-requests.js';
import { MergeRequestSchema } from './merge-requests.js';
import { z } from 'zod';
import { SessionIssueSelectionSchema } from './issue-trackers.js';
import { SandboxBuildLogSchema } from './sandbox-image.js';
import { AgentCredentialErrorCodeSchema } from './agent-credential.js';
import {
  AgentEffortSchema,
  AgentOptionsPatchSchema,
  AgentOptionsSchema,
  AgentModelSchema,
  ApprovalModeSchema,
  LEGACY_APPROVAL_MODE,
  MAX_AGENT_MODELS,
  ModelIdSchema,
  ModelListSourceSchema,
} from './agent.js';
import { ArtifactUploadErrorCodeSchema } from './artifacts.js';
import {
  AttachmentDeleteErrorCodeSchema,
  AttachmentDownloadErrorCodeSchema,
  MAX_ATTACHMENTS_PER_PROMPT,
} from './attachments.js';
import {
  SESSION_AUTOMATION_OFF,
  SessionAutomationPatchSchema,
  SessionAutomationSchema,
} from './automation.js';
import { SessionPullRequestSchema } from './board.js';
import { BrowserErrorCodeSchema } from './browser.js';
import {
  AgentDriverIdSchema,
  hasDefinedField,
  IdSchema,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  RepoUrlSchema,
  TimestampSchema,
} from './common.js';
import { CueErrorCodeSchema } from './cues.js';
import { EnvironmentErrorCodeSchema, RunnerEnvironmentErrorCodeSchema } from './environment.js';
import { type SessionEvent, SESSION_EVENT_TYPES, SessionEventSchema } from './events.js';
import { PromptQueueOrderSchema } from './prompt-queue.js';
import { GitCredentialErrorCodeSchema } from './git.js';
import { ModelGatewayApiSchema } from './model-gateway.js';
import {
  CurrentOrganizationSchema,
  OrganizationErrorCodeSchema,
  OrganizationRoleSchema,
} from './organizations.js';
import { AgentSettingProblemSchema } from './project-settings.js';
import { ProjectScopeSchema } from './projects.js';
import { PinListSchema } from './pins.js';
import { PullRequestErrorCodeSchema } from './pull-requests.js';
import { ReviewErrorCodeSchema } from './reviews.js';
import { RunnerAuthErrorCodeSchema } from './runner-tokens.js';
import { AutomationErrorCodeSchema } from './scheduled-automations.js';
import {
  SessionActivitySchema,
  SessionRoleSchema,
  SessionWriteDeniedReasonSchema,
} from './session-meta.js';
import { WorkerReportSchema } from './worker-reports.js';
import { SourceControlErrorCodeSchema } from './source-control.js';
import { SandboxSharingSchema, ShareSandboxWithSessionSchema } from './shared-sandboxes.js';
import { SandboxStatusSchema, SessionStatusSchema } from './status.js';
import { REVIEW_THREAD_CHANGED } from './review-threads.js';
import { WorkspaceErrorCodeSchema } from './workspace.js';

/** URL of the signed-in artifact catalog API. */
export const ARTIFACT_CATALOG_PATH = '/api/artifact-catalog';

export {
  PinKindSchema,
  PinListSchema,
  PinResourceSchema,
  PinSchema,
  ReorderPinsSchema,
  type Pin,
  type PinKind,
  type ReorderPins,
} from './pins.js';

/*
 * REST API request and response bodies. All routes live under `/api`.
 *
 * Compatibility: a field added to a request body has a default (older
 * clients omit it); a field added to a response has a default too, so a
 * client still parses an older server's answer. Servers always send every
 * field.
 */

/** API path for the signed-in user's readiness. */
export const ONBOARDING_PATH = '/api/onboarding';

/** API path for saving the signed-in user's dismissal. */
export const ONBOARDING_DISMISS_PATH = '/api/onboarding/dismiss';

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

const profileDisplayName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => !value.includes('\0'), 'Display name cannot contain a null character');

/**
 * Schema of the authenticated user returned by `GET /api/auth/me` and login.
 *
 * @remarks
 * `admin`: the account is the instance admin, an instance-level flag
 * distinct from any organization role (see `AuthorizationActor`): it
 * manages the source control connections and governs the organization
 * (`AUTHORIZATION_MATRIX`). The first account
 * (first-run setup, or `ORCH_ADMIN_EMAIL`) is one. Optional rather than
 * defaulted, so code that builds a `Me` keeps compiling until it sets the
 * flag: absent reads as false, and a client then shows no admin page.
 *
 * `currentOrganization`: the deployment organization with the caller's role.
 * Older servers can omit the field or return null.
 * `displayName` and `avatarUrl` are omitted when unset.
 */
export const MeSchema = z.object({
  id: IdSchema,
  email: z.string(),
  displayName: profileDisplayName.optional(),
  avatarUrl: z.string().startsWith('/api/auth/me/avatar?v=').optional(),
  admin: z.boolean().optional(),
  currentOrganization: CurrentOrganizationSchema.nullable().optional(),
});

/** The authenticated user. */
export type Me = z.infer<typeof MeSchema>;

/** Schema of `PATCH /api/auth/me`. Use null to clear the display name. */
export const ProfileUpdateSchema = z.strictObject({ displayName: profileDisplayName.nullable() });

/**
 * Schema of `POST /api/sessions`.
 *
 * @remarks
 * `name` is short (it becomes the worker branch's slug, see
 * {@link sessionSlug}); `title` is what lists show, the name when null. With
 * a `projectId`, the session clones the project's repository: `repoUrl` must
 * then be absent or equal to it. `parentSessionId` is the orchestrator that
 * spawned the session. A standalone request defaults to the fake driver when
 * omitted. When fake is disabled, choose a driver from `GET /api/drivers`.
 */
export const CreateSessionRequestSchema = z.object({
  name: z.string().trim().min(1).max(MAX_SESSION_NAME_LENGTH),
  repoUrl: RepoUrlSchema.nullish().transform(orNull),
  driver: AgentDriverIdSchema.default('fake'),
  projectId: IdSchema.nullish().transform(orNull),
  role: SessionRoleSchema.default('worker'),
  title: SessionTitleSchema.nullish().transform(orNull),
  parentSessionId: IdSchema.nullish().transform(orNull),
  shareSandboxWithSessionId: ShareSandboxWithSessionSchema,
  /** Model; null: the driver's default. */
  model: ModelIdSchema.nullish().transform(orNull),
  /** Effort; null: the default. */
  effort: AgentEffortSchema.nullish().transform(orNull),
  /**
   * Approval mode. Absent, the server gives the project role's, or for a role
   * that never chose one `NEW_SESSION_APPROVAL_MODE` lowered to the
   * workspace's maximum: it reads the raw body (`chosenAgentFields`), never
   * this parsed default, which stays the cautious legacy mode.
   */
  approvalMode: ApprovalModeSchema.default(LEGACY_APPROVAL_MODE),
  /** Agent options (fast mode, Ultracode, auto-compact window); absent: none. */
  agentOptions: AgentOptionsSchema.optional(),
  issue: SessionIssueSelectionSchema.optional(),
  accountId: IdSchema.nullable().optional(),
});

/** Body of `POST /api/sessions`. */
export type CreateSessionRequest = z.input<typeof CreateSessionRequestSchema>;

/**
 * Schema of `PATCH /api/sessions/:id`: the fields to change, at least one.
 *
 * @remarks
 * Server-side metadata only, answered with the updated `SessionDetail`:
 * `title` (null: show the name again), `pinned` and `archived` (set or
 * clear `pinnedAt` and `archivedAt`), and `automation` (the toggles to
 * change, see `SessionAutomationSchema`). Archiving does not stop the
 * session.
 */
export const UpdateSessionRequestSchema = z
  .object({
    title: SessionTitleSchema.nullable().optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    automation: SessionAutomationPatchSchema.optional(),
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
    /** Agent options to change; absent options keep their value. */
    agentOptions: AgentOptionsPatchSchema.optional(),
  })
  .refine(hasDefinedField, 'Nothing to change');

/** Body of `POST /api/sessions/:id/config`. */
export type SessionConfigRequest = z.input<typeof SessionConfigRequestSchema>;

/** Maximum number of sessions returned by a single active or archived list. */
export const MAX_SESSION_LIST_ROWS = 500;

/**
 * Schema of the query of `GET /api/sessions`.
 *
 * @remarks
 * `projectId`: a project id, or `none` for project-less sessions; absent:
 * every session. `archived`: `true` lists archived sessions only, `false`
 * (the default) the others. `organizationId` (with organizations, see
 * `OrganizationFilterQuerySchema`): without a `projectId`, the sessions of
 * that organization's projects (absent: the current organization's) plus
 * the caller's own project-less sessions; ignored with a `projectId`.
 */
export const SessionListQuerySchema = z.object({
  projectId: ProjectScopeSchema.optional(),
  organizationId: IdSchema.optional(),
  archived: z.stringbool().default(false),
  mine: z.stringbool().optional(),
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

/** Body of `PATCH /api/sessions/:id/prompts/:commandId`; omitted files stay attached. */
export const EditQueuedPromptRequestSchema = PromptRequestSchema.extend({
  attachmentIds: PromptRequestSchema.shape.attachmentIds.unwrap().optional(),
});

/** Validated queued prompt edit. */
export type EditQueuedPromptRequest = z.infer<typeof EditQueuedPromptRequestSchema>;

/** Body of `PUT /api/sessions/:id/prompts/order`. */
export const ReorderQueuedPromptsRequestSchema = z.object({
  promptCommandIds: PromptQueueOrderSchema,
});

/** Validated replacement queue order. */
export type ReorderQueuedPromptsRequest = z.infer<typeof ReorderQueuedPromptsRequestSchema>;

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
  buildLog: SandboxBuildLogSchema.nullish().transform((value) => value ?? null),
  createdAt: TimestampSchema,
  /** Last granted CPU and memory, absent on earlier servers. */
  computeLimits: SandboxComputeLimitsSchema.nullable().optional(),
  updatedAt: TimestampSchema,
});

/** A sandbox as returned by the API. */
export type SandboxSummary = z.infer<typeof SandboxSummarySchema>;

/** Schema of a session as returned by the API. */
export const SessionSummarySchema = z.object({
  id: IdSchema,
  /** Owner of the session, absent from older servers. */
  ownerId: IdSchema.optional(),
  /** Whether the authenticated viewer has member write access to this session. */
  canWrite: z.boolean().optional(),
  /** Whether the viewer may send a new prompt, including through a session Write link. */
  canPrompt: z.boolean().optional(),
  /** Reason the authenticated viewer cannot currently drive the session. */
  writeDeniedReason: SessionWriteDeniedReasonSchema.optional(),
  accountId: IdSchema.nullable().optional(),
  accountOrganizationId: IdSchema.nullable().optional(),
  /** Event boundary of the last in-place credential change. */
  accountSelectionSeq: z.int().nonnegative().optional(),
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
  /** Approval mode; absent from an older server's answer: {@link LEGACY_APPROVAL_MODE}. */
  approvalMode: ApprovalModeSchema.default(LEGACY_APPROVAL_MODE),
  /** Agent options in effect (only those that are on); absent from older servers: none. */
  agentOptions: AgentOptionsSchema.optional(),
  /** Sidebar state, see `nextSessionActivity`. */
  activity: SessionActivitySchema.default('idle'),
  /** Latest coordination report, when this worker has filed one. */
  latestWorkerReport: WorkerReportSchema.optional(),
  /** Time of the session's last event or status change; null from older servers. */
  lastActivityAt: TimestampSchema.nullable().default(null),
  /** The session's pull request, or null. */
  pullRequest: SessionPullRequestSchema.nullable().default(null),
  /** What the server does by itself around the pull request; all off from older servers. */
  automation: SessionAutomationSchema.default(SESSION_AUTOMATION_OFF),
});

/** A session as returned by the API. */
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** Public identity of a person associated with a session. */
export const SessionPersonSchema = z.object({
  id: IdSchema,
  name: z.string(),
});

/** Public identity of a person associated with a session. */
export type SessionPerson = z.infer<typeof SessionPersonSchema>;

/** Session read actions that a team grant can authorize without granting project access. */
export const SESSION_SCOPED_READ_ACTIONS = [
  'session.workspace.read',
  'session.browser.view',
  'session.artifacts.download',
] as const;

/** People and invitation privileges visible to a session reader. */
export const SessionPeopleSchema = z.object({
  owner: SessionPersonSchema,
  collaborators: z.array(SessionPersonSchema),
  teams: z.array(ResourceTeamGrantSchema).optional(),
  readAccess: z.array(z.enum(SESSION_SCOPED_READ_ACTIONS)).optional(),
  canManage: z.boolean(),
  linkMembers: z.array(ShareLinkSubjectSchema).optional(),
  linkOnly: z.boolean().optional(),
});

/** People and invitation privileges visible to a session reader. */
export type SessionPeople = z.infer<typeof SessionPeopleSchema>;

/** Body for inviting a project member into a session. */
export const InviteSessionCollaboratorSchema = z.object({ userId: IdSchema });

/** Visible personal pins and the session summaries needed beyond the sidebar list's cap. */
export const SidebarPinsSchema = z.object({
  pins: PinListSchema,
  sessions: SessionSummarySchema.array(),
});

/** Response of `GET /api/pins`. */
export type SidebarPins = z.infer<typeof SidebarPinsSchema>;

/** Schema of `GET /api/sessions/:id`: a session with its sandbox. */
export const SessionDetailSchema = SessionSummarySchema.extend({
  accountSwitchable: z.boolean().optional(),
  /** Whether the attached runner can edit and reorder prompts. */
  supportsPromptQueueManagement: z.boolean().optional(),
  people: SessionPeopleSchema.optional(),
  promptAuthors: z.array(SessionPersonSchema).optional(),
  multipleWriters: z.boolean().optional(),
  /** The gateway API chosen for the session, including when it uses the default model. */
  modelGatewayApi: ModelGatewayApiSchema.nullable().optional(),
  sandbox: SandboxSummarySchema.nullable(),
  resourceRequests: z.array(ResourceRequestSchema).optional(),
  mergeRequests: z.array(MergeRequestSchema).optional(),
  sandboxSharing: SandboxSharingSchema.optional(),
});

/** A session with its sandbox. */
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

/** Schema of `GET /api/sessions/:id/events?after=&limit=`. */
export const EventsPageSchema = z.object({
  /**
   * Events in seq order. An event of a type this build does not know (a
   * newer server) is skipped, as the live stream skips it; a known type
   * must still be valid.
   */
  events: z.array(z.unknown()).transform((values, context) => {
    const known: SessionEvent[] = [];
    for (const value of values) {
      const type =
        typeof value === 'object' && value !== null && 'type' in value ? value.type : undefined;
      if (typeof type === 'string' && !(SESSION_EVENT_TYPES as readonly string[]).includes(type)) {
        continue;
      }
      const parsed = SessionEventSchema.safeParse(value);
      if (!parsed.success) {
        context.addIssue({ code: 'custom', message: parsed.error.message });
        return z.NEVER;
      }
      known.push(parsed.data as SessionEvent);
    }
    return known;
  }),
  /** Pass as `after` to get the next page; equals the last returned seq. */
  nextAfter: z.int().min(0),
  /** True when more events exist after this page. */
  hasMore: z.boolean(),
});

/** A page of session events. */
export type EventsPage = z.infer<typeof EventsPageSchema>;

/** Schema of the response to `POST /api/sessions/:id/prompts` and other commands. */
export const CommandAcceptedSchema = z.object({
  commandId: IdSchema,
  /** Stopping the session can cancel a queued command before it takes effect. */
  mayBeCancelledOnStop: z.literal(true).default(true),
});

/** Response to a request that queued a runner command. */
export type CommandAccepted = z.infer<typeof CommandAcceptedSchema>;

/** Schema of an API error body. */
export const ApiErrorSchema = z.object({
  statusCode: z.int(),
  error: z.string(),
  message: z.string(),
});

/** A prompt or settings conflict caused by another account's active composer lease. */
export const ComposerLeasedApiErrorSchema = ApiErrorSchema.extend({
  code: z.literal('composer_leased'),
  holderName: z.string().min(1),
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

/** Result of changing the signed-in user's workspace viewed mark. */
export const WorkspaceViewedResultSchema = z.object({ viewed: z.boolean() });

/** Conflict returned when a workspace review send preview has changed. */
export const ReviewThreadConflictSchema = ApiErrorSchema.extend({
  statusCode: z.literal(409),
  code: z.literal(REVIEW_THREAD_CHANGED),
});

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
 * Schema of the error body of the attachment delete route
 * (`attachmentPath`): the usual API error, plus the delete error code (its
 * HTTP status is `ATTACHMENT_DELETE_HTTP_STATUS`).
 */
export const AttachmentDeleteErrorSchema = ApiErrorSchema.extend({
  code: AttachmentDeleteErrorCodeSchema,
});

/** Error body of the attachment delete route. */
export type AttachmentDeleteError = z.infer<typeof AttachmentDeleteErrorSchema>;

/**
 * Schema of the body of a refused runner WebSocket upgrade
 * (`RUNNER_WS_PATH`): the usual API error, plus the refusal code (its HTTP
 * status is `RUNNER_AUTH_HTTP_STATUS`). The upgrade needs the `events` scope.
 */
export const RunnerAuthErrorSchema = ApiErrorSchema.extend({ code: RunnerAuthErrorCodeSchema });

/** Body of a refused runner WebSocket upgrade. */
export type RunnerAuthError = z.infer<typeof RunnerAuthErrorSchema>;

/**
 * Schema of the error body of the runner's git credential route
 * (`runnerGitCredentialPath`): the usual API error, plus the error code (its
 * HTTP status is `GIT_CREDENTIAL_ERROR_HTTP_STATUS`).
 *
 * @remarks
 * `requestId` echoes the request's correlation id when the server could
 * read it. `retryAt` is set for `rate_limited`: the earliest time asking
 * again can succeed. The message never contains a credential.
 * `reason` optionally explains why no connection could supply a credential.
 */
export const GitCredentialErrorSchema = ApiErrorSchema.extend({
  code: GitCredentialErrorCodeSchema,
  requestId: IdSchema.nullable().default(null),
  retryAt: TimestampSchema.nullable().default(null),
  reason: z.enum(['connection_missing', 'grant_missing', 'github_app_not_installed']).optional(),
});

/** Error body of the git credential route. */
export type GitCredentialError = z.infer<typeof GitCredentialErrorSchema>;

/**
 * Schema of the error body of `POST /api/sessions/:id/pull-request`: the
 * usual API error, plus the error code (its HTTP status is
 * `PULL_REQUEST_ERROR_HTTP_STATUS`).
 */
export const PullRequestApiErrorSchema = ApiErrorSchema.extend({
  code: PullRequestErrorCodeSchema,
});

/** Error body of the route that opens a pull request. */
export type PullRequestApiError = z.infer<typeof PullRequestApiErrorSchema>;

/**
 * Schema of the error body of the review routes when a request is refused
 * for the state of the review: the usual API error, plus the error code
 * (HTTP status `REVIEW_ERROR_HTTP_STATUS`).
 */
export const ReviewApiErrorSchema = ApiErrorSchema.extend({ code: ReviewErrorCodeSchema });

/** Error body of a refused review request. */
export type ReviewApiError = z.infer<typeof ReviewApiErrorSchema>;

/**
 * Schema of the error body of `POST /api/sessions/:id/browser/commands`: the
 * usual API error, plus the browser error code (its HTTP status is
 * `BROWSER_ERROR_HTTP_STATUS`).
 */
export const BrowserApiErrorSchema = ApiErrorSchema.extend({ code: BrowserErrorCodeSchema });

/** Error body of the browser command route. */
export type BrowserApiError = z.infer<typeof BrowserApiErrorSchema>;

/** HTTP status of an {@link AgentSettingsApiErrorSchema} body. */
export const AGENT_SETTINGS_ERROR_HTTP_STATUS = 422;

/**
 * Schema of the error body of a request that sets an agent the driver
 * catalog refuses (`PATCH /api/projects/:id` with `settings.agents`, and
 * the automation routes): the usual API error, the code `invalid_agent`
 * and every problem `checkAgentSettings` found. HTTP status
 * {@link AGENT_SETTINGS_ERROR_HTTP_STATUS}.
 */
export const AgentSettingsApiErrorSchema = ApiErrorSchema.extend({
  code: z.literal('invalid_agent'),
  problems: z.array(AgentSettingProblemSchema).min(1).max(9),
});

/** Error body of a refused agent setting. */
export type AgentSettingsApiError = z.infer<typeof AgentSettingsApiErrorSchema>;

/**
 * Schema of the error body of the environment routes when a change is
 * refused: the usual API error, plus the code (HTTP status
 * `ENVIRONMENT_ERROR_HTTP_STATUS`). The message never quotes a value.
 */
export const EnvironmentApiErrorSchema = ApiErrorSchema.extend({
  code: EnvironmentErrorCodeSchema,
});

/** Error body of a refused environment change. */
export type EnvironmentApiError = z.infer<typeof EnvironmentApiErrorSchema>;

/**
 * Schema of the error body of the source control routes
 * (`/api/source-control`): the usual API error, plus the code (its HTTP
 * status is `SOURCE_CONTROL_ERROR_HTTP_STATUS`). The message never quotes a
 * secret. The browser callbacks answer redirects instead, see
 * `SOURCE_CONTROL_CALLBACK_ERROR_CODES`.
 */
export const SourceControlApiErrorSchema = ApiErrorSchema.extend({
  code: SourceControlErrorCodeSchema,
});

/** Error body of a refused source control request. */
export type SourceControlApiError = z.infer<typeof SourceControlApiErrorSchema>;

/**
 * Schema of the error body of the organization, member and invitation
 * routes, and of any route an organization role refuses: the usual API
 * error, plus the code (its HTTP status is `ORGANIZATION_ERROR_HTTP_STATUS`)
 * and, for `role_required`, the least powerful role that would be allowed.
 */
export const OrganizationApiErrorSchema = ApiErrorSchema.extend({
  code: OrganizationErrorCodeSchema,
  requiredRole: OrganizationRoleSchema.optional(),
});

/** Error body of a request refused by an organization rule. */
export type OrganizationApiError = z.infer<typeof OrganizationApiErrorSchema>;

/**
 * Schema of the error body of the runner's environment route
 * (`runnerEnvironmentPath`): the usual API error, the code (its HTTP status
 * is `RUNNER_ENVIRONMENT_HTTP_STATUS`) and the request's correlation id,
 * null when the server could not read it.
 */
export const RunnerEnvironmentErrorSchema = ApiErrorSchema.extend({
  code: RunnerEnvironmentErrorCodeSchema,
  requestId: IdSchema.nullable().default(null),
});

/** Error body of the runner's environment route. */
export type RunnerEnvironmentError = z.infer<typeof RunnerEnvironmentErrorSchema>;

/**
 * Schema of the error body of the runner's agent credential route
 * (`runnerAgentCredentialPath`): the usual API error, the code (its HTTP
 * status is `AGENT_CREDENTIAL_HTTP_STATUS`) and the request's correlation
 * id, null when the server could not read it.
 */
export const AgentCredentialErrorSchema = ApiErrorSchema.extend({
  code: AgentCredentialErrorCodeSchema,
  requestId: IdSchema.nullable().default(null),
});

/** Error body of the runner's agent credential route. */
export type AgentCredentialError = z.infer<typeof AgentCredentialErrorSchema>;

/**
 * Schema of the error body of the cue routes when a request is refused:
 * the usual API error, plus the code (HTTP status `CUE_ERROR_HTTP_STATUS`).
 */
export const CueApiErrorSchema = ApiErrorSchema.extend({ code: CueErrorCodeSchema });

/** Error body of a refused cue request. */
export type CueApiError = z.infer<typeof CueApiErrorSchema>;

/**
 * Schema of the error body of the automation routes when a request is
 * refused: the usual API error, plus the code (its HTTP status is
 * `AUTOMATION_ERROR_HTTP_STATUS`).
 */
export const AutomationApiErrorSchema = ApiErrorSchema.extend({ code: AutomationErrorCodeSchema });

/** Error body of a refused automation request. */
export type AutomationApiError = z.infer<typeof AutomationApiErrorSchema>;

/**
 * Schema of the error body of the runner's artifact upload route
 * (`runnerArtifactUploadPath`): the usual API error, plus the code (its
 * HTTP status is `ARTIFACT_UPLOAD_HTTP_STATUS`).
 */
export const ArtifactUploadErrorSchema = ApiErrorSchema.extend({
  code: ArtifactUploadErrorCodeSchema,
});

/** Error body of the artifact upload route. */
export type ArtifactUploadError = z.infer<typeof ArtifactUploadErrorSchema>;

/**
 * SSE event names used by `GET /api/sessions/:id/stream`.
 *
 * @remarks
 * `session-event` frames carry `id: <seq>` and a {@link SessionEvent} JSON
 * body; they are replayed after `Last-Event-ID`. The other frames are
 * snapshots without id, sent on connect and whenever what they show
 * changes, and never replayed: `status` carries a {@link SessionDetail},
 * `pull-request` the session's `PullRequestDetail` or `null` when it has
 * none, and `reviews` its `SessionReviews`.
 */
export const SSE_EVENT_NAMES = {
  sessionEvent: 'session-event',
  status: 'status',
  pullRequest: 'pull-request',
  reviews: 'reviews',
} as const;

/**
 * Schema of an entry of `GET /api/drivers`.
 *
 * @remarks
 * `models` is what the model picker lists: the selected account's catalog
 * or the last driver report (`modelsSource: reported`), or the server's
 * static fallback (`static`, possibly empty).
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
  /** When the selected account's catalog was fetched, if known. */
  modelsFetchedAt: TimestampSchema.optional(),
  /** Account catalogs this member can refresh for the driver. */
  modelRefreshTargets: z
    .array(
      z.object({
        accountId: IdSchema,
        label: z.string(),
        organizationId: IdSchema.nullable(),
        disabledReason: z.string().optional(),
      }),
    )
    .optional(),
  /** When each recently added model's New badge expires. */
  newModelExpirations: z.record(ModelIdSchema, TimestampSchema).optional(),
  /** True when policy requires a named model; models contain only allowed choices. */
  explicitModelRequired: z.boolean().optional(),
});

/** An agent driver and whether this server can use it. */
export type DriverInfo = z.infer<typeof DriverInfoSchema>;

/**
 * Directory path for an organization's teams.
 * @param organizationId - Organization in scope.
 * @returns The team's directory API path.
 */
export function organizationTeamsPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/teams`;
}

/**
 * Team sharing path for a project or session.
 * @param kind - Kind of resource.
 * @param resourceId - Project or session id.
 * @returns The resource's team sharing API path.
 */
export function resourceTeamsPath(kind: 'project' | 'session', resourceId: string): string {
  return `/api/${kind}s/${resourceId}/teams`;
}

/**
 * Comment collection or thread resource on an artifact version.
 * @param artifactId - Artifact id.
 * @param threadId - Optional thread id.
 * @returns The comment API path.
 */
export function artifactCommentsPath(artifactId: string, threadId?: string): string {
  const collection = `/api/artifacts/${IdSchema.parse(artifactId)}/comments`;
  return threadId === undefined ? collection : `${collection}/${IdSchema.parse(threadId)}`;
}

/** Public artifact metadata endpoint. The credential is a Bearer header. */
export const PUBLISHED_ARTIFACT_PATH = '/api/published-artifact';

/** Public artifact bytes endpoint. The credential is a Bearer header. */
export const PUBLISHED_ARTIFACT_CONTENT_PATH = '/api/published-artifact/content';

/** Web viewer path. Share links carry the credential in the fragment. */
export const PUBLISHED_ARTIFACT_VIEW_PATH = '/published-artifact';

/**
 * Session publication collection or a link's management resource.
 * @param sessionId - Producing session id.
 * @param publicationId - Optional publication id.
 * @returns The management API path.
 */
export function artifactPublicationsPath(sessionId: string, publicationId?: string): string {
  const collection = `/api/sessions/${IdSchema.parse(sessionId)}/artifact-publications`;
  return publicationId === undefined
    ? collection
    : `${collection}/${IdSchema.parse(publicationId)}`;
}
