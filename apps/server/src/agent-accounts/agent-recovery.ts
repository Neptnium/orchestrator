import {
  AgentLoginAgentSchema,
  isAgentAuthError,
  isAllowed,
  parseSessionEvent,
  type AgentRecovery,
  type Me,
} from '@app/protocol';
import { sql } from 'kysely';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { organizationActor } from '../organizations/organization-access.js';
import { resolveSessionAgentAccount } from './agent-account-access.js';
import { accountStatus } from './agent-accounts.service.js';

/**
 * Finds the latest failed authentication turn and its source prompt.
 * @param db - Connection or transaction holding the session lock.
 * @param sessionId - Session containing the turn.
 * @param turnId - Requested failed turn.
 * @returns The persisted prompt and failure boundary, or null if superseded.
 */
export async function findAgentRecovery(db: DbOrTx, sessionId: string, turnId: string) {
  const events = db.selectFrom('session_events').where('session_id', '=', sessionId);
  const completed = await events
    .selectAll()
    .where('type', '=', 'turn.completed')
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (completed === undefined) return null;
  const end = parseSessionEvent({ ...completed, ts: completed.created_at.toISOString() });
  if (
    end.type !== 'turn.completed' ||
    end.payload.turnId !== turnId ||
    end.payload.stopReason !== 'error'
  )
    return null;

  const started = await events
    .selectAll()
    .where('type', '=', 'turn.started')
    .where('seq', '<', end.seq)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (started === undefined) return null;
  const start = parseSessionEvent({ ...started, ts: started.created_at.toISOString() });
  if (start.type !== 'turn.started' || start.payload.turnId !== turnId) return null;
  const commandId = start.payload.commandId;
  if (commandId === undefined) return null;

  const errors = await events
    .selectAll()
    .where('seq', '>', start.seq)
    .where('seq', '<', end.seq)
    .where('type', '=', 'agent.error')
    .where(sql<string>`payload->>'turnId'`, '=', turnId)
    .orderBy('seq', 'desc')
    .execute();
  const failure = errors.find((event) => {
    const parsed = parseSessionEvent({ ...event, ts: event.created_at.toISOString() });
    return parsed.type === 'agent.error' && isAgentAuthError(parsed.payload.code);
  });
  if (failure === undefined) return null;

  const message = await events
    .selectAll()
    .where('type', '=', 'user.message')
    .where('seq', '<', start.seq)
    .where(sql<string>`payload->>'commandId'`, '=', commandId)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (message === undefined) return null;
  const prompt = parseSessionEvent({ ...message, ts: message.created_at.toISOString() });
  if (prompt.type !== 'user.message' || prompt.payload.source !== undefined) return null;
  const next = await events
    .select('seq')
    .where('type', '=', 'turn.started')
    .where('seq', '>', end.seq)
    .limit(1)
    .executeTakeFirst();
  return {
    prompt: prompt.payload,
    failureAt: failure.created_at,
    failureSeq: failure.seq,
    newerTurnStarted: next !== undefined,
  };
}

/**
 * Resolves the selected account's recovery status without exposing its credential.
 * @param db - Database or transaction.
 * @param session - Current session row.
 * @param viewer - Authenticated session member.
 * @param failure - Time and sequence of the agent's authentication error.
 * @param keys - Server credential sealing keys.
 * @returns The visible label, connectivity and allowed sign-in action, or null for unmanaged credentials.
 */
export async function recoveryAccount(
  db: DbOrTx,
  session: SessionRow,
  viewer: Pick<Me, 'id' | 'admin'>,
  failure: { failureAt: Date; failureSeq: number },
  keys: AppConfig['environmentKeys'],
): Promise<Omit<NonNullable<AgentRecovery>, 'canRetry' | 'retryCommandId'> | null> {
  const { account } = await resolveSessionAgentAccount(db, session);
  if (account === undefined) return null;
  const organizationId = account.organization_id;
  const owner =
    account.user_id === null && organizationId !== null
      ? await db
          .selectFrom('organizations')
          .select('name')
          .where('id', '=', organizationId)
          .executeTakeFirst()
      : account.user_id === null
        ? undefined
        : await db
            .selectFrom('users')
            .select(sql<string>`coalesce(display_name, split_part(email, '@', 1))`.as('name'))
            .where('id', '=', account.user_id)
            .executeTakeFirst();
  const canManage =
    organizationId === null
      ? account.user_id === viewer.id
      : isAllowed(await organizationActor(db, organizationId, viewer), 'agent_accounts.manage');
  const loginAgent = AgentLoginAgentSchema.safeParse(account.agent);
  const ready = accountStatus(account, keys) === 'ready';
  return {
    label: account.label,
    ownerName: owner?.name ?? null,
    connected:
      ready &&
      ((account.last_sign_in_at !== null && account.last_sign_in_at > failure.failureAt) ||
        session.agent_account_selection_seq > failure.failureSeq),
    signIn:
      canManage && account.kind === 'cli_login' && loginAgent.success
        ? { agent: loginAgent.data, accountId: account.id, organizationId }
        : null,
  };
}
