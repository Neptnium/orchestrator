import { createHash, randomBytes } from 'node:crypto';
import { MAX_PENDING_SOURCE_CONTROL_STATES, SOURCE_CONTROL_STATE_PATTERN } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
import { type EnvironmentKeys, openFor, sealFor } from '../environment/environment-cipher.js';
import { EncryptionKeyMissingError, registerSecretForRedaction } from './source-control-secrets.js';

/*
 * The states of connection flows (docs/protocol.md, "Source control",
 * "States"): 256 random bits in base64url, of which only the SHA-256 is
 * stored, with the admin who started the flow, the provider, the base URL,
 * the organisation, the connection id and, for GitLab, the sealed PKCE
 * verifier. Single use: a callback consumes its state in the transaction
 * that reads it, before the provider is asked anything.
 */

/** How long a used or expired state is kept, so a replay reads `state_used`, in milliseconds. */
export const SOURCE_CONTROL_STATE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Thrown when an admin already has {@link MAX_PENDING_SOURCE_CONTROL_STATES} flows started. */
export class SourceControlStateLimitError extends Error {
  /** Builds the error. */
  constructor() {
    super(
      `At most ${MAX_PENDING_SOURCE_CONTROL_STATES} connection flows may be started and not finished`,
    );
    this.name = 'SourceControlStateLimitError';
  }
}

/** What a new state is bound to. */
export interface NewSourceControlState {
  /** The admin who starts the flow. */
  userId: string;
  /** The provider of the flow. */
  provider: string;
  /** The connection the flow is about (reserved for a new GitHub App). */
  connectionId: string;
  /** The provider's base URL. */
  baseUrl: string;
  /** GitHub organisation that will own the App; null for the admin's account or another provider. */
  organization: string | null;
  /** How long the state lives, in milliseconds. */
  ttlMs: number;
  /** A PKCE verifier to keep sealed with the state (GitLab); absent when none. */
  verifier?: string;
}

/** A state that was just stored. */
export interface StartedSourceControlState {
  /** The state, to put in the provider's URL; never stored. */
  state: string;
  /** When it expires, on the database's clock. */
  expiresAt: Date;
}

/** A state a callback consumed. */
export interface ConsumedSourceControlState {
  /** The admin who started the flow. */
  userId: string;
  provider: string;
  connectionId: string;
  baseUrl: string;
  organization: string | null;
  /** The PKCE verifier, opened; null when the flow kept none. */
  verifier: string | null;
}

/**
 * What a callback's state gave.
 *
 * @remarks
 * `ok`: consumed now. The others leave the state as it was:
 * `state_invalid` (none, malformed, never issued, or another provider's),
 * `admin_required` (no login, or another account than the one that started
 * it), `state_used` and `state_expired`.
 */
export type SourceControlStateOutcome =
  | { kind: 'ok'; state: ConsumedSourceControlState }
  | { kind: 'state_invalid' }
  | { kind: 'admin_required' | 'state_used' | 'state_expired'; connectionId: string };

/**
 * Returns the stored form of a state.
 *
 * @param state - The state.
 * @returns Its SHA-256.
 */
export function hashSourceControlState(state: string): Buffer {
  return createHash('sha256').update(state, 'utf8').digest();
}

/**
 * Builds the additional authenticated data of a state's verifier: bound to
 * that state's row.
 *
 * @param connectionId - Connection of the flow.
 * @param hash - SHA-256 of the state.
 * @returns The text the seal authenticates.
 */
function verifierData(connectionId: string, hash: Buffer): string {
  return `${connectionId}\0state_verifier:${hash.toString('hex')}`;
}

/**
 * Stores the state of a new flow.
 *
 * @remarks
 * Run it in the transaction that does the rest of the start. The admin's
 * flows are counted under a lock of that admin, so two starts at once
 * cannot both take the last place.
 *
 * @param tx - Open transaction.
 * @param keys - The server's keys (to seal a verifier).
 * @param input - What the state is bound to.
 * @returns The state and its expiry.
 * @throws SourceControlStateLimitError when the admin has too many flows started.
 * @throws EncryptionKeyMissingError when a verifier must be sealed without a key.
 */
