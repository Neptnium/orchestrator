import type {
  ArtifactAnchor,
  ArtifactPublicationAudience,
  MergeMethod,
  MergeRequestOrigin,
  MergeRequestState,
  ProjectRepository,
  ResourceRequestState,
  ShareLinkRole,
  ShareLinkScope,
} from '@app/protocol';
import type { DataExport, DataRetention, ReviewAnchor } from '@app/protocol';
import type { AuditEventsTable } from '../audit/audit-tables.js';
import type {
  ProjectIssueTrackersTable,
  SessionIssuesTable,
} from '../issue-trackers/issue-tracker-tables.js';
import type { PersonalAccessTokensTable } from '../public-api/public-api-tables.js';
import type {
  ProjectWebhooksTable,
  WebhookAttemptsTable,
  WebhookDeliveriesTable,
} from '../webhooks/webhook-tables.js';
import type { NotificationTables } from '../notifications/notification-tables.js';
import type { ColumnType, Generated, Selectable } from 'kysely';
import type { TaskSyncItemsTable, TaskSyncRulesTable } from '../task-sync/task-sync-tables.js';
import type {
  AgentAccountAgent,
  AgentExecutionMode,
  HostedStep,
  HostedToolAnswer,
  Continuation,
  HandoffRequest,
  AgentAccountKind,
  AgentKeyProvider,
  ModelGatewayApi,
  AgentEffort,
  AgentOptions,
  AgentLoginStatus,
  AgentModel,
  ApprovalMode,
  CueKind,
  GitCredentialOperation,
  AutomationEvent,
  AutomationEventKind,
  AutomationEventTrigger,
  AutomationRunReason,
  AutomationRunStatus,
  AutomationRunTrigger,
  PullRequestReviewState,
  SessionAgentChoice,
  ProjectSettingsInput,
  ProjectSandboxImage,
  ProjectVisibility,
  SandboxBuildLog,
  OrganizationRole,
  SandboxStatus,
  SessionActivity,
  SessionAutomation,
  SessionRole,
  SessionStatus,
  SourceControlAccountReach,
  SourceControlRepository,
  SourceControlLimitation,
  WorkerReportState,
} from '@app/protocol';
import type { UsageReportsTable } from '../usage/usage-projection.js';
import type { UsageModelRequestsTable } from '../usage/usage-model-requests.js';
import type { ModelRoutingSettingsTable } from '../model-gateway/model-routing-settings.js';
import type { ModelGatewayTokensTable } from '../model-gateway/model-gateway-tables.js';
import type { GitHubEnvironmentChecksTable } from '../github/github-source-control-kit.js';
import type {
  PullRequestActionsTable,
  PullRequestsTable,
} from '../pull-requests/pull-request-tables.js';

import type { ReviewRunsTable } from '../reviews/review-row.js';
import type {
  ContextDocumentProjectsTable,
  ContextDocumentReadsTable,
  ContextDocumentsTable,
  ContextDocumentVersionsTable,
} from '../context/context-tables.js';
import type {
  OrganizationMemoryPoliciesTable,
  ProjectMemoryEntriesTable,
  ProjectMemoryReceiptsTable,
  ProjectMemorySettingsTable,
} from '../memory/memory-tables.js';
import type {
  InstallationSettingsImportsTable,
  InstallationSettingsTable,
} from '../settings/installation-settings-store.js';
import type {
  OrchestratorRequestsTable,
  OrchestratorWorkerCursorsTable,
} from '../orchestrator/orchestrator-tables.js';

/** A `timestamptz` column: read as Date, written as Date or ISO string. */
export type Timestamp = ColumnType<Date, Date | string, Date | string>;

/** A `timestamptz` column with a database default (optional on insert). */
export type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;

/** A nullable `timestamptz` column. */
export type NullableTimestamp = ColumnType<Date | null, Date | string | null, Date | string | null>;

