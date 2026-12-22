import {
  type AgentAccountAgent,
  type AgentAccountKind,
  type AgentKeyProvider,
  classifyAgentSecret,
} from '@app/protocol';
import { sql } from 'kysely';
import { insertAuditEvent, SYSTEM_ACTOR } from '../audit/audit-record.js';
import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import type { Db, DbOrTx } from '../db/database.js';
import type { SealedValue } from '../environment/environment-cipher.js';

/**
 * Longest wait for a lock of the import, in milliseconds: another server's
 * import takes milliseconds. The same bounds as the import of the settings.
 */
export const AGENT_ACCOUNTS_IMPORT_LOCK_TIMEOUT_MS = 5000;

/** Longest run of one statement of the import, in milliseconds. */
export const AGENT_ACCOUNTS_IMPORT_STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Name under which `installation_settings_imports` records that the agent
 * credentials of the environment were imported: from then on the variables
 * are ignored, whether or not the accounts still exist.
 */
export const ENVIRONMENT_AGENT_ACCOUNTS_AREA = 'agents.credentials';

/**
 * Ids of the organization accounts the import creates, one per credential
 * and agent it serves. Fixed, so that every server of an installation, and
 * every later start, recognises them without a column of their own.
 */
export const ENVIRONMENT_AGENT_ACCOUNT_IDS = {
  claudeToken: '00000000-0000-4000-8000-0000000000c1',
  anthropicClaude: '00000000-0000-4000-8000-0000000000a1',
  anthropicOpencode: '00000000-0000-4000-8000-0000000000a2',
  anthropicAider: '00000000-0000-4000-8000-0000000000a3',
  openaiCodex: '00000000-0000-4000-8000-0000000000b1',
  openaiOpencode: '00000000-0000-4000-8000-0000000000b2',
  openaiAider: '00000000-0000-4000-8000-0000000000b3',
} as const;

type Credentials = AppConfig['agentCredentials'];

interface EnvironmentAccount {
  id: string;
  /** The environment variable the account replaces. */
  variable: 'CLAUDE_CODE_OAUTH_TOKEN' | 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY';
  agent: AgentAccountAgent;
  kind: AgentAccountKind;
  provider: AgentKeyProvider | null;
  label: string;
  value: (credentials: Credentials) => string | null;
}

const ANTHROPIC_LABEL = 'Anthropic API key (from the server environment)';
const OPENAI_LABEL = 'OpenAI API key (from the server environment)';

/**
 * What each variable served, as accounts: the Claude subscription token for
 * `claude-code`; an API key for the agent of its vendor and for the agents
 * that choose their vendor per session.
 */
const ENVIRONMENT_ACCOUNTS: readonly EnvironmentAccount[] = [
  {
    id: ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken,
    variable: 'CLAUDE_CODE_OAUTH_TOKEN',
    agent: 'claude-code',
    kind: 'oauth_token',
    provider: null,
    label: 'Claude subscription (from the server environment)',
    value: ({ claudeCodeOauthToken }) => claudeCodeOauthToken,
  },
  ...(
    [
      [ENVIRONMENT_AGENT_ACCOUNT_IDS.anthropicClaude, 'claude-code', null],
      [ENVIRONMENT_AGENT_ACCOUNT_IDS.anthropicOpencode, 'opencode', 'anthropic'],
      [ENVIRONMENT_AGENT_ACCOUNT_IDS.anthropicAider, 'aider', 'anthropic'],
    ] as const
  ).map(([id, agent, provider]): EnvironmentAccount => ({
    id,
    variable: 'ANTHROPIC_API_KEY',
    agent,
    kind: 'api_key',
    provider,
    label: ANTHROPIC_LABEL,
    value: ({ anthropicApiKey }) => anthropicApiKey,
  })),
  ...(
    [
      [ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiCodex, 'codex', null],
      [ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiOpencode, 'opencode', 'openai'],
      [ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiAider, 'aider', 'openai'],
    ] as const
  ).map(([id, agent, provider]): EnvironmentAccount => ({
    id,
    variable: 'OPENAI_API_KEY',
    agent,
    kind: 'api_key',
    provider,
    label: OPENAI_LABEL,
    value: ({ openaiApiKey }) => openaiApiKey,
  })),
];