export async function createSourceControlState(
  tx: Tx,
  keys: EnvironmentKeys,
  input: NewSourceControlState,
): Promise<StartedSourceControlState> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.source_control.states.${input.userId}`}, 0))`.execute(
    tx,
  );
  const pending = await tx
    .selectFrom('source_control_states')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('user_id', '=', input.userId)
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirstOrThrow();
  if (Number(pending.count) >= MAX_PENDING_SOURCE_CONTROL_STATES) {
    throw new SourceControlStateLimitError();
  }
  const state = randomBytes(32).toString('base64url');
  const hash = hashSourceControlState(state);
  let verifier: { sealed: Buffer; keyId: string } | null = null;
  if (input.verifier !== undefined) {
    registerSecretForRedaction(input.verifier);
    if (keys.current === null) throw new EncryptionKeyMissingError();
    verifier = sealFor(
      'source_control',
      keys.current,
      verifierData(input.connectionId, hash),
      input.verifier,
    );
  }
  const row = await tx
    .insertInto('source_control_states')
    .values({
      state_hash: hash,
      user_id: input.userId,
      provider: input.provider,
      connection_id: input.connectionId,
      base_url: input.baseUrl,
      organization: input.organization,
      verifier_sealed: verifier?.sealed ?? null,
      verifier_key_id: verifier?.keyId ?? null,
      expires_at: sql<Date>`now() + make_interval(secs => ${input.ttlMs / 1000})`,
    })
    .returning('expires_at')
    .executeTakeFirstOrThrow();
  return { state, expiresAt: row.expires_at };
}

/**
 * Consumes the state a provider sent back with a browser callback.
 *
 * @remarks
 * Run it in the transaction that acts on the flow, before the provider is
 * asked anything: the state is marked used in that transaction, so a reload
 * or a replay reads `state_used` and a code is never exchanged twice. Only
 * `ok` consumes the state; another account's attempt leaves it for the
 * admin who started the flow.
 *
 * @param tx - Open transaction.
 * @param keys - The server's keys (to open a verifier).
 * @param input - The state as received (any text), the provider of the
 *   callback, and the logged-in account (null without a login).
 * @returns What the state gave.
 * @throws SealedValueError when the verifier no longer opens (the key changed).
 */
export async function consumeSourceControlState(
  tx: Tx,
  keys: EnvironmentKeys,
  input: { state: string | undefined; provider: string; userId: string | null },
): Promise<SourceControlStateOutcome> {
  if (input.state === undefined || !SOURCE_CONTROL_STATE_PATTERN.test(input.state)) {
    return { kind: 'state_invalid' };
  }
  const hash = hashSourceControlState(input.state);
  const row = await tx
    .selectFrom('source_control_states')
    .selectAll()
    .select(sql<boolean>`expires_at <= now()`.as('expired'))
    .where('state_hash', '=', hash)
    .forUpdate()
    .executeTakeFirst();
  if (row?.provider !== input.provider) return { kind: 'state_invalid' };
  const connectionId = row.connection_id;
  if (input.userId === null || input.userId !== row.user_id) {
    return { kind: 'admin_required', connectionId };
  }
  if (row.used_at !== null) return { kind: 'state_used', connectionId };
  if (row.expired) return { kind: 'state_expired', connectionId };
  await tx
    .updateTable('source_control_states')
    .set({ used_at: sql<Date>`now()` })
    .where('state_hash', '=', hash)
    .execute();
  let verifier: string | null = null;
  if (row.verifier_sealed !== null && row.verifier_key_id !== null) {
    verifier = openFor('source_control', keys, verifierData(connectionId, hash), {
      sealed: row.verifier_sealed,
      keyId: row.verifier_key_id,
    });
    registerSecretForRedaction(verifier);
  }
  return {
    kind: 'ok',
    state: {
      userId: row.user_id,
      provider: row.provider,
      connectionId,
      baseUrl: row.base_url,
      organization: row.organization,
      verifier,
    },
  };
}

/**
 * Deletes the open flows of a connection (its removal).
 *
 * @param db - Connection or transaction.
 * @param connectionId - Connection id.
 */
export async function deleteSourceControlStates(db: DbOrTx, connectionId: string): Promise<void> {
  await db.deleteFrom('source_control_states').where('connection_id', '=', connectionId).execute();
}

/**
 * Deletes the states that expired more than
 * {@link SOURCE_CONTROL_STATE_RETENTION_MS} ago.
 *
 * @param db - Connection or transaction.
 * @returns How many were deleted.
 */
export async function pruneSourceControlStates(db: DbOrTx): Promise<number> {
  const result = await db
    .deleteFrom('source_control_states')
    .where(
      'expires_at',
      '<',
      sql<Date>`now() - make_interval(secs => ${SOURCE_CONTROL_STATE_RETENTION_MS / 1000})`,
    )
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}
