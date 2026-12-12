import {
  RunnerTokenScopeSchema,
  type RunnerAuthErrorCode,
  type RunnerTokenScope,
  type SandboxStatus,
} from '@app/protocol';
import type { DbOrTx } from '../db/database.js';
import type { SandboxRow } from '../db/schema.js';

/** Sandbox statuses in which a runner may authenticate. */
export const RUNNER_STATUSES = [
  'starting',
  'running',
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
}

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
 * Checks in Postgres that a grant still holds.
 *
 * @remarks
 * With `lock`, the sandbox row is locked `FOR KEY SHARE` until the
 * transaction ends. A lifecycle change that ends the sandbox first locks it
 * `FOR UPDATE` (`SandboxesService`), which conflicts: it waits for what
 * the caller writes, and a change committed while this waited is seen,
 * since a locking read re-reads the newest row. So nothing the caller writes
 * after a successful check commits after the sandbox ended. Ordinary
 * updates of the row (liveness, `FOR NO KEY UPDATE`) do not conflict, so
 * they never queue behind a slow write. Take it before any session lock:
 * lifecycle code locks the sandbox first.
 *
 * @param db - Connection, or the transaction that writes for the grant.
 * @param grant - The grant to check.
 * @param lock - Whether to lock the sandbox row (needs a transaction).
 * @returns The refusal, or null when the grant holds.
 */
export async function checkRunnerGrant(
  db: DbOrTx,
  grant: Pick<RunnerGrant, 'sandboxId' | 'generation'>,
  lock = false,
): Promise<RunnerAuthErrorCode | null> {
  const query = db
    .selectFrom('sandboxes')
    .select(['generation', 'status'])
    .where('id', '=', grant.sandboxId);
  const sandbox = await (lock ? query.forKeyShare() : query).executeTakeFirst();
  return grantRefusal(sandbox, grant);
}
