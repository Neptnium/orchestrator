import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { randomUUID } from 'node:crypto';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import {
  agentPolicyViolations,
  imagePolicyViolations,
  projectPolicyViolations,
  sandboxProfileFor,
  resolveSandboxTiers,
  sandboxResourcesFor,
  supportsCap,
} from '../organizations/policy-checks.js';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import {
  AGENT_CREDENTIAL_KEY_ENV,
  AGENT_ACCOUNT_REVOKED,
  AGENT_HOME_DIR,
  AGENT_HOME_ENV,
  AgentDriverIdSchema,
  type RunnerCommand,
  RunnerCommandSchema,
  WORKSPACE_SEED_CAPABILITY,
  isAgentAccountAgent,
  MODEL_GATEWAY_API_OF_DRIVER,
  isTerminalSessionStatus,
  RUNNER_TOKEN_SCOPES,
  SANDBOX_SUSPENDED_EXIT_CODE,
  SANDBOX_RUNNER_EPOCH,
  SANDBOX_RUNNER_EPOCH_HEADER,
  SANDBOX_SLEEP_CAPABILITY,
  SANDBOX_WAKE_ATTEMPT_ENV,
  SHARED_AGENT_HOME_FILE_ENV,
  SANDBOX_WAKE_SESSION_ENV,
  SERVER_EVENT_TYPES,
  TERMINAL_SANDBOX_STATUSES,
  TERMINAL_SESSION_STATUSES,
  type RunnerAuthErrorCode,
  type RunnerTokenScope,
  type SandboxBuildLog,
  type SandboxStatus,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Job, JobWithMetadata } from 'pg-boss';
import {
  lockAccountPolicy,
  lockActiveAgentAccount,
  resolveSessionAgentAccount,
} from '../agent-accounts/agent-account-access.js';
import {
  accountHomeReservedForProbe,
  CatalogProbeInProgress,
} from '../agent-accounts/model-catalog.js';
import { AgentLoginsService } from '../agent-accounts/agent-logins.service.js';
import { createSandboxCredentialKey } from '../agent-credentials/credential-seal.js';
import { ANONYMOUS_ACTOR, SYSTEM_ACTOR } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import {
  checkQuotas,
  countActiveSandboxes,
  lockSandboxCapacity,
  sandboxOrganization,
} from '../budgets/budget-accounting.js';
import { wakeHeldByKillSwitch } from '../kill-switch/kill-switch-admission.js';
import { clientAddress, clientAddressBucket } from '../common/client-address.js';
import { hashToken, randomToken, RUNNER_TOKEN_PREFIX } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SandboxRow } from '../db/schema.js';
import { sandboxResizeFloor } from '../sandbox/sandbox-resources.js';
import { idleCandidates, sleepConfirmed } from './idle-queries.js';
import { egressProxyEnvironment } from '../egress/egress-environment.js';
import { EventLogService } from '../events/event-log.service.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { sessionMembership } from '../organizations/resource-membership.js';
import { cleanupAllowanceMs } from '../project-settings/project-settings.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { agentOptionsField } from '../sessions/agent-options.js';
import { readRestartContext } from '../orchestrator/restart-context.js';
import { readModelRouting, residencyAllows } from '../model-gateway/model-routing-settings.js';
import { ProjectSandboxImages } from '../sandbox/project-sandbox-images.service.js';
import { RunnerTls } from '../runner-tls/runner-tls.service.js';
import { recordRunnerImageCapabilities } from '../orchestrator/runner-image-capabilities.js';
import {
  createSandbox,
  incompatibleSandboxImageMessage,
  SANDBOX_PROVIDER,
  SandboxImageError,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxState,
} from '../sandbox/sandbox-provider.js';
import {
  goneBefore,
  SERVER_HEARTBEAT_MS,
  ServerInstances,
} from '../instances/server-instances.service.js';
import {
  bearerToken,
  checkRunnerGrant,
  connectionRefusal,
  grantRefusal,
  lockRunnerTokens,
  parseScopes,
  RUNNER_STATUSES,
  type RunnerAuthorization,
  type RunnerGrant,
  type RunnerGrantRefusal,
} from './runner-tokens.js';

/** Sandbox statuses in which a container is expected to be alive. */
const LIVE_STATUSES = ['starting', 'running', 'idle_stopping'] as const;

/** Sandbox statuses that have no remaining lifecycle work except cleanup. */
const FAILED_CLEANUP_MESSAGES = {
  clock_skew: 'A runner event was stamped ahead of the server clock.',
  history_budget: 'Session history byte budget exceeded.',
  workspace_unavailable: 'The runner buffer and usable workspace are unavailable.',
  session_failed: 'The last session in the sandbox failed.',
};

const TERMINAL_STATUSES = ['stopped', 'crashed', 'failed'] as const;

/** Seconds within which equal runner token refusals are recorded once in the audit log. */
const RUNNER_REFUSAL_AUDIT_WINDOW_SECONDS = 60;

/**
 * Sandbox lifecycle: provisioning, stopping, crash detection and runner
 * connection state.
 *
 * @remarks
 * A Postgres row lock serializes lifecycle effects for each sandbox. Jobs
 * recheck the active pg-boss attempt before issuing side effects and settle
 * it atomically with the lifecycle update.
 */
