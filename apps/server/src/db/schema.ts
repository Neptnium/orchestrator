import type { ColumnType, Generated, Selectable } from 'kysely';
import type {
  AgentEffort,
  AgentModel,
  ApprovalMode,
  CueKind,
  ProjectSettingsInput,
  SandboxStatus,
  SessionActivity,
  SessionRole,
  SessionStatus,
} from '@app/protocol';

/** A `timestamptz` column: read as Date, written as Date or ISO string. */
export type Timestamp = ColumnType<Date, Date | string, Date | string>;

/** A `timestamptz` column with a database default (optional on insert). */
export type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;

/** A nullable `timestamptz` column. */
export type NullableTimestamp = ColumnType<Date | null, Date | string | null, Date | string | null>;

/** Table `users`. */
export interface UsersTable {
  id: string;
  email: string;
  password_hash: string;
  created_at: GeneratedTimestamp;
}

/** Table `auth_sessions`: login sessions; only the SHA-256 of the cookie token is stored. */
export interface AuthSessionsTable {
  token_hash: string;
  user_id: string;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
}

/** Table `login_attempts`: shared fixed-window login quotas. */
export interface LoginAttemptsTable {
  bucket: string;
  attempts: number;
  expires_at: Timestamp;
}

/** Table `projects`: a repository and its settings, owned by one user. */
export interface ProjectsTable {
  id: string;
  owner_id: string;
  name: string;
  /** Repository every session of the project clones; never changes. */
  repo_url: string;
  default_branch: string;
  /** Whether `default_branch` follows the repository's `HEAD` ("auto" on the General tab). */
  default_branch_auto: Generated<boolean>;
  /** Prefix of worker branches (`<prefix>/<slug>/root`). */
  branch_prefix: string;
  color: string;
  initial: string;
  /** `ProjectSettings` as stored JSON; `toProject` parses it with its defaults. */
  settings: ColumnType<ProjectSettingsInput, string | undefined, string>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  archived_at: NullableTimestamp;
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
}

/** Table `sandboxes`. */
export interface SandboxesTable {
  id: string;
  owner_id: string;
  status: SandboxStatus;
  provider: string;
  image: string;
  provider_ref: string | null;
  volume_ref: string | null;
  /** SHA-256 (hex) of the runner token; the token itself only exists in the container env. */
  runner_token_hash: string | null;
  runner_connected: Generated<boolean>;
  runner_capabilities: Generated<string[]>;
  /** Whether a failed sandbox still needs its container removed. */
  cleanup_pending: Generated<boolean>;
  runner_last_seen_at: NullableTimestamp;
  status_reason: string | null;
  exit_code: number | null;
  oom_killed: boolean | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  started_at: NullableTimestamp;
  ended_at: NullableTimestamp;
}

/** Table `sessions`. */
export interface SessionsTable {
  id: string;
  owner_id: string;
  sandbox_id: string | null;
  name: string;
  driver: string;
  repo_url: string | null;
  model: Generated<string | null>;
  effort: Generated<AgentEffort | null>;
  approval_mode: Generated<ApprovalMode>;
  status: SessionStatus;
  /** Highest contiguous seq stored in `session_events`. */
  last_seq: Generated<number>;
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
  pinned_at: NullableTimestamp;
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
}

/** Latest model catalog received for each driver. */
export interface DriverModelCatalogsTable {
  driver: string;
  models: ColumnType<AgentModel[], string, string>;
}

/** Metadata of an immutable blob uploaded by a user. */
export interface AttachmentsTable {
  id: string;
  owner_id: string;
  name: string;
  media_type: string;
  size: number;
  /** Lowercase SHA-256 digest of the bytes stored at upload. */
  sha256: string;
}

/** Durable cleanup for one blob namespace or one failed ingest attempt. */
export interface BlobDeletionsTable {
  prefix: string;
  retry_at: GeneratedTimestamp;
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
  updated_at: GeneratedTimestamp;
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

/** Kysely database type: every table of the schema. */
export interface Database {
  users: UsersTable;
  projects: ProjectsTable;
  auth_sessions: AuthSessionsTable;
  login_attempts: LoginAttemptsTable;
  setup_tokens: SetupTokensTable;
  sandboxes: SandboxesTable;
  sessions: SessionsTable;
  session_events: SessionEventsTable;
  runner_commands: RunnerCommandsTable;
  driver_model_catalogs: DriverModelCatalogsTable;
  attachments: AttachmentsTable;
  blob_deletions: BlobDeletionsTable;
  project_environment: ProjectEnvironmentTable;
  cues: CuesTable;
}

/** A selected `sessions` row. */
export type SessionRow = Selectable<SessionsTable>;

/** A selected `projects` row. */
export type ProjectRow = Selectable<ProjectsTable>;

/** A selected `cues` row. */
export type CueRow = Selectable<CuesTable>;

/** A selected `sandboxes` row. */
export type SandboxRow = Selectable<SandboxesTable>;
