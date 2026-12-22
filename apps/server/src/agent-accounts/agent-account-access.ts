import { hasAcceptedHandoff } from '../sessions/handoff/fence.js';
import {
  agentAccountUsesGateway,
  isAgentAccountAgent,
  usesModelProvider,
  type AgentAccountAgent,
  type AgentKeyProvider,
} from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
import type { AgentAccountRow, SessionRow } from '../db/schema.js';
import { isEnvironmentAgentAccount, preferredEnvironmentAccount } from './environment-accounts.js';

/** Identity and organization under which a session may use an account. */
export interface AgentAccountScope {
  userId: string;
  organizationId: string | null;
}

/**
 * Whether members other than an account's personal owner may use its kind.
 * @param account - Account agent and credential kind.
 * @param allowSandboxSharing - Organization policy.
 * @returns Whether granting or using shared access is allowed.
 */
export function mayShareAgentAccount(
  account: Pick<AgentAccountRow, 'agent' | 'kind'>,
  allowSandboxSharing: boolean,
): boolean {
  return agentAccountUsesGateway(account) || allowSandboxSharing;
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
 * Serializes removal across organizations before any organization or account lock.
 * @param tx - Transaction retiring accounts or erasing their owner.
 */
export async function lockAgentAccountRemoval(tx: Tx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext('agent_accounts.removal'))`.execute(tx);
}

/**
 * Keeps a credential-bearing account live for the duration of a delivery transaction.
 * @param tx - Delivery transaction.
 * @param accountId - Account chosen for delivery.
 * @returns Whether the account is still active after taking the lock.
 */
export async function lockActiveAgentAccount(tx: Tx, accountId: string): Promise<boolean> {
  const row = await tx
    .selectFrom('agent_accounts')
    .select('id')
    .where('id', '=', accountId)
    .where('removing', '=', false)
    .forShare()
    .executeTakeFirst();
  return row !== undefined;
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
      join
        .onRef('preference.agent', '=', 'account.agent')
        .onRef('preference.provider', 'is not distinct from', 'account.provider')
        .on('preference.user_id', '=', userId),
    )
    .selectAll('account')
    .select('preference.account_id as preferred_account_id')
    .where('account.removing', '=', false)
    .where((eb) => {
      const owned = eb('account.user_id', '=', userId);
      if (membership === undefined || organizationId === null) return owned;
      return eb.or([
        owned,
        eb.and([
          eb.or([
            eb('account.organization_id', '=', organizationId),
            eb.exists(
              eb
                .selectFrom('organization_members as owner_membership')
                .innerJoin('users as sharing_owner', 'sharing_owner.id', 'owner_membership.user_id')
                .select('owner_membership.user_id')
                .whereRef('owner_membership.user_id', '=', 'account.user_id')
                .where('owner_membership.organization_id', '=', organizationId)
                .where('sharing_owner.disabled_at', 'is', null),
            ),
          ]),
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
        : query.where('account.agent', '=', filter.defaultFor);
  }
  const available = (
    await query.orderBy('account.created_at').orderBy('account.id').execute()
  ).filter(
    (row) =>
      row.user_id === userId ||
      // An account imported from the server's environment serves every
      // member, as the variable did, whatever the sharing switch says.
      isEnvironmentAgentAccount(row.id) ||
      mayShareAgentAccount(row, membership?.allow_sandbox_account_sharing === true),
  );
  const ids = new Set(available.map(({ id }) => id));
  const fallback = new Map(
    available
      .filter((row) => row.user_id === userId && (row.kind !== 'cli_login' || row.signed_in))
      .map((row) => [row.preferred_account_id, row.id]),
  );
  const accounts = available.map(({ preferred_account_id: preferred, ...row }) => ({
    ...row,
    is_default:
      preferred === row.id ||
      (preferred !== null && !ids.has(preferred) && fallback.get(preferred) === row.id),
  }));
  // A read of one account says nothing about the member's default.
  if (filter !== undefined && 'id' in filter) return accounts;
  // The accounts imported from the server's environment are the default of a
  // member who has none of their own, for each agent and vendor: what the
  // environment's credential was for a session without an account.
  for (const account of accounts) {
    if (!isEnvironmentAgentAccount(account.id)) continue;
    const same = accounts.filter(
      ({ agent, provider }) => agent === account.agent && provider === account.provider,
    );
    if (same.some(({ is_default }) => is_default)) continue;
    const preferred = preferredEnvironmentAccount(same);
    if (preferred !== undefined) preferred.is_default = true;
  }
  return accounts;
}

/**
 * Resolves the selected account or the user's default for this driver.
 * @param db - Database or transaction.
 * @param scope - Session user and organization.
 * @param driver - Session agent.
 * @param accountId - An explicit selection, or undefined for the default.
 * @param provider - Required model provider when the driver supports several.
 * @returns The account when the user may use it and it matches the driver.
 */
export async function resolveAgentAccount(
  db: DbOrTx,
  scope: AgentAccountScope,
  driver: string,
  accountId?: string,
  provider?: AgentKeyProvider | null,
): Promise<AgentAccountRow | undefined> {
  if (!isAgentAccountAgent(driver)) return undefined;
  const accounts = await usableAgentAccounts(
    db,
    scope,
    accountId === undefined ? { defaultFor: driver } : { id: accountId },
  );
  return accounts.find(
    (account) =>
      account.agent === driver &&
      (provider === undefined || account.provider === provider) &&
      (accountId !== undefined || account.is_default),
  );
}

/**
 * Finds the account that stands in for the server's environment credential:
 * what a session whose owner chose "no account" used before the import.
 * @param db - Connection or transaction.
 * @param scope - Organization and member of the session.
 * @param driver - The session's driver.
 * @param provider - Vendor of a driver that chooses one per session; null otherwise.
 * @returns The imported account, or undefined when none serves this driver.
 */
async function environmentAgentAccount(
  db: DbOrTx,
  scope: AgentAccountScope,
  driver: string,
  provider: AgentKeyProvider | null,
): Promise<AgentAccountRow | undefined> {
  if (!isAgentAccountAgent(driver)) return undefined;
  const accounts = await usableAgentAccounts(db, scope, { defaultFor: driver });
  return preferredEnvironmentAccount(
    accounts.filter((account) => account.agent === driver && account.provider === provider),
  );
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
    | 'model_gateway_api'
    | 'agent_account_id'
    | 'agent_account_organization_id'
    | 'agent_account_selected_by'
  > & { id?: string },
): Promise<{ account: AgentAccountRow | undefined; selected: boolean; scope: AgentAccountScope }> {
  const scope =
    session.agent_account_organization_id === null
      ? await accountScope(db, session.owner_id)
      : { userId: session.owner_id, organizationId: session.agent_account_organization_id };
  const provider =
    isAgentAccountAgent(session.driver) && usesModelProvider(session.driver)
      ? session.model_gateway_api
      : null;
  if (session.id !== undefined && (await hasAcceptedHandoff(db, session.id))) {
    const id = session.agent_account_id;
    const account =
      id === null ? undefined : await resolveAgentAccount(db, scope, session.driver, id, provider);
    return {
      account: account?.user_id === session.owner_id ? account : undefined,
      selected: id !== null || session.driver !== 'fake',
      scope,
    };
  }
  if (session.owner_id === session.agent_account_selected_by) {
    const id = session.agent_account_id;
    return {
      account:
        id === null
          ? await environmentAgentAccount(db, scope, session.driver, provider)
          : await resolveAgentAccount(db, scope, session.driver, id, provider),
      selected: id !== null,
      scope,
    };
  }
  return {
    account: await resolveAgentAccount(db, scope, session.driver, undefined, provider),
    selected: false,
    scope,
  };
}
