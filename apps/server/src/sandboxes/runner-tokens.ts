import {
  RunnerTokenScopeSchema,
  type RunnerAuthErrorCode,
  type RunnerTokenScope,
  type SandboxStatus,
} from '@app/protocol';
import type { DbOrTx, Tx } from '../db/database.js';
import type { SandboxRow } from '../db/schema.js';

/** Sandbox statuses in which a runner may authenticate. */
export const RUNNER_STATUSES = [
  'starting',
  'running',
  'idle_stopping',
  'stopping',
] as const satisfies readonly SandboxStatus[];

/**
 * What a runner token was issued for, as stored with its hash
 * (`runner_tokens`). A connection keeps it, and it is checked again in
 * Postgres at each use: the sandbox's generation may have moved on since.
 */
export interface RunnerGrant {
  /** The token's sandbox. */
  readonly sandboxId: string;
  /** The sandbox generation the token was issued for. */
  readonly generation: number;
  /** What the token allows. */
  readonly scopes: readonly RunnerTokenScope[];
  /**
   * The WebSocket connection using the token, once its hello was recorded
   * (`sandboxes.runner_connection_id`); absent for HTTP requests and before
   * the hello. A connection whose id is no longer the recorded one was
   * replaced by a newer connection, possibly on another server.
   */
  readonly connectionId?: string;
}

/**
 * Why a grant no longer holds: a {@link RunnerAuthErrorCode}, or `replaced`
 * for a WebSocket connection a newer one of the same sandbox replaced (on
 * any server). A replaced connection is closed without an error message:
 * its runner already uses the newer one.
 */
export type RunnerGrantRefusal = RunnerAuthErrorCode | 'replaced';

/** The answer to a runner token presented for one use. */
export type RunnerAuthorization =
  | {
      /** The token is valid, from its sandbox's address, with the scope asked. */
      readonly ok: true;
      /** The token's sandbox. */
      readonly sandbox: SandboxRow;
      /** What the token was issued for. */
      readonly grant: RunnerGrant;
    }
  | {
      /** The token is refused. */
      readonly ok: false;
      /** Why: the code to answer. */
      readonly code: RunnerAuthErrorCode;
    };

/**
 * Reads the bearer token of an `Authorization` header.
 *
 * @param header - The header, if any.
 * @returns The token, or an empty string when there is none.
 */
export function bearerToken(header: string | undefined): string {
  return header?.startsWith('Bearer ') === true ? header.slice('Bearer '.length).trim() : '';
}

/**
 * Reads stored scopes.
 *
 * @param stored - The `scopes` column.
 * @returns The scopes this server knows; an unknown name grants nothing.
 */
export function parseScopes(stored: readonly string[]): RunnerTokenScope[] {
  return stored.flatMap((scope) => {
    const parsed = RunnerTokenScopeSchema.safeParse(scope);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Tells why a grant no longer holds for its sandbox's row.
 *
 * @param sandbox - The row's generation and status, or undefined when the
 *   sandbox was deleted.
 * @param grant - The grant to check.
 * @returns `token_superseded` when the sandbox moved to another generation,
 *   `unauthorized` when it is gone or no longer accepts runners, null when
 *   the grant holds.
 */
export function grantRefusal(
  sandbox: { generation: number; status: SandboxStatus } | undefined,
  grant: Pick<RunnerGrant, 'generation'>,
): RunnerAuthErrorCode | null {
  if (sandbox === undefined) return 'unauthorized';
  if (sandbox.generation !== grant.generation) return 'token_superseded';
  if (!(RUNNER_STATUSES as readonly SandboxStatus[]).includes(sandbox.status)) {
    return 'unauthorized';
  }
  return null;
}

/**
 * Tells whether a connection's grant was replaced by a newer connection.
 *
 * @remarks
 * The recorded id is the latest hello's, kept when that connection
 * disconnects or its server is released: only the next hello replaces it.
 * Null only before the first hello since the upgrade that added it.
 *
 * @param sandbox - The row's recorded connection.
 * @param grant - The grant to check.
 * @returns `replaced` when the grant names a connection and another one is
 *   recorded, else null (an HTTP request, or no connection recorded).
 */
export function connectionRefusal(
  sandbox: { runner_connection_id: string | null } | undefined,
  grant: Pick<RunnerGrant, 'connectionId'>,
): 'replaced' | null {
  const recorded = sandbox?.runner_connection_id ?? null;
  if (grant.connectionId === undefined || recorded === null) return null;
  return recorded === grant.connectionId ? null : 'replaced';
}

/**
 * Checks in Postgres that a grant still holds.
 *
 * @remarks
 * With `lock`, the tokens of the grant's generation are locked `FOR SHARE`
 * until the transaction ends, then the sandbox row is read. A transaction
 * that ends or deletes the sandbox locks its tokens `FOR UPDATE` first
 * ({@link lockRunnerTokens}), which conflicts: it waits for what the caller
 * writes, or the caller waits for it and then reads the new generation. So
 * nothing the caller writes or sends after a successful check commits after
 * the sandbox ended. Only those two lock the token rows: the sandbox row
 * itself is not locked, so liveness updates and the commands stored for the
 * sandbox (whose foreign key reads its row) never wait for a runner's write.
 * Take it before any lock on a session of the grant's sandbox. Only a lock
 * in another sandbox may come first (a review submission locks its worker):
 * the end of this sandbox does not need it, so it never waits for it.
 *
 * A hello also locks the tokens `FOR UPDATE` when it records its connection
 * (`SandboxesService.runnerConnected`): a connection it replaced, on any
 * server, either wrote before it or is refused (`replaced`) after it.
 *
 * @param db - Connection, or the transaction that writes for the grant.
 * @param grant - The grant to check.
 * @param lock - Whether to lock the grant's tokens (needs a transaction).
 * @returns The refusal, or null when the grant holds.
 */
export async function checkRunnerGrant(
  db: DbOrTx,
  grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'>,
  lock = false,
): Promise<RunnerGrantRefusal | null> {
  if (lock) {
    await db
      .selectFrom('runner_tokens')
      .select('token_hash')
      .where('sandbox_id', '=', grant.sandboxId)
      .where('generation', '=', grant.generation)
      .forShare()
      .execute();
  }
  // A statement of its own: it sees a change of generation committed while
  // the lock above waited.
  const sandbox = await db
    .selectFrom('sandboxes')
    .select(['generation', 'status', 'runner_connection_id'])
    .where('id', '=', grant.sandboxId)
    .executeTakeFirst();
  return grantRefusal(sandbox, grant) ?? connectionRefusal(sandbox, grant);
}

/**
 * Locks every token of a sandbox for a transaction that may end or delete
 * it: it waits for the runner writes in progress (see
 * {@link checkRunnerGrant}), and those that come after wait for it.
 *
 * @remarks
 * Take it after the sandbox row's lock and before any session lock, the
 * order every lifecycle transaction follows; a runner write takes its token
 * lock before its own sandbox's sessions.
 *
 * @param tx - Open transaction.
 * @param sandboxId - Sandbox.
 */
export async function lockRunnerTokens(tx: Tx, sandboxId: string): Promise<void> {
  await tx
    .selectFrom('runner_tokens')
    .select('token_hash')
    .where('sandbox_id', '=', sandboxId)
    .forUpdate()
    .execute();
}
