import { HttpException } from '@nestjs/common';
import {
  type AuditAction,
  type AuditActor,
  type AuditEvent,
  type AuditMetadata,
  type AuditMetadataValue,
  type AuditOutcome,
  type AuditTargetKind,
  cutToLength,
  IdSchema,
  isSecretAuditMetadataKey,
  MAX_AUDIT_METADATA_KEYS,
  MAX_AUDIT_METADATA_LIST_LENGTH,
  MAX_AUDIT_METADATA_STRING_LENGTH,
  MAX_AUDIT_TARGET_ID_LENGTH,
  type Me,
  REDACTED,
} from '@app/protocol';
import { type Selectable, sql } from 'kysely';
import { secrets } from '../common/secrets.js';
import { clientAddressBucket } from '../common/client-address.js';
import type { DbOrTx } from '../db/database.js';
import type { AuditEventsTable } from './audit-tables.js';

/** Where an HTTP action came from. */
export interface AuditOrigin {
  /** Client address (`clientAddress`), or null outside HTTP. */
  ip: string | null;
  /** The request's `User-Agent`, redacted and cut; null when absent. */
  userAgent: string | null;
}

/** Who did an action, as a call site gives it. */
export type AuditActorInput =
  | { kind: 'user'; userId: string; label?: string | null }
  | { kind: 'system' }
  | { kind: 'runner'; sandboxId: string | null; sessionId?: string | null }
  | { kind: 'anonymous' };

/** The server itself or an operator's command. */
export const SYSTEM_ACTOR: AuditActorInput = { kind: 'system' };

/** A request without an account or token the server knows. */
export const ANONYMOUS_ACTOR: AuditActorInput = { kind: 'anonymous' };

/**
 * The actor of a logged-in account.
 *
 * @param user - The account.
 * @returns The actor, labelled with its email.
 */
export function userActor(user: Pick<Me, 'id' | 'email'>): AuditActorInput {
  return { kind: 'user', userId: user.id, label: user.email };
}

/** One action to record. */
export interface AuditEntry {
  /** What was done. */
  action: AuditAction;
  /** Who did it. */
  actor: AuditActorInput;
  /** What it was done to; `id` null when there is none. */
  target: { kind: AuditTargetKind; id: string | null };
  /** How it ended. */
  outcome: AuditOutcome;
  /** Where an HTTP action came from. */
  origin?: AuditOrigin | null;
  /** Organization of the action, when known and applicable. */
  organizationId?: string | null;
  /** Related project when a project-scoped action does not yet have a target id. */
  projectId?: string;
  /**
   * Details: names, codes, counts. Never a secret value; known secrets are
   * redacted anyway, and the value of a key that names a credential is
   * replaced ({@link sanitizeAuditMetadata}). Undefined entries are left out.
   */
  metadata?: Record<string, unknown>;
  /**
   * Records the event at most once per window: it is skipped when an event
   * of the same action with the same key was recorded within it. For noisy
   * actions anyone can repeat (a refused runner token).
   */
  dedupe?: { key: string; windowSeconds: number };
}

/** Seconds within which a repeatable refusal with the same key is recorded once. */
export const REPEATABLE_REFUSAL_WINDOW_SECONDS = 60;

/**
 * The once-per-window rule of a refusal anyone can repeat (a public
 * callback, a state that stays usable after a refusal), keyed on the login
 * quota's address bucket and the fields that tell refusals apart.
 *
 * @param origin - Where the request came from.
 * @param fields - The rest of the key: the connection, the refusal's reason.
 * @returns The `dedupe` of the entry.
 */
export function repeatableRefusal(
  origin: AuditOrigin | null | undefined,
  ...fields: (string | null)[]
): NonNullable<AuditEntry['dedupe']> {
  return {
    key: JSON.stringify([clientAddressBucket(origin?.ip ?? 'unknown'), ...fields]),
    windowSeconds: REPEATABLE_REFUSAL_WINDOW_SECONDS,
  };
}