/** Table `teams`, the organization directory of named teams. */
export interface TeamsTable {
  id: Generated<string>;
  organization_id: string;
  name: string;
  created_by: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Table `team_members`, restricted to members of the team's organization. */
export interface TeamMembersTable {
  team_id: string;
  organization_id: string;
  user_id: string;
  added_by: string | null;
  added_at: GeneratedTimestamp;
}

/** Table `project_team_grants`, recording teams with explicit project access. */
export interface ProjectTeamGrantsTable {
  project_id: string;
  organization_id: string;
  team_id: string;
  added_by: string | null;
  added_at: GeneratedTimestamp;
}

/** Table `session_team_grants`, recording teams that can watch or write. */
export interface SessionTeamGrantsTable {
  session_id: string;
  team_id: string;
  access: 'watch' | 'write';
  added_by: string | null;
  added_at: GeneratedTimestamp;
}

/** Open session page, expired by the presence service. */
export interface SessionViewersTable {
  session_id: string;
  user_id: string;
  page_id: string;
  expires_at: Date;
}

/** Latest writer lease per session. */
export interface SessionComposerLeasesTable {
  session_id: string;
  user_id: string;
  page_id: string;
  expires_at: Date;
}

/** Table `session_collaborators`. */
export interface SessionCollaboratorsTable {
  session_id: string;
  user_id: string;
  added_by: string;
  added_at: GeneratedTimestamp;
}

/** Table `users`. */
export interface UsersTable {
  id: string;
  email: string;
  display_name: Generated<string | null>;
  avatar_version: Generated<string | null>;
  /** scrypt hash (`password.ts`); null for an account created by a single sign-on, which has no password. */
  password_hash: string | null;
  created_at: GeneratedTimestamp;
  instance_admin: Generated<boolean>;
  current_organization_id: Generated<string>;
  disabled_at: Generated<Date | null>;
  delete_at: Generated<Date | null>;
}

/** Table `organizations`. */
export interface OrganizationsTable {
  id: string;
  name: string;
  slug: string;
  /** Receives accounts provisioned by single sign-on, independent of its slug. */
  is_default: Generated<boolean>;
  policy: Generated<unknown>;
  allow_sandbox_account_sharing: Generated<boolean>;
  /** Organization administrators' shared Markdown for new sessions. */
  agent_instructions: Generated<string>;
  created_at: GeneratedTimestamp;
  delete_at: Generated<Date | null>;
  retention: ColumnType<DataRetention | null, string | undefined, string>;
}

/** Table `organization_members`, keyed by organization and account. */
export interface OrganizationMembersTable {
  organization_id: string;
  user_id: string;
  role: OrganizationRole;
  created_at: GeneratedTimestamp;
}

/** Table `organization_invitations`. Only the digest of a token is stored. */
export interface OrganizationInvitationsTable {
  id: string;
  organization_id: string;
  email: string;
  role: OrganizationRole;
  token_hash: string;
  invited_by: string | null;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
  accepted_at: Generated<Date | null>;
  accepted_by: Generated<string | null>;
  revoked_at: Generated<Date | null>;
}

/** Table `repository_grants`, including grants on environment connections. */
export interface RepositoryGrantsTable {
  id: string;
  organization_id: string;
  connection_id: string;
  connection_identity: string;
  pattern: string;
  created_by: string | null;
  created_at: GeneratedTimestamp;
}

/** Per-project progress of the one-time repository grant backfill. */
export interface RepositoryGrantMigrationTable {
  project_id: string;
  candidates: ColumnType<
    Array<{ id: string; identity: string; stored: SourceControlRepository }> | null,
    string | undefined,
    string
  >;
}

/** Table `auth_sessions`: login sessions; only the SHA-256 of the cookie token is stored. */
export interface AuthSessionsTable {
  token_hash: string;
  user_id: string;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
}

/** Table `preview_signing_key`: one private grant signing key shared by the replicas. */
export interface PreviewSigningKeyTable {
  singleton: boolean;
  secret: string;
}

/** Table `preview_grants`: one-time URL grants and their redeemed browser credentials. */
export interface PreviewGrantsTable {
  id: string;
  login_hash: string;
  session_id: string;
  sandbox_id: string;
  generation: number;
  port: number;
  origin: string;
  app_origin: string;
  expires_at: Timestamp;
  cookie_hash: string | null;
}

/** Table `login_attempts`: shared fixed-window login quotas. */
export interface LoginAttemptsTable {
  bucket: string;
  attempts: number;
  expires_at: Timestamp;
}

/** Table `user_onboarding`: a member's dismissal of the Home funnel. */
export interface UserOnboardingTable {
  user_id: string;
  organization_id: string;
  dismissed_at: GeneratedTimestamp;
}

/** Table `projects`: an organization repository and its settings. */
export interface ProjectsTable {
  id: string;
  organization_id: string;
  owner_id: string;
  visibility: Generated<ProjectVisibility>;
  name: string;
  /** Deprecated compatibility URL of the current primary repository. */
  repo_url: string;
  default_branch: string;
  /** Whether `default_branch` follows the repository's `HEAD` ("auto" on the General tab). */
  default_branch_auto: Generated<boolean>;
  /** Prefix of worker branches (`<prefix>/<slug>/root`). */
  branch_prefix: string;
  color: string;
  initial: string;
  /** Owner avatar preference and the last lookup for the current primary repository. */
  repository_avatar: ColumnType<
    { enabled: boolean; url?: string | null; checkedAt?: number },
    string | undefined,
    string
  >;
  /** `ProjectSettings` as stored JSON; `toProject` parses it with its defaults. */
  settings: ColumnType<ProjectSettingsInput, string | undefined, string>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  archived_at: NullableTimestamp;
}

/** Table `project_repositories`, the repositories and checkout settings of a project. */
export interface ProjectRepositoriesTable {
  id: string;
  project_id: string;
  /** Connections may be environment-managed or removed after attachment. */
  connection_id: string | null;
  repo_url: string;
  full_name: string;
  default_branch: string;
  default_branch_auto: boolean;
  folder_name: string;
  is_primary: boolean;
  created_at: GeneratedTimestamp;
}

/** Table `project_members`, recording explicit access within the organization. */
export interface ProjectMembersTable {
  project_id: string;
  organization_id: string;
  user_id: string;
  added_by: string | null;
  added_at: GeneratedTimestamp;
}

/**
 * Table `setup_tokens`: the first-run setup token, at most one row (`id` is
 * always 1) and only while no account exists. Only the SHA-256 is stored.
 */
export interface SetupTokensTable {
  id: Generated<number>;
  token_hash: string;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
  issued_by: Generated<string | null>;
}

/** Cluster-wide suppression window for a sandbox's denied destination. */
export interface EgressDenialNoticesTable {
  sandbox_id: string;
  host: string;
  port: number;
  expires_at: Timestamp;
}

/**
 * Table `sandbox_resource_usage`: the latest cgroup sample of each sandbox's
 * runner (`resources.usage`), for the admin sandboxes screen.
 */
export interface SandboxResourceUsageTable {
  sandbox_id: string;
  /** Sandbox generation whose runner sent the sample. */
  generation: number;
  cpu_cores: number;
  memory_bytes: ColumnType<string, number, number>;
  memory_limit_bytes: ColumnType<string | null, number | null, number | null>;
  cpu_limit_cores: number | null;
  sampled_at: GeneratedTimestamp;
}

/** Table `stream_leases`: active user streams with expiring reservations. */
export interface StreamLeasesTable {
  id: string;
  server_id: string;
  user_id: string;
  token_id: string | null;
  expires_at: Timestamp;
}

/**
 * Table `server_instances`: the running servers of the installation, one row
 * per process start.
 */
export interface ServerInstancesTable {
  /** Random id of the process, chosen at start. */
  id: string;
  /** Base URL the other servers reach it at; null until it listens. */
  url: string | null;
  /** Base URL of this instance's preview listener. */
  preview_url: Generated<string | null>;
  started_at: GeneratedTimestamp;
  /** Refreshed every few seconds; a server whose heartbeat is old is gone. */
  heartbeat_at: GeneratedTimestamp;
}

/** Table `blob_objects`: what the S3 blob store holds, for its byte limits. */
export interface BlobObjectsTable {
  key: string;
  /** Session namespace of the key (`sessions/<id>/…`), or null. */
  session_id: string | null;
  /** A `bigint`: read back as a string. */
  bytes: ColumnType<string, number, number>;
  updated_at: GeneratedTimestamp;
}

/** Table `blob_reservations`: bytes the S3 blob store is writing, counted until published. */
export interface BlobReservationsTable {
  id: string;
  key: string;
  session_id: string | null;
  /** A `bigint`: read back as a string. */
  bytes: ColumnType<string, number, number>;
  /** A reservation its server never released (it stopped) no longer counts after this. */
  expires_at: Timestamp;
}

/** Table `resource_requests`. */
export interface ResourceRequestsTable {
  id: string;
  session_id: string;
  sandbox_id: string;
  generation: number;
  cpus: number;
  memory_bytes: ColumnType<string, number, never>;
  reason: string | null;
  state: ResourceRequestState;
  message: string | null;
  after_seq: number;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
  /** `ResourceRequestTiers` in force at submission; null for older requests. */
  tiers: ColumnType<unknown, string | null | undefined, never>;
}

/** Table `pull_request_merge_requests`: a request to merge a session's pull request at one head. */
export interface PullRequestMergeRequestsTable {
  id: Generated<string>;
  session_id: string;
  origin: MergeRequestOrigin;
  /** The person who asked; null for the agent, or once the account is deleted. */
  requester_id: string | null;
  pull_request_number: number;
  head_sha: string;
  method: MergeMethod;
  note: string | null;
  state: Generated<MergeRequestState>;
  decider_id: string | null;
  message: string | null;
  after_seq: number;
  created_at: GeneratedTimestamp;
  decided_at: NullableTimestamp;
  /** The approval merging now, if any; decline and expiry wait for it. */
  claim_id: string | null;
  claimed_at: NullableTimestamp;
}

/**
 * Table `pull_request_merge_request_keys`: what each idempotency key of the
 * agent's merge command got, a request (ask) or an auto merge.
 */
export interface PullRequestMergeRequestKeysTable {
  session_id: string;
  runner_request_id: string;
  /** The request it got under ask; null for an auto merge. */
  request_id: string | null;
  /** True once its auto merge succeeded; false while it runs. */
  merged: Generated<boolean>;
  /** The merge commit of that merge, when the host named it. */
  merge_sha: string | null;
  created_at: GeneratedTimestamp;
}

/** Table `sandboxes`. */
export interface SandboxesTable {
  id: string;
  /** Tenant whose quota the sandbox occupies, even if its session is replaced. */
  organization_id: ColumnType<string | null, string | null | undefined, never>;
  /** Project charged for this sandbox independently of its current session. */
  project_id: ColumnType<string | null, string | null | undefined, never>;
  owner_id: string;
  status: SandboxStatus;
  provider: string;
  image: string;
  /** Custom image setting captured when creating the session. */
  image_source: ColumnType<
    | Extract<ProjectSandboxImage, { kind: 'image' }>
    | (Extract<ProjectSandboxImage, { kind: 'dockerfile' }> & { branch: string })
    | null,
    string | undefined,
    never
  >;
  /** Bounded output of the final image build attempt. */
  image_build_log: ColumnType<SandboxBuildLog | null, undefined, string>;
  resource_cpus: Generated<number | null>;
  resource_memory_bytes: ColumnType<string | null, undefined, number | null>;
  resources_resized: Generated<boolean>;
  provider_ref: string | null;
  volume_ref: string | null;
  /**
   * The sandbox's current life: provisioning starts a new one, and so does
   * its end. Only tokens of this generation are valid (`runner_tokens`).
   */
  generation: Generated<number>;
  /**
   * Public half of the sandbox's agent credential key (X25519, SPKI DER in
   * base64); the private half only exists in the container env. Null for a
   * sandbox created before it existed.
   */
  agent_credential_key: string | null;
  /**
   * The `cli_login` agent account whose credential volume the container
   * mounts (`orch-home-<id>` at `/agent-home`), chosen when it was
   * provisioned; null when it mounts none.
   */
  agent_home_account_id: Generated<string | null>;
  runner_connected: Generated<boolean>;
  /** Server (`server_instances.id`) holding the runner's WebSocket, written at its hello. */
  runner_server_id: string | null;
  /** Id of that WebSocket connection: a connection with another id was replaced. */
  runner_connection_id: string | null;
  runner_capabilities: Generated<string[]>;
  /** Whether another session has ever joined this sandbox. */
  has_shared_sessions: Generated<boolean>;
  /** Last usable port snapshot, scoped to the connection that reported it. */
  preview_ports: Generated<number[]>;
  preview_ports_connection_id: Generated<string | null>;
  /** Latest expiry of an authorized live browser or preview stream lease. */
  idle_stream_until: ColumnType<Date | null, undefined, Date | string | null>;
  /** Most recent authorized workspace, browser, preview or wake activity. */
  idle_activity_at: ColumnType<Date | null, undefined, Date | string | null>;
  /** Quiesce command for the current idle stop and subsequent wake. */
  wake_attempt_id: ColumnType<string | null, undefined, string | null>;
  idle_command_id: ColumnType<string | null, undefined, string | null>;
  /** Session of the most recent authorized live access. */
  idle_access_session_id: Generated<string | null>;
  /** Session whose restored driver gates command delivery on this wake. */
  wake_session_id: Generated<string | null>;
  /** Whether a failed sandbox still needs its container removed. */
  cleanup_pending: Generated<boolean>;
  /** A replaced or cleared orchestrator workspace to release once terminal. */
  workspace_retirement_requested: Generated<boolean>;
  runner_last_seen_at: NullableTimestamp;
  status_reason: string | null;
  exit_code: number | null;
  oom_killed: boolean | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  started_at: NullableTimestamp;
  ended_at: NullableTimestamp;
}

/**
 * Table `runner_tokens`: every runner token issued, by hash. The token itself
 * only exists in the container env.
 */
export interface RunnerTokensTable {
  /** SHA-256 (hex) of the token. */
  token_hash: string;
  sandbox_id: string;
  /** The sandbox's generation the token was issued for. */
  generation: number;
  /** What the token allows (`RunnerTokenScope` values). */
  scopes: string[];
  created_at: GeneratedTimestamp;
}

/** One leased mailbox for the current host turn of a session. */
export interface AgentHostTurnsTable {
  session_id: string;
  turn_id: string;
  sandbox_id: string;
  runner_connection_id: string;
  generation: number;
  prompt: string;
  checkpoint: string | null;
  host_id: string | null;
  catalog_ready: Generated<boolean>;
  queued_at: Date;
  expires_at: Date;
  step: ColumnType<HostedStep | null, string | null, string | null>;
  answer: ColumnType<HostedToolAnswer | null, string | null, string | null>;
}

/** Table `sessions`. */
export interface SessionsTable {
  id: string;
  owner_id: string;
  sandbox_id: string | null;
  name: string;
  driver: string;
  agent_execution_mode: Generated<AgentExecutionMode>;
  /** True once Codex uses the gateway, false if a local login may exist, null before credential lookup. */
  codex_gateway_only: Generated<boolean | null>;
  agent_account_id: Generated<string | null>;
  agent_account_selected_by: Generated<string | null>;
  agent_account_selection_seq: Generated<number>;
  /** Retains the original grant scope even when that organization is deleted. */
  agent_account_organization_id: Generated<string | null>;
  /** Organization agent instructions captured when this session first starts. */
  agent_instructions: Generated<string>;
  repo_url: string | null;
  /** Repository list captured at creation or a dormant orchestrator's first start. */
  repository_snapshot: ColumnType<ProjectRepository[] | null, string | undefined, string | null>;
  model: Generated<string | null>;
  model_gateway_api: Generated<ModelGatewayApi | null>;
  effort: Generated<AgentEffort | null>;
  approval_mode: Generated<ApprovalMode>;
  /** Agent options that are on (fast mode, Ultracode, auto-compact window) as JSON; `{}`: none. */
  agent_options: ColumnType<AgentOptions, string | undefined, string>;
  /** All four session automation toggles as JSON. */
  automation: ColumnType<SessionAutomation, string | undefined, string>;
  status: SessionStatus;
  /** Highest contiguous seq stored in `session_events`. */
  last_seq: Generated<number>;
  /** Total accounted bytes in `session_events`, stored as a Postgres bigint. */
  history_bytes: Generated<string>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  ended_at: NullableTimestamp;
  /** Project, or null for a project-less session. */
  project_id: string | null;
  role: ColumnType<SessionRole, SessionRole | undefined, SessionRole>;
  /** Display title, or null to show `name`. */
  title: string | null;
  /** Worker branch, unique in the project, or null. */
  branch: string | null;
  /** Orchestrator session that spawned this one, or null. */
  parent_session_id: string | null;
  /** Initial prompt queued by `create_worker`, if it created this session. */
  orchestrator_initial_prompt_id: Generated<string | null>;
  /** Whether every runner connection guaranteed stream redaction, or null before hello. */
  runner_stream_redacted: Generated<boolean | null>;
  /**
   * Original shared pin, retained for migration rollback.
   *
   * @deprecated Personal pins are stored in `user_pins`.
   */
  pinned_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  archived_at: NullableTimestamp;
  /** Projection of the status and the events (`nextSessionActivity`), written with the status. */
  activity: ColumnType<SessionActivity, SessionActivity | undefined, SessionActivity>;
  /** `ts` of the last event, or time of the last status change. */
  last_activity_at: GeneratedTimestamp;
}

/** Table `session_events`: append-only, primary key `(session_id, seq)`. */
export interface SessionEventsTable {
  session_id: string;
  seq: number;
  type: string;
  payload: ColumnType<unknown, string, never>;
  /** Generated byte cost of the payload and event envelope. */
  event_bytes: ColumnType<number, never, never>;
  /** Private resend check for a tool result stored as a preview after a quota breach. */
  discarded_output_digest: ColumnType<string | null, string | null | undefined, never>;
  created_at: Timestamp;
}

/** Table `runner_commands`: commands to runners, resent until acked. */
export interface RunnerCommandsTable {
  id: string;
  position: Generated<string>;
  sandbox_id: string;
  session_id: string;
  kind: string;
  /** The full `RunnerCommand` (from `@app/protocol`) as JSON. */
  command: ColumnType<unknown, string, never>;
  status: Generated<'pending' | 'acked' | 'rejected'>;
  error: string | null;
  created_at: GeneratedTimestamp;
  acked_at: NullableTimestamp;
  /** When the gateway first reserved a pull request automation prompt for delivery. */
  first_dispatched_at: NullableTimestamp;
  /** Event seq a permission answer addresses. Null on legacy answers and other commands. */
  permission_request_seq: ColumnType<number | null, number | undefined, never>;
}

/** Latest model catalog received for each user and driver. */
export interface DriverModelCatalogsTable {
  user_id: string;
  driver: string;
  models: ColumnType<AgentModel[], string, string>;
}

/** Metadata of an immutable blob uploaded by a user. */
export interface AttachmentsTable {
  id: string;
  owner_id: string | null;
  blob_owner_id: Generated<string>;
  name: string;
  media_type: string;
  size: number;
  /** Lowercase SHA-256 digest of the bytes stored at upload. */
  sha256: string;
  /** `pending` from before the bytes are written until they are; only `ready` ones can be used. */
  state: 'pending' | 'ready';
  created_at: GeneratedTimestamp;
  /** Last time a prompt named it; null while no prompt has. */
  referenced_at: NullableTimestamp;
}

/** Durable cleanup for one blob namespace or one failed ingest attempt. */
export interface BlobDeletionsTable {
  prefix: string;
  retry_at: GeneratedTimestamp;
}

/**
 * Table `git_credential_issuances`: one row per repository credential asked
 * of the git host for a sandbox, written before the host is asked.
 *
 * @remarks
 * The audit record and the ledger of the per-session rate limit. It never
 * holds the token itself. No foreign key: a row outlives the session and
 * the sandbox it names.
 */
export interface GitCredentialIssuancesTable {
  id: string;
  /** Correlation id the runner chose for its request. */
  request_id: string;
  session_id: string;
  /** Sandbox whose runner token made the request. */
  sandbox_id: string;
  /** User owning the session. */
  owner_id: string;
  project_id: string | null;
  /** Name of the git host provider, for example `github`. */
  git_host: string;
  /** `owner/name` the credential was asked for. */
  repository: string;
  operation: GitCredentialOperation;
  /** Access to the repository's content the credential carries. */
  access: 'read' | 'write';
  /** Whether the runner said git had rejected its previous credential. */
  fresh: boolean;
  /** `pending` until the host answered; a row left `pending` means the outcome is unknown. */
  outcome: Generated<'pending' | 'issued' | 'failed'>;
  /** `GitCredentialErrorCode` of a failed request. */
  error_code: string | null;
  /** When the issued token expires. */
  token_expires_at: NullableTimestamp;
  /** SHA-256 of the issued token, when its value was known. */
  token_sha256: Generated<string | null>;
  /** First lifecycle change that invalidated this issuance, including pending requests. */
  revocation_reason: Generated<string | null>;
  created_at: GeneratedTimestamp;
  completed_at: NullableTimestamp;
  /** Source control connection that issued the token; null before `0023` or without one. */
  connection_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The provider's own id of the token, when the provider can revoke it by id. */
  provider_token_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The provider's kind of token (for example a deploy token), with `provider_token_id`. */
  provider_token_kind: ColumnType<string | null, string | null | undefined, string | null>;
  /** The provider's project the token belongs to, with `provider_token_id`. */
  provider_project_id: ColumnType<string | null, string | null | undefined, string | null>;
  organization_id: Generated<string | null>;
  canonical_repository: Generated<string | null>;
  /** The provider-enforced expiry of a token it can revoke by ID. */
  provider_expires_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** When erasure requested removal of this ledger row after its token settles. */
  deletion_requested_at: Generated<Date | null>;
  /** When the token became unusable for sure (revoked, confirmed absent, or expired). */
  revocation_settled_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
}

/** Short-lived sealed GitHub credentials used only by the revocation worker. */
export interface GitCredentialRevocationSecretsTable {
  issuance_id: string;
  api_url: string;
  sealed: Buffer;
  key_id: string;
}

/**
 * Table `source_control_connections`: the provider accounts connected from
 * the settings (migration `0023-source-control-connections`).
 *
 * @remarks
 * `details` is the provider-specific part without a secret and without its
 * `provider` field; `reach` is what the connection is known to reach
 * (`SourceControlAccountReach[]`), null when it reaches whatever its user
 * can. JSON columns are written as JSON text and read parsed.
 */
export interface SourceControlConnectionsTable {
  authorization_revision: Generated<string | null>;
  id: string;
  provider: string;
  vcs: string;
  base_url: string;
  display_name: string;
  status: 'connected' | 'action_required' | 'error';
  status_reason: string | null;
  status_message: string | null;
  details: ColumnType<Record<string, unknown>, string, string>;
  capabilities: ColumnType<string[], string, string>;
  limitations: ColumnType<SourceControlLimitation[], string, string>;
  reach: ColumnType<SourceControlAccountReach[] | null, string | null, string | null>;
  created_by: string | null;
  created_at: GeneratedTimestamp;
  /** Changes when the configuration or the secrets change, not at each check. */
  updated_at: GeneratedTimestamp;
  checked_at: NullableTimestamp;
  /** Out of use since then; deleted once its sandbox tokens are settled. */
  removed_at: NullableTimestamp;
}

/** Table `sso_providers`: the OpenID Connect providers of the instance (`0034-sso`). */
export interface SsoProvidersTable {
  id: string;
  /** Names its routes; fixed. */
  slug: string;
  display_name: string;
  /** The issuer its discovery document announces; fixed. */
  issuer: string;
  /** Fixed. */
  client_id: string;
  /** Envelope of `environment-cipher.ts` (purpose `sso`). */
  client_secret_sealed: Buffer;
  /** Id of the key that sealed it. */
  client_secret_key_id: string;
  /** Email domains whose new users are created on their first sign-in. */
  allowed_domains: ColumnType<string[], string[] | undefined, string[]>;
  /** False: the provider's accounts cannot log in with a password. */
  password_login: Generated<boolean>;
  /** Which verified emails may link or create an account (`EmailAuthority`). */
  email_authority: ColumnType<
    'provider' | 'google',
    'provider' | 'google' | undefined,
    'provider' | 'google'
  >;
  created_by: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Table `sso_identities`: the link from a provider's subject to an account. */
export interface SsoIdentitiesTable {
  provider_id: string;
  /** The ID token's `sub`. */
  subject: string;
  user_id: string;
  /** The last verified email the provider gave. */
  email: string | null;
  created_at: GeneratedTimestamp;
  last_login_at: GeneratedTimestamp;
}

/** Table `sso_flows`: the single-use sign-ins in progress. */
export interface SsoFlowsTable {
  /** SHA-256 of the `state`. */
  state_hash: Buffer;
  provider_id: string;
  /** SHA-256 of the browser's binding cookie. */
  browser_hash: Buffer;
  /** SHA-256 of the `nonce`. */
  nonce_hash: Buffer;
  /** The PKCE verifier, sealed (purpose `sso`). */
  verifier_sealed: Buffer;
  verifier_key_id: string;
  redirect_uri: string;
  redirect_path: string;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
  used_at: NullableTimestamp;
}

/** Configured SAML identity provider and its pinned metadata. */
export interface SamlProvidersTable {
  id: string;
  slug: string;
  display_name: string;
  organization_id: string | null;
  issuer: string;
  entry_point: string;
  certificates: string[];
  allowed_domains: string[];
  email_attribute: string;
  revision: string;
}

/** Verified SAML identities, keyed by provider and NameID. */
export type SamlIdentitiesTable = Omit<SsoIdentitiesTable, 'created_at'>;

/** Expiring, single-use browser and request bindings. */
export interface SamlFlowsTable {
  state_hash: string;
  provider_id: string;
  provider_revision: string;
  browser_hash: string;
  request_id: string;
  issued_at: GeneratedTimestamp;
  expires_at: Timestamp;
  callback_url: string;
  redirect_path: string;
}

/** Accepted assertion IDs until their acceptance windows close. */
export interface SamlAssertionsTable {
  provider_id: string;
  assertion_hash: string;
  expires_at: Timestamp;
}

/** Provisioning credential digest and role mappings. */
export interface ScimSettingsTable {
  organization_id: string;
  credential_hash: string | null;
  allowed_domains: Generated<string[]>;
  role_mappings: ColumnType<
    { displayName: string; role: Exclude<OrganizationRole, 'owner'> }[],
    string | undefined,
    string
  >;
}

/** Directory ownership and attributes for a provisioned account. */
export interface ScimUsersTable {
  organization_id: string;
  user_id: string;
  external_id: string | null;
  user_name: string;
  display_name: string | null;
  name: ColumnType<
    { givenName?: string; familyName?: string; formatted?: string } | null,
    string | null,
    string | null
  >;
  deleted: Generated<boolean>;
}

/** Provisioning group belonging to one organization. */
export interface ScimGroupsTable {
  organization_id: string;
  id: string;
  external_id: string | null;
  display_name: string;
}

/** A provisioned group's membership, confined to its organization. */
export interface ScimGroupMembersTable {
  organization_id: string;
  group_id: string;
  user_id: string;
}

/** Table `source_control_secrets`: one sealed secret per connection and name. */
export interface SourceControlSecretsTable {
  connection_id: string;
  name: string;
  /** Envelope of `environment-cipher.ts` (purpose `source_control`). */
  sealed: Buffer;
  /** Id of the key that sealed it. */
  key_id: string;
  updated_at: GeneratedTimestamp;
}

/**
 * Table `agent_accounts`: the agent accounts of each user (docs/protocol.md,
 * "Agent accounts"). A pasted key or token is sealed; a `cli_login` account
 * holds no secret (its CLI keeps its own credentials on the account's volume).
 */
export interface AgentAccountsTable {
  id: string;
  user_id: string | null;
  organization_id: Generated<string | null>;
  available_to_all: Generated<boolean>;
  agent: AgentAccountAgent;
  kind: AgentAccountKind;
  provider: Generated<AgentKeyProvider | null>;
  label: string;
  /** Envelope of `environment-cipher.ts` (purpose `agent_account`); null for `cli_login`. */
  sealed: Buffer | null;
  /** Id of the key that sealed it. */
  key_id: string | null;
  /** Masked secret (`sk-ant-api03-…x7Qa`); null for `cli_login`. */
  hint: string | null;
  /** Whether the CLI of a `cli_login` account signed in at least once. */
  signed_in: Generated<boolean>;
  /** Identity reported at the last successful CLI sign-in. */
  email: Generated<string | null>;
  /** A `cli_login` account being removed: its volume is deleted, then the row. */
  removing: Generated<boolean>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  last_sign_in_at: NullableTimestamp;
}

/** Account access granted to a member within an organization. */
export interface AgentAccountGrantsTable {
  account_id: string;
  organization_id: string;
  user_id: string;
}

/** One selected default for a user and agent, per provider for multi-provider agents. */
export interface AgentAccountDefaultsTable {
  user_id: string;
  agent: AgentAccountAgent;
  provider: Generated<AgentKeyProvider | null>;
  account_id: string;
}

/** Sandbox generations with a delivered subscription credential. */
export interface AgentAccountDeliveriesTable {
  sandbox_id: string;
  session_id: string;
  account_id: string;
  user_id: string;
  generation: number;
  revoked: Generated<boolean>;
}

/** Last model catalog reported while using this account. */
export interface AgentAccountCatalogsTable {
  account_id: string;
  models: ColumnType<AgentModel[], string, string>;
  /** When the runner last fetched the catalog, unknown for legacy reports. */
  fetched_at: Generated<Date | null>;
  /** ISO timestamps for model IDs first seen after the initial catalog. */
  added_models: Generated<Record<string, string>>;
  /** Last completed full catalog probe or sign-in discovery. */
  probed_at: Generated<Date | null>;
}

/** Last queued or completed catalog refresh for an account. */
export interface AgentAccountCatalogRefreshesTable {
  account_id: string;
  request_id: string;
  user_id: string;
  organization_id: string | null;
  requested_at: GeneratedTimestamp;
  finished_at: NullableTimestamp;
  failure: string | null;
}

/** Usage reported by a completed turn with a selected account. */
export interface AgentAccountTurnUsageTable {
  session_id: string;
  seq: number;
  account_id: string;
  user_id: string;
  input_tokens: number | null;
  output_tokens: number | null;
}

/**
 * Table `agent_logins`: CLI sign-ins. The id is also the sandbox id of the
 * sign-in's container (`orch-sbx-<id>`).
 */
export interface AgentLoginsTable {
  id: string;
  /** True when the sandbox only reads the account model catalog. */
  model_probe: Generated<boolean>;
  probe_organization_id: Generated<string | null>;
  user_id: string;
  /** The `cli_login` account it signs in; null once that account was removed. */
  account_id: string | null;
  agent: AgentAccountAgent;
  status: AgentLoginStatus;
  /** The vendor's sign-in page the CLI printed. */
  url: string | null;
  /** Codex's one-time device code. */
  user_code: string | null;
  /** The code the user pasted, sealed (purpose `agent_account`) until the runner takes it. */
  code_sealed: Buffer | null;
  code_key_id: string | null;
  /** Whether the code was handed to the runner. */
  code_sent: Generated<boolean>;
  /** SHA-256 (hex) of the container's runner token; null before it is provisioned. */
  token_hash: string | null;
  /** Failure code (`AgentLoginFailureCode`) when `failed`. */
  failure: string | null;
  provisioned_at: NullableTimestamp;
  expires_at: Timestamp;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  finished_at: NullableTimestamp;
  /** When the container and its data volume were removed. */
  cleaned_at: NullableTimestamp;
}

/** Table `source_control_states`: the single-use states of connection flows. */
export interface SourceControlStatesTable {
  /** SHA-256 of the state; the state itself is never stored. */
  state_hash: Buffer;
  /** The admin who started the flow. */
  user_id: string;
  provider: string;
  /** The connection the flow is about (reserved before its row exists for a GitHub App). */
  connection_id: string;
  base_url: string;
  /** GitHub organisation that will own the App; null for the admin's own account. */
  organization: string | null;
  /** Sealed PKCE verifier (GitLab), with the id of its key. */
  verifier_sealed: Buffer | null;
  verifier_key_id: string | null;
  expires_at: Timestamp;
  /** When a callback consumed it; null while unused. */
  used_at: NullableTimestamp;
  created_at: GeneratedTimestamp;
}

/**
 * Table `github_manifest_forms`: the manifest of each GitHub App creation
 * in progress, served once as the form posted to GitHub (migration
 * `0024-source-control-github-manifests`).
 */
export interface GitHubManifestFormsTable {
  /** The flow's state (`source_control_states.state_hash`). */
  state_hash: Buffer;
  /** The manifest, as `buildGitHubAppManifest` wrote it. */
  manifest: ColumnType<Record<string, unknown>, string, string>;
  /** When the form page was served; null before. */
  served_at: NullableTimestamp;
}

/** Table `source_control_push_refusals`: the last refusal of push credentials per repository. */
export interface SourceControlPushRefusalsTable {
  connection_id: string;
  /** `owner/name`, lowercase. */
  repository: string;
  refused_at: Timestamp;
  /** `GitHostError.kind` of the refusal. */
  reason: string;
  /** The provider's words, redacted; null when none. */
  message: string | null;
}

/**
 * Table `session_branches`: what the session's runner reported about its
 * branch (`branch.created`, `branch.pushed`).
 *
 * @remarks
 * Written by a sandbox's events: a hint for when to look at the git host,
 * never a fact the server acts on. `sessions.branch` is the branch the
 * server assigned.
 */
export interface SessionBranchesTable {
  session_id: string;
  /** The session's branch, as reported. */
  branch: string;
  /** Branch it was created from, or null for the repository's default. */
  base_branch: string | null;
  /** Commit it was created from. */
  base_commit: string | null;
  /** `ts` of `branch.created`; null when only pushes were reported. */
  created_at: NullableTimestamp;
  /** Commit of the last reported push. */
  head_commit: string | null;
  /** `ts` of the last `branch.pushed`. */
  pushed_at: NullableTimestamp;
  push_count: Generated<number>;
}

/**
 * Table `session_pull_request_admissions`: the requests of a session's agent
 * for a pull request that the server let through to the git host.
 *
 * @remarks
 * Written before the git host is asked, one row per session and request id:
 * the rows of the last minutes are the session's quota. Only retries of
 * the admitted event keep its place.
 */
export interface SessionPullRequestAdmissionsTable {
  session_id: string;
  /** The agent's request id, from its `pull_request.requested` event. */
  request_id: string;
  /** Sequence of the event that took this place. */
  event_seq: number;
  admitted_at: GeneratedTimestamp;
}

/**
 * Table `project_environment`: a project's environment variables. Values
 * are never stored in clear, see `src/environment/environment-cipher.ts`.
 */
export interface ProjectEnvironmentTable {
  project_id: string;
  name: string;
  /** Sealed value (AES-256-GCM envelope), or null for an empty value. */
  value_encrypted: Buffer | null;
  /** Id of the key that sealed the value, or null for an empty value. */
  key_id: string | null;
  /** Length of the value in UTF-16 code units, for the limits. */
  value_length: number;
  /** External reference, or null for a sealed or unset variable. */
  reference: Generated<unknown>;
  updated_at: GeneratedTimestamp;
}

/** Encrypted versions served to a sandbox, retained until the sandbox is removed. */
export interface SandboxEnvironmentRedactionsTable {
  sandbox_id: string;
  project_id: string;
  name: string;
  fingerprint: string;
  value_encrypted: Buffer;
  key_id: string;
  /** Scope authenticated by inherited ciphertext. Null uses the project id. */
  seal_scope: Generated<string | null>;
}

/** Organization-wide variables inherited by its projects. */
export interface OrganizationSecretsTable extends Omit<ProjectEnvironmentTable, 'project_id'> {
  organization_id: string;
}

/** Project-specific, encrypted registry authentication. */
export interface ProjectSandboxRegistryCredentialsTable {
  project_id: string;
  registry: string;
  value_encrypted: Buffer;
  key_id: string;
}

/** Table `cues`: a project's reusable prompts and commands. */
export interface CuesTable {
  id: string;
  project_id: string;
  name: string;
  kind: CueKind;
  body: string;
  description: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Table of scheduled and event-triggered prompts owned through their
 * project: `cron` and `time_zone` for a schedule, or `event_trigger`.
 */
export interface AutomationsTable {
  created_by: string;
  id: string;
  project_id: string;
  name: string;
  cron: string | null;
  time_zone: string | null;
  /** The event trigger, or null for a scheduled automation. */
  event_trigger: ColumnType<AutomationEventTrigger | null, string | null, string | null>;
  /** ISO starts of the event runs of the last hour, for the rate limit. */
  recent_event_starts: ColumnType<string[], string | undefined, string>;
  prompt: string;
  agent: ColumnType<SessionAgentChoice, string, string>;
  enabled: boolean;
  /** Latest admitted start, kept independently of skips and history pruning. */
  last_admitted_start_at: ColumnType<Date | null, undefined, Date | string>;
  /** Trigger of the latest admitted start, kept with its timestamp. */
  last_admitted_trigger: ColumnType<AutomationRunTrigger | null, undefined, AutomationRunTrigger>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Durable reservation and result of an automation firing. */
export interface AutomationRunsTable {
  run_as: Generated<string | null>;
  id: string;
  automation_id: string;
  position: Generated<string>;
  trigger: AutomationRunTrigger;
  scheduled_for: Timestamp;
  started_at: Timestamp;
  session_id: string | null;
  prompt_command_id: string | null;
  status: AutomationRunStatus;
  reason: AutomationRunReason | null;
  message: string | null;
  finished_at: NullableTimestamp;
  /** Id of the event that started an `event` run. */
  event_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The event that started an `event` run, as `AutomationRun.event` shows it. */
  event: ColumnType<AutomationEvent | null, string | null | undefined, string | null>;
  /** Automations whose runs led to this run's event, for loop prevention. */
  chain: ColumnType<string[], string | undefined, string>;
}

/** Firing receipts retained independently of the visible run history. */
export interface AutomationFiringsTable {
  automation_id: string;
  scheduled_for: Timestamp;
}

/** Events the server observed for event automations, one row per project and event id. */
export interface AutomationEventsTable {
  project_id: string;
  id: string;
  kind: AutomationEventKind;
  /** Automations whose runs led to the event: they never get it. */
  chain: ColumnType<string[], string | undefined, string>;
  /** Automations that listened when the event was recorded: only they are offered it. */
  listeners: ColumnType<string[], string, string>;
  detail: ColumnType<AutomationEvent, string, string>;
  created_at: GeneratedTimestamp;
}

/** One receipt per automation and event it was offered: an event starts it once. */
export interface AutomationEventDeliveriesTable {
  automation_id: string;
  event_id: string;
  created_at: GeneratedTimestamp;
}

/**
 * The state of a review as `automation_review_states` keeps it: its state on
 * the git host, or `absent` once a complete reading no longer lists it.
 */
export type ReviewTrackState = PullRequestReviewState | 'absent';

/**
 * The last state of each review of a pull request, per project, and how many
 * times it requested changes (its episodes, which name the events).
 */
export interface AutomationReviewStatesTable {
  project_id: string;
  /** The pull request, as event ids name it: `<provider>:<owner>/<name>#<number>`. */
  scope: string;
  review_id: string;
  state: ReviewTrackState;
  episode: number;
  updated_at: GeneratedTimestamp;
}

/** The chain of each session an automation run created (loop prevention). */
export interface AutomationSessionsTable {
  session_id: string;
  automation_id: string;
  run_id: string;
  /** The run's chain followed by its automation. */
  chain: ColumnType<string[], string, string>;
}

/** Metadata of a runner upload, owned through its session. */
export interface ArtifactsTable {
  id: string;
  session_id: string;
  request_id: string;
  name: string;
  media_type: string;
  size: number;
  sha256: string;
  created_at: GeneratedTimestamp;
  /** Retains upload evidence for delayed events and retries after user deletion. */
  deleted_at: ColumnType<Date | null, undefined, Date | string>;
}

/** Table `data_exports`, owned by the account that requested the export. */
export interface DataExportsTable {
  id: string;
  user_id: string;
  organization_id: string | null;
  /** Project dependencies of an account archive, retained after project deletion. */
  account_project_ids: Generated<string[] | null>;
  status: Generated<DataExport['status']>;
  created_at: GeneratedTimestamp;
  expires_at: Generated<Date | null>;
  download_nonce: Generated<string | null>;
  downloaded_at: Generated<Date | null>;
  bytes: Generated<string | null>;
}

/** Ordered compressed archive chunks, removed with the export or after use. */
export interface DataExportChunksTable {
  export_id: string;
  seq: number;
  bytes: Buffer;
}

/** Durable requests to remove external compute or credential volumes. */
export interface LifecycleResourceDeletionsTable {
  kind: 'sandbox' | 'agent_home';
  id: string;
  retry_at: GeneratedTimestamp;
}

/** Attachment references owned by a session for its whole lifetime. */
export interface SessionAttachmentsTable {
  session_id: string;
  attachment_id: string;
}

/** Organization attachment use, including use by a deleted session. */
export interface AttachmentOrganizationUsageTable {
  attachment_id: string;
  organization_id: string;
  last_used_at: GeneratedTimestamp;
}

/** Table `session_continuations`: one current draft or successor per source. */
export interface SessionContinuationsTable {
  source_id: string;
  id: string;
  command_id: string;
  start_seq: number;
  ready_seq: number | null;
  note: string | null;
  successor_id: string | null;
  status: Continuation['status'];
  error: string | null;
}

/** Durable invitation and runner barriers for one ownership handoff. */
export interface SessionHandoffRequestsTable {
  id: string;
  session_id: string;
  requested_by: string;
  from_user_id: string;
  to_user_id: string;
  note: string | null;
  state: HandoffRequest['state'];
  pause_command_id: string;
  resolution_command_id: string | null;
  rotation_generation: number | null;
  created_at: GeneratedTimestamp;
  expires_at: Date;
  resolved_at: Date | null;
  paused_at: Date | null;
  ready_at: Date | null;
  closed_at: NullableTimestamp;
}

/** Table `worker_reports`, keyed by the worker and its report receipt ID. */
export interface WorkerReportsTable {
  session_id: string;
  id: string;
  seq: number;
  state: WorkerReportState;
  note: string | null;
  pr_url: string | null;
  waiting_for_ms: number | null;
  created_at: GeneratedTimestamp;
  /** Parent session indexed for delivery, or null once no delivery is possible. */
  delivery_target_id: string | null;
  delivered_at: NullableTimestamp;
  delivery_id: string | null;
}

/** Personal sidebar pins with one cascading resource reference. */
export interface UserPinsTable {
  user_id: string;
  organization_id: string;
  project_id: string | null;
  session_id: string | null;
  kind: ColumnType<'project' | 'session', never, never>;
  resource_id: ColumnType<string, never, never>;
  pinned_at: GeneratedTimestamp;
  position: number | null;
}

/** Viewed patch identities keyed by session, user, repository and file path. */
export interface FileReviewStateTable {
  session_id: string;
  user_id: string;
  repository: string;
  path: string;
  path_digest: Buffer;
  identity: string;
}

/** Anchored discussion in the session workspace review. */
export interface ReviewThreadsTable {
  id: Generated<string>;
  session_id: string;
  anchor: ColumnType<ReviewAnchor, string, never>;
  created_at: GeneratedTimestamp;
  resolved_at: NullableTimestamp;
  sent_at: NullableTimestamp;
  sent_by: string | null;
}

/** One comment in a workspace review thread. Null body is a deletion tombstone. */
export interface ReviewThreadCommentsTable {
  id: Generated<string>;
  thread_id: string;
  author_id: string | null;
  body: string | null;
  created_at: GeneratedTimestamp;
  edited_at: NullableTimestamp;
}

/** Kysely database type: every table of the schema. */
export interface Database extends NotificationTables {
  review_threads: ReviewThreadsTable;
  review_thread_comments: ReviewThreadCommentsTable;
  user_pins: UserPinsTable;
  runner_ca: {
    singleton: boolean;
    certificate: string;
    sealed: Buffer;
    key_id: string;
  };
  data_exports: DataExportsTable;
  file_review_state: FileReviewStateTable;
  data_export_chunks: DataExportChunksTable;
  lifecycle_resource_deletions: LifecycleResourceDeletionsTable;
  session_attachments: SessionAttachmentsTable;
  attachment_organization_usage: AttachmentOrganizationUsageTable;
  automations: AutomationsTable;
  automation_runs: AutomationRunsTable;
  automation_firings: AutomationFiringsTable;
  automation_events: AutomationEventsTable;
  automation_event_deliveries: AutomationEventDeliveriesTable;
  automation_sessions: AutomationSessionsTable;
  automation_review_states: AutomationReviewStatesTable;
  artifacts: ArtifactsTable;
  user_onboarding: UserOnboardingTable;
  users: UsersTable;
  organizations: OrganizationsTable;
  instance_policy_defaults: { singleton: Generated<boolean>; policy: Generated<unknown> };
  installation_settings: InstallationSettingsTable;
  installation_settings_imports: InstallationSettingsImportsTable;
  organization_members: OrganizationMembersTable;
  teams: TeamsTable;
  team_members: TeamMembersTable;
  project_team_grants: ProjectTeamGrantsTable;
  session_team_grants: SessionTeamGrantsTable;
  organization_invitations: OrganizationInvitationsTable;
  repository_grants: RepositoryGrantsTable;
  repository_grant_migration: RepositoryGrantMigrationTable;
  projects: ProjectsTable;
  project_repositories: ProjectRepositoriesTable;
  project_members: ProjectMembersTable;
  auth_sessions: AuthSessionsTable;
  preview_signing_key: PreviewSigningKeyTable;
  preview_grants: PreviewGrantsTable;
  login_attempts: LoginAttemptsTable;
  personal_access_tokens: PersonalAccessTokensTable;
  project_webhooks: ProjectWebhooksTable;
  webhook_deliveries: WebhookDeliveriesTable;
  webhook_attempts: WebhookAttemptsTable;
  setup_tokens: SetupTokensTable;
  egress_denial_notices: EgressDenialNoticesTable;
  sandbox_resource_usage: SandboxResourceUsageTable;
  sandboxes: SandboxesTable;
  resource_requests: ResourceRequestsTable;
  pull_request_merge_requests: PullRequestMergeRequestsTable;
  pull_request_merge_request_keys: PullRequestMergeRequestKeysTable;
  sandbox_workspace_branches: { sandbox_id: string; branch: string };
  runner_tokens: RunnerTokensTable;
  agent_host_turns: AgentHostTurnsTable;
  sessions: SessionsTable;
  session_collaborators: SessionCollaboratorsTable;
  session_viewers: SessionViewersTable;
  session_composer_leases: SessionComposerLeasesTable;
  session_continuations: SessionContinuationsTable;
  session_handoff_requests: SessionHandoffRequestsTable;
  session_events: SessionEventsTable;
  runner_commands: RunnerCommandsTable;
  driver_model_catalogs: DriverModelCatalogsTable;
  attachments: AttachmentsTable;
  blob_deletions: BlobDeletionsTable;
  blob_objects: BlobObjectsTable;
  blob_reservations: BlobReservationsTable;
  server_instances: ServerInstancesTable;
  stream_leases: StreamLeasesTable;
  usage_reports: UsageReportsTable;
  usage_model_requests: UsageModelRequestsTable;
  model_gateway_tokens: ModelGatewayTokensTable;
  model_routing_settings: ModelRoutingSettingsTable;
  review_runs: ReviewRunsTable;
  git_credential_issuances: GitCredentialIssuancesTable;
  git_credential_revocation_secrets: GitCredentialRevocationSecretsTable;
  agent_accounts: AgentAccountsTable;
  agent_account_grants: AgentAccountGrantsTable;
  agent_account_defaults: AgentAccountDefaultsTable;
  agent_account_deliveries: AgentAccountDeliveriesTable;
  agent_account_model_catalogs: AgentAccountCatalogsTable;
  agent_account_catalog_refreshes: AgentAccountCatalogRefreshesTable;
  agent_account_turn_usage: AgentAccountTurnUsageTable;
  agent_logins: AgentLoginsTable;
  source_control_connections: SourceControlConnectionsTable;
  source_control_secrets: SourceControlSecretsTable;
  source_control_states: SourceControlStatesTable;
  source_control_push_refusals: SourceControlPushRefusalsTable;
  sso_providers: SsoProvidersTable;
  sso_identities: SsoIdentitiesTable;
  sso_flows: SsoFlowsTable;
  saml_providers: SamlProvidersTable;
  saml_identities: SamlIdentitiesTable;
  saml_flows: SamlFlowsTable;
  saml_assertions: SamlAssertionsTable;
  scim_settings: ScimSettingsTable;
  scim_users: ScimUsersTable;
  scim_groups: ScimGroupsTable;
  scim_group_members: ScimGroupMembersTable;
  github_manifest_forms: GitHubManifestFormsTable;
  github_environment_checks: GitHubEnvironmentChecksTable;
  session_branches: SessionBranchesTable;
  session_pull_request_admissions: SessionPullRequestAdmissionsTable;
  orchestrator_requests: OrchestratorRequestsTable;
  orchestrator_worker_cursors: OrchestratorWorkerCursorsTable;
  worker_reports: WorkerReportsTable;
  project_memory_entries: ProjectMemoryEntriesTable;
  project_memory_receipts: ProjectMemoryReceiptsTable;
  project_memory_settings: ProjectMemorySettingsTable;
  organization_memory_policies: OrganizationMemoryPoliciesTable;
  context_documents: ContextDocumentsTable;
  context_document_projects: ContextDocumentProjectsTable;
  context_document_versions: ContextDocumentVersionsTable;
  context_document_reads: ContextDocumentReadsTable;
  pull_requests: PullRequestsTable;
  project_issue_trackers: ProjectIssueTrackersTable;
  session_issues: SessionIssuesTable;
  pull_request_actions: PullRequestActionsTable;
  project_environment: ProjectEnvironmentTable;
  sandbox_environment_redactions: SandboxEnvironmentRedactionsTable;
  organization_secrets: OrganizationSecretsTable;
  project_sandbox_registry_credentials: ProjectSandboxRegistryCredentialsTable;
  runner_image_capabilities: RunnerImageCapabilitiesTable;
  cues: CuesTable;
  audit_events: AuditEventsTable;
  artifact_comment_threads: ArtifactCommentThreadsTable;
  artifact_comments: ArtifactCommentsTable;
  share_links: ShareLinksTable;
  share_link_redemptions: ShareLinkRedemptionsTable;
  artifact_publications: ArtifactPublicationsTable;
  organization_kill_switches: OrganizationKillSwitchesTable;
  kill_switch_wake_holds: KillSwitchWakeHoldsTable;
  task_sync_rules: TaskSyncRulesTable;
  task_sync_items: TaskSyncItemsTable;
}

/**
 * Table `kill_switch_wake_holds`: a sandbox suspended when its organization's
 * kill switch was lifted wakes only for a command or an access newer than
 * `cutoff` (see `wakeHeldByKillSwitch`, called by `queueWake`).
 */
export interface KillSwitchWakeHoldsTable {
  sandbox_id: string;
  cutoff: Date;
}

/**
 * Table `organization_kill_switches`: one row per organization that ever
 * engaged its kill switch, engaged while `lifted_at` is null. `settled_at`
 * records when the sweep found no work left to stop for this engagement.
 */
export interface OrganizationKillSwitchesTable {
  organization_id: string;
  engaged_at: Date;
  engaged_by: string | null;
  engaged_by_name: string;
  reason: string | null;
  lifted_at: Date | null;
  lifted_by: string | null;
  lifted_by_name: string | null;
  settled_at: Date | null;
}

/** Table `share_links`, with exactly one target and only the digest of the token. */
export interface ShareLinksTable {
  id: string;
  session_id: string | null;
  project_id: string | null;
  token_hash: string;
  role: ShareLinkRole;
  scope: ShareLinkScope;
  expires_at: Date | null;
  created_at: Generated<Date>;
  created_by: string | null;
  revoked_at: Date | null;
  revoked_by: string | null;
}

/** Table `share_link_redemptions`, recording each account's use of a link. */
export interface ShareLinkRedemptionsTable {
  link_id: string;
  user_id: string;
  first_used_at: Generated<Date>;
  last_used_at: Generated<Date>;
}

/** A selected `sessions` row. */
export type SessionRow = Selectable<SessionsTable>;

/** A selected `projects` row. */
export type ProjectRow = Selectable<ProjectsTable>;

/** A selected `cues` row. */
export type CueRow = Selectable<CuesTable>;

/** A selected `agent_accounts` row. */
export type AgentAccountRow = Selectable<AgentAccountsTable>;

/** A selected `agent_logins` row. */
export type AgentLoginRow = Selectable<AgentLoginsTable>;

/** A selected `sandboxes` row. */
export type SandboxRow = Selectable<SandboxesTable>;

/** Feedback and send provenance for an immutable artifact. */
export interface ArtifactCommentThreadsTable {
  id: Generated<string>;
  artifact_id: string;
  anchor: ColumnType<ArtifactAnchor, string, never>;
  created_at: Generated<Date>;
  resolved_at: Date | null;
  sent_at: Date | null;
  sent_by: string | null;
}

/** One contribution to an artifact thread. A null body is a deletion tombstone. */
export interface ArtifactCommentsTable {
  id: Generated<string>;
  thread_id: string;
  author_id: string | null;
  body: string | null;
  created_at: Generated<Date>;
  edited_at: Date | null;
}

/** Revocable link to the current immutable artifact snapshot. */
export interface ArtifactPublicationsTable {
  id: Generated<string>;
  artifact_id: string;
  session_id: string;
  publisher_user_id: string | null;
  audience: ArtifactPublicationAudience;
  expires_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
  revoked_by: string | null;
  created_at: GeneratedTimestamp;
  published_at: GeneratedTimestamp;
  version: Generated<number>;
  token_hash: string;
  views: Generated<number>;
  last_viewed_at: NullableTimestamp;
}

/** What the runner of a sandbox image announced at its last hello (`runnerConnected`). */
export interface RunnerImageCapabilitiesTable {
  /** Configured image reference (`sandboxes.image`), not a resolved digest. */
  image: string;
  /** Every capability a runner of this image announced (a union: never shrinks). */
  capabilities: string[];
  announced_at: GeneratedTimestamp;
}
