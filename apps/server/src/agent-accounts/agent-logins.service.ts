import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import {
  ACTIVE_AGENT_LOGIN_STATUSES,
  AGENT_CATALOG_PROBE_ENV,
  AGENT_CATALOG_PROBE_PREFIX,
  AGENT_HOME_DIR,
  AGENT_HOME_ENV,
  AGENT_LOGIN_ENV,
  AGENT_LOGIN_TTL_MS,
  type AgentLoginAgent,
  type AgentLogin,
  type AgentLoginFailureCode,
  isAgentLoginUrl,
  TERMINAL_SESSION_STATUSES,
  type RunnerAgentLoginCodeResponse,
  type RunnerAgentLoginPrompt,
  type RunnerAgentLoginResult,
  SANDBOX_RUNNER_EPOCH,
  SANDBOX_RUNNER_EPOCH_HEADER,
} from '@app/protocol';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { readSandboxSettings } from '../sandboxes/sandbox-settings.js';
import { hashToken, randomToken, RUNNER_TOKEN_PREFIX } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { RunnerTls } from '../runner-tls/runner-tls.service.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { AgentLoginRow } from '../db/schema.js';
import { SealedValueError } from '../environment/environment-cipher.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { sandboxProfileFor } from '../organizations/policy-checks.js';
import {
  createSandbox,
  SANDBOX_PROVIDER,
  SandboxImageIncompatibleError,
  SandboxImageMissingError,
  type SandboxProvider,
} from '../sandbox/sandbox-provider.js';
import { engagedKillSwitch } from '../kill-switch/kill-switch-admission.js';
import {
  accountHasMountedHome,
  accountHomeReservedForProbe,
  CatalogProbeInProgress,
  storeAccountCatalog,
} from './model-catalog.js';
import { CommandsService } from '../sessions/commands.service.js';
import { bearerToken } from '../sandboxes/runner-tokens.js';
import {
  accountScope,
  type AgentAccountScope,
  lockAccountPolicy,
  lockActiveAgentAccount,
  resolveAgentAccount,
} from './agent-account-access.js';
import { agentAccountError, AgentAccountsService } from './agent-accounts.service.js';
import { agentLoginView } from './agent-login-view.js';

/** Most sign-ins running at once on the server, every user included. */
export const MAX_ACTIVE_AGENT_LOGINS = 8;

/** Unfinished accounts, including those awaiting volume removal, per owner and agent. */
const MAX_UNFINISHED_ACCOUNTS = 2;

/** Name of the transaction lock that serializes the admission of sign-ins. */
const ADMISSION_LOCK = 'agent_logins.admission';

/** Why a sign-in runner's request is refused. */
export type AgentLoginRunnerRefusal = 'unauthorized' | 'login_closed';

/** The answer to a sign-in runner presenting its token. */
export type AgentLoginRunnerAuthorization =
  | { readonly ok: true; readonly login: AgentLoginRow }
  | { readonly ok: false; readonly code: AgentLoginRunnerRefusal };

/** Thrown when a sign-in runner's report is not acceptable; answered 400. */
export class AgentLoginReportRefused extends Error {
  /**
   * Builds the refusal.
   *
   * @param message - Why, without quoting what the runner sent.
   */
  constructor(message: string) {
    super(message);
    this.name = 'AgentLoginReportRefused';
  }
}

/**
 * CLI sign-ins of agent accounts (docs/protocol.md, "Agent accounts",
 * "Signing in with the CLI").
 *
 * @remarks
 * A sign-in is a row of `agent_logins` and a short-lived container
 * (`orch-sbx-<sign-in id>`, the agents image) that mounts the account's
 * credential volume. Its runner runs the unmodified CLI's own login and
 * relays, through the runner routes, only the address the CLI printed (and
 * Codex's one-time code); it takes the code the user pasted, once, and
 * reports how the CLI ended. The credentials the CLI writes stay on the
 * volume: nothing here reads them. Postgres holds every state, so any server
 * instance answers; a periodic pass provisions sign-ins a crash left behind,
 * expires them after {@link AGENT_LOGIN_TTL_MS}, fails those whose container
 * stopped, removes finished containers, and deletes the volumes of removed
 * accounts once no container uses them.
 */