/** An entry before its outcome is known, for `AuditService.audited`. */
export type PendingAuditEntry = Omit<AuditEntry, 'outcome'>;

/**
 * Turns a call site's metadata into what is stored: flat, bounded, and
 * without secrets.
 *
 * @remarks
 * Keys are kept in order up to {@link MAX_AUDIT_METADATA_KEYS}; a key that
 * names a credential (`isSecretAuditMetadataKey`) gets {@link REDACTED}
 * whatever its value; every string, keys included, goes through the
 * server's redactor and is cut to its maximum; a list keeps strings only;
 * any other value becomes its redacted JSON text.
 *
 * @param input - The call site's metadata.
 * @returns The metadata to store.
 */
export function sanitizeAuditMetadata(input: Record<string, unknown>): AuditMetadata {
  const result: AuditMetadata = {};
  let count = 0;
  for (const [rawKey, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (count >= MAX_AUDIT_METADATA_KEYS) break;
    const key = cutToLength(secrets.redact(rawKey), 64);
    if (key === '') continue;
    result[key] = isSecretAuditMetadataKey(rawKey) ? REDACTED : sanitizeValue(value);
    count++;
  }
  return result;
}

/**
 * Sanitizes one metadata value; see {@link sanitizeAuditMetadata}.
 *
 * @param value - The value.
 * @returns The stored value.
 */
function sanitizeValue(value: unknown): AuditMetadataValue {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return cleanString(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_AUDIT_METADATA_LIST_LENGTH)
      .map((item: unknown) => cleanString(typeof item === 'string' ? item : jsonText(item)));
  }
  return cleanString(jsonText(value));
}

/**
 * Writes a value as JSON text; what JSON cannot write (a function) is empty.
 *
 * @param value - The value.
 * @returns Its JSON text.
 */
function jsonText(value: unknown): string {
  // Typed as a string, but undefined for a function or a symbol.
  const text: unknown = JSON.stringify(value);
  return typeof text === 'string' ? text : '';
}

/**
 * Redacts and cuts a metadata string.
 *
 * @param value - The string.
 * @returns The stored string.
 */
function cleanString(value: string): string {
  return cutToLength(secrets.redact(value), MAX_AUDIT_METADATA_STRING_LENGTH);
}

/**
 * The outcome and details of an action that threw.
 *
 * @remarks
 * 401, 403 and 429 are `denied` (who asked may not, or not now); any other
 * HTTP error, and any other error, is `failure`. The details are the HTTP
 * status and the error body's `code` when it has one, never its message.
 *
 * @param error - What the action threw.
 * @returns The outcome and its metadata.
 */
export function auditFailureOf(error: unknown): {
  outcome: AuditOutcome;
  metadata: Record<string, unknown>;
} {
  if (!(error instanceof HttpException)) return { outcome: 'failure', metadata: { status: 500 } };
  const status = error.getStatus();
  const body = error.getResponse();
  const code =
    typeof body === 'object' && 'code' in body && typeof body.code === 'string'
      ? body.code
      : undefined;
  return {
    outcome: status === 401 || status === 403 || status === 429 ? 'denied' : 'failure',
    metadata: { status, ...(code === undefined ? {} : { code }) },
  };
}

/**
 * Builds the actor of an API event from its stored columns.
 *
 * @param row - A stored event.
 * @returns The actor.
 */
function actorOf(row: Selectable<AuditEventsTable>): AuditActor {
  switch (row.actor_kind) {
    case 'user':
      return { kind: 'user', userId: row.actor_user_id ?? '', label: row.actor_label };
    case 'runner':
      return { kind: 'runner', sandboxId: row.actor_sandbox_id, sessionId: row.actor_session_id };
    case 'system':
      return { kind: 'system' };
    case 'anonymous':
      return { kind: 'anonymous' };
  }
}

/**
 * Builds an API event from a stored one.
 *
 * @param row - A stored event.
 * @returns The event.
 */