const ENVIRONMENT_IDS: ReadonlySet<string> = new Set(Object.values(ENVIRONMENT_AGENT_ACCOUNT_IDS));

/**
 * Tells whether an account is one the import of the environment created.
 * @param accountId - An account id.
 * @returns True for one of {@link ENVIRONMENT_AGENT_ACCOUNT_IDS}.
 */
export function isEnvironmentAgentAccount(accountId: string): boolean {
  return ENVIRONMENT_IDS.has(accountId);
}

/** No credential of the environment: what counts once they are imported. */
const NO_ENVIRONMENT_CREDENTIALS: Readonly<Credentials> = Object.freeze({
  claudeCodeOauthToken: null,
  anthropicApiKey: null,
  openaiApiKey: null,
});

/**
 * Returns the agent credentials of the environment that still count: the
 * configuration's until they are imported as organization accounts, none
 * from then on.
 *
 * @remarks
 * Decided from Postgres at each call, so every server of an installation
 * agrees: one that did not run the import itself (it started before the
 * first account existed) still has the variables in its configuration.
 * Call it before reading the accounts: read after them, an import finishing
 * in between would show no account and then the marker.
 *
 * @param db - Connection or transaction.
 * @param config - The server's configuration.
 * @returns The credentials to fall back to.
 */
export async function environmentAgentCredentialsInUse(
  db: DbOrTx,
  config: Pick<AppConfig, 'agentCredentials'>,
): Promise<Readonly<Credentials>> {
  return (await environmentAgentAccountsImported(db))
    ? NO_ENVIRONMENT_CREDENTIALS
    : config.agentCredentials;
}

/**
 * Picks, among accounts of one agent and vendor, the imported account that
 * stands in for the environment: the API key before the subscription token,
 * as the variables did (with a key, sessions used the model gateway and the
 * token was not served).
 * @param accounts - Accounts of one agent and vendor.
 * @returns The imported account to use, or undefined when there is none.
 */
export function preferredEnvironmentAccount<Account extends { id: string; kind: AgentAccountKind }>(
  accounts: readonly Account[],
): Account | undefined {
  const imported = accounts.filter(({ id }) => isEnvironmentAgentAccount(id));
  return imported.find(({ kind }) => kind === 'api_key') ?? imported[0];
}

/**
 * Tells whether the agent credentials of the environment were imported as
 * organization accounts ({@link ENVIRONMENT_AGENT_ACCOUNTS_AREA}).
 *
 * @remarks
 * Read from Postgres, so a server that did not run the import itself stops
 * serving the variables at the same moment as the one that did.
 *
 * @param db - Connection or transaction.
 * @returns True once the import ran.
 */