@Injectable()
export class AgentLoginsService {
  private readonly logger: JsonLogger;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RunnerTls) private readonly runnerTls: RunnerTls,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(AgentAccountsService) private readonly accounts: AgentAccountsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(CommandsService) private readonly commands: CommandsService,
  ) {
    this.logger = logger.child('agent-logins');
  }

  /** Starts the periodic pass (every `ORCH_MONITOR_INTERVAL_MS`). */
  start(): void {
    this.timer = setInterval(() => void this.tick(), this.config.sandbox.monitorIntervalMs);
  }

  /** Stops scheduling passes and waits for the current one. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /**
   * Starts a CLI sign-in for a personal or organization account in a dedicated container.
   *
   * @remarks
   * A sign-in already running for the account is cancelled: the newest one
   * wins. Each owner can add up to two unfinished accounts of an agent at a time.
   * A Claude sign-in needs the encryption key to seal the pasted code.
   *
   * @param userId - The logged-in user.
   * @param agent - The agent to sign in.
   * @param options - Optional account to sign in again, new label and organization scope.
   * @returns The sign-in (`starting`, or `failed` when its container could not start).
   * @throws HttpException `encryption_key_missing` or `limit_reached`.
   */
  async begin(
    userId: string,
    agent: AgentLoginAgent,
    options: {
      accountId?: string | undefined;
      label?: string | undefined;
      organizationOwned?: boolean;
      scope?: AgentAccountScope;
    } = {},
  ): Promise<AgentLogin> {
    const scope = options.scope ?? (await accountScope(this.db, userId));
    const organizationOwned = options.organizationOwned === true;
    if (agent === 'claude-code' && !this.accounts.encryptionAvailable) {
      throw agentAccountError(
        'encryption_key_missing',
        'The server has no ORCH_ENVIRONMENT_KEY, so it cannot relay the sign-in code',
      );
    }
    const loginId = randomUUID();
    await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, scope.organizationId, true);
      await this.accounts.lockUser(tx, userId);
      if (organizationOwned)
        await this.accounts.requireShareable(tx, scope, { agent, kind: 'cli_login' });
      // Serialize admission against all other sign-in starts across replicas.
      await sql`select pg_advisory_xact_lock(hashtext(${ADMISSION_LOCK}))`.execute(tx);
      let accountId = options.accountId;
      if (accountId === undefined) {
        const unfinished = tx
          .selectFrom('agent_accounts')
          .select('id')
          .where('agent', '=', agent)
          .where('kind', '=', 'cli_login')
          .where('signed_in', '=', false)
          .limit(MAX_UNFINISHED_ACCOUNTS);
        const owned = organizationOwned
          ? unfinished.where('organization_id', '=', scope.organizationId)
          : unfinished.where('user_id', '=', userId);
        if ((await owned.execute()).length === MAX_UNFINISHED_ACCOUNTS) {
          throw agentAccountError(
            'limit_reached',
            'Finish or remove an unfinished sign-in account, or wait for its cleanup, before adding another',
          );
        }
        await this.accounts.requireAccountCapacity(
          tx,
          { userId, organizationId: scope.organizationId },
          organizationOwned,
        );
        accountId = randomUUID();
        await tx
          .insertInto('agent_accounts')
          .values({
            id: accountId,
            user_id: organizationOwned ? null : userId,
            organization_id: organizationOwned ? scope.organizationId : null,
            agent,
            kind: 'cli_login',
            label: options.label ?? AgentAccountsService.cliLoginLabel(agent),
            sealed: null,
            key_id: null,
            hint: null,
          })
          .execute();
        await this.accounts.audit(tx, scope, 'agent_account.create', accountId, {
          agent,
          kind: 'cli_login',
        });
      } else {
        const account = await this.accounts.managed(tx, scope, accountId, organizationOwned);
        if (account.agent !== agent || account.kind !== 'cli_login')
          throw agentAccountError('not_found', 'No such sign-in account');
      }
      if (!(await lockActiveAgentAccount(tx, accountId)))
        throw agentAccountError('not_found', 'No such sign-in account');
      if (await accountHomeReservedForProbe(tx, accountId)) throw new CatalogProbeInProgress();
      // The sign-in this one replaces does not count.
      const { count } = await tx
        .selectFrom('agent_logins')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
        .where((eb) => eb.or([eb('account_id', 'is', null), eb('account_id', '<>', accountId)]))
        .executeTakeFirstOrThrow();
      if (Number(count) >= MAX_ACTIVE_AGENT_LOGINS) {
        throw agentAccountError(
          'limit_reached',
          'Too many sign-ins are running; try again shortly',
        );
      }
      await this.finish(tx, { accountId: accountId }, 'cancelled');
      await tx
        .insertInto('agent_logins')
        .values({
          id: loginId,
          user_id: userId,
          account_id: accountId,
          agent,
          status: 'starting',
          expires_at: sql<Date>`now() + ${`${AGENT_LOGIN_TTL_MS.toString()} milliseconds`}::interval`,
        })
        .execute();
      await this.accounts.audit(tx, scope, 'agent_account.login', accountId);
    });
    this.logger.info('agent sign-in started', { userId, loginId, agent });
    await this.provision(loginId);
    return this.get(userId, loginId);
  }

  /**
   * Reads one of a user's sign-ins.
   *
   * @param userId - The logged-in user.
   * @param loginId - The sign-in.
   * @returns `AgentLogin`; never the code the user pasted.
   * @throws HttpException `not_found`.
   */
  async get(userId: string, loginId: string): Promise<AgentLogin> {
    const row = await this.db
      .selectFrom('agent_logins')
      .selectAll()
      .where('id', '=', loginId)
      .where('model_probe', '=', false)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (row === undefined) throw agentAccountError('not_found', 'No such sign-in');
    return agentLoginView(row, this.config.sandbox.agentsImage);
  }

  /**
   * Takes the code the user pasted from Claude's page, for the CLI.
   *
   * @remarks
   * Stored sealed until the runner takes it (once), then erased. One code
   * per sign-in: a code Claude Code does not accept fails the sign-in, and
   * the user starts again.
   *
   * @param userId - The logged-in user.
   * @param loginId - The sign-in.
   * @param code - The code, as checked by `AgentLoginCodeSchema`.
   * @returns The sign-in, now `verifying`.
   * @throws HttpException `not_found`, `login_closed` (ended, a Codex
   *   sign-in, no address shown yet, or a code already sent) or
   *   `encryption_key_missing`.
   */
  async submitCode(userId: string, loginId: string, code: string): Promise<AgentLogin> {
    secrets.add(code);
    await this.db.transaction().execute(async (tx) => {
      const row = await this.lockLogin(tx, loginId, userId);
      if (row === undefined) throw agentAccountError('not_found', 'No such sign-in');
      if (
        row.status !== 'waiting' ||
        row.agent !== 'claude-code' ||
        row.code_sealed !== null ||
        row.code_sent
      ) {
        throw agentAccountError('login_closed', 'This sign-in does not wait for a code');
      }
      const sealed = this.accounts.sealLoginCode(loginId, code);
      await tx
        .updateTable('agent_logins')
        .set({
          code_sealed: sealed.sealed,
          code_key_id: sealed.keyId,
          status: 'verifying',
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', loginId)
        .execute();
      await this.auditLogin(tx, row, 'submit_code');
    });
    return this.get(userId, loginId);
  }

  /**
   * Cancels a sign-in: its runner stops the CLI at its next request, and its
   * container is removed. Cancelling one that ended changes nothing.
   *
   * @param userId - The logged-in user.
   * @param loginId - The sign-in.
   * @returns The sign-in.
   * @throws HttpException `not_found`.
   */
  async cancel(userId: string, loginId: string): Promise<AgentLogin> {
    await this.db.transaction().execute(async (tx) => {
      const row = await this.lockLogin(tx, loginId, userId);
      if (row === undefined) throw agentAccountError('not_found', 'No such sign-in');
      await this.finish(tx, { loginId }, 'cancelled');
      if (isActive(row)) await this.auditLogin(tx, row, 'cancel');
    });
    void this.tick();
    return this.get(userId, loginId);
  }

  /**
   * Checks a sign-in runner's token: it must be the one provisioned for this
   * sign-in, presented from its container's address (the direct socket
   * peer), while the sign-in runs.
   *
   * @param request - The request: its `Authorization` header and socket.
   * @param loginId - The sign-in named in the path.
   * @returns The sign-in, or the refusal.
   */
  async authorizeRunner(
    request: Pick<IncomingMessage, 'headers' | 'socket'>,
    loginId: string,
  ): Promise<AgentLoginRunnerAuthorization> {
    const token = bearerToken(request.headers.authorization);
    if (token === '') return { ok: false, code: 'unauthorized' };
    const login = await this.db
      .selectFrom('agent_logins')
      .selectAll()
      .where('id', '=', loginId)
      .where('token_hash', '=', hashToken(token))
      .executeTakeFirst();
    if (login === undefined) return { ok: false, code: 'unauthorized' };
    if (!isActive(login)) {
      return { ok: false, code: 'login_closed' };
    }
    if (!(await this.isRunnerPeer(request, loginId, token))) {
      return { ok: false, code: 'unauthorized' };
    }
    if (request.headers[SANDBOX_RUNNER_EPOCH_HEADER] !== SANDBOX_RUNNER_EPOCH) {
      if (await this.failIncompatibleRunner(login, false)) {
        await this.audit.record({
          action: 'runner.token_refused',
          actor: { kind: 'runner', sandboxId: login.id },
          target: { kind: 'sandbox', id: login.id },
          outcome: 'denied',
          origin: this.audit.origin(request),
          metadata: { scope: 'agent_login', code: 'login_closed', reason: 'image_incompatible' },
        });
      }
      return { ok: false, code: 'login_closed' };
    }
    return { ok: true, login };
  }

  /**
   * Recognizes a pre-sign-in runner trying the session event channel with a
   * sign-in token. It remains unauthorized there.
   *
   * @param request - The refused upgrade, including its direct peer address.
   * @returns The failed sign-in's id, or null if no starting sign-in owns this request.
   */
  async refuseEventRunner(
    request: Pick<IncomingMessage, 'headers' | 'socket'>,
  ): Promise<string | null> {
    const token = bearerToken(request.headers.authorization);
    if (token === '') return null;
    const login = await this.db
      .selectFrom('agent_logins')
      .select(['id', 'token_hash'])
      .where('status', '=', 'starting')
      .where('token_hash', '=', hashToken(token))
      .executeTakeFirst();
    if (login === undefined || !(await this.isRunnerPeer(request, login.id, token))) return null;
    return (await this.failIncompatibleRunner(login, true)) ? login.id : null;
  }

  private async isRunnerPeer(
    request: Pick<IncomingMessage, 'socket'>,
    loginId: string,
    token: string,
  ): Promise<boolean> {
    const remoteAddress = request.socket.remoteAddress;
    const family = remoteAddress === undefined ? 0 : isIP(remoteAddress);
    if (remoteAddress === undefined || family === 0) return false;
    const addresses = await this.provider.runnerAddresses(loginId, token);
    const peers = new BlockList();
    for (const address of addresses) {
      const kind = isIP(address);
      if (kind !== 0) peers.addAddress(address, kind === 4 ? 'ipv4' : 'ipv6');
    }
    return peers.check(remoteAddress, family === 4 ? 'ipv4' : 'ipv6');
  }

  private async failIncompatibleRunner(
    login: Pick<AgentLoginRow, 'id' | 'token_hash'>,
    startingOnly: boolean,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const current = await this.lockLogin(tx, login.id);
      if (
        current === undefined ||
        current.token_hash !== login.token_hash ||
        !isActive(current) ||
        (startingOnly && current.status !== 'starting')
      ) {
        return false;
      }
      await this.finish(tx, { loginId: login.id }, 'failed', 'image_incompatible');
      return true;
    });
  }

  /**
   * Records the address the CLI printed (and Codex's one-time code).
   *
   * @param login - The authorized sign-in.
   * @param prompt - What the runner found in the CLI's output.
   * @returns Whether the sign-in still runs.
   * @throws AgentLoginReportRefused when the address is not on the agent's
   *   vendor's site, or Codex's code is missing.
   */
  async runnerPrompt(login: AgentLoginRow, prompt: RunnerAgentLoginPrompt): Promise<boolean> {
    if (!isAgentLoginUrl(login.agent, prompt.url)) {
      throw new AgentLoginReportRefused('The address is not on the agent vendor’s own site');
    }
    if (login.agent === 'codex' && prompt.userCode === null) {
      throw new AgentLoginReportRefused('A Codex sign-in needs its one-time code');
    }
    if (login.model_probe) return false;
    return this.db.transaction().execute(async (tx) => {
      const row = await this.lockLogin(tx, login.id);
      if (row === undefined || !isActive(row)) return false;
      if (row.status === 'starting') {
        await tx
          .updateTable('agent_logins')
          .set({
            status: 'waiting',
            url: prompt.url,
            user_code: login.agent === 'codex' ? prompt.userCode : null,
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', row.id)
          .execute();
      }
      return true;
    });
  }

  /**
   * Hands the user's code to the runner, once, and erases it.
   *
   * @param login - The authorized sign-in.
   * @returns The code, `waiting` while there is none, or `closed` (also
   *   when the code was already handed out: the runner did not get it,
   *   and the sign-in fails with `code_lost`).
   */
  async runnerCode(login: AgentLoginRow): Promise<RunnerAgentLoginCodeResponse> {
    return this.db.transaction().execute(async (tx): Promise<RunnerAgentLoginCodeResponse> => {
      const row = await this.lockLogin(tx, login.id);
      if (row === undefined || !isActive(row)) return { state: 'closed' };
      if (row.model_probe) {
        if (
          row.account_id === null ||
          (await engagedKillSwitch(tx, row.probe_organization_id)) !== undefined
        )
          return { state: 'closed' };
        if (await accountHasMountedHome(tx, row.account_id)) {
          await this.finish(tx, { loginId: row.id }, 'cancelled');
          return { state: 'closed' };
        }
        const account = await tx
          .selectFrom('agent_accounts')
          .selectAll()
          .where('id', '=', row.account_id)
          .where('removing', '=', false)
          .executeTakeFirst();
        if (account === undefined || account.kind === 'api_key') return { state: 'closed' };
        const token = account.kind === 'oauth_token' ? this.accounts.openSecret(account) : null;
        if (row.status === 'starting') {
          await tx
            .updateTable('agent_logins')
            .set({ status: 'verifying', updated_at: sql<Date>`now()` })
            .where('id', '=', row.id)
            .execute();
        }
        return { state: 'probe', token };
      }
      if (row.code_sent) {
        // A runner stops asking once it has the code: asking again means the
        // answer was lost. The code went out once and is gone, so the
        // sign-in ends and the user can start again at once.
        await this.finish(tx, { loginId: row.id }, 'failed', 'code_lost');
        return { state: 'closed' };
      }
      if (row.code_sealed === null || row.code_key_id === null) return { state: 'waiting' };
      let code: string;
      try {
        code = this.accounts.openLoginCode(row.id, {
          sealed: row.code_sealed,
          keyId: row.code_key_id,
        });
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        await this.finish(tx, { loginId: row.id }, 'failed', 'code_rejected');
        return { state: 'closed' };
      }
      secrets.add(code);
      await tx
        .updateTable('agent_logins')
        .set({
          code_sealed: null,
          code_key_id: null,
          code_sent: true,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', row.id)
        .execute();
      return { state: 'code', code };
    });
  }

  /**
   * Records how the CLI ended. On success the account is signed in, and
   * becomes the agent's default when it has none.
   *
   * @param login - The authorized sign-in.
   * @param result - The outcome.
   * @returns Whether the sign-in was still running (false: it had ended).
   */
  async runnerResult(login: AgentLoginRow, result: RunnerAgentLoginResult): Promise<boolean> {
    const recorded = await this.db.transaction().execute(async (tx) => {
      await this.accounts.lockUser(tx, login.user_id);
      const row = await this.lockLogin(tx, login.id);
      if (row === undefined || !isActive(row)) return false;
      if (row.model_probe) {
        if ((await engagedKillSwitch(tx, row.probe_organization_id)) !== undefined) {
          await this.finish(tx, { loginId: row.id }, 'cancelled');
          return true;
        }
        if (
          result.outcome === 'succeeded' &&
          row.account_id !== null &&
          result.models !== undefined
        ) {
          // An incomplete list keeps the account's older versions; it still dates the refresh.
          await storeAccountCatalog(
            tx,
            row.account_id,
            result.models,
            result.modelsIncomplete !== true,
            'dated',
          );
          await this.finish(tx, { loginId: row.id }, 'succeeded');
        } else {
          await this.finish(
            tx,
            { loginId: row.id },
            'failed',
            result.outcome === 'failed' ? result.failure : 'cli_failed',
          );
        }
        return true;
      }
      if (result.outcome === 'failed') {
        await this.finish(tx, { loginId: row.id }, 'failed', result.failure);
        return true;
      }
      await this.finish(tx, { loginId: row.id }, 'succeeded');
      if (row.account_id !== null) {
        const account = await tx
          .updateTable('agent_accounts')
          .set({
            signed_in: true,
            email: result.email ?? null,
            last_sign_in_at: sql<Date>`now()`,
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', row.account_id)
          .where('removing', '=', false)
          .returning(['id', 'user_id', 'agent'])
          .executeTakeFirst();
        if (account !== undefined) {
          await this.accounts.defaultIfNone(tx, account);
          if (result.models === undefined) {
            // A successful reconnect can replace the account's credentials.
            await tx
              .deleteFrom('agent_account_model_catalogs')
              .where('account_id', '=', account.id)
              .execute();
          } else {
            // A sign-in does not ask for the versions outside the picker: it keeps
            // the ones the account had, and the next periodic refresh asks.
            await storeAccountCatalog(
              tx,
              account.id,
              result.models,
              result.modelsIncomplete !== true,
              result.modelsIncomplete === true ? 'due' : 'dated',
            );
          }
        }
      }
      return true;
    });
    if (recorded) {
      this.logger.info('agent sign-in ended', {
        loginId: login.id,
        agent: login.agent,
        outcome: result.outcome,
        ...(result.outcome === 'failed' ? { failure: result.failure } : {}),
      });
      void this.tick();
    }
    return recorded;
  }

  /**
   * One pass of the background work. Public for tests.
   *
   * @remarks
   * Provisions sign-ins left `starting` without a container, starts those
   * whose container was created but never started, expires those past
   * their deadline, fails those whose container stopped, removes the
   * containers of finished ones, and deletes the credential volumes of
   * removed accounts (a volume still in use is tried again at the next pass).
   * @returns When this replica's current pass finishes.
   */
  tick(): Promise<void> {
    this.running ??= this.reconcile().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * Ends what no longer holds an account, without waiting for the next
   * periodic pass: its sign-ins (and model probes) that are past their
   * lifetime expire, and the container of every one that ended is removed.
   *
   * @remarks
   * Until a container is removed its CLI may still write the account's
   * credential volume, so an ended sign-in keeps holding the account
   * (`accountHolder`). A removal that fails is logged and left to the next
   * pass: the account stays held meanwhile.
   *
   * @param accountId - The account.
   */
  async release(accountId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const expired = await tx
        .selectFrom('agent_logins')
        .select('id')
        .where('account_id', '=', accountId)
        .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
        .where('expires_at', '<=', sql<Date>`now()`)
        .forUpdate()
        .skipLocked()
        .execute();
      for (const { id } of expired) await this.finish(tx, { loginId: id }, 'expired');
    });
    const ended = await this.db
      .selectFrom('agent_logins')
      .select('id')
      .where('account_id', '=', accountId)
      .where('status', 'not in', ACTIVE_AGENT_LOGIN_STATUSES)
      .where('cleaned_at', 'is', null)
      .execute();
    for (const { id } of ended) {
      try {
        await this.db.transaction().execute((tx) => this.cleanupSandbox(tx, id, true));
      } catch (error) {
        this.logger.warn('agent sign-in cleanup failed', { loginId: id, error: String(error) });
      }
    }
  }

  private async reconcile(): Promise<void> {
    try {
      await this.reconcileDeliveries();
      await this.db.transaction().execute(async (tx) => {
        const expired = await tx
          .selectFrom('agent_logins')
          .select('id')
          .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
          .where('expires_at', '<=', sql<Date>`now()`)
          .forUpdate()
          .skipLocked()
          .execute();
        for (const { id } of expired) await this.finish(tx, { loginId: id }, 'expired');
        const startupTimeout = `${this.config.sandbox.runnerConnectTimeoutSeconds.toString()} seconds`;
        const timedOut = await tx
          .selectFrom('agent_logins')
          .select('id')
          .where('status', '=', 'starting')
          .where('created_at', '<=', sql<Date>`now() - ${startupTimeout}::interval`)
          .forUpdate()
          .skipLocked()
          .execute();
        for (const { id } of timedOut)
          await this.finish(tx, { loginId: id }, 'failed', 'runner_timeout');
      });

      const pending = await this.db
        .selectFrom('agent_logins')
        .select('id')
        .where('status', '=', 'starting')
        .where('provisioned_at', 'is', null)
        .execute();
      for (const { id } of pending) await this.provision(id);

      const running = await this.db
        .selectFrom('agent_logins')
        .select('id')
        .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
        .where('provisioned_at', 'is not', null)
        .execute();
      for (const { id } of running) await this.reconcileSandbox(id);

      const finished = await this.db
        .selectFrom('agent_logins')
        .select('id')
        .where('status', 'not in', ACTIVE_AGENT_LOGIN_STATUSES)
        .where('cleaned_at', 'is', null)
        .execute();
      for (const { id } of finished) {
        try {
          await this.db.transaction().execute((tx) => this.cleanupSandbox(tx, id, true));
        } catch (error) {
          this.logger.warn('agent sign-in cleanup failed', { loginId: id, error: String(error) });
        }
      }

      const removals = await this.db
        .selectFrom('agent_accounts')
        .select('id')
        .where('removing', '=', true)
        .execute();
      for (const { id } of removals) {
        try {
          await this.db.transaction().execute(async (tx) => {
            const account = await tx
              .selectFrom('agent_accounts')
              .select('id')
              .where('id', '=', id)
              .where('removing', '=', true)
              .forUpdate()
              .skipLocked()
              .executeTakeFirst();
            if (account === undefined) return;
            const mounted = await tx
              .selectFrom('sandboxes')
              .select('id')
              .where('agent_home_account_id', '=', id)
              .where('status', 'in', ['provisioning', 'starting', 'running', 'stopping'])
              .executeTakeFirst();
            if (mounted !== undefined) return;
            await this.provider.removeAgentHome(id);
            await tx.deleteFrom('agent_accounts').where('id', '=', id).execute();
            this.logger.info('agent account credential volume removed', { accountId: id });
          });
        } catch (error) {
          // Most often a container still mounts it: the next pass tries again.
          this.logger.debug('agent account credential volume kept for now', {
            accountId: id,
            error: String(error),
          });
        }
      }
    } catch (error) {
      this.logger.error('agent sign-in pass failed', { error: String(error) });
    }
  }

  private async auditLogin(tx: Tx, row: AgentLoginRow, operation: string): Promise<void> {
    const account =
      row.account_id === null
        ? undefined
        : await tx
            .selectFrom('agent_accounts')
            .select('organization_id')
            .where('id', '=', row.account_id)
            .executeTakeFirst();
    await this.accounts.audit(
      tx,
      { userId: row.user_id, organizationId: account?.organization_id ?? null },
      'agent_account.login',
      row.account_id,
      { operation, loginId: row.id },
    );
  }

  private async reconcileDeliveries(): Promise<void> {
    const deliveries = await this.db
      .selectFrom('agent_account_deliveries as d')
      .innerJoin('sandboxes as b', (join) =>
        join.onRef('b.id', '=', 'd.sandbox_id').onRef('b.generation', '=', 'd.generation'),
      )
      .innerJoin('sessions as s', (join) =>
        join.onRef('s.id', '=', 'd.session_id').onRef('s.sandbox_id', '=', 'd.sandbox_id'),
      )
      .select([
        'd.account_id',
        'd.user_id',
        'd.session_id',
        'd.generation',
        'd.revoked',
        'd.sandbox_id',
        's.driver',
        's.agent_account_organization_id',
      ])
      .where('b.status', 'in', ['starting', 'running', 'stopping'])
      .execute();
    for (const delivery of deliveries) {
      const scope = {
        userId: delivery.user_id,
        organizationId: delivery.agent_account_organization_id,
      };
      if (
        !delivery.revoked &&
        (await resolveAgentAccount(this.db, scope, delivery.driver, delivery.account_id)) !==
          undefined
      )
        continue;
      const queued = await this.db.transaction().execute(async (tx) => {
        const sandbox = await tx
          .selectFrom('sandboxes')
          .select('id')
          .where('id', '=', delivery.sandbox_id)
          .where('generation', '=', delivery.generation)
          .where('status', 'in', ['starting', 'running', 'stopping'])
          .forNoKeyUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (sandbox === undefined) return false;
        const sessions = await tx
          .selectFrom('sessions')
          .select('id')
          .where('sandbox_id', '=', sandbox.id)
          .where('status', 'not in', TERMINAL_SESSION_STATUSES)
          .orderBy('id')
          .forUpdate()
          .execute();
        const live = await tx
          .selectFrom('agent_account_deliveries')
          .select('account_id')
          .where('sandbox_id', '=', delivery.sandbox_id)
          .where('generation', '=', delivery.generation)
          .where('session_id', '=', delivery.session_id)
          .where('account_id', '=', delivery.account_id)
          .where('user_id', '=', delivery.user_id)
          .executeTakeFirst();
        if (live === undefined) return false;
        for (const session of sessions) {
          await this.commands.requestStop(tx, sandbox.id, session.id, 'agent_account_revoked');
        }
        return sessions.length > 0;
      });
      if (queued) this.commands.notify(delivery.sandbox_id);
    }
  }

  /**
   * Creates and starts a sign-in's container, unless it has one or ended.
   *
   * @param loginId - The sign-in.
   */
  private async provision(loginId: string): Promise<void> {
    // The container is created, and its token committed, before it starts:
    // its runner may ask the server as soon as it runs.
    const probeOrganization = await this.probeOrganization(loginId);
    const created = await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, probeOrganization);
      const row = await tx
        .selectFrom('agent_logins')
        .selectAll()
        .where('id', '=', loginId)
        .where('status', '=', 'starting')
        .where('provisioned_at', 'is', null)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (row === undefined) return false;
      if (row.account_id === null) {
        await this.finish(tx, { loginId }, 'cancelled');
        return false;
      }
      if (
        row.model_probe &&
        (await engagedKillSwitch(tx, row.probe_organization_id)) !== undefined
      ) {
        await this.finish(tx, { loginId }, 'cancelled');
        return false;
      }
      const account = row.model_probe
        ? await tx
            .selectFrom('agent_accounts')
            .select('kind')
            .where('id', '=', row.account_id)
            .where('removing', '=', false)
            .executeTakeFirst()
        : undefined;
      if (row.model_probe && account === undefined) {
        await this.finish(tx, { loginId }, 'cancelled');
        return false;
      }
      const token = `${RUNNER_TOKEN_PREFIX}${randomToken()}`;
      secrets.add(token);
      try {
        // A sign-in this one replaced may still run its CLI (one that got its
        // code no longer asks the server): it is removed before this one
        // mounts the same credential volume, so it can never write there.
        const superseded = await tx
          .selectFrom('agent_logins')
          .select('id')
          .where('account_id', '=', row.account_id)
          .where('id', '<>', loginId)
          .where('status', 'not in', ACTIVE_AGENT_LOGIN_STATUSES)
          .where('cleaned_at', 'is', null)
          .execute();
        for (const { id } of superseded) await this.cleanupSandbox(tx, id, false);
        // A container a crashed attempt left behind has another token.
        await this.provider.remove(loginId, { removeVolume: false });
        const policies = await this.policies.layers(tx, row.probe_organization_id, true);
        const sandboxSettings = await readSandboxSettings(tx, this.config);
        await createSandbox(
          this.provider,
          {
            sandboxId: loginId,
            image: this.config.sandbox.agentsImage,
            profile: sandboxProfileFor(policies, sandboxSettings.profile),
            env: {
              ...this.config.sandbox.runnerEnv,
              ...this.runnerTls.environment(),
              ORCH_SANDBOX_ID: loginId,
              ORCH_RUNNER_TOKEN: token,
              [AGENT_LOGIN_ENV]: row.model_probe
                ? `${AGENT_CATALOG_PROBE_PREFIX}${row.agent}`
                : row.agent,
              [AGENT_HOME_ENV]: AGENT_HOME_DIR,
              ...(row.model_probe ? { [AGENT_CATALOG_PROBE_ENV]: account?.kind ?? '' } : {}),
            },
            resources: {
              cpus: sandboxSettings.cpus,
              memoryBytes: sandboxSettings.memoryBytes,
              pidsLimit: sandboxSettings.pidsLimit,
            },
            ...(account?.kind === 'oauth_token'
              ? {}
              : {
                  agentHome: { accountId: row.account_id },
                }),
          },
          true,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('agent sign-in sandbox failed', { loginId, message });
        const failure =
          error instanceof SandboxImageIncompatibleError
            ? 'image_incompatible'
            : error instanceof SandboxImageMissingError || /no such image/i.test(message)
              ? 'cli_unavailable'
              : 'sandbox_failed';
        await this.finish(tx, { loginId }, 'failed', failure);
        // The container may exist: the cleanup pass removes it.
        await tx
          .updateTable('agent_logins')
          .set({ provisioned_at: sql<Date>`now()` })
          .where('id', '=', loginId)
          .execute();
        return false;
      }
      await tx
        .updateTable('agent_logins')
        .set({
          token_hash: hashToken(token),
          provisioned_at: sql<Date>`now()`,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', loginId)
        .execute();
      return true;
    });
    if (created) await this.reconcileSandbox(loginId);
  }

  private async probeOrganization(loginId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('agent_logins')
      .select('probe_organization_id')
      .where('id', '=', loginId)
      .executeTakeFirst();
    return row?.probe_organization_id ?? null;
  }

  private async reconcileSandbox(loginId: string): Promise<void> {
    const probeOrganization = await this.probeOrganization(loginId);
    await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, probeOrganization);
      const row = await tx
        .selectFrom('agent_logins')
        .select(['id', 'model_probe', 'probe_organization_id'])
        .where('id', '=', loginId)
        .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
        .where('provisioned_at', 'is not', null)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (row === undefined) return;
      if (
        row.model_probe &&
        (await engagedKillSwitch(tx, row.probe_organization_id)) !== undefined
      ) {
        await this.finish(tx, { loginId }, 'cancelled');
        return;
      }
      const state = await this.provider.inspect(loginId).catch(() => null);
      if (state?.status === 'created') {
        // The token is committed before the runner starts. Keep the claim
        // through start so another replica cannot act on the same inspection.
        try {
          await this.provider.start(loginId);
        } catch (error) {
          this.logger.warn('agent sign-in sandbox failed', { loginId, error: String(error) });
          await this.finish(tx, { loginId }, 'failed', 'sandbox_failed');
        }
      } else if (state?.status === 'exited' || state?.status === 'missing') {
        await this.finish(tx, { loginId }, 'failed', 'sandbox_failed');
      }
    });
  }

  private async cleanupSandbox(tx: Tx, loginId: string, skipLocked: boolean): Promise<void> {
    const row = await tx
      .selectFrom('agent_logins')
      .select('id')
      .where('id', '=', loginId)
      .where('status', 'not in', ACTIVE_AGENT_LOGIN_STATUSES)
      .where('cleaned_at', 'is', null)
      .forUpdate()
      .$if(skipLocked, (query) => query.skipLocked())
      .executeTakeFirst();
    if (row === undefined) return;
    // A crash can leave a container even when provisioning did not commit.
    await this.provider.remove(loginId, { removeVolume: true });
    await tx
      .updateTable('agent_logins')
      .set({ cleaned_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
      .where('id', '=', loginId)
      .execute();
  }

  /**
   * Locks a sign-in row (of one user when given).
   *
   * @param tx - Transaction.
   * @param loginId - The sign-in.
   * @param userId - Its user, when the caller acts for one.
   * @returns The row, or undefined when there is none.
   */
  private lockLogin(tx: Tx, loginId: string, userId?: string): Promise<AgentLoginRow | undefined> {
    let query = tx.selectFrom('agent_logins').selectAll().where('id', '=', loginId);
    if (userId !== undefined)
      query = query.where('user_id', '=', userId).where('model_probe', '=', false);
    return query.forUpdate().executeTakeFirst();
  }

  /**
   * Ends the running sign-in of an account or the given sign-in, erasing any
   * code it still holds. A sign-in that ended is left as it is.
   *
   * @param tx - Transaction.
   * @param target - The sign-in, or the account whose running sign-in ends.
   * @param status - How it ends.
   * @param failure - Why, when it failed.
   */
  private async finish(
    tx: Tx,
    target: { loginId: string } | { accountId: string },
    status: 'succeeded' | 'failed' | 'cancelled' | 'expired',
    failure?: AgentLoginFailureCode,
  ): Promise<void> {
    let query = tx
      .updateTable('agent_logins')
      .set({
        status,
        failure: failure ?? null,
        code_sealed: null,
        code_key_id: null,
        finished_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
      })
      .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES);
    query =
      'loginId' in target
        ? query.where('id', '=', target.loginId)
        : query.where('account_id', '=', target.accountId);
    const rows = await query.returning(['id', 'model_probe']).execute();
    const probes = rows.filter((row) => row.model_probe).map(({ id }) => id);
    if (probes.length === 0) return;
    const message =
      status === 'succeeded'
        ? null
        : failure === 'probe_signed_out'
          ? 'Sign in again to refresh this account’s models.'
          : status === 'cancelled'
            ? 'The model refresh was stopped.'
            : 'The model provider could not be reached. Try again.';
    await tx
      .updateTable('agent_account_catalog_refreshes')
      .set({ finished_at: sql<Date>`now()`, failure: message })
      .where('request_id', 'in', probes)
      .execute();
  }
}

/**
 * Tells whether a sign-in still runs.
 *
 * @param row - The sign-in.
 * @returns True while `starting`, `waiting` or `verifying`.
 */
function isActive(row: Pick<AgentLoginRow, 'status'>): boolean {
  return (ACTIVE_AGENT_LOGIN_STATUSES as readonly string[]).includes(row.status);
}
