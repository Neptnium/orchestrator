import type { AuditActorKind, AuditOutcome } from '@app/protocol';
import type { ColumnType, GeneratedAlways } from 'kysely';

/**
 * Table `audit_events` (migration `0028-audit-log`): the audit log,
 * append-only (a trigger refuses updates, and deletes outside the retention
 * job's transaction).
 */
export interface AuditEventsTable {
  /** Increasing id; a Postgres bigint, read as a decimal string. */
  id: GeneratedAlways<string>;
  /** Set by Postgres (`clock_timestamp()`); tests may set an older one. */
  occurred_at: ColumnType<Date, Date | undefined, never>;
  organization_id: string | null;
  actor_kind: AuditActorKind;
  /** Set exactly when `actor_kind` is `user`. */
  actor_user_id: string | null;
  /** The runner's sandbox (`actor_kind` `runner` only). */
  actor_sandbox_id: string | null;
  /** The session a runner's request named (`actor_kind` `runner` only). */
  actor_session_id: string | null;
  /** The account's email at the time, for a user. */
  actor_label: string | null;
  /** An `AuditAction`; stored as text so a new action needs no migration. */
  action: string;
  /** An `AuditTargetKind`. */
  target_kind: string;
  target_id: string | null;
  outcome: AuditOutcome;
  ip: string | null;
  user_agent: string | null;
  /** A flat JSON object; written as its JSON text. */
  metadata: ColumnType<Record<string, unknown>, string, never>;
  /** Groups the events a noisy action records once per window; never shown. */
  dedupe_key: string | null;
}