export function toAuditEvent(row: Selectable<AuditEventsTable>): AuditEvent {
  return {
    id: row.id,
    occurredAt: row.occurred_at.toISOString(),
    organizationId: row.organization_id,
    actor: actorOf(row),
    action: row.action,
    target: { kind: row.target_kind, id: row.target_id },
    outcome: row.outcome,
    ip: row.ip,
    userAgent: row.user_agent,
    metadata: row.metadata as AuditMetadata,
  };
}

/**
 * The stored form of a target id: a UUID in lower case, as Postgres writes
 * it (a path may spell it in capitals and still name the same row), so an
 * exact-match filter finds every event of the target; any other id
 * redacted and cut.
 *
 * @param id - The call site's target id.
 * @returns The stored id, or null.
 */
function targetIdOf(id: string | null): string | null {
  if (id === null || id === '') return null;
  if (IdSchema.safeParse(id).success) return id.toLowerCase();
  return cutToLength(secrets.redact(id), MAX_AUDIT_TARGET_ID_LENGTH);
}

/** The stored columns of an entry. */
type AuditRow = Omit<Selectable<AuditEventsTable>, 'id' | 'occurred_at' | 'metadata'> & {
  metadata: string;
};

/**
 * Builds the stored columns of an entry.
 *
 * @param entry - The action.
 * @returns The row.
 */
function rowOf(entry: AuditEntry): AuditRow {
  const { actor } = entry;
  return {
    organization_id: entry.organizationId ?? null,
    actor_kind: actor.kind,
    actor_user_id: actor.kind === 'user' ? actor.userId : null,
    actor_sandbox_id: actor.kind === 'runner' ? actor.sandboxId : null,
    actor_session_id: actor.kind === 'runner' ? (actor.sessionId ?? null) : null,
    actor_label:
      actor.kind === 'user' && actor.label != null ? cutToLength(actor.label, 320) : null,
    action: entry.action,
    target_kind: entry.target.kind,
    target_id: targetIdOf(entry.target.id),
    outcome: entry.outcome,
    ip: entry.origin?.ip ?? null,
    user_agent: entry.origin?.userAgent ?? null,
    metadata: JSON.stringify(sanitizeAuditMetadata(entry.metadata ?? {})),
    dedupe_key: null,
  };
}

/**
 * Writes an audit event with a connection or transaction, and throws when it
 * cannot.
 *
 * @remarks
 * The one place rows are inserted: `AuditService` uses it, and so does the
 * `reset-admin-password` command, which runs without the server.
 *
 * @param db - Connection or transaction.
 * @param entry - The action.
 * @returns Whether a row was written (false when skipped by `dedupe`).
 * @throws Error when the database refuses the row.
 */
export async function insertAuditEvent(db: DbOrTx, entry: AuditEntry): Promise<boolean> {
  const row = rowOf(entry);
  if (entry.dedupe === undefined) {
    await db.insertInto('audit_events').values(row).execute();
    return true;
  }
  const key = cutToLength(entry.dedupe.key, 256);
  const result = await sql`
    insert into audit_events (
      organization_id, actor_kind, actor_user_id, actor_sandbox_id, actor_session_id,
      actor_label, action, target_kind, target_id, outcome, ip, user_agent, metadata, dedupe_key
    )
    select ${row.organization_id}::uuid, ${row.actor_kind}, ${row.actor_user_id}::uuid,
      ${row.actor_sandbox_id}::uuid, ${row.actor_session_id}::uuid, ${row.actor_label},
      ${row.action}, ${row.target_kind}, ${row.target_id}, ${row.outcome}, ${row.ip},
      ${row.user_agent}, ${row.metadata}::jsonb, ${key}
    where not exists (
      select 1 from audit_events
      where dedupe_key = ${key} and action = ${row.action}
        and occurred_at > clock_timestamp() - make_interval(secs => ${entry.dedupe.windowSeconds})
    )
  `.execute(db);
  return Number(result.numAffectedRows ?? 0) > 0;
}