@Injectable()
export class SandboxesService {
  private readonly logger: JsonLogger;
  private monitorTimer: NodeJS.Timeout | null = null;
  private monitorRunning = false;
  /** When the monitor last released the runners of servers that are gone. */
  private releasedAt = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ProjectSandboxImages) private readonly images: ProjectSandboxImages,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(ServerInstances) private readonly servers: ServerInstances,
    @Inject(RunnerTls) private readonly runnerTls: RunnerTls,
    @Inject(AgentLoginsService) private readonly agentLogins: AgentLoginsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sandboxes');
  }

  /**
   * Registers job handlers, releases the runners of servers that are gone and
   * starts the crash monitor.
   *
   * @remarks
   * Only the flags of servers that are gone are cleared: with several
   * servers, the runners another live server holds stay connected.
   */
  async start(): Promise<void> {
    await this.releaseGoneRunners();
    const customImages =
      this.config.sandbox.dockerfileBuilds || this.config.sandbox.allowedRegistries.size > 0;
    await this.jobs.work(
      'sandbox.provision',
      (data, job) => this.provision(data, job),
      customImages ? Math.min(3, this.config.sandbox.maxActive) : 1,
    );
    await this.jobs.work('sandbox.sleep', (data, job) => this.sleepSandbox(data, job));
    await this.jobs.work('sandbox.reset', (data, job) => this.startAfterReset(data.sandboxId, job));
    // Every active sandbox can be waiting for its own cleanup at once.
    await this.jobs.work(
      'sandbox.stop',
      (data, job) => this.stopForSession(data, job),
      this.config.sandbox.maxActive,
    );
    this.monitorTimer = setInterval(
      () => void this.monitorTick(),
      this.config.sandbox.monitorIntervalMs,
    );
  }

  /**
   * Clears the runner connection of every sandbox whose runner a server that
   * is gone held (no heartbeat for `SERVER_GONE_AFTER_SECONDS`), or a server
   * this version never recorded: that server cannot clear it any more.
   *
   * @remarks
   * Public for tests. Runs at start and with the crash monitor, at most
   * every heartbeat. The connection id stays: it is the fence that refuses
   * the connections this one replaced (`checkRunnerGrant`).
   *
   * @returns When the rows are cleared and their sessions told.
   */
  async releaseGoneRunners(): Promise<void> {
    const released = await this.db
      .updateTable('sandboxes')
      .set({
        runner_connected: false,
        runner_server_id: null,
        updated_at: sql<Date>`now()`,
      })
      .where('runner_connected', '=', true)
      .where((eb) =>
        eb.or([
          eb('runner_server_id', 'is', null),
          eb(
            'runner_server_id',
            'not in',
            eb.selectFrom('server_instances').select('id').where('heartbeat_at', '>', goneBefore()),
          ),
        ]),
      )
      .returning('id')
      .execute();
    for (const { id } of released) await this.notifySessions(id);
  }

  /** Stops the crash monitor. */
  stop(): void {
    if (this.monitorTimer !== null) clearInterval(this.monitorTimer);
    this.monitorTimer = null;
  }

  /**
   * Suspends the instance's live sandboxes in parallel during deliberate shutdown.
   * @param signal - Ends the suspension budget. Unreachable runners can suspend themselves.
   */
  async suspendOnShutdown(signal: AbortSignal): Promise<void> {
    if (this.config.sandbox.suspendOnShutdown === 'none') return;
    this.stop();
    const live = await this.db
      .selectFrom('sandboxes')
      .select(['id', 'generation'])
      .where('status', 'in', LIVE_STATUSES)
      .execute();
    const sleeping = await Promise.all(
      live.map(({ id, generation }) =>
        this.markSleepingForShutdown(id, generation, signal).catch((error: unknown) => {
          this.logger.warn('could not record sandbox suspension', {
            sandboxId: id,
            error: String(error),
          });
        }),
      ),
    );
    await Promise.all(
      sleeping
        .filter((sandbox) => sandbox !== undefined)
        .map(({ id, generation }) =>
          this.stopOnShutdown(id, generation, signal).catch((error: unknown) => {
            this.logger.warn('shutdown suspension did not finish', {
              sandboxId: id,
              error: String(error),
            });
          }),
        ),
    );
  }

  /**
   * Suspends one live sandbox now, keeping its volume: the shutdown
   * suspension of a single sandbox. Unlike an idle sleep it needs no runner
   * cooperation, so it also suspends a runner with queued prompts, a live
   * browser viewer or a turn in progress (the organization kill switch). The
   * runner's on-disk queue stays on the volume for the next wake. A stop cut
   * short (signal, crash) is finished by the monitor's sleeping reconciliation.
   * @param sandboxId - Sandbox to suspend.
   * @param generation - Generation the caller decided to suspend; a sandbox
   *   that has since slept and woken again is left alone.
   * @param signal - Ends the attempt.
   * @param fence - Checked in the transaction that marks the sandbox
   *   sleeping, after its lock: false leaves it running (the reason to
   *   suspend it was withdrawn).
   * @returns Whether this call suspended it (false when it was not live).
   */
  async suspend(
    sandboxId: string,
    generation: number,
    signal: AbortSignal,
    fence: (tx: Tx) => Promise<boolean> = () => Promise.resolve(true),
  ): Promise<boolean> {
    if (signal.aborted) return false;
    const state = await this.provider.inspect(sandboxId);
    if (state.status !== 'running' && state.status !== 'created') return false;
    const sleeping = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId, true);
      if (
        signal.aborted ||
        sandbox === undefined ||
        sandbox.generation !== generation ||
        !(LIVE_STATUSES as readonly string[]).includes(sandbox.status) ||
        sandbox.volume_ref === null ||
        sandbox.provider_ref === null ||
        (await this.onlyStoppingSessions(tx, sandboxId)) ||
        !(await fence(tx))
      )
        return undefined;
      return this.markSleeping(tx, sandbox, { stopPending: true });
    });
    if (sleeping === undefined) return false;
    await this.stopOnShutdown(sleeping.id, sleeping.generation, signal);
    return true;
  }

  private async markSleepingForShutdown(id: string, generation: number, signal: AbortSignal) {
    if (signal.aborted) return;
    const state = await this.provider.inspect(id);
    if (state.status !== 'running' && state.status !== 'created') return;
    return this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, id, true);
      if (
        signal.aborted ||
        sandbox === undefined ||
        sandbox.generation !== generation ||
        !(LIVE_STATUSES as readonly string[]).includes(sandbox.status) ||
        sandbox.volume_ref === null ||
        sandbox.provider_ref === null ||
        (await this.onlyStoppingSessions(tx, id))
      )
        return;
      return this.markSleeping(tx, sandbox, { stopPending: true });
    });
  }

  private async stopOnShutdown(id: string, generation: number, signal: AbortSignal): Promise<void> {
    let removed = false;
    try {
      signal.throwIfAborted();
      await this.provider.stop(id, 10, signal);
      signal.throwIfAborted();
      await this.provider.remove(id, { removeVolume: false }, signal);
      removed = true;
    } finally {
      await this.db
        .updateTable('sandboxes')
        .set({ runner_server_id: null, ...(removed ? { provider_ref: null } : {}) })
        .where('id', '=', id)
        .where('status', '=', 'sleeping')
        .where('generation', '=', generation)
        .where('runner_server_id', '=', this.servers.id)
        .execute();
    }
    await this.notifySleeping(id);
  }

  /**
   * Counts active sandbox reservations across the installation.
   * @param db - Connection or transaction.
   * @returns Number of active sandboxes.
   */
  countActive(db: Db | Tx = this.db): Promise<number> {
    return countActiveSandboxes(db);
  }

  /**
   * Records workspace retirement in the transaction that replaces or clears
   * an orchestrator conversation. The monitor waits for a terminal sandbox.
   *
   * @param tx - Conversation lifecycle transaction, before locking its session.
   * @param sandboxId - Previous sandbox, or null for a dormant conversation.
   */
  async requestWorkspaceRetirement(tx: Tx, sandboxId: string | null): Promise<void> {
    if (sandboxId === null) return;
    await tx
      .updateTable('sandboxes')
      .set({ workspace_retirement_requested: true })
      .where('id', '=', sandboxId)
      .execute();
  }

  /**
   * Job handler: creates and starts the sandbox's container.
   *
   * @param data - Job payload.
   * @param job - Claimed pg-boss attempt.
   * @returns When the attempt has settled.
   * @throws Error to let pg-boss retry, while retries remain.
   */
  async provision(
    data: JobPayloads['sandbox.provision'],
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    return data.resume === true
      ? this.resumeOnExistingVolume(data.sandboxId, job)
      : this.startSandbox(data.sandboxId, false, job);
  }

  /**
   * Starts fresh compute on the sandbox's retained volume and rotates its runner token.
   * The caller must transition the sandbox to waking and enqueue a provisioning job.
   *
   * @param sandboxId - Sandbox whose workspace will be reused.
   * @param job - The active provisioning attempt.
   */
  async resumeOnExistingVolume(sandboxId: string, job: JobWithMetadata<unknown>): Promise<void> {
    await this.startSandbox(sandboxId, true, job);
  }

  private async startSandbox(
    sandboxId: string,
    resume: boolean,
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    const expected = resume ? 'waking' : 'provisioning';
    const snapshot = await this.db
      .selectFrom('sandboxes')
      .select([
        'id',
        'status',
        'image',
        'image_source',
        'refresh_image',
        'resource_cpus',
        'resource_memory_bytes',
        'resources_resized',
      ])
      .where('id', '=', sandboxId)
      .executeTakeFirst();
    if (snapshot?.status !== expected) return;
    // A sandbox started for the removed agent host mode has a runner that
    // still runs it: it takes the configured image (`refresh_image`).
    const image =
      snapshot.refresh_image && snapshot.image_source === null
        ? await this.configuredImage(sandboxId)
        : snapshot.image;
    const signal = await this.jobs.attemptSignal(this.db, job);
    // Image preparation only touches the shared image cache. A stop can finish
    // while it runs, and the locked lifecycle transaction below decides whether
    // this attempt still owns container creation and its build log.
    let buildLog: SandboxBuildLog | undefined;
    const prepare = async () => {
      const { resources } = await this.provisionSettings(this.db, snapshot, false);
      const built = await this.images.prepare(
        { ...snapshot, image },
        signal,
        (log) => {
          buildLog = log;
        },
        resources,
      );
      return { image: built, resources };
    };
    const prepared = await prepare().then(
      (result) => result,
      (error: unknown) => ({ error }),
    );
    signal.throwIfAborted();
    const outcome = await this.db.transaction().execute(async (tx) => {
      // No token holds while the sandbox is provisioning (its status refuses
      // every one): the new generation needs no lock on the tokens.
      const sandbox = await this.lock(tx, sandboxId);
      if (sandbox?.status !== expected || (await this.onlyStoppingSessions(tx, sandboxId))) return;
      await this.jobs.assertActive(tx, job, signal);
      if (buildLog !== undefined) {
        await tx
          .updateTable('sandboxes')
          .set({ image_build_log: JSON.stringify(buildLog) })
          .where('id', '=', sandboxId)
          .execute();
      }
      const token = `${RUNNER_TOKEN_PREFIX}${randomToken()}`;
      // The agent credential is sealed to this key's public half when the
      // runner asks for it; the private half never leaves the container env.
      const credentialKey = createSandboxCredentialKey();
      // A runner suspended before its first attach can start on the retained
      // volume with the ordinary attach path. There is no driver to restore yet.
      const initialAttach =
        resume && !sandbox.has_shared_sessions && sandbox.idle_command_id === null
          ? await tx
              .selectFrom('runner_commands')
              .select('id')
              .where('sandbox_id', '=', sandboxId)
              .where('kind', '=', 'session.attach')
              .where('status', '=', 'pending')
              .executeTakeFirst()
          : undefined;
      const wakeAttemptId = resume && initialAttach === undefined ? randomUUID() : null;
      const agentHome = await this.agentHomeFor(tx, sandbox).catch(async (error: unknown) => {
        if (!(error instanceof CatalogProbeInProgress)) throw error;
        await this.jobs.complete(tx, job, signal);
        await this.jobs.send(
          'sandbox.provision',
          { sandboxId, resume },
          { db: tx, singletonKey: sandboxId, startAfter: 2 },
        );
        return undefined;
      });
      if (agentHome === undefined) return;
      const agentHomeAccountId = agentHome?.accountId ?? null;
      const restrictedEgress = this.config.egress.mode === 'restricted';
      const runnerEnv: Record<string, string> = {
        ...this.config.sandbox.runnerEnv,
        ...(restrictedEgress
          ? egressProxyEnvironment(this.config.egress.proxyUrl, this.config.sandbox.runnerServerUrl)
          : {}),
        ...this.runnerTls.environment(),
        ORCH_SANDBOX_ID: sandboxId,
        ORCH_RUNNER_TOKEN: token,
        ...(wakeAttemptId === null ? {} : { [SANDBOX_WAKE_ATTEMPT_ENV]: wakeAttemptId }),
        ...(resume && sandbox.has_shared_sessions && sandbox.wake_session_id !== null
          ? { [SANDBOX_WAKE_SESSION_ENV]: sandbox.wake_session_id }
          : {}),
        [AGENT_CREDENTIAL_KEY_ENV]: credentialKey.privateKey,
        ...(agentHome === null ? {} : { [AGENT_HOME_ENV]: AGENT_HOME_DIR }),
        ...(agentHome?.sharedFile === undefined
          ? {}
          : { [SHARED_AGENT_HOME_FILE_ENV]: agentHome.sharedFile }),
      };
      let handle: SandboxHandle;
      let provision: Awaited<ReturnType<SandboxesService['provisionSettings']>>;
      try {
        // The row lock covers the removed container, its replacement and the
        // token. No stop or other provisioning attempt can interleave them.
        await this.jobs.assertActive(tx, job, signal);
        if ('error' in prepared) throw prepared.error;
        provision = await this.provisionSettings(tx, sandbox, true);
        const { resources, profile } = provision;
        if (
          sandbox.image_source?.kind === 'dockerfile' &&
          (resources.cpus < prepared.resources.cpus ||
            resources.memoryBytes < prepared.resources.memoryBytes)
        ) {
          throw new SandboxImageError(
            'Sandbox resource limits changed during the Dockerfile build. Start a new session.',
          );
        }
        const volume = sandbox.volume_ref;
        if (resume && volume === null)
          throw new SandboxImageError('The workspace volume is missing');
        await this.provider.remove(sandboxId, { removeVolume: false }, signal);
        await this.jobs.assertActive(tx, job, signal);
        handle = await createSandbox(
          this.provider,
          {
            sandboxId,
            image: prepared.image,
            ...(resume && volume !== null ? { existingVolumeRef: volume } : {}),
            ...(sandbox.image_source === null ? {} : { verifyRunner: true }),
            env: runnerEnv,
            restrictedEgress,
            resources,
            profile,
            ...(agentHome === null
              ? {}
              : {
                  agentHome: {
                    accountId: agentHome.accountId,
                    ...(agentHome.sharedFile === undefined ? {} : { readOnly: true }),
                  },
                }),
          },
          image === this.config.sandbox.agentsImage,
          signal,
          sandbox.image_source?.kind === 'image' ? sandbox.image_source.reference : image,
        );
        await this.jobs.assertActive(tx, job, signal);
        await this.provider.start(sandboxId, signal);
      } catch (error) {
        await this.jobs.assertActive(tx, job, signal);
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn('sandbox provisioning failed', {
          sandboxId,
          attempt: job.retryCount,
          message,
        });
        if (
          job.retryCount < job.retryLimit &&
          !(error instanceof SandboxImageError) &&
          !/no such image/i.test(message)
        )
          throw error;
        if (resume) {
          await this.markWakeFailed(tx, sandboxId, message);
          await this.jobs.complete(tx, job, signal);
          return { wakeFailed: true };
        }
        const ended = await this.markFailed(tx, sandboxId, 'provision_failed', message);
        await this.jobs.complete(tx, job, signal);
        return { ended };
      }
      // A runner that dials before this commits reconnects with the same token.
      // The new container is a new generation: no earlier token holds for it.
      const { generation } = await tx
        .updateTable('sandboxes')
        .set({
          ...(sandbox.refresh_image ? { image, refresh_image: false } : {}),
          status: 'starting',
          wake_attempt_id: wakeAttemptId,
          wake_session_id: wakeAttemptId === null ? null : sandbox.wake_session_id,
          status_reason: null,
          started_at: sql<Date>`clock_timestamp()`,
          provider_ref: handle.providerRef,
          resource_cpus: provision.resources.cpus,
          resource_memory_bytes: provision.resources.memoryBytes,
          volume_ref: handle.volumeRef,
          generation: nextGeneration(),
          agent_credential_key: credentialKey.publicKey,
          agent_home_account_id: agentHomeAccountId,
          updated_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', sandboxId)
        .returning('generation')
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('runner_tokens')
        .values({
          token_hash: hashToken(token),
          sandbox_id: sandboxId,
          generation,
          scopes: [...RUNNER_TOKEN_SCOPES],
        })
        .execute();
      if (agentHomeAccountId !== null) {
        const sessions = await tx
          .selectFrom('sessions')
          .select(['id', 'owner_id'])
          .where('sandbox_id', '=', sandboxId)
          .$if(sandbox.has_shared_sessions, (query) =>
            query.where('status', 'not in', TERMINAL_SESSION_STATUSES),
          )
          .execute();
        if (sessions.length > 0)
          await tx
            .insertInto('agent_account_deliveries')
            .values(
              sessions.map(({ id, owner_id }) => ({
                session_id: id,
                sandbox_id: sandboxId,
                account_id: agentHomeAccountId,
                user_id: owner_id,
                generation,
              })),
            )
            .onConflict((conflict) => conflict.doNothing())
            .execute();
      }
      await this.jobs.complete(tx, job, signal);
      return { providerRef: handle.providerRef };
    });
    if (outcome === undefined) return;
    if (outcome.ended !== undefined) {
      await this.afterFailure(sandboxId, outcome.ended);
      return;
    }
    await this.notifySessions(sandboxId);
    if (outcome.wakeFailed === true) return;
    this.logger.info('sandbox started', { sandboxId, providerRef: outcome.providerRef });
  }

  private async provisionSettings(
    db: Db | Tx,
    sandbox: Pick<
      SandboxRow,
      'id' | 'image_source' | 'resources_resized' | 'resource_cpus' | 'resource_memory_bytes'
    >,
    lock: boolean,
  ) {
    const { layers, settings, session } = await this.policies.forSandbox(db, sandbox.id, lock);
    const violations = [
      ...projectPolicyViolations(layers, settings, this.config),
      ...imagePolicyViolations(layers, sandbox.image_source),
      ...(session === undefined
        ? []
        : agentPolicyViolations(layers, {
            driver: AgentDriverIdSchema.parse(session.driver),
            model: session.model,
            approvalMode: session.approval_mode,
          })),
    ];
    if (violations.length > 0) {
      throw new SandboxImageError([...new Set(violations.map(({ message }) => message))].join(' '));
    }
    const limits = settings?.sandboxResources;
    for (const resource of ['diskBytes', 'pidsLimit'] as const) {
      if (limits?.[resource] !== undefined && !supportsCap(this.config, resource)) {
        throw new SandboxImageError(
          `The sandbox provider cannot enforce a per-project ${resource} limit.`,
        );
      }
    }
    const defaults = sandboxResourcesFor(layers, limits, this.config);
    const profile = sandboxProfileFor(layers, this.config.sandbox.profile);
    if (
      !sandbox.resources_resized ||
      sandbox.resource_cpus === null ||
      sandbox.resource_memory_bytes === null
    ) {
      return { resources: defaults, profile };
    }
    // A resized sandbox wakes with its granted limits, within the current approval maximum.
    const maximum = resolveSandboxTiers(layers, limits, this.config).tiers.approvalMax;
    const minimum = sandboxResizeFloor(defaults);
    const cpuCap = maximum.cpus;
    const memoryCap = maximum.memoryBytes;
    if (cpuCap < minimum.cpus || memoryCap < minimum.memoryBytes) {
      throw new SandboxImageError(
        'The approval maximum is below the minimum CPU or memory needed to wake this sandbox. Raise it and retry.',
      );
    }
    return {
      resources: {
        ...defaults,
        cpus: Math.min(Math.max(sandbox.resource_cpus, minimum.cpus), cpuCap),
        memoryBytes: Math.min(
          Math.max(Number(sandbox.resource_memory_bytes), minimum.memoryBytes),
          memoryCap,
        ),
      },
      profile,
    };
  }

  private async agentHomeFor(tx: Tx, sandbox: SandboxRow) {
    const source = tx.selectFrom('sessions').selectAll().where('sandbox_id', '=', sandbox.id);
    const session = await (
      sandbox.has_shared_sessions
        ? source.where('status', 'not in', TERMINAL_SESSION_STATUSES)
        : source
    )
      .orderBy('created_at')
      .executeTakeFirst();
    return session === undefined ? null : this.requiredAgentHome(tx, session);
  }

  /**
   * Determines which CLI sign-in volume a session needs before provisioning or joining.
   * Shared account homes are read-only and the runner uses a private, disposable copy.
   * @param tx - Transaction holding the sandbox's lifecycle lock.
   * @param session - The session's saved account choice and model routing context.
   * @returns The account ID and optional file to copy, or null to mount none.
   */
  async requiredAgentHome(
    tx: Tx,
    session: Parameters<typeof resolveSessionAgentAccount>[1] & { project_id: string | null },
  ): Promise<{ accountId: string; sharedFile?: string } | null> {
    if (this.config.modelGateway.only || !isAgentAccountAgent(session.driver)) return null;
    const api = MODEL_GATEWAY_API_OF_DRIVER[session.driver];
    if (api === null) return null;
    const routingOrganizationId =
      session.project_id === null ? null : session.agent_account_organization_id;
    const selection = (await readModelRouting(tx, routingOrganizationId)).select(api);
    if (selection.upstream !== null || !residencyAllows(selection)) return null;
    await lockAccountPolicy(tx, session.agent_account_organization_id);
    const { account } = await resolveSessionAgentAccount(tx, session);
    if (account?.kind !== 'cli_login' || !account.signed_in) return null;
    // Keep the credential volume from being retired during provisioning or a join.
    if (!(await lockActiveAgentAccount(tx, account.id))) return null;
    if (await accountHomeReservedForProbe(tx, account.id)) throw new CatalogProbeInProgress();
    if (account.user_id === session.owner_id) return { accountId: account.id };
    const sharedFile = account.agent === 'claude-code' ? '.credentials.json' : 'auth.json';
    return { accountId: account.id, sharedFile };
  }

  /**
   * Marks a sandbox failed and ends its sessions with `session.failed`.
   *
   * @remarks
   * The decision is re-checked under the row lock, on the current row: a
   * runner timeout only applies to a sandbox that is still `starting` and
   * still past its deadline (a hello may have won the race while the monitor
   * awaited Docker), a provisioning failure only to one still provisioning or
   * starting. The transition records a durable cleanup request for the
   * failed sandbox, and the monitor retries cleanup if Docker is unavailable.
   *
   * @param sandboxId - Sandbox.
   * @param reason - Failure reason recorded in the events.
   * @param message - Human-readable detail.
   * @returns True when the sandbox was failed by this call.
   */
  async fail(
    sandboxId: string,
    reason: 'provision_failed' | 'runner_timeout',
    message: string,
  ): Promise<boolean> {
    const ended = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      const applies =
        sandbox !== undefined &&
        (reason === 'runner_timeout'
          ? sandbox.status === 'starting' &&
            this.connectTimedOut(sandbox) &&
            !(await this.onlyStoppingSessions(tx, sandboxId))
          : sandbox.status === 'provisioning' || sandbox.status === 'starting');
      if (!applies) return null;
      if (sandbox.wake_attempt_id !== null) {
        await this.markWakeFailed(tx, sandboxId, message);
        return [];
      }
      return this.markFailed(tx, sandboxId, reason, message);
    });
    if (ended === null) {
      this.logger.info('sandbox failure skipped: its state changed', { sandboxId, reason });
      return false;
    }
    if (ended.length === 0) await this.notifySessions(sandboxId);
    else await this.afterFailure(sandboxId, ended);
    return true;
  }

  /**
   * Fails startup after a refusal attributable to the current sandbox runner.
   * During wake, leaves the session and its retained workspace available for retry.
   *
   * @param grant - The authenticated runner generation.
   * @param message - Why the runner was refused.
   */
  async failRunnerStart(
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation'>,
    message: string,
  ): Promise<void> {
    const { sandboxId } = grant;
    const ended = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      if (
        sandbox?.status !== 'starting' ||
        sandbox.generation !== grant.generation ||
        (await this.onlyStoppingSessions(tx, sandboxId))
      ) {
        return null;
      }
      if (sandbox.wake_attempt_id !== null) {
        await this.markWakeFailed(tx, sandboxId, message);
        return 'wake_failed' as const;
      }
      return this.markFailed(tx, sandboxId, 'provision_failed', message);
    });
    if (ended !== null) await this.afterFailure(sandboxId, ended);
  }

  /**
   * Settles a rejected initial orchestrator prompt and fails its worker atomically.
   * @param grant - The grant of the connection that received the command.
   * @param commandId - Rejected command.
   * @param reason - Why the first prompt was rejected.
   * @param isCurrent - Whether the runner connection still owns the sandbox.
   * @returns What ended, or null when the rejection was for another command.
   */
  async failWorkerStart(
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'>,
    commandId: string,
    reason: string,
    isCurrent: () => boolean,
  ): Promise<'session' | 'sandbox' | null> {
    const { sandboxId } = grant;
    const message = `The worker's initial prompt failed: ${secrets.redact(reason).slice(0, 1000)}`;
    const ended = await this.db.transaction().execute(async (tx) => {
      const command = await tx
        .selectFrom('runner_commands')
        .innerJoin('sessions', 'sessions.id', 'runner_commands.session_id')
        .select('sessions.id')
        .where('runner_commands.id', '=', commandId)
        .where('runner_commands.sandbox_id', '=', sandboxId)
        .where('sessions.orchestrator_initial_prompt_id', '=', commandId)
        .where('runner_commands.status', '=', 'pending')
        .executeTakeFirst();
      if (command === undefined) return null;
      const sandbox = await this.lockForEnd(tx, sandboxId);
      // Under the lock a hello takes too: a connection a newer one replaced,
      // on any server, ends nothing.
      if (
        sandbox?.status !== 'running' ||
        sandbox.generation !== grant.generation ||
        connectionRefusal(sandbox, grant) !== null
      ) {
        return null;
      }
      const worker = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', command.id)
        .where('sandbox_id', '=', sandboxId)
        .forUpdate()
        .executeTakeFirst();
      if (
        worker === undefined ||
        worker.status === 'stopping' ||
        isTerminalSessionStatus(worker.status) ||
        (await this.commands.findDetach(tx, command.id)) !== undefined ||
        !isCurrent() ||
        !(await this.commands.settle(sandboxId, commandId, message, tx))
      ) {
        return null;
      }
      if (await this.hasOtherLiveSession(tx, sandboxId, command.id)) {
        await this.failOnlySession(tx, sandboxId, command.id, 'protocol_error', message);
        return { sessionId: command.id };
      }
      return this.markFailed(tx, sandboxId, 'protocol_error', message);
    });
    if (ended === null) return null;
    if ('sessionId' in ended) {
      this.notifySessionEnded(sandboxId, ended.sessionId);
      return 'session';
    }
    await this.afterFailure(sandboxId, ended);
    return 'sandbox';
  }

  /**
   * Fails a sandbox whose runner cannot run its session: the session needs
   * a capability the runner did not announce (Setup steps without
   * `scripts`, environment variables without `environment`). A refused wake
   * records a retryable failure and keeps the session. Otherwise its sessions
   * end with `session.failed` (`provision_failed`, with the reason).
   *
   * @param grant - The grant of the connection the runner announced its capabilities on.
   * @param sessionId - Session whose attach needs the capability.
   * @param message - Why, for the user (names the capability).
   * @param isCurrent - Whether the runner connection still owns the sandbox.
   * @returns True when the sandbox was failed by this call.
   */
  async failUnsupported(
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'>,
    sessionId: string,
    message: string,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const { sandboxId } = grant;
    const ended = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      const waking = sandbox?.status === 'starting' && sandbox.wake_attempt_id !== null;
      // Under the lock a hello takes too: a replaced connection ends nothing.
      if (
        sandbox === undefined ||
        (sandbox.status !== 'running' && !waking) ||
        sandbox.generation !== grant.generation ||
        connectionRefusal(sandbox, grant) !== null ||
        (waking && (await this.onlyStoppingSessions(tx, sandboxId))) ||
        !isCurrent()
      ) {
        return null;
      }
      const session = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandboxId)
        .forUpdate()
        .executeTakeFirst();
      if (session === undefined || isTerminalSessionStatus(session.status)) return null;
      if (await this.hasOtherLiveSession(tx, sandboxId, sessionId)) {
        await this.failOnlySession(tx, sandboxId, sessionId, 'provision_failed', message);
        return [sessionId] as const;
      }
      if (waking) {
        await this.markWakeFailed(tx, sandboxId, message);
        return 'wake_failed' as const;
      }
      return { ended: await this.markFailed(tx, sandboxId, 'provision_failed', message) };
    });
    if (ended === null) return false;
    if (ended === 'wake_failed') await this.afterFailure(sandboxId, ended);
    else if ('ended' in ended) await this.afterFailure(sandboxId, ended.ended);
    else this.notifySessionEnded(sandboxId, sessionId);
    return true;
  }

  private async hasOtherLiveSession(
    tx: Tx,
    sandboxId: string,
    sessionId: string,
  ): Promise<boolean> {
    const other = await tx
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .where('id', '!=', sessionId)
      .where('status', 'not in', TERMINAL_STATUSES)
      .executeTakeFirst();
    return other !== undefined;
  }

  private async failOnlySession(
    tx: Tx,
    sandboxId: string,
    sessionId: string,
    reason: 'provision_failed' | 'protocol_error',
    message: string,
  ): Promise<void> {
    await this.eventLog.appendServerEvent(tx, sessionId, {
      type: 'session.failed',
      payload: { reason, message },
    });
    await this.commands.cancelPendingForSession(tx, sessionId);
    await this.jobs.send(
      'sandbox.stop',
      { sandboxId, sessionId, reason: 'session_failed' },
      {
        db: tx,
        singletonKey: `stop:${sessionId}`,
      },
    );
  }

  private notifySessionEnded(sandboxId: string, sessionId: string): void {
    this.commands.notify(sandboxId);
    this.eventLog.notifyAppended(sessionId);
  }

  private async markFailed(
    tx: Tx,
    sandboxId: string,
    reason: 'provision_failed' | 'runner_timeout' | 'protocol_error',
    message: string,
  ): Promise<string[]> {
    await this.scheduleFailedCleanup(tx, sandboxId, message);
    return this.endSessions(tx, sandboxId, (sessionId) =>
      this.eventLog.appendServerEvent(tx, sessionId, {
        type: 'session.failed',
        payload: { reason, message },
      }),
    );
  }

  private async scheduleFailedCleanup(tx: Tx, sandboxId: string, message: string): Promise<void> {
    await tx
      .updateTable('sandboxes')
      .set({
        status: 'failed',
        status_reason: message,
        runner_connected: false,
        cleanup_pending: true,
        generation: nextGeneration(),
        ...this.endedNow(),
      })
      .where('id', '=', sandboxId)
      .execute();
  }

  private async afterFailure(sandboxId: string, ended: string[] | 'wake_failed'): Promise<void> {
    this.bus.publish('sandbox.ended', { sandboxId });
    if (ended === 'wake_failed') {
      await this.notifySessions(sandboxId);
      return;
    }
    ended.forEach((sessionId) => {
      this.eventLog.notifyAppended(sessionId);
    });
    await this.cleanupFailed(sandboxId);
  }

  private async cleanupFailed(sandboxId: string): Promise<void> {
    try {
      await this.db.transaction().execute(async (tx) => {
        const sandbox = await this.lock(tx, sandboxId);
        if (
          sandbox === undefined ||
          !sandbox.cleanup_pending ||
          (sandbox.status !== 'failed' && sandbox.status !== 'wake_failed')
        )
          return;
        await this.provider.remove(sandboxId, { removeVolume: false });
        await tx
          .updateTable('sandboxes')
          .set({ cleanup_pending: false })
          .where('id', '=', sandboxId)
          .execute();
      });
    } catch (error) {
      this.logger.warn('cleanup after failure failed', { sandboxId, error: String(error) });
    }
  }

  /**
   * Job handler: waits (bounded) for the runner to detach the session, then
   * removes the container, keeps the volume and records the terminal outcome.
   *
   * @remarks
   * When ingest failed the session (history budget, clock skew) it has
   * already ended. If the sandbox has no live sessions, record a cleanup
   * intent for the monitor.
   *
   * @param data - Job payload.
   * @param job - Claimed attempt, when invoked by a queue worker.
   * @throws Error when removal or the active job claim fails.
   */
  async stopForSession(data: JobPayloads['sandbox.stop'], job?: Job<unknown>): Promise<void> {
    const { sandboxId, sessionId, reason } = data;
    // Ingest already failed the session: nothing to drain.
    const failed =
      reason !== 'user' && reason !== 'driver_failed' && reason !== AGENT_ACCOUNT_REVOKED;
    const attempt =
      job === undefined ? undefined : { job, signal: await this.jobs.attemptSignal(this.db, job) };
    const drained = failed || (await this.waitForDetach(sandboxId, sessionId, attempt?.signal));
    const result = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      if (
        sandbox === undefined ||
        (TERMINAL_STATUSES as readonly SandboxStatus[]).includes(sandbox.status)
      )
        return;
      const session = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandboxId)
        .forUpdate()
        .executeTakeFirst();
      if (session === undefined) return;
      const needsCleanup = failed
        ? session.status === 'failed'
        : !isTerminalSessionStatus(session.status) &&
          (session.status === 'stopping' ||
            (await this.commands.findDetach(tx, sessionId)) !== undefined);
      if (!needsCleanup) return;
      // The sleep command belongs to one outbox row but protects all participants.
      // Let the idle job finish or reject before a stop can retire that row.
      if (
        sandbox.status === 'idle_stopping' &&
        sandbox.has_shared_sessions &&
        !(await this.onlyStoppingSessions(tx, sandboxId))
      ) {
        return { error: new Error('Waiting for the shared sandbox sleep barrier') };
      }
      const last = !(await this.hasOtherLiveSession(tx, sandboxId, sessionId));
      if (failed) {
        if (last) {
          await this.scheduleFailedCleanup(tx, sandboxId, FAILED_CLEANUP_MESSAGES[reason]);
        }
        if (attempt !== undefined) await this.jobs.complete(tx, attempt.job, attempt.signal);
        return last ? 'cleanup scheduled' : { status: 'failed', sandboxEnded: false };
      }

      if (last) {
        if (attempt !== undefined) await this.jobs.assertActive(tx, attempt.job, attempt.signal);
        try {
          await this.provider.stop(sandboxId, 5, attempt?.signal);
          if (attempt !== undefined) await this.jobs.assertActive(tx, attempt.job, attempt.signal);
          await this.provider.remove(sandboxId, { removeVolume: false }, attempt?.signal);
        } catch (error) {
          if (attempt !== undefined) await this.jobs.assertActive(tx, attempt.job, attempt.signal);
          // Keep the stop intent durable even if one of the Docker calls failed.
          await tx
            .updateTable('sandboxes')
            .set({ status: 'stopping', updated_at: sql<Date>`clock_timestamp()` })
            .where('id', '=', sandboxId)
            .execute();
          return { error };
        }
        await tx
          .updateTable('sandboxes')
          .set({
            status: 'stopped',
            runner_connected: false,
            generation: nextGeneration(),
            ...this.endedNow(),
          })
          .where('id', '=', sandboxId)
          .execute();
      }
      if (
        !drained &&
        (sandbox.idle_command_id === null ||
          !(await sleepConfirmed(tx, sandbox.idle_command_id, sessionId)))
      ) {
        await this.recordPossibleLoss(
          tx,
          sessionId,
          'forced_stop',
          'The session was stopped before the runner confirmed it had sent everything; events may be missing.',
        );
      }
      if (reason === 'driver_failed') {
        const error = await tx
          .selectFrom('session_events')
          .select(sql<string>`payload->>'message'`.as('message'))
          .where('session_id', '=', sessionId)
          .where('type', '=', 'agent.error')
          .where(sql<boolean>`payload->'fatal' = 'true'::jsonb`)
          .orderBy('seq', 'desc')
          .executeTakeFirst();
        await this.eventLog.appendServerEvent(tx, sessionId, {
          type: 'session.failed',
          payload: { reason, message: error?.message ?? 'Agent driver failed' },
        });
      } else {
        await this.eventLog.appendServerEvent(tx, sessionId, {
          type: 'session.stopped',
          payload: { reason },
        });
      }
      await this.commands.cancelPendingForSession(tx, sessionId);
      if (attempt !== undefined) await this.jobs.complete(tx, attempt.job, attempt.signal);
      return { status: reason === 'driver_failed' ? 'failed' : 'stopped', sandboxEnded: last };
    });
    if (result === undefined) return;
    if (result === 'cleanup scheduled') {
      this.bus.publish('sandbox.ended', { sandboxId });
      await this.notifySessions(sandboxId);
      return;
    }
    if ('error' in result) throw result.error;
    this.bus.publish(result.sandboxEnded ? 'sandbox.ended' : 'sandbox.commands', { sandboxId });
    if (!result.sandboxEnded) await this.notifySessions(sandboxId);
    this.eventLog.notifyAppended(sessionId);
    this.logger.info('session ended', { sessionId, sandboxId, status: result.status });
  }

  /**
   * One pass of the crash monitor: inspects every live sandbox and records
   * crashes and runner connection timeouts. Also reconciles unfinished
   * lifecycle work after queue exhaustion or an interrupted cleanup.
   *
   * @remarks
   * Polling (rather than the Docker events stream) keeps the server stateless
   * and survives restarts: a crash that happened while the server was down is
   * found on the first pass. Public for tests.
   */
  async monitorTick(): Promise<void> {
    if (this.monitorRunning) return;
    this.monitorRunning = true;
    try {
      const live = await this.db
        .selectFrom('sandboxes')
        .selectAll()
        .where('status', 'in', LIVE_STATUSES)
        .execute();
      for (const sandbox of live) {
        const state = await this.provider.inspect(sandbox.id).catch((error: unknown) => {
          this.logger.warn('inspect failed', { sandboxId: sandbox.id, error: String(error) });
          return null;
        });
        if (state?.status === 'exited' || state?.status === 'missing') {
          await this.recordExit(sandbox.id, sandbox.generation, state);
        } else if (
          sandbox.status === 'starting' &&
          sandbox.wake_attempt_id !== null &&
          (await this.finishWake(sandbox.id))
        ) {
          continue;
        } else if (sandbox.status === 'starting' && this.connectTimedOut(sandbox)) {
          await this.fail(
            sandbox.id,
            'runner_timeout',
            'The runner did not connect in time. Check that the sandbox image is current and the runner can reach the server.',
          );
        }
      }
      await this.reconcileIdle();
      await this.reconcileLifecycle();
      await this.reconcileWorkspaceRetirement();
      if (Date.now() - this.releasedAt >= SERVER_HEARTBEAT_MS) {
        this.releasedAt = Date.now();
        await this.releaseGoneRunners();
      }
    } catch (error) {
      this.logger.error('monitor pass failed', { error: String(error) });
    } finally {
      this.monitorRunning = false;
    }
  }

  /**
   * Records access to a scoped session's live workspace or browser.
   * A request racing a sleep attempt also becomes a persistent wake request.
   *
   * @param sandboxId - Current sandbox of the authorized session.
   * @param sessionId - Session that received the activity.
   * @param userId - Authenticated account whose session visibility is checked.
   * @param viewerLeaseMs - Optional lifetime of a live browser viewer lease.
   * @returns Lifecycle state after recording access, if it still has a sandbox.
   */
  async touchForAccess(
    sandboxId: string | null,
    sessionId: string,
    userId: string,
    viewerLeaseMs?: number,
  ): Promise<SandboxStatus | undefined> {
    if (sandboxId === null) return undefined;
    const updated = await this.db
      .updateTable('sandboxes')
      .set({
        idle_activity_at: sql<Date>`clock_timestamp()`,
        idle_access_session_id: sessionId,
        ...(viewerLeaseMs === undefined
          ? {}
          : {
              idle_stream_until: sql<Date>`greatest(idle_stream_until,
                clock_timestamp() + ${viewerLeaseMs} * interval '1 millisecond')`,
            }),
      })
      .where('id', '=', sandboxId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('sessions')
            .select('id')
            .where('id', '=', sessionId)
            .where(sessionMembership(userId))
            .whereRef('sessions.sandbox_id', '=', 'sandboxes.id')
            .where('status', 'not in', TERMINAL_STATUSES),
        ),
      )
      .returning('status')
      .executeTakeFirst();
    return updated?.status;
  }

  /**
   * Suspends a running sandbox now, for an administrator: the idle sleep
   * path (a `sandbox.sleep` barrier over its live sessions, then the
   * `sandbox.sleep` job) without waiting for the idle timer.
   *
   * @remarks
   * The runner stays the authority: it rejects the barrier while a session
   * has active work, and the monitor (`reconcileSleep`) then
   * returns the sandbox to `running`. The checks here only answer early.
   *
   * @param sandboxId - The sandbox.
   * @returns `requested`; `not_running` when it is not running; `busy`
   *   while a session works or a command waits; `unsupported` when its
   *   runner is disconnected, cannot sleep or has no retained volume.
   */
  async requestSleep(
    sandboxId: string,
  ): Promise<'requested' | 'not_running' | 'busy' | 'unsupported'> {
    const outcome = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      if (sandbox?.status !== 'running') return 'not_running' as const;
      if (
        !sandbox.runner_connected ||
        !sandbox.runner_capabilities.includes(SANDBOX_SLEEP_CAPABILITY) ||
        sandbox.volume_ref === null
      )
        return 'unsupported' as const;
      const sessions = await tx
        .selectFrom('sessions')
        .select(['id', 'status'])
        .where('sandbox_id', '=', sandboxId)
        .where('status', 'not in', TERMINAL_STATUSES)
        .orderBy('id')
        .execute();
      const pending = await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('sandbox_id', '=', sandboxId)
        .where('status', '=', 'pending')
        .executeTakeFirst();
      const [first] = sessions;
      if (
        first === undefined ||
        pending !== undefined ||
        sessions.some((session) => session.status !== 'ready')
      )
        return 'busy' as const;
      const command = await this.commands.enqueue(tx, sandboxId, {
        kind: 'sandbox.sleep',
        sessionId: first.id,
        ...(sessions.length > 1 ? { sessionIds: sessions.map((session) => session.id) } : {}),
      });
      await tx
        .updateTable('sandboxes')
        .set({ status: 'idle_stopping', idle_command_id: command.commandId })
        .where('id', '=', sandboxId)
        .execute();
      return 'requested' as const;
    });
    if (outcome === 'requested') {
      this.commands.notify(sandboxId);
      await this.notifySessions(sandboxId);
    }
    return outcome;
  }

  /**
   * Asks for a suspended sandbox to wake, for an administrator: records
   * sandbox-wide activity (no accessing session), and the monitor's next
   * pass wakes it through any session it can resume, within the usual quota
   * checks.
   *
   * @remarks
   * A resumable session is not ended, not stopping, and has no detach
   * request (`queueWake`'s rule). The request names none, so a session that
   * stops before the monitor runs does not cancel the wake while another
   * remains; an access by a session keeps addressing that session.
   *
   * @param sandboxId - The sandbox.
   * @returns `requested`, or `not_sleeping` when it is neither suspended nor
   *   after a failed wake, or has no session the monitor can resume.
   */
  async requestWake(sandboxId: string): Promise<'requested' | 'not_sleeping'> {
    return this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lock(tx, sandboxId);
      if (sandbox?.status !== 'sleeping' && sandbox?.status !== 'wake_failed')
        return 'not_sleeping' as const;
      const stopping = this.stoppingSessions(tx).where('sandbox_id', '=', sandboxId).select('id');
      const resumable = await tx
        .selectFrom('sessions')
        .select('id')
        .where('sandbox_id', '=', sandboxId)
        .where('status', 'not in', TERMINAL_STATUSES)
        .where('id', 'not in', stopping)
        .executeTakeFirst();
      if (resumable === undefined) return 'not_sleeping' as const;
      await tx
        .updateTable('sandboxes')
        .set({
          idle_activity_at: sql<Date>`clock_timestamp()`,
          idle_access_session_id: null,
        })
        .where('id', '=', sandboxId)
        .execute();
      return 'requested' as const;
    });
  }

  /**
   * Resets a sandbox to a clean image, for an administrator: ends its
   * current compute and workspace, then provisions a fresh sandbox from its
   * image for the same sessions, which clone their repository again.
   *
   * @remarks
   * Under the sandbox and runner-token locks (`lockForEnd`), in one
   * transaction: each live session gets a `session.recovering` boundary
   * carrying the notice (its pending commands, queued prompts included, are
   * cancelled, as after a lost runner buffer) and a fresh `session.attach`
   * at its next sequence number, without `recovery`, so the new runner
   * clones and runs Setup. The sandbox moves to a new generation in
   * `provisioning`, which refuses every runner token, and a `sandbox.reset`
   * job commits with it (its own queue: a server that does not know resets
   * never claims it): the job removes the container and workspace volume
   * (the agent's credential volume is kept), retried, then starts the
   * replacement (`startAfterReset`). A running turn
   * ends with its container; the conversation history stays in Postgres,
   * uncommitted and unpushed work in the sandbox is lost.
   *
   * @param sandboxId - The sandbox.
   * @param notice - Timeline text of the boundary, naming the administrator.
   * @returns `requested`; `busy` while it is provisioning, starting,
   *   suspending or waking, while one of its sessions is stopping, or while
   *   a handoff, transfer or continuation is open; `not_running` when it has
   *   no live session; `shared` when sessions share a workspace and the
   *   replacement runner may not seed it (no `workspace.seed`, or a project
   *   image tag the provider does not verify); `{ quota }`
   *   when starting a suspended sandbox
   *   again would exceed a concurrency quota (its message).
   */
  async resetToCleanImage(
    sandboxId: string,
    notice: string,
  ): Promise<'requested' | 'busy' | 'not_running' | 'shared' | { quota: string }> {
    const outcome = await this.db.transaction().execute(async (tx) => {
      // The capacity lock before the sandbox lock, as a wake takes them: a
      // reset of a suspended sandbox starts compute like a wake does.
      await lockSandboxCapacity(tx);
      const sandbox = await this.lockForEnd(tx, sandboxId);
      if (sandbox === undefined) return 'not_running' as const;
      if (!['running', 'sleeping', 'wake_failed'].includes(sandbox.status)) return 'busy' as const;
      const sessions = await tx
        .selectFrom('sessions')
        .selectAll()
        .where('sandbox_id', '=', sandboxId)
        .where('status', 'not in', TERMINAL_STATUSES)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (sessions.length === 0) return 'not_running' as const;
      // A stopping session's detach must reach the runner that holds it: the
      // stop finishes first, then the sandbox can be reset.
      const stopping = await this.stoppingSessions(tx)
        .where('sandbox_id', '=', sandboxId)
        .select('id')
        .executeTakeFirst();
      if (stopping !== undefined) return 'busy' as const;
      const ids = sessions.map((session) => session.id);
      const moving = await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('sandbox_id', '=', sandboxId)
        .where('kind', 'in', ['session.transfer', 'session.handoff'])
        .where('status', '=', 'pending')
        .executeTakeFirst();
      const handoff = await tx
        .selectFrom('session_handoff_requests')
        .select('id')
        .where('session_id', 'in', ids)
        .where('closed_at', 'is', null)
        .executeTakeFirst();
      const continuing = await tx
        .selectFrom('session_continuations')
        .select('source_id')
        .where('source_id', 'in', ids)
        .where('status', 'in', ['writing', 'starting'])
        .executeTakeFirst();
      if (moving !== undefined || handoff !== undefined || continuing !== undefined)
        return 'busy' as const;
      const attaches: { sessionId: string; attach: RunnerCommand }[] = [];
      for (const session of sessions) {
        const previous = await tx
          .selectFrom('runner_commands')
          .select('command')
          .where('sandbox_id', '=', sandboxId)
          .where('session_id', '=', session.id)
          .where('kind', '=', 'session.attach')
          .orderBy('position', 'desc')
          .executeTakeFirst();
        const parsed = RunnerCommandSchema.safeParse(previous?.command);
        if (!parsed.success || parsed.data.kind !== 'session.attach') return 'busy' as const;
        attaches.push({ sessionId: session.id, attach: parsed.data });
      }
      // A worker that joined the sandbox works in a linked worktree of the
      // common checkout, which the fresh workspace does not have: whichever
      // session prepares first clones it, a linked one included, if the
      // replacement runner can (`workspace.seed`). The current runner tells
      // for the same image. Docker verifies a project image against the
      // installed official base (its runner is the installation's); another
      // provider pulls a tag as it is, which may hold an older runner, so
      // only a digest-pinned project image is trusted there. An image that
      // cannot seed would fail the linked sessions: refused before anything
      // changes.
      const source = sandbox.image_source;
      const unverifiedTag =
        source?.kind === 'image' &&
        this.provider.name !== 'docker' &&
        !source.reference.includes('@sha256:');
      if (
        attaches.some(
          ({ attach }) => attach.kind === 'session.attach' && attach.sharedWorkspace === true,
        ) &&
        (!sandbox.runner_capabilities.includes(WORKSPACE_SEED_CAPABILITY) || unverifiedTag)
      )
        return 'shared' as const;
      if (sandbox.status !== 'running') {
        try {
          await checkQuotas(
            tx,
            {
              organizationId: sandbox.organization_id ?? (await sandboxOrganization(tx, sandbox)),
              projectId: sandbox.project_id,
              userId: sandbox.owner_id,
            },
            await this.policies.layers(tx, sandbox.organization_id, true),
            this.config.sandbox.maxActive,
            'wake',
          );
        } catch (error) {
          if (!(error instanceof HttpException) || error.getStatus() !== 429) throw error;
          return { quota: error.message };
        }
      }
      for (const session of sessions) {
        const found = attaches.find((entry) => entry.sessionId === session.id);
        if (found?.attach.kind !== 'session.attach') continue;
        await this.commands.cancelPendingForSession(tx, session.id, 'sandbox reset');
        const marker = await this.eventLog.appendServerEvent(tx, session.id, {
          type: 'session.recovering',
          payload: { lastStoredSeq: session.last_seq, message: notice },
        });
        const {
          commandId: _commandId,
          conversationContext: _oldContext,
          handoffPauseId: _oldPause,
          recoveryBranch: _oldBranch,
          recovery: _oldRecovery,
          agentOptions: _oldOptions,
          ...body
        } = found.attach;
        const conversationContext =
          session.role === 'orchestrator' ? await readRestartContext(tx, session.id) : undefined;
        await this.commands.enqueue(tx, sandboxId, {
          ...body,
          driver: AgentDriverIdSchema.parse(session.driver),
          model: session.model,
          effort: session.effort,
          approvalMode: session.approval_mode,
          ...agentOptionsField(session.agent_options),
          ...(conversationContext === undefined ? {} : { conversationContext }),
          nextSeq: (marker?.seq ?? session.last_seq) + 1,
        });
      }
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'provisioning',
          status_reason: null,
          runner_connected: false,
          runner_server_id: null,
          runner_connection_id: null,
          volume_ref: null,
          idle_command_id: null,
          wake_attempt_id: null,
          wake_session_id: null,
          idle_access_session_id: null,
          idle_activity_at: null,
          preview_ports: [],
          generation: nextGeneration(),
          updated_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', sandboxId)
        .execute();
      // The intent commits before anything is deleted: the job removes the old
      // container and workspace (retried), then provisions the replacement.
      await this.jobs.send('sandbox.reset', { sandboxId }, { db: tx, singletonKey: sandboxId });
      return 'requested' as const;
    });
    if (outcome === 'requested') {
      this.bus.publish('sandbox.ended', { sandboxId });
      await this.notifySessions(sandboxId);
    }
    return outcome;
  }

  /**
   * Job `sandbox.reset`: removes a reset sandbox's old container and
   * workspace volume, then starts the replacement as a new sandbox would,
   * under this same job.
   *
   * @remarks
   * The reset committed before this runs, so a crash at any point leaves the
   * job to run again: removal is idempotent, and the replacement is created
   * only once the old volume is gone (Docker and Kubernetes would otherwise
   * hand back the volume of the same name). When removal fails on the last
   * attempt, the sandbox fails with the reason instead of waiting forever.
   *
   * @param sandboxId - The sandbox, in `provisioning`.
   * @param job - The active provisioning attempt.
   */
  private async startAfterReset(sandboxId: string, job: JobWithMetadata<unknown>): Promise<void> {
    const sandbox = await this.find(sandboxId);
    if (sandbox?.status !== 'provisioning') return;
    const signal = await this.jobs.attemptSignal(this.db, job);
    try {
      await this.provider.remove(sandboxId, { removeVolume: true }, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (job.retryCount < job.retryLimit) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('sandbox reset could not remove the old workspace', { sandboxId, message });
      await this.fail(
        sandboxId,
        'provision_failed',
        `The sandbox reset could not remove the old container and workspace: ${message}`,
      );
      return;
    }
    await this.startSandbox(sandboxId, false, job);
  }

  private async reconcileIdle(): Promise<void> {
    const rotation = await this.db
      .selectFrom('session_handoff_requests as handoff')
      .innerJoin('sessions', 'sessions.id', 'handoff.session_id')
      .innerJoin('sandboxes', 'sandboxes.id', 'sessions.sandbox_id')
      .select(['sandboxes.id as sandboxId', 'handoff.session_id as sessionId'])
      .where('handoff.state', '=', 'accepted')
      .where('handoff.ready_at', 'is', null)
      .where('handoff.closed_at', 'is', null)
      .whereRef('handoff.rotation_generation', '=', 'sandboxes.generation')
      .where('sandboxes.status', '=', 'running')
      .execute();
    for (const { sandboxId, sessionId } of rotation) {
      const requested = await this.db.transaction().execute(async (tx) => {
        const sandbox = await this.lock(tx, sandboxId, true);
        const session = await tx
          .selectFrom('sessions')
          .select('status')
          .where('id', '=', sessionId)
          .where('sandbox_id', '=', sandboxId)
          .forUpdate()
          .executeTakeFirst();
        if (
          sandbox?.status !== 'running' ||
          session === undefined ||
          isTerminalSessionStatus(session.status) ||
          (await this.commands.findDetach(tx, sessionId)) !== undefined
        )
          return false;
        const barrier = await tx
          .selectFrom('session_handoff_requests')
          .select('id')
          .where('session_id', '=', sessionId)
          .where('state', '=', 'accepted')
          .where('ready_at', 'is', null)
          .where('closed_at', 'is', null)
          .where('rotation_generation', '=', sandbox.generation)
          .executeTakeFirst();
        if (barrier === undefined) return false;
        await this.sleepForHandoff(tx, sandboxId, sessionId);
        return true;
      });
      if (requested) this.commands.notify(sandboxId);
    }
    const minutes = this.config.sandbox.idleStopMinutes;
    for (const { sandboxId } of await idleCandidates(this.db, minutes)) {
      const requested = await this.db.transaction().execute(async (tx) => {
        const sandbox = await this.lockForEnd(tx, sandboxId, true);
        if (sandbox?.status !== 'running') return;
        const [candidate] = await idleCandidates(tx, minutes, sandboxId);
        const [sessionId] = candidate?.sessionIds ?? [];
        if (candidate === undefined || sessionId === undefined) return;
        const command = await this.commands.enqueue(tx, sandboxId, {
          kind: 'sandbox.sleep',
          sessionId,
          ...(candidate.sessionIds.length > 1 ? { sessionIds: candidate.sessionIds } : {}),
        });
        await tx
          .updateTable('sandboxes')
          .set({ status: 'idle_stopping', idle_command_id: command.commandId })
          .where('id', '=', sandboxId)
          .execute();
        return true;
      });
      if (requested) {
        this.commands.notify(sandboxId);
        await this.notifySessions(sandboxId);
      }
    }

    const transitions = await this.db
      .selectFrom('sandboxes')
      .select(['id', 'status', 'generation', 'provider_ref'])
      .where('status', 'in', ['idle_stopping', 'sleeping', 'waking', 'wake_failed'])
      .execute();
    for (const { id, status, generation, provider_ref: providerRef } of transitions) {
      if (status === 'sleeping' && providerRef !== null) {
        // Finish a stop left by shutdown before taking the installation-wide
        // capacity lock. The provider may be slow or unavailable.
        try {
          if (!(await this.stopSleepingCompute(id, generation))) continue;
        } catch (error) {
          this.logger.warn('could not finish sandbox suspension', {
            sandboxId: id,
            error: String(error),
          });
          continue;
        }
      }
      const canWake = status === 'sleeping' || status === 'wake_failed';
      const changed = await this.db.transaction().execute(async (tx) => {
        if (canWake) await lockSandboxCapacity(tx);
        const sandbox = await this.lock(tx, id, true);
        if (sandbox === undefined) return false;
        if (sandbox.status === 'idle_stopping') return this.reconcileSleep(tx, sandbox);
        if (canWake && (sandbox.status === 'sleeping' || sandbox.status === 'wake_failed'))
          return this.queueWake(tx, sandbox);
        if (
          sandbox.status === 'waking' &&
          !(await this.jobs.hasPending(tx, 'sandbox.provision', id))
        ) {
          await this.markWakeFailed(tx, id, 'Wake job exhausted its attempts');
          return true;
        }
        return false;
      });
      if (changed) {
        this.commands.notify(id);
        await this.notifySessions(id);
      }
    }
  }

  /**
   * Cycles a paused session's compute to remount the recipient's account.
   * The accepted handoff command itself wakes the retained workspace.
   * @param tx - Transaction holding sandbox and session locks.
   * @param sandboxId - Sandbox with the sender's agent mount.
   * @param sessionId - Its single paused session.
   */
  async sleepForHandoff(tx: Tx, sandboxId: string, sessionId: string): Promise<void> {
    const command = await this.commands.enqueue(tx, sandboxId, {
      kind: 'sandbox.sleep',
      sessionId,
    });
    await tx
      .updateTable('sandboxes')
      .set({ status: 'idle_stopping', idle_command_id: command.commandId })
      .where('id', '=', sandboxId)
      .execute();
  }

  private async reconcileSleep(tx: Tx, sandbox: SandboxRow): Promise<boolean> {
    const commandId = sandbox.idle_command_id;
    if (commandId === null) return false;
    const command = await tx
      .selectFrom('runner_commands')
      .select(['status', 'session_id'])
      .where('id', '=', commandId)
      .executeTakeFirst();
    if (command === undefined || command.status === 'rejected') {
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'running',
          idle_command_id: null,
          idle_activity_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', sandbox.id)
        .execute();
      return true;
    }
    if (await sleepConfirmed(tx, commandId)) {
      const data = { sandboxId: sandbox.id, sessionId: command.session_id, commandId };
      if (!(await this.jobs.hasPending(tx, 'sandbox.sleep', commandId))) {
        await this.jobs.send('sandbox.sleep', data, { db: tx, singletonKey: commandId });
      }
    }
    return false;
  }

  private async sleepSandbox(
    data: JobPayloads['sandbox.sleep'],
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    const { sandboxId, commandId } = data;
    const signal = await this.jobs.attemptSignal(this.db, job);
    const slept = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      if (
        sandbox?.status !== 'idle_stopping' ||
        sandbox.idle_command_id !== commandId ||
        !(await sleepConfirmed(tx, commandId))
      )
        return false;
      await this.jobs.assertActive(tx, job, signal);
      await this.provider.stop(sandboxId, 5, signal);
      await this.jobs.assertActive(tx, job, signal);
      await this.provider.remove(sandboxId, { removeVolume: false }, signal);
      await this.markSleeping(tx, sandbox, { idle: true });
      await this.commands.settle(sandboxId, commandId, null, tx);
      await this.audit.recordIn(tx, {
        action: 'sandbox.idle_stop',
        actor: SYSTEM_ACTOR,
        target: { kind: 'sandbox', id: sandboxId },
        outcome: 'success',
      });
      await this.jobs.complete(tx, job, signal);
      return true;
    });
    if (!slept) return;
    await this.notifySleeping(sandboxId);
    const rotating = await this.db
      .selectFrom('session_handoff_requests')
      .select('id')
      .where('session_id', '=', data.sessionId)
      .where('state', '=', 'accepted')
      .where('rotation_generation', 'is not', null)
      .where('ready_at', 'is', null)
      .where('closed_at', 'is', null)
      .executeTakeFirst();
    if (rotating !== undefined) {
      const waking = await this.db.transaction().execute(async (tx) => {
        await lockSandboxCapacity(tx);
        const sandbox = await this.lock(tx, sandboxId);
        return sandbox?.status === 'sleeping' && (await this.queueWake(tx, sandbox));
      });
      if (waking) await this.notifySessions(sandboxId);
    }
  }

  private async markSleeping(
    tx: Tx,
    sandbox: SandboxRow,
    options: { idle?: true; stopPending?: true } = {},
  ): Promise<{ id: string; generation: number }> {
    const { id, idle_command_id: commandId } = sandbox;
    if (options.idle !== true && commandId !== null)
      await this.commands.settle(id, commandId, 'The sandbox was suspended', tx);
    const updated = await tx
      .updateTable('sandboxes')
      .set({
        status: 'sleeping',
        runner_connected: false,
        // A sleeping runner is unreachable, but its shutdown server owns the
        // pending provider stop while its heartbeat is live.
        runner_server_id: options.stopPending === true ? this.servers.id : null,
        provider_ref: options.stopPending === true ? sandbox.provider_ref : null,
        ...(options.idle === true
          ? {}
          : { idle_command_id: null, wake_attempt_id: null, wake_session_id: null }),
        generation: nextGeneration(),
        updated_at: sql<Date>`clock_timestamp()`,
      })
      .where('id', '=', id)
      .returning(['id', 'generation'])
      .executeTakeFirstOrThrow();
    await this.gitTokens.revokeOutstanding(tx, { sandboxId: id });
    return updated;
  }

  private async stopSleepingCompute(sandboxId: string, generation: number): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lock(tx, sandboxId, true);
      if (sandbox?.status !== 'sleeping' || sandbox.generation !== generation) return false;
      if (sandbox.provider_ref !== null) {
        const owner =
          sandbox.runner_server_id === null
            ? undefined
            : await tx
                .selectFrom('server_instances')
                .select('id')
                .where('id', '=', sandbox.runner_server_id)
                .where('heartbeat_at', '>', goneBefore())
                .executeTakeFirst();
        if (owner !== undefined) return false;
        await this.provider.stop(sandboxId, 10);
        await this.provider.remove(sandboxId, { removeVolume: false });
        await tx
          .updateTable('sandboxes')
          .set({ runner_server_id: null, provider_ref: null })
          .where('id', '=', sandboxId)
          .execute();
      }
      return true;
    });
  }

  private async notifySleeping(sandboxId: string): Promise<void> {
    this.bus.publish('sandbox.ended', { sandboxId });
    await this.notifySessions(sandboxId);
  }

  private async queueWake(tx: Tx, sandbox: SandboxRow): Promise<boolean> {
    if (
      (sandbox.status === 'sleeping' && sandbox.provider_ref !== null) ||
      sandbox.cleanup_pending ||
      (await this.onlyStoppingSessions(tx, sandbox.id))
    )
      return false;
    // A lifted kill switch: only work newer than the lift wakes a sandbox it suspended.
    if (await wakeHeldByKillSwitch(tx, sandbox.id)) return false;
    const failed = sandbox.status === 'wake_failed';
    const sleep =
      sandbox.idle_command_id === null
        ? undefined
        : await tx
            .selectFrom('runner_commands')
            .select(['created_at', 'session_id'])
            .where('id', '=', sandbox.idle_command_id)
            .executeTakeFirst();
    const since = failed ? sandbox.updated_at : (sleep?.created_at ?? sandbox.updated_at);
    const stopping = this.stoppingSessions(tx).where('sandbox_id', '=', sandbox.id).select('id');
    const live = tx
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', sandbox.id)
      .where('status', 'not in', TERMINAL_STATUSES)
      .where('id', 'not in', stopping);
    const pending = await tx
      .selectFrom('runner_commands')
      .select('session_id')
      .where('sandbox_id', '=', sandbox.id)
      .where('session_id', 'in', live)
      .where('status', '=', 'pending')
      // Transfer changes ownership immediately and refreshes the driver on the next wake.
      .where('kind', 'not in', ['sandbox.sleep', 'session.transfer'])
      .$if(failed, (qb) => qb.where('created_at', '>', since))
      .orderBy('position')
      .executeTakeFirst();
    let wakeSessionId = pending?.session_id;
    if (
      wakeSessionId === undefined &&
      sandbox.idle_activity_at !== null &&
      sandbox.idle_activity_at > since
    ) {
      const addressed = sandbox.idle_access_session_id ?? sleep?.session_id;
      let session =
        addressed === undefined
          ? await live.orderBy('id').executeTakeFirst()
          : await live.where('id', '=', addressed).executeTakeFirst();
      // Activity without an accessing session is a sandbox-wide request (an
      // admin wake): any session the monitor can resume serves it, even when
      // the sleep barrier's session has stopped since.
      if (session === undefined && sandbox.idle_access_session_id === null)
        session = await live.orderBy('id').executeTakeFirst();
      wakeSessionId = session?.id;
    }
    if (wakeSessionId === undefined) return false;
    try {
      await checkQuotas(
        tx,
        {
          organizationId: sandbox.organization_id ?? (await sandboxOrganization(tx, sandbox)),
          projectId: sandbox.project_id,
          userId: sandbox.owner_id,
        },
        await this.policies.layers(tx, sandbox.organization_id, true),
        this.config.sandbox.maxActive,
        'wake',
      );
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() !== 429) throw error;
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'wake_failed',
          status_reason: error.message,
          updated_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', sandbox.id)
        .execute();
      await this.audit.recordIn(tx, {
        action: 'sandbox.wake',
        actor: SYSTEM_ACTOR,
        target: { kind: 'sandbox', id: sandbox.id },
        outcome: 'denied',
      });
      return true;
    }
    await tx
      .updateTable('sandboxes')
      .set({
        status: 'waking',
        status_reason: null,
        wake_session_id: wakeSessionId,
        updated_at: sql<Date>`clock_timestamp()`,
      })
      .where('id', '=', sandbox.id)
      .execute();
    await this.jobs.send(
      'sandbox.provision',
      { sandboxId: sandbox.id, resume: true },
      {
        db: tx,
        singletonKey: sandbox.id,
      },
    );
    await this.audit.recordIn(tx, {
      action: 'sandbox.wake',
      actor: SYSTEM_ACTOR,
      target: { kind: 'sandbox', id: sandbox.id },
      outcome: 'success',
    });
    return true;
  }

  private async finishWake(sandboxId: string): Promise<boolean> {
    const changed = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId, true);
      if (sandbox?.status !== 'starting' || sandbox.wake_attempt_id === null) return false;
      const sleeping =
        sandbox.idle_command_id === null
          ? undefined
          : await tx
              .selectFrom('runner_commands')
              .select('session_id')
              .where('id', '=', sandbox.idle_command_id)
              .executeTakeFirst();
      const sessionId = sandbox.wake_session_id ?? sleeping?.session_id;
      if (sessionId === undefined || !sandbox.runner_connected) return false;
      const session = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandboxId)
        .forUpdate()
        .executeTakeFirst();
      if (
        session !== undefined &&
        !isTerminalSessionStatus(session.status) &&
        (await this.commands.findDetach(tx, sessionId)) === undefined
      ) {
        const result = await tx
          .selectFrom('session_events')
          .select(sql<string | null>`payload->>'error'`.as('error'))
          .where('session_id', '=', sessionId)
          .where('type', '=', 'session.resume_result')
          .where(sql<string>`payload->>'attemptId'`, '=', sandbox.wake_attempt_id)
          .orderBy('seq', 'desc')
          .executeTakeFirst();
        if (result === undefined) return false;
        if (result.error !== null) {
          if (!(await this.hasOtherLiveSession(tx, sandboxId, sessionId))) {
            await this.markWakeFailed(tx, sandboxId, result.error);
            return true;
          }
          await this.failOnlySession(tx, sandboxId, sessionId, 'provision_failed', result.error);
        }
      }
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'running',
          wake_attempt_id: null,
          wake_session_id: null,
          idle_command_id: null,
          idle_activity_at: sql<Date>`clock_timestamp()`,
          updated_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', sandboxId)
        .execute();
      return true;
    });
    if (changed) {
      this.commands.notify(sandboxId);
      await this.notifySessions(sandboxId);
    }
    return changed;
  }

  private async markWakeFailed(tx: Tx, sandboxId: string, message: string): Promise<void> {
    await tx
      .updateTable('sandboxes')
      .set({
        status: 'wake_failed',
        wake_attempt_id: null,
        status_reason: secrets.redact(message),
        cleanup_pending: true,
        runner_connected: false,
        runner_server_id: null,
        generation: nextGeneration(),
        updated_at: sql<Date>`clock_timestamp()`,
      })
      .where('id', '=', sandboxId)
      .execute();
  }

  private async reconcileLifecycle(): Promise<void> {
    const stops = await this.stoppingSessions(this.db).select(['id', 'sandbox_id']).execute();
    for (const { id, sandbox_id: sandboxId } of stops) {
      if (
        sandboxId === null ||
        (await this.jobs.hasPending(this.db, 'sandbox.stop', `stop:${id}`))
      ) {
        continue;
      }
      try {
        const request = await this.commands.findDetach(this.db, id);
        const reason =
          request?.reason === 'driver_failed' || request?.reason === AGENT_ACCOUNT_REVOKED
            ? request.reason
            : 'user';
        await this.stopForSession({ sandboxId, sessionId: id, reason });
      } catch (error) {
        this.logger.warn('stop reconciliation failed', { sandboxId, error: String(error) });
      }
    }

    const sandboxes = await this.db
      .selectFrom('sandboxes')
      .select(['id', 'status'])
      .where((eb) => eb.or([eb('status', '=', 'provisioning'), eb('cleanup_pending', '=', true)]))
      .execute();
    for (const { id, status } of sandboxes) {
      if (status === 'failed' || status === 'wake_failed') {
        await this.cleanupFailed(id);
      } else if (
        status === 'provisioning' &&
        !(await this.jobs.hasPending(this.db, 'sandbox.provision', id)) &&
        !(await this.jobs.hasPending(this.db, 'sandbox.reset', id))
      ) {
        const ended = await this.db.transaction().execute(async (tx) => {
          const sandbox = await this.lockForEnd(tx, id);
          if (
            sandbox?.status !== 'provisioning' ||
            (await this.onlyStoppingSessions(tx, id)) ||
            (await this.jobs.hasPending(tx, 'sandbox.provision', id)) ||
            (await this.jobs.hasPending(tx, 'sandbox.reset', id))
          )
            return null;
          return this.markFailed(
            tx,
            id,
            'provision_failed',
            'Provisioning job exhausted its attempts',
          );
        });
        if (ended !== null) await this.afterFailure(id, ended);
      }
    }
  }

  private async reconcileWorkspaceRetirement(): Promise<void> {
    const retired = await this.db
      .selectFrom('sandboxes')
      .select('id')
      .where('workspace_retirement_requested', '=', true)
      .where('status', 'in', TERMINAL_STATUSES)
      .execute();
    for (const { id } of retired) {
      try {
        const archived = await this.db.transaction().execute(async (tx) => {
          const sandbox = await this.lockForEnd(tx, id);
          if (
            !sandbox?.workspace_retirement_requested ||
            !TERMINAL_SANDBOX_STATUSES.includes(sandbox.status)
          )
            return [];
          const sessions = await tx
            .selectFrom('sessions')
            .select(['id', 'archived_at', 'project_id', 'role'])
            .where('sandbox_id', '=', id)
            .execute();
          if (
            sessions.some(
              (session) =>
                session.archived_at === null ||
                session.project_id === null ||
                session.role !== 'orchestrator',
            )
          )
            return [];

          await this.provider.remove(id, { removeVolume: true });
          // The sandbox FK clears the archived conversation's sandboxId.
          // Its session, events, and child links remain available.
          await tx.deleteFrom('sandboxes').where('id', '=', id).execute();
          return sessions;
        });
        for (const session of archived)
          this.bus.publish('session.changed', { sessionId: session.id });
      } catch (error) {
        this.logger.warn('workspace retirement failed', { sandboxId: id, error: String(error) });
      }
    }
  }

  private async onlyStoppingSessions(tx: Tx, sandboxId: string): Promise<boolean> {
    const stopping = this.stoppingSessions(tx).where('sandbox_id', '=', sandboxId).select('id');
    const survivor = await tx
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .where('status', 'not in', TERMINAL_STATUSES)
      .where('id', 'not in', stopping)
      .executeTakeFirst();
    return survivor === undefined;
  }

  private stoppingSessions(db: DbOrTx) {
    return db
      .selectFrom('sessions')
      .where('status', 'not in', TERMINAL_STATUSES)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'stopping'),
          eb.exists(
            eb
              .selectFrom('runner_commands')
              .select('id')
              .whereRef('session_id', '=', 'sessions.id')
              .whereRef('sandbox_id', '=', 'sessions.sandbox_id')
              .where('kind', '=', 'session.detach'),
          ),
        ]),
      );
  }

  /**
   * Checks a runner's token for one use: the WebSocket upgrade or a request
   * to a runner route.
   *
   * @remarks
   * In order: the token must be known; issued for its sandbox's current
   * generation (else `token_superseded`); its sandbox must accept runners;
   * the request must come from that sandbox's address, the direct socket
   * peer, never a forwarding header; and the token must carry `scope`
   * (else `insufficient_scope`). Every other refusal is `unauthorized`. The
   * generation is checked before the address: the container of an earlier
   * generation is gone, so its address could not tell why.
   *
   * @param request - The request: its `Authorization` header and socket.
   * @param scope - The scope this use needs.
   * @param channel - Whether this is the runner's event-channel upgrade.
   * @returns The sandbox and the token's grant, or the refusal.
   * @throws Error if the database or provider lookup fails.
   */
  async authorizeRunner(
    request: Pick<IncomingMessage, 'headers' | 'socket'>,
    scope: RunnerTokenScope,
    channel: 'http' | 'upgrade' = 'http',
  ): Promise<RunnerAuthorization> {
    const { authorization, sandboxId, reason } = await this.checkRunner(request, scope, channel);
    if (!authorization.ok) {
      const origin = this.audit.origin(request);
      // Anyone who reaches a runner route can repeat a refusal, and a runner
      // retries while its sandbox starts: once a minute per address bucket
      // (an IPv6 /64), sandbox, code and scope.
      await this.audit.record({
        action: 'runner.token_refused',
        actor: sandboxId === null ? ANONYMOUS_ACTOR : { kind: 'runner', sandboxId },
        target: { kind: 'sandbox', id: sandboxId },
        outcome: 'denied',
        origin,
        metadata: { scope, code: authorization.code, reason },
        dedupe: {
          key: JSON.stringify([
            clientAddressBucket(clientAddress(request, this.config.trustedProxies)),
            sandboxId,
            authorization.code,
            scope,
          ]),
          windowSeconds: RUNNER_REFUSAL_AUDIT_WINDOW_SECONDS,
        },
      });
    }
    return authorization;
  }

  /**
   * Checks a runner's token; see {@link SandboxesService.authorizeRunner}.
   *
   * @param request - The request: its `Authorization` header and socket.
   * @param scope - The scope this use needs.
   * @param channel - Whether this is the runner's event-channel upgrade.
   * @returns The result, the token's sandbox when it is known, and why it
   *   was refused (for the audit log).
   * @throws Error if the database or provider lookup fails.
   */
  private async checkRunner(
    request: Pick<IncomingMessage, 'headers' | 'socket'>,
    scope: RunnerTokenScope,
    channel: 'http' | 'upgrade',
  ): Promise<{ authorization: RunnerAuthorization; sandboxId: string | null; reason: string }> {
    const refuse = (
      code: RunnerAuthErrorCode,
      reason: string,
      sandboxId: string | null = null,
    ): { authorization: RunnerAuthorization; sandboxId: string | null; reason: string } => ({
      authorization: { ok: false, code },
      sandboxId,
      reason,
    });
    const token = bearerToken(request.headers.authorization);
    const remoteAddress = request.socket.remoteAddress;
    const remoteFamily = remoteAddress === undefined ? 0 : isIP(remoteAddress);
    if (token === '') return refuse('unauthorized', 'missing_token');
    if (remoteAddress === undefined || remoteFamily === 0) {
      return refuse('unauthorized', 'unknown_address');
    }
    const row = await this.db
      .selectFrom('runner_tokens as token')
      .innerJoin('sandboxes', 'sandboxes.id', 'token.sandbox_id')
      .selectAll('sandboxes')
      .select(['token.generation as token_generation', 'token.scopes as token_scopes'])
      .where('token.token_hash', '=', hashToken(token))
      .executeTakeFirst();
    if (row === undefined) {
      const loginId =
        channel === 'upgrade' ? await this.agentLogins.refuseEventRunner(request) : null;
      return loginId === null
        ? refuse('unauthorized', 'unknown_token')
        : refuse('unauthorized', 'sign_in_runner_on_events_channel', loginId);
    }
    const { token_generation: generation, token_scopes: scopes, ...sandbox } = row;
    const grant: RunnerGrant = { sandboxId: sandbox.id, generation, scopes: parseScopes(scopes) };
    const refusal = grantRefusal(sandbox, grant);
    if (refusal !== null) {
      return refuse(
        refusal,
        refusal === 'token_superseded' ? 'superseded' : `sandbox_${sandbox.status}`,
        sandbox.id,
      );
    }
    const addresses = await this.provider.runnerAddresses(sandbox.id, token);
    // Node's IP matcher also handles IPv4-mapped IPv6 peers on dual-stack listeners.
    const peers = new BlockList();
    for (const address of addresses) {
      const family = isIP(address);
      if (family !== 0) peers.addAddress(address, family === 4 ? 'ipv4' : 'ipv6');
    }
    if (!peers.check(remoteAddress, remoteFamily === 4 ? 'ipv4' : 'ipv6')) {
      return refuse('unauthorized', 'wrong_address', sandbox.id);
    }
    if (!grant.scopes.includes(scope)) {
      if (channel === 'upgrade' && sandbox.status === 'starting') {
        await this.failRunnerStart(
          grant,
          'The sandbox runner token does not allow event connections. Restart the session to provision a new token.',
        );
      }
      return refuse('insufficient_scope', 'missing_scope', sandbox.id);
    }
    if (
      channel === 'upgrade' &&
      sandbox.status === 'starting' &&
      request.headers[SANDBOX_RUNNER_EPOCH_HEADER] !== SANDBOX_RUNNER_EPOCH
    ) {
      const image =
        sandbox.image_source?.kind === 'image' ? sandbox.image_source.reference : sandbox.image;
      await this.failRunnerStart(
        grant,
        incompatibleSandboxImageMessage(image, sandbox.image === this.config.sandbox.agentsImage),
      );
      return refuse('unauthorized', 'image_incompatible', sandbox.id);
    }
    return { authorization: { ok: true, sandbox, grant }, sandboxId: sandbox.id, reason: 'ok' };
  }

  /**
   * Checks that a grant still holds, for a connection opened with it: its
   * sandbox is at the same generation and accepts runners.
   *
   * @param grant - The grant of the connection's token.
   * @returns The refusal, or null when the grant holds.
   */
  runnerGrantRefusal(grant: RunnerGrant): Promise<RunnerGrantRefusal | null> {
    return checkRunnerGrant(this.db, grant);
  }

  /**
   * Tells which open runner connections no longer hold (SEC-15, F10).
   *
   * @param grants - The grants of the open connections.
   * @returns The refusal of each sandbox whose grant no longer holds: the
   *   sandbox ended or was deleted, moved to another generation, or a newer
   *   connection replaced this one (on any server).
   */
  async runnerRefusals(grants: readonly RunnerGrant[]): Promise<Map<string, RunnerGrantRefusal>> {
    const refusals = new Map<string, RunnerGrantRefusal>();
    if (grants.length === 0) return refusals;
    const rows = await this.db
      .selectFrom('sandboxes')
      .select(['id', 'generation', 'status', 'runner_connection_id'])
      .where(
        'id',
        'in',
        grants.map(({ sandboxId }) => sandboxId),
      )
      .execute();
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const grant of grants) {
      const row = byId.get(grant.sandboxId);
      const refusal = grantRefusal(row, grant) ?? connectionRefusal(row, grant);
      if (refusal !== null) refusals.set(grant.sandboxId, refusal);
    }
    return refusals;
  }

  /**
   * Records that a sandbox's runner connected (and completed its hello), on
   * this server, with a connection of its own.
   *
   * @remarks
   * The sandbox's runner tokens are locked `FOR UPDATE` after its row and
   * before its sessions, the order of every lifecycle transaction. So the
   * hello waits for the writes in progress of any earlier connection, on any
   * server, and every later write of such a connection sees the new
   * connection id and is refused (`replaced`, see `checkRunnerGrant`).
   *
   * @param grant - The grant of the connection's token.
   * @param capabilities - Features announced by this connection.
   * @param connectionId - The connection's id, recorded as the current one.
   * @returns Whether the sandbox still accepts runner connections with that
   *   grant (same generation, a status that accepts runners).
   */
  async runnerConnected(
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation'>,
    capabilities: string[],
    connectionId: string,
  ): Promise<boolean> {
    const { sandboxId } = grant;
    const connected = await this.db.transaction().execute(async (tx) => {
      const sandbox = await tx
        .updateTable('sandboxes')
        .set({
          runner_connected: true,
          runner_server_id: this.servers.id,
          runner_connection_id: connectionId,
          runner_capabilities: capabilities,
          runner_last_seen_at: sql<Date>`now()`,
          updated_at: sql<Date>`now()`,
          status: sql<SandboxStatus>`case when status = 'starting' and wake_attempt_id is null
            then 'running' else status end`,
          idle_activity_at: sql<Date>`clock_timestamp()`,
        })
        .where('id', '=', sandboxId)
        .where('generation', '=', grant.generation)
        .where('status', 'in', RUNNER_STATUSES)
        .returning(['id', 'image', 'image_source'])
        .executeTakeFirst();
      if (sandbox === undefined) return false;
      await lockRunnerTokens(tx, sandboxId);
      await tx
        .updateTable('sessions')
        .set({
          runner_stream_redacted: sql<boolean>`coalesce(runner_stream_redacted, true)
            and ${capabilities.includes('redaction.stream')}`,
        })
        .where('sandbox_id', '=', sandboxId)
        .where('role', '=', 'worker')
        .where('status', 'not in', TERMINAL_STATUSES)
        .execute();
      // Learned per configured image for the orchestrator's pre-start check.
      if (sandbox.image_source === null) {
        await recordRunnerImageCapabilities(tx, sandbox.image, capabilities);
      }
      return true;
    });
    if (connected) {
      // The server that held an earlier connection closes it at once.
      this.bus.publish('sandbox.runner', { sandboxId });
      await this.notifySessions(sandboxId);
    }
    return connected;
  }

  /**
   * Records again the connections this server still holds whose record was
   * released while they were open, when each is still the latest connection
   * of its sandbox: after this server was taken for gone, or by a release
   * that read its heartbeat just before it recovered. One statement.
   *
   * @remarks
   * Called when the heartbeat finds this server was taken for gone, and at
   * every liveness pass of the gateway (15 s), which repairs what a race left.
   *
   * @param grants - Grants of this server's current connections; those
   *   without a connection id (no hello yet) are skipped.
   * @returns The sandboxes whose record was restored, once their sessions
   *   were told: the caller closes again what closed meanwhile.
   */
  async reassertRunners(grants: readonly RunnerGrant[]): Promise<ReadonlySet<string>> {
    const held = grants.flatMap((grant) =>
      grant.connectionId === undefined
        ? []
        : [sql`(${grant.sandboxId}::uuid, ${grant.generation}::int, ${grant.connectionId}::uuid)`],
    );
    if (held.length === 0) return new Set();
    const { rows } = await sql<{ id: string }>`
      update sandboxes
      set runner_connected = true, runner_server_id = ${this.servers.id}
      where (id, generation, runner_connection_id) in (${sql.join(held)})
        and not runner_connected
        and status in (${sql.join([...RUNNER_STATUSES])})
      returning id
    `.execute(this.db);
    for (const { id } of rows) await this.notifySessions(id);
    return new Set(rows.map(({ id }) => id));
  }

  /**
   * Records that a connected runner is alive (pong or message).
   *
   * @param grant - The grant of the connection's token: a connection of an
   *   earlier generation records nothing.
   */
  async runnerSeen(grant: Pick<RunnerGrant, 'sandboxId' | 'generation'>): Promise<void> {
    await this.db
      .updateTable('sandboxes')
      .set({ runner_last_seen_at: sql<Date>`now()` })
      .where('id', '=', grant.sandboxId)
      .where('generation', '=', grant.generation)
      .execute();
  }

  /**
   * Records that a sandbox's runner disconnected.
   *
   * @param grant - The grant of the connection's token: a connection of an
   *   earlier generation closing says nothing about the current runner. With
   *   a connection id (its hello was recorded), only that connection's record
   *   is cleared; without one, only a record of this server: a newer
   *   connection, maybe on another server, keeps its own. The connection id
   *   stays, as the fence that keeps refusing the connections it replaced.
   */
  async runnerDisconnected(
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'>,
  ): Promise<void> {
    const { sandboxId } = grant;
    const cleared = await this.db
      .updateTable('sandboxes')
      .set({
        runner_connected: false,
        runner_server_id: null,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', sandboxId)
      .where('generation', '=', grant.generation)
      .where('runner_connected', '=', true)
      .where((eb) =>
        grant.connectionId === undefined
          ? eb('runner_server_id', '=', this.servers.id)
          : eb('runner_connection_id', '=', grant.connectionId),
      )
      .executeTakeFirst();
    if (cleared.numUpdatedRows > 0n) await this.notifySessions(sandboxId);
  }

  /**
   * Reads a sandbox row.
   *
   * @param sandboxId - Sandbox.
   * @returns The row, or undefined.
   */
  find(sandboxId: string): Promise<SandboxRow | undefined> {
    return this.db
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .executeTakeFirst();
  }

  private async recordExit(
    sandboxId: string,
    generation: number,
    state: SandboxState,
  ): Promise<void> {
    const reason = state.oomKilled
      ? 'oom_killed'
      : state.volumeMissing
        ? 'volume_missing'
        : state.status === 'missing'
          ? 'container_missing'
          : 'container_exited';
    const message =
      reason === 'oom_killed'
        ? 'The sandbox was killed because it ran out of memory'
        : reason === 'volume_missing'
          ? 'The sandbox volume disappeared. Saved history is available. Start or restart a session to continue.'
          : reason === 'container_missing'
            ? 'The sandbox container disappeared'
            : `The sandbox container exited with code ${String(state.exitCode)}${state.error ? `: ${state.error}` : ''}`;
    const ended = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lockForEnd(tx, sandboxId);
      if (
        sandbox === undefined ||
        sandbox.generation !== generation ||
        !(LIVE_STATUSES as readonly string[]).includes(sandbox.status) ||
        (sandbox.status === 'idle_stopping' &&
          sandbox.idle_command_id !== null &&
          (await sleepConfirmed(tx, sandbox.idle_command_id))) ||
        (await this.onlyStoppingSessions(tx, sandboxId))
      ) {
        return null;
      }
      if (
        state.status === 'exited' &&
        state.exitCode === SANDBOX_SUSPENDED_EXIT_CODE &&
        !state.oomKilled &&
        !state.volumeMissing &&
        sandbox.volume_ref !== null
      ) {
        await this.markSleeping(tx, sandbox);
        return 'sleeping' as const;
      }
      if (sandbox.status === 'starting' && sandbox.wake_attempt_id !== null) {
        await this.markWakeFailed(tx, sandboxId, message);
        return 'wake_failed' as const;
      }
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'crashed',
          status_reason: message,
          exit_code: state.exitCode,
          oom_killed: state.oomKilled,
          runner_connected: false,
          generation: nextGeneration(),
          ...this.endedNow(),
        })
        .where('id', '=', sandboxId)
        .execute();
      return this.endSessions(tx, sandboxId, async (sessionId) => {
        // The runner may have held events the server never received.
        await this.recordPossibleLoss(
          tx,
          sessionId,
          'crash',
          'The sandbox crashed; events it had not sent yet are lost.',
        );
        return this.eventLog.appendServerEvent(tx, sessionId, {
          type: 'session.crashed',
          payload: { reason, exitCode: state.exitCode, oomKilled: state.oomKilled, message },
        });
      });
    });
    if (ended === null) return;
    if (ended === 'sleeping') {
      await this.notifySleeping(sandboxId);
      return;
    }
    this.bus.publish('sandbox.ended', { sandboxId });
    if (ended === 'wake_failed') {
      await this.notifySessions(sandboxId);
      return;
    }
    ended.forEach((sessionId) => {
      this.eventLog.notifyAppended(sessionId);
    });
    if (ended.length > 0)
      this.logger.warn('sandbox crashed', { sandboxId, reason, exitCode: state.exitCode });
  }

  private async endSessions(
    tx: Tx,
    sandboxId: string,
    append: (sessionId: string) => Promise<SessionEvent | null>,
  ): Promise<string[]> {
    const sessions = await tx
      .selectFrom('sessions')
      .select(['id', 'status'])
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const ended: string[] = [];
    for (const session of sessions) {
      if (isTerminalSessionStatus(session.status)) continue;
      await append(session.id);
      await this.commands.cancelPendingForSession(tx, session.id);
      ended.push(session.id);
    }
    return ended;
  }

  private async waitForDetach(
    sandboxId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const detach = await this.commands.findDetach(this.db, sessionId);
    const deadline =
      (detach?.created_at.getTime() ?? Date.now()) +
      this.config.sandbox.stopTimeoutSeconds * 1000 +
      (detach?.reason === AGENT_ACCOUNT_REVOKED ? 0 : await cleanupAllowanceMs(this.db, sessionId));
    for (;;) {
      signal?.throwIfAborted();
      const session = await this.db
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandboxId)
        .executeTakeFirst();
      // A pending detach can still project a live status. A terminal event
      // during cleanup can queue a separate teardown that needs this worker.
      if (session === undefined || isTerminalSessionStatus(session.status)) return false;
      if (session.status === 'stopping') return true;
      if (Date.now() >= deadline) break;
      const sandbox = await this.find(sandboxId);
      if (sandbox === undefined || !sandbox.runner_connected) {
        // Nobody to wait for (never connected, or gone): give a reconnecting runner a moment.
        if (sandbox?.status !== 'running') return false;
      }
      await sleep(250, undefined, { signal });
    }
    this.logger.warn('runner did not detach in time; stopping anyway', { sandboxId, sessionId });
    return false;
  }

  /**
   * Records that a session's history may be incomplete (F03), just before its
   * terminal event. Nothing is recovered: the marker makes the possible loss
   * visible instead of silent.
   *
   * @param tx - Open transaction.
   * @param sessionId - Session.
   * @param reason - Why events may be missing.
   * @param message - Human-readable explanation.
   */
  private async recordPossibleLoss(
    tx: Tx,
    sessionId: string,
    reason: 'forced_stop' | 'crash',
    message: string,
  ): Promise<void> {
    // Locked first: a concurrent ingest cannot move last_seq past the value
    // the marker reports.
    const row = await tx
      .selectFrom('sessions')
      .select(['last_seq', 'sandbox_id'])
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (
      row === undefined ||
      !(await this.runnerMayHoldEvents(tx, sessionId, row.last_seq, row.sandbox_id))
    ) {
      return;
    }
    await this.eventLog.appendServerEvent(tx, sessionId, {
      type: 'session.history_incomplete',
      payload: { reason, lastStoredSeq: row.last_seq, message },
    });
  }

  /**
   * Tells whether a runner may hold events of a session that the server
   * never received.
   *
   * @remarks
   * No when the runner's last event, `session.detached`, is stored (events
   * are stored in seq order, so nothing before it is missing). No when no
   * runner ever acknowledged the attach and no runner event is stored: no
   * runner held the session. (A runner that crashed right after sending its
   * ack, before the ack and any event arrived, is not covered.)
   *
   * @param tx - Open transaction.
   * @param sessionId - Session.
   * @param lastSeq - Its highest stored seq.
   * @param sandboxId - Sandbox of the current run.
   * @returns True when events may be missing.
   */
  private async runnerMayHoldEvents(
    tx: Tx,
    sessionId: string,
    lastSeq: number,
    sandboxId: string | null,
  ): Promise<boolean> {
    if (sandboxId === null) return false;
    const restart = await tx
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('type', '=', 'session.restarted')
      .orderBy('seq', 'desc')
      .executeTakeFirst();
    const runStart = restart?.seq ?? 0;
    const detached = await tx
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('type', '=', 'session.detached')
      .where('seq', '>', runStart)
      .executeTakeFirst();
    if (detached !== undefined) return false;
    const runnerEvents = await tx
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('seq', '<=', lastSeq)
      .where('seq', '>', runStart)
      .where('type', 'not in', [...SERVER_EVENT_TYPES])
      .limit(1)
      .executeTakeFirst();
    if (runnerEvents !== undefined) return true;
    const attachAcked = await tx
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('sandbox_id', '=', sandboxId)
      .where('kind', '=', 'session.attach')
      .where('status', '=', 'acked')
      .executeTakeFirst();
    return attachAcked !== undefined;
  }

  private connectTimedOut(sandbox: SandboxRow): boolean {
    const started = sandbox.started_at?.getTime() ?? sandbox.created_at.getTime();
    return Date.now() - started > this.config.sandbox.runnerConnectTimeoutSeconds * 1000;
  }

  /**
   * The configured image for the sessions of a sandbox: the agents image
   * when one of them runs a real agent, the base image otherwise.
   *
   * @param sandboxId - The sandbox.
   * @returns The image reference to start it with.
   */
  private async configuredImage(sandboxId: string): Promise<string> {
    const drivers = await this.db
      .selectFrom('sessions')
      .select('driver')
      .where('sandbox_id', '=', sandboxId)
      .execute();
    return drivers.some(({ driver }) => driver !== 'fake')
      ? this.config.sandbox.agentsImage
      : this.config.sandbox.image;
  }

  private lock(tx: Tx, sandboxId: string, skipLocked = false): Promise<SandboxRow | undefined> {
    return tx
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .forNoKeyUpdate()
      .$if(skipLocked, (query) => query.skipLocked())
      .executeTakeFirst();
  }

  /**
   * Locks a sandbox row, then its runner tokens, for a transaction that may
   * end the sandbox (a new generation): it waits for the runner's writes in
   * progress, and those that come after see the new generation
   * (`checkRunnerGrant`). Before any session lock.
   *
   * @param tx - Open transaction.
   * @param sandboxId - Sandbox.
   * @param skipLocked - Whether a periodic sweep should skip work claimed by another replica.
   * @returns The locked row, or undefined.
   */
  private async lockForEnd(
    tx: Tx,
    sandboxId: string,
    skipLocked = false,
  ): Promise<SandboxRow | undefined> {
    const sandbox = await this.lock(tx, sandboxId, skipLocked);
    if (sandbox !== undefined) await lockRunnerTokens(tx, sandboxId);
    return sandbox;
  }

  private endedNow(): {
    ended_at: ReturnType<typeof sql<Date>>;
    updated_at: ReturnType<typeof sql<Date>>;
  } {
    return { ended_at: sql<Date>`now()`, updated_at: sql<Date>`now()` };
  }

  /**
   * Refreshes the status snapshots of every session attached to the sandbox.
   * @param sandboxId - Sandbox whose membership or lifecycle changed.
   */
  async notifySessions(sandboxId: string): Promise<void> {
    try {
      const sessions = await this.db
        .selectFrom('sessions')
        .select('id')
        .where('sandbox_id', '=', sandboxId)
        .execute();
      for (const session of sessions)
        this.bus.publish('session.changed', { sessionId: session.id });
    } catch (error) {
      this.logger.warn('could not signal sandbox sessions', { sandboxId, error: String(error) });
    }
  }
}

/**
 * The value that moves a sandbox to its next generation, for an update of
 * its row: every token issued before is superseded once it commits.
 *
 * @returns The SQL expression `generation + 1`.
 */
function nextGeneration() {
  return sql<number>`generation + 1`;
}
