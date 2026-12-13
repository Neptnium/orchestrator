import { isAgentAccountAgent, type AgentAccountAgent, type AgentAccountKind } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
import type { AgentAccountRow, SessionRow } from '../db/schema.js';

/** Identity and organization under which a session may use an account. */
export interface AgentAccountScope {
  userId: string;
  organizationId: string | null;
}

/**
 * Whether members other than an account's personal owner may use its kind.
 * @param kind - Account credential kind.
 * @param allowSandboxSharing - Organization policy.
 * @returns Whether granting or using shared access is allowed.
 */
export function mayShareAgentAccount(
  kind: AgentAccountKind,
  allowSandboxSharing: boolean,
): boolean {
  return kind === 'api_key' || allowSandboxSharing;
}

/**
 * Reads the current organization of a user for a project-less operation.
 * @param db - Database or transaction.
 * @param userId - Session user.
 * @returns The selected organization, if any.
 */
export async function accountScope(db: DbOrTx, userId: string): Promise<AgentAccountScope> {
  const user = await db
    .selectFrom('users')
    .select('current_organization_id')
    .where('id', '=', userId)
    .executeTakeFirst();
  return { userId, organizationId: user?.current_organization_id ?? null };
}

/**
 * Serializes access-changing mutations with new sandbox credential deliveries.
 * @param tx - Operation transaction.
 * @param organizationId - Scope (personal-only operations may have none).
 * @param write - Take the exclusive lock for an access mutation.
 */
export async function lockAccountPolicy(
  tx: Tx,
  organizationId: string | null,
  write = false,
): Promise<void> {
  if (organizationId === null) return;
  const query = tx.selectFrom('organizations').select('id').where('id', '=', organizationId);
  await (write ? query.forNoKeyUpdate() : query.forShare()).execute();
}

/**
 * Reads the available accounts, including independent per-user default flags.
 * @param db - Database or transaction.
 * @param scope - Membership and organization for the operation.
 * @param filter - Optional candidate ID or default-driver lookup.
 * @returns Authorized accounts, without opening their secrets.
 */
export async function usableAgentAccounts(
  db: DbOrTx,
  { userId, organizationId }: AgentAccountScope,
  filter?: { id: string } | { defaultFor: AgentAccountAgent },
): Promise<(AgentAccountRow & { is_default: boolean })[]> {
  const membership =
    organizationId === null
      ? undefined
      : await db
          .selectFrom('organization_members as membership')
          .innerJoin('organizations as org', 'org.id', 'membership.organization_id')
          .select('org.allow_sandbox_account_sharing')
          .where('membership.organization_id', '=', organizationId)
          .where('membership.user_id', '=', userId)
          .executeTakeFirst();
  let query = db
    .selectFrom('agent_accounts as account')
    .leftJoin('agent_account_defaults as preference', (join) =>
      join.onRef('preference.account_id', '=', 'account.id').on('preference.user_id', '=', userId),
    )
    .selectAll('account')
    .select(sql<boolean>`preference.account_id is not null`.as('is_default'))
    .where('account.removing', '=', false)
    .where((eb) => {
      const owned = eb.and([
        eb('account.user_id', '=', userId),
        organizationId === null || membership === undefined
          ? eb('account.organization_id', 'is', null)
          : eb.or([
              eb('account.organization_id', '=', organizationId),
              eb('account.organization_id', 'is', null),
            ]),
      ]);
      if (membership === undefined || organizationId === null) return owned;
      return eb.or([
        owned,
        eb.and([
          eb('account.organization_id', '=', organizationId),
          eb.or([
            eb('account.available_to_all', '=', true),
            eb.exists(
              eb
                .selectFrom('agent_account_grants as grant')
                .select('grant.account_id')
                .whereRef('grant.account_id', '=', 'account.id')
                .where('grant.organization_id', '=', organizationId)
                .where('grant.user_id', '=', userId),
            ),
          ]),
        ]),
      ]);
    });
  if (filter !== undefined) {
    query =
      'id' in filter
        ? query.where('account.id', '=', filter.id)
        : query.where('preference.agent', '=', filter.defaultFor);
  }
  const rows = await query.orderBy('account.created_at').orderBy('account.id').execute();
  return rows.filter(
    (row) =>
      row.user_id === userId ||
      mayShareAgentAccount(row.kind, membership?.allow_sandbox_account_sharing === true),
  );
}

/**
 * Resolves the selected account or the user's default for this driver.
 * @param db - Database or transaction.
 * @param scope - Session user and organization.
 * @param driver - Session agent.
 * @param accountId - An explicit selection, or undefined for the default.
 * @returns The account when the user may use it and it matches the driver.
 */
export async function resolveAgentAccount(
  db: DbOrTx,
  scope: AgentAccountScope,
  driver: string,
  accountId?: string,
): Promise<AgentAccountRow | undefined> {
  if (!isAgentAccountAgent(driver)) return undefined;
  const [account] = await usableAgentAccounts(
    db,
    scope,
    accountId === undefined ? { defaultFor: driver } : { id: accountId },
  );
  return account?.agent === driver ? account : undefined;
}

/**
 * Resolves the session's account, falling back to the receiver's default when
 * a handoff changed its owner. A revoked explicit selection remains invalid.
 * @param db - Database or transaction.
 * @param session - Current session's identity and saved choice.
 * @returns Resolved account and whether one was explicitly saved.
 */
export async function resolveSessionAgentAccount(
  db: DbOrTx,
  session: Pick<
    SessionRow,
    | 'owner_id'
    | 'driver'
    | 'agent_account_id'
    | 'agent_account_organization_id'
    | 'agent_account_selected_by'
  >,
): Promise<{ account: AgentAccountRow | undefined; selected: boolean; scope: AgentAccountScope }> {
  const scope =
    session.agent_account_organization_id === null
      ? await accountScope(db, session.owner_id)
      : { userId: session.owner_id, organizationId: session.agent_account_organization_id };
  if (session.owner_id === session.agent_account_selected_by) {
    const id = session.agent_account_id;
    return {
      account: id === null ? undefined : await resolveAgentAccount(db, scope, session.driver, id),
      selected: id !== null,
      scope,
    };
  }
  return { account: await resolveAgentAccount(db, scope, session.driver), selected: false, scope };
}
