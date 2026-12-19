import type { MemoryKind, MemoryStatus, ProjectMemoryMode } from '@app/protocol';
import type { Generated } from 'kysely';
import type { GeneratedTimestamp, NullableTimestamp } from '../db/schema.js';

/** Table `project_memory_entries`: notes about a project, written by agents and people. */
export interface ProjectMemoryEntriesTable {
  id: Generated<string>;
  project_id: string;
  /** Redacted of known secrets before storage; 1 to 2000 characters. */
  text: string;
  kind: MemoryKind;
  status: MemoryStatus;
  pinned: Generated<boolean>;
  author_kind: 'agent' | 'person';
  /** The person who wrote it, or null for an agent or a deleted account. */
  author_user_id: string | null;
  /** The agent's session, or null for a person or a deleted session. */
  source_session_id: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  last_used_at: NullableTimestamp;
}

/**
 * Table `project_memory_receipts`: one row per agent add, kept when the
 * entry is removed (retries and the per-session rate limit read it).
 */
export interface ProjectMemoryReceiptsTable {
  session_id: string;
  /** The add's idempotency key. */
  request_id: string;
  /** The entry it created, or null once removed. */
  entry_id: string | null;
  created_at: GeneratedTimestamp;
}

/** Table `project_memory_settings`: a project's mode; no row means `off`. */
export interface ProjectMemorySettingsTable {
  project_id: string;
  mode: ProjectMemoryMode;
  updated_at: GeneratedTimestamp;
}

/** Table `organization_memory_policies`: an organization's ceiling; no row means `auto`. */
export interface OrganizationMemoryPoliciesTable {
  organization_id: string;
  ceiling: ProjectMemoryMode;
  updated_at: GeneratedTimestamp;
}