export async function environmentAgentAccountsImported(db: DbOrTx): Promise<boolean> {
  const row = await db
    .selectFrom('installation_settings_imports')
    .select('area')
    .where('area', '=', ENVIRONMENT_AGENT_ACCOUNTS_AREA)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Imports the agent credentials of the server's environment
 * (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) as
 * organization accounts, once.
 *
 * @remarks
 * Each credential becomes one sealed account per agent it served, owned by
 * the organization and open to every member, with a fixed id. A session
 * without an account then uses it as it used the variable
 * (`usableAgentAccounts`), and its use is attributed to an account an
 * administrator can see, rename, replace or remove.
 *
 * - Without an encryption key nothing can be sealed: nothing is imported,
 *   the variables keep working, and a warning says what is missing.
 * - Before the first account exists there is no organization to own the
 *   accounts: the variables keep working and the next start imports.
 * - Once imported, the variables are ignored for good, and the server never
 *   touches the operator's secrets file. A variable still set is reported
 *   at each start; removing an imported account does not bring it back.
 *   Nothing is kept in memory for that: every reader of these credentials
 *   asks {@link environmentAgentCredentialsInUse}, which reads the marker in
 *   Postgres, so all the servers of an installation agree.
 *
 * Messages and audit events name variables and accounts, never a value.
 * @param input - Database, configuration, logger, and the sealing of an
 *   account's secret.
 * @throws Error when the database refuses a statement or a lock is not
 *   granted in time (the transaction sets its own lock and statement
 *   timeouts); nothing is written then, and the variables keep working.
 */
export async function importEnvironmentAgentAccounts(input: {
  db: Db;
  config: AppConfig;
  logger: Pick<JsonLogger, 'info' | 'warn'>;
  seal: (accountId: string, value: string) => SealedValue;
  /** Longest wait for a lock, in milliseconds; `AGENT_ACCOUNTS_IMPORT_LOCK_TIMEOUT_MS` by default. */
  lockTimeoutMs?: number;
  /** Longest run of one statement, in milliseconds; `AGENT_ACCOUNTS_IMPORT_STATEMENT_TIMEOUT_MS` by default. */
  statementTimeoutMs?: number;
}): Promise<void> {
  const { db, config, logger } = input;
  const credentials = config.agentCredentials;
  const present = ENVIRONMENT_ACCOUNTS.flatMap((account) => {
    const value = account.value(credentials);
    return value === null ? [] : [{ ...account, secret: value }];
  });
  const variables = [...new Set(present.map(({ variable }) => variable))];
  // No variable: nothing to import, and nothing of the environment to ignore.
  if (present.length === 0) return;
  const outcome = await db.transaction().execute(async (tx) => {
    // The pool sets no timeout, and this runs before the server listens:
    // every statement here, the first read of the marker included, fails
    // rather than wait for a session that keeps a lock.
    await sql`
      select set_config('lock_timeout', ${String(input.lockTimeoutMs ?? AGENT_ACCOUNTS_IMPORT_LOCK_TIMEOUT_MS)}, true),
        set_config('statement_timeout', ${String(input.statementTimeoutMs ?? AGENT_ACCOUNTS_IMPORT_STATEMENT_TIMEOUT_MS)}, true)
    `.execute(tx);
    if (await environmentAgentAccountsImported(tx)) return 'ignored' as const;
    if (config.environmentKeys.current === null) return 'no_key' as const;
    await sql`
      select pg_advisory_xact_lock(hashtextextended(${ENVIRONMENT_AGENT_ACCOUNTS_AREA}, 0))
    `.execute(tx);
    // Another server of the installation imported them meanwhile.
    if (await environmentAgentAccountsImported(tx)) return 'imported' as const;
    const organization = await tx
      .selectFrom('organizations')
      .select('id')
      .where('is_default', '=', true)
      .executeTakeFirst();
    if (organization === undefined) return 'no_organization' as const;
    for (const account of present) {
      const sealed = input.seal(account.id, account.secret);
      const format = classifyAgentSecret(account.agent, account.secret);
      await tx
        .insertInto('agent_accounts')
        .values({
          id: account.id,
          user_id: null,
          organization_id: organization.id,
          available_to_all: true,
          agent: account.agent,
          kind: account.kind,
          provider: account.provider,
          label: account.label,
          sealed: sealed.sealed,
          key_id: sealed.keyId,
          hint: `${format?.prefix ?? ''}…${account.secret.trim().slice(-4)}`,
        })
        .execute();
      await insertAuditEvent(tx, {
        action: 'agent_account.create',
        actor: SYSTEM_ACTOR,
        target: { kind: 'agent_account', id: account.id },
        outcome: 'success',
        organizationId: organization.id,
        metadata: { agent: account.agent, kind: account.kind, importedFrom: account.variable },
      });
    }
    await tx
      .insertInto('installation_settings_imports')
      .values({ area: ENVIRONMENT_AGENT_ACCOUNTS_AREA })
      .execute();
    return 'done' as const;
  });
  if (outcome === 'ignored') {
    logger.warn(
      'agent credentials of the environment are ignored: they were imported, Settings › Agent accounts holds them now, and these variables can be removed',
      { variables },
    );
  }
  if (outcome === 'no_key') {
    logger.warn(
      'agent credentials of the environment were not imported: the server has no encryption key to seal them with, so the variables keep working',
      { variables, missing: 'ORCH_ENVIRONMENT_KEY' },
    );
    return;
  }
  if (outcome === 'no_organization') {
    logger.info(
      'agent credentials of the environment will be imported once the first account exists; the variables keep working',
      { variables },
    );
    return;
  }
  if (outcome === 'done') {
    logger.warn(
      'agent credentials imported from the environment: they are organization accounts in Settings › Agent accounts now, and these variables can be removed',
      { variables },
    );
  }
}
