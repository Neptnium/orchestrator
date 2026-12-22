import {
  changeSessionCollaborator,
  searchSessionPeople,
  sessionPeople,
  sessionPromptPeople,
} from './session-collaborators/session-people.js';
import {
  assertTurnAllowed,
  assertTurnAllowedLocked,
} from '../kill-switch/kill-switch-admission.js';
import type { SessionPeople, SessionPerson } from '@app/protocol';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { listResourceRequests } from '../sandboxes/resource-requests.service.js';
import { readSandboxSettings } from '../sandboxes/sandbox-settings.js';
import { listMergeRequests } from '../pull-requests/merge-requests.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import {
  agentPolicyViolations,
  maxApprovalModeOf,
  projectPolicyViolations,
  requirePolicy,
} from '../organizations/policy-checks.js';
import { APPROVAL_MODE_INFO, MAX_SESSION_LIST_ROWS, type Me } from '@app/protocol';
import { SYSTEM_ACTOR } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import {
  organizationActor,
  requireAction,
  selectedOrganization,
} from '../organizations/organization-access.js';
import {
  projectMembership,
  projectVisibility,
  requireSessionWriteAccess,
  sessionMembership,
  sessionPromptWriteAccess,
  sessionVisibility,
  sessionWriteAccess,
  sessionWriteForbidden,
} from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { requireAgentOptions, sessionModelReport } from './agent-options.js';
import {
  applyAgentOptionsPatch,
  choosePermissionOption,
  normalizeAgentOptions,
  type AgentOptions,
  type AgentRecovery,
  type CommandAccepted,
  type CreateSessionRequestSchema,
  type DriverInfo,
  type EditQueuedPromptRequest,
  type ReorderQueuedPromptsRequest,
  modelProvider,
  type ModelGatewayApi,
  usesModelProvider,
  type EventPayload,
  type EventsPage,
  type AgentDriverId,
  AgentDriverIdSchema,
  agentAllowlistViolation,
  GitBranchNameSchema,
  GitRefNameSchema,
  INITIAL_SESSION_ACTIVITY,
  isTerminalSessionStatus,
  MODEL_GATEWAY_API_OF_DRIVER,
  NO_AVAILABLE_ROLE_AGENT,
  newSessionApprovalMode,
  projectRoleAgent,
  resolveSessionAgent,
  SESSION_ROLES,
  SESSION_ROLE_LABELS,
  NO_PROJECT,
  type PermissionAnswerRequestSchema,
  type PromptRequestSchema,
  type RunnerCapability,
  RunnerCommandSchema,
  type RoleAgent,
  type SessionAgentChoice,
  type SessionConfigRequest,
  parseSessionEvent,
  queuedPrompts,
  type ProjectScope,
  runningTasks,
  type SessionDetail,
  type SessionListQuerySchema,
  type SessionRole,
  sessionSlug,
  SHARED_SANDBOX_CAPABILITY,
  TERMINAL_SANDBOX_STATUSES,
  TERMINAL_SESSION_STATUSES,
  type SessionSummary,
  type UpdateSessionRequestSchema,
  workerBranchName,
} from '@app/protocol';
import { sql, type UpdateObject } from 'kysely';
import type { z } from 'zod';
import {
  type AgentAccountScope,
  accountScope,
  resolveAgentAccount,
  usableAgentAccounts,
} from '../agent-accounts/agent-account-access.js';
import { findAgentRecovery, recoveryAccount } from '../agent-accounts/agent-recovery.js';
import { accountStatus } from '../agent-accounts/agent-accounts.service.js';
import { insertAuditEvent, type AuditOrigin } from '../audit/audit-record.js';
import { AutomationEventsService } from '../automations/automation-events.service.js';
import { followAutomationRun } from '../automations/automation-outcome.js';
import {
  AUTOMATION_CLOCK,
  type AutomationClock,
} from '../automations/automation-schedules.service.js';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { apiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { readSessionHistoryBytes } from '../data-lifecycle/installation-data.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type {
  AgentAccountRow,
  Database,
  ProjectRow,
  SandboxRow,
  SessionRow,
} from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import { openSessionPermissions } from '../events/pending-permissions.js';
import { BlobCleanupService } from '../jobs/blob-cleanup.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import {
  readModelAccessRouting,
  usesAgentApiKey,
} from '../model-gateway/model-routing-settings.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { readRestartContext } from '../orchestrator/restart-context.js';
import { rethrowOrchestratorConflict } from '../orchestrator/orchestrator-session.js';
import {
  type PreparedSession,
  ProjectSettingsService,
  projectSettingsOf,
} from '../project-settings/project-settings.service.js';
import { projectRepositories } from '../projects/project-repositories.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import {
  budgetRefusalError,
  checkQuotas,
  lockSandboxCapacity,
} from '../budgets/budget-accounting.js';
import { lockRunnerTokens } from '../sandboxes/runner-tokens.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { CommandsService, recoveryCommandId, type NewRunnerCommand } from './commands.service.js';
import { SessionPresenceService } from './presence/session-presence.service.js';
import {
  driverAvailabilityFor,
  readDriverCatalog,
  requireAvailableDriver,
  sandboxImageForDriver,
} from './drivers.js';
import { toSessionDetail, toSessionSummary } from './mappers.js';
import { selectSessions, type SessionSummaryRow } from './session-query.js';
import { PinsService } from '../pins/pins.service.js';
import { appendProjectMemory } from '../memory/memory-injection.js';
import { appendOrganizationContext } from '../context/context-injection.js';

/** The authenticated user a request acts for. */
export interface Actor {
  /** User id. */
  id: string;
  /** Organization selected for unscoped lists. */
  currentOrganization?: Me['currentOrganization'];
}

/** What {@link SessionsService.answerPermission} queued. */
export interface PermissionAnswerQueued {
  /** The command id, as the route answers it. */
  accepted: CommandAccepted;
  /** The decision sent to the runner. */
  decision: 'allow' | 'deny';
  /** The option sent to the runner, or null. */
  optionId: string | null;
}

/** Validated session details. Agent choices are passed separately to allow inheritance. */
export type SessionCreationRequest = Omit<
  z.output<typeof CreateSessionRequestSchema>,
  keyof SessionAgentChoice
>;

/**
 * Work a caller adds to the transaction that creates a session, see
 * {@link SessionsService.create}. Throwing from either rolls the creation back.
 */
export interface SessionCreationHooks {
  /** Runs first, under the creation lock, before anything is read or written. */
  before?(tx: Tx): Promise<void>;
  /**
   * Checks the resolved agent before any new session or sandbox rows are
   * written, with the drivers the actor's sessions can use.
   */
  beforeProvision?: (agent: RoleAgent, drivers: readonly DriverInfo[]) => void;
  /** Allows the orchestrator tool to honor the project's worker sandbox setting. */
  shareParentSandbox?: boolean;
  /** Runs once the session, its sandbox and its attach command are stored. */
  after?(tx: Tx, created: { sessionId: string; sandboxId: string }): Promise<void>;
}

/**
 * Most sessions one list returns (newest first). Also bounds the board and
 * the project stream, which list the sessions of a scope that are not
 * archived.
 */
export const MAX_LISTED_SESSIONS = MAX_SESSION_LIST_ROWS;

/** Most archived session ids the project stream reads to notice deletions. */
const MAX_ARCHIVED_IDS = 5_000;

/** A project scope read in one snapshot, see {@link SessionsService.readScope}. */
export interface ScopeRead {
  /** The project, or null for the `none` scope. */
  project: ProjectRow | null;
  /** Sessions that are not archived, newest first (bounded). */
  sessions: SessionSummary[];
  /** Exact archived count, and the ids of the newest archived sessions (bounded). */
  archived: { count: number; ids: string[] };
  /** The sessions `pick` asked for that exist in the scope. */
  others: SessionSummary[];
}

/** Statuses in which a prompt or a permission answer can be accepted. */
const ACCEPTS_INPUT = ['provisioning', 'ready', 'running', 'waiting_permission'] as const;

/**
 * Returns the branch fields of a session's attach command: the branch the
 * runner creates and checks out, and the branch it starts from.
 *
 * @remarks
 * Only a worker of a project has a branch. A runner refuses a whole command
 * whose field does not parse, and the command would then be resent forever:
 * so a name the protocol's schemas refuse is left out (the runner then
 * stays on the cloned branch, or starts from the repository's default).
 * The project's default branch can be such a name: it is chosen on the git
 * host, or was read from the repository.
 *
 * @param branch - The session's branch, or null.
 * @param project - The session's project, or null.
 * @returns `branch` and `baseBranch` where they apply.
 */
function attachBranches(
  branch: string | null,
  project: ProjectRow | null,
): { branch?: string; baseBranch?: string } {
  if (branch === null || project === null || !GitBranchNameSchema.safeParse(branch).success) {
    return {};
  }
  return GitRefNameSchema.safeParse(project.default_branch).success
    ? { branch, baseBranch: project.default_branch }
    : { branch };
}

function requireAvailableAgent(
  drivers: readonly DriverInfo[],
  agent: RoleAgent,
): ModelGatewayApi | null {
  const driverId = agent.driver;
  const driver = requireAvailableDriver(drivers, driverId);
  if (driverId === 'aider' && agent.approvalMode !== 'auto_approve') {
    throw new ConflictException(
      `Aider requires the ${APPROVAL_MODE_INFO.auto_approve.label} approval mode`,
    );
  }
  if (!usesModelProvider(driverId)) return null;
  const provider =
    agent.model === null
      ? modelProvider(driver.models.find(({ isDefault }) => isDefault)?.id)
      : modelProvider(agent.model);
  if (provider === null || !driver.models.some(({ id }) => modelProvider(id) === provider)) {
    throw new ConflictException('The selected model provider has no gateway route or API key');
  }
  return provider;
}

/**
 * Sessions: creation (with their sandbox, inside a project or not), lists,
 * metadata updates, prompts, permission answers, cancel, stop, delete and
 * history.
 *
 * @remarks
 * Everything that must happen together (rows, first event, attach command,
 * provisioning job) happens in one transaction; signals are published after
 * the commit: `session.changed` for the session, `project.changed` for its
 * project scope when a session is created, removed or has its metadata
 * changed.
 */
@Injectable()
export class SessionsService {
  constructor(
    @Inject(AUTOMATION_CLOCK) private readonly automationClock: AutomationClock,
    @Inject(AutomationEventsService) private readonly automationEvents: AutomationEventsService,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(SessionPresenceService) private readonly presence: SessionPresenceService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(BlobCleanupService) private readonly blobCleanup: BlobCleanupService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(ProjectSettingsService) private readonly projectSettings: ProjectSettingsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(PinsService) private readonly pins: PinsService,
  ) {}

  /**
   * Creates a session and its sandbox, and enqueues provisioning.
   *
   * @remarks
   * Inside a project, the session clones the project's repository, and a
   * worker gets the branch `<prefix>/<slug>/root`, its slug made unique in
   * the project (`fix-login`, `fix-login-2`); a project that follows its
   * remote reads the remote's default branch first. The agent is resolved
   * from the request's choices and the project's agent for the role
   * (`ProjectSettingsService.prepareSession`; without project, what a
   * session got before project settings). It is stored, and written in
   * `session.created` and in the attach command, with the project's
   * enabled Setup and Cleanup steps frozen in it.
   *
   * @param actor - Owner.
   * @param request - Validated creation request.
   * @param choice - The agent fields the request chose (`chosenAgentFields`).
   * @param hooks - Work to do in the same transaction (the orchestrator's tools use them).
   * @returns The new session.
   * @throws NotFoundException when the project or the parent session is not the actor's.
   * @throws ConflictException when the driver is unavailable, the project archived, or the
   *   project already has an orchestrator session (`OrchestratorSessionExistsError`).
   * @throws BadRequestException when `repoUrl` differs from the project's repository or
   *   the parent session belongs to another project.
   * @throws HttpException 429 when the active sandbox limit is reached.
   */
  async create(
    actor: Actor,
    request: SessionCreationRequest,
    choice: SessionAgentChoice,
    hooks: SessionCreationHooks = {},
  ): Promise<SessionDetail> {
    if (request.projectId !== null && request.role === 'worker') {
      await this.projectSettings.refreshDefaultBranch(actor.id, request.projectId);
    }
    const session = await this.db
      .transaction()
      .execute(async (tx) => {
        await this.lockCreation(tx);
        await hooks.before?.(tx);
        const created = await this.createIn(
          tx,
          actor,
          request,
          choice,
          hooks.beforeProvision,
          undefined,
          hooks.shareParentSandbox,
        );
        await hooks.after?.(tx, created);
        return created;
      })
      .catch(rethrowOrchestratorConflict);
    this.notifyCreated(session);
    return this.get(actor, session.sessionId);
  }

  /**
   * Serializes creations so the sandbox limit and worker branch cannot race.
   * @param tx - Creation transaction, before taking project or session locks.
   */
  async lockCreation(tx: Tx): Promise<void> {
    await lockSandboxCapacity(tx);
  }

  /**
   * Creates and queues a session inside a caller's transaction.
   * @param tx - Transaction holding the creation lock.
   * @param actor - Owner.
   * @param request - Validated creation request.
   * @param choice - Agent fields explicitly chosen for the session.
   * @param beforeProvision - Optional check of the resolved agent before writing rows.
   * @param continuation - Source session and remote branch for a handoff.
   * @param shareParentSandbox - Honor the project's worker sandbox setting for a tool call.
   * @returns Ids for after-commit notifications.
   */
  async createIn(
    tx: Tx,
    actor: Actor,
    request: SessionCreationRequest,
    choice: SessionAgentChoice,
    beforeProvision?: SessionCreationHooks['beforeProvision'],
    continuation?: { sourceId: string; branch: string },
    shareParentSandbox = false,
  ): Promise<{ sessionId: string; sandboxId: string; projectId: string | null; shared: boolean }> {
    const sessionId = randomUUID();
    const project =
      request.projectId === null ? null : await this.lockProject(tx, actor, request.projectId);
    if (project !== null && request.repoUrl !== null && request.repoUrl !== project.repo_url) {
      throw new BadRequestException("repoUrl must be absent or equal to the project's repository");
    }
    const shareWith =
      request.shareSandboxWithSessionId ??
      (shareParentSandbox && project !== null && projectSettingsOf(project).shareOrchestratorSandbox
        ? request.parentSessionId
        : null);
    if (shareWith != null && (project === null || request.role === 'orchestrator')) {
      throw new BadRequestException('Only sessions in a project can join its sandbox');
    }
    const shared = shareWith != null && project !== null;
    // A stop locks the sandbox before its session. Joining follows that order
    // even when the new session also names a parent on the same sandbox.
    const joinedSandbox = shared
      ? await this.lockSharedSandbox(tx, actor.id, project, shareWith)
      : null;
    if (request.parentSessionId !== null) {
      // Key-share lock: a concurrent delete of the parent either commits
      // first (not found: 404) or waits for this creation (the child's
      // reference is then cleared by `on delete set null`).
      const parent = await tx
        .selectFrom('sessions')
        .select('project_id')
        .where('id', '=', request.parentSessionId)
        .where(sessionMembership(actor.id))
        .forKeyShare()
        .executeTakeFirst();
      if (parent === undefined) throw new NotFoundException('Parent session not found');
      if (parent.project_id !== request.projectId) {
        throw new BadRequestException('The parent session belongs to another project');
      }
    }
    const repoUrl = project?.repo_url ?? request.repoUrl;
    const repositories = project === null ? [] : await projectRepositories(tx, project.id);
    const resolved = await this.withNewSessionApprovalMode(
      tx,
      project,
      request.role,
      await this.resolveProjectAgentChoice(tx, project, actor.id, request.role, choice),
      // A continuation's source, else the parent (an orchestrator's worker, a
      // review of a worker): never more than that session's mode.
      continuation?.sourceId ?? request.parentSessionId ?? undefined,
    );
    const { agent, fields, scripts, automation, sandboxImage } =
      this.projectSettings.prepareSession(project, request.role, resolved);
    this.requireNewSessionDriver(agent.driver);
    const { policies } = await this.checkStartPolicy(tx, project, agent);
    const scope =
      project === null
        ? await accountScope(tx, actor.id)
        : { userId: actor.id, organizationId: project.organization_id };
    const routingOrganizationId = project?.organization_id ?? null;
    const account = await this.accountForChoice(tx, scope, agent.driver, resolved.accountId, {
      provider: modelProvider(agent.model),
      routingOrganizationId,
    });
    const drivers = await driverAvailabilityFor(
      tx,
      this.config,
      actor.id,
      scope,
      account?.id,
      false,
      routingOrganizationId,
    );
    beforeProvision?.(agent, drivers);
    // Checked against the catalog the picker shows (static models plus the
    // reported ones), read only when an option is on.
    const requestedOptions = normalizeAgentOptions(request.agentOptions);
    const agentOptions =
      Object.keys(requestedOptions).length === 0
        ? requestedOptions
        : requireAgentOptions(
            agent.driver,
            (
              await readDriverCatalog(
                tx,
                this.config,
                actor.id,
                scope,
                account?.id,
                routingOrganizationId,
              )
            ).find(({ id }) => id === agent.driver)?.models ?? [],
            agent.model,
            requestedOptions,
          );
    const sessionAccount = {
      owner_id: actor.id,
      driver: agent.driver,
      agent_account_id: account?.id ?? null,
      agent_account_organization_id: scope.organizationId,
      agent_account_selected_by: actor.id,
      model_gateway_api: requireAvailableAgent(drivers, agent),
      project_id: project?.id ?? null,
    };
    const sandboxId =
      shared && joinedSandbox !== null
        ? await this.joinSandbox(
            tx,
            joinedSandbox,
            project,
            shareWith,
            sessionAccount,
            sandboxImage,
            policies,
            repositories,
          )
        : await this.allocateSandbox(
            tx,
            actor.id,
            project,
            policies,
            agent.driver,
            sandboxImage,
            scope.organizationId,
          );
    const branch =
      project !== null && request.role === 'worker'
        ? await this.uniqueBranch(tx, project, request.name, shared ? sandboxId : null)
        : null;
    if (shared && branch !== null) {
      await tx
        .insertInto('sandbox_workspace_branches')
        .values({ sandbox_id: sandboxId, branch })
        .execute();
    }
    await tx
      .insertInto('sessions')
      .values({
        id: sessionId,
        ...sessionAccount,
        sandbox_id: sandboxId,
        name: request.name,
        repo_url: repoUrl,
        ...(repositories.length === 0 ? {} : { repository_snapshot: JSON.stringify(repositories) }),
        model: agent.model,
        effort: agent.effort,
        approval_mode: agent.approvalMode,
        agent_options: JSON.stringify(agentOptions),
        automation: JSON.stringify(automation),
        status: 'provisioning',
        ended_at: null,
        role: request.role,
        title: request.title,
        branch,
        parent_session_id: request.parentSessionId,
        archived_at: null,
        activity: INITIAL_SESSION_ACTIVITY,
      })
      .execute();
    if (joinedSandbox?.agent_home_account_id != null) {
      await tx
        .insertInto('agent_account_deliveries')
        .values({
          session_id: sessionId,
          sandbox_id: sandboxId,
          account_id: joinedSandbox.agent_home_account_id,
          user_id: actor.id,
          generation: joinedSandbox.generation,
        })
        .execute();
    }
    await this.auditSharedAccount(tx, scope, sessionId, account);
    await this.attach(tx, {
      sessionId,
      sandboxId,
      name: request.name,
      repoUrl,
      agent,
      fields,
      agentOptions,
      scripts,
      role: request.role,
      branches:
        continuation === undefined
          ? attachBranches(branch, project)
          : { ...attachBranches(branch, project), baseBranch: continuation.branch },
      continuedFrom: continuation?.sourceId,
      shared,
      restart: false,
    });
    if (shared && shareParentSandbox) {
      await this.audit.recordIn(tx, {
        action: 'session.create',
        actor: SYSTEM_ACTOR,
        target: { kind: 'session', id: sessionId },
        projectId: project.id,
        outcome: 'success',
        metadata: { parentSessionId: request.parentSessionId, sandboxId, ownerId: actor.id },
      });
    }
    return { sessionId, sandboxId, projectId: request.projectId, shared };
  }

  /**
   * Reserves the project's conversation without allocating a sandbox.
   * @param tx - Transaction holding the creation lock.
   * @param actor - Owner.
   * @param projectId - Project for the conversation.
   * @returns The dormant session id.
   */
  async createDormantOrchestrator(tx: Tx, actor: Actor, projectId: string): Promise<string> {
    await this.requireActiveOwner(tx, actor.id);
    const project = await this.lockProject(tx, actor, projectId);
    const { agent, automation } = this.projectSettings.prepareSession(project, 'orchestrator', {});
    const id = randomUUID();
    const repositories = await projectRepositories(tx, projectId);
    await tx
      .insertInto('sessions')
      .values({
        id,
        owner_id: actor.id,
        project_id: projectId,
        agent_account_organization_id: project.organization_id,
        sandbox_id: null,
        role: 'orchestrator',
        name: SESSION_ROLE_LABELS.orchestrator,
        repo_url: project.repo_url,
        ...(repositories.length === 0 ? {} : { repository_snapshot: JSON.stringify(repositories) }),
        driver: agent.driver,
        model: agent.model,
        effort: agent.effort,
        approval_mode: agent.approvalMode,
        automation: JSON.stringify(automation),
        status: 'stopped',
        activity: 'stopped',
        ended_at: null,
        title: null,
        branch: null,
        parent_session_id: null,
        archived_at: null,
      })
      .execute();
    return id;
  }

  /**
   * Starts the runner for a dormant or stopped current orchestrator conversation.
   * @param tx - Transaction holding the creation lock.
   * @param actor - Owner.
   * @param session - Current conversation, selected while holding the creation lock.
   * @param choice - First-start agent choices and an optional account selection for each start.
   * @param requestedOptions - Agent options chosen for the first start; a
   *   restart keeps those of the conversation.
   * @returns The allocated sandbox id, or null if the conversation is already active.
   * @throws BadRequestException when the driver or the model does not take an option asked for.
   */
  async startOrchestratorIn(
    tx: Tx,
    actor: Actor,
    session: SessionRow,
    choice: SessionAgentChoice,
    requestedOptions?: AgentOptions,
  ): Promise<string | null> {
    // Match the monitor's sandbox-before-session lock order. A failure can
    // end the session before the old sandbox's cleanup transaction runs.
    const previousSandbox =
      session.sandbox_id === null
        ? undefined
        : await tx
            .selectFrom('sandboxes')
            .select(['status', 'has_shared_sessions'])
            .where('id', '=', session.sandbox_id)
            .forNoKeyUpdate()
            .executeTakeFirst();
    const current = await tx
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', session.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (
      current.status === 'stopping' ||
      (!isTerminalSessionStatus(current.status) && (await this.commands.findDetach(tx, current.id)))
    ) {
      throw new ConflictException('Wait for the orchestrator to finish stopping');
    }
    if (!isTerminalSessionStatus(current.status)) return null;
    if (
      previousSandbox !== undefined &&
      !previousSandbox.has_shared_sessions &&
      !TERMINAL_SANDBOX_STATUSES.includes(previousSandbox.status)
    ) {
      throw new ConflictException('Wait for the previous sandbox to finish stopping');
    }
    if (current.project_id === null) throw new Error('Orchestrator conversation has no project');
    const project = await this.lockProject(tx, actor, current.project_id);
    const restart = current.last_seq > 0;
    const repoUrl = restart ? current.repo_url : project.repo_url;
    const repositories = restart ? [] : await projectRepositories(tx, project.id);
    if (BigInt(current.history_bytes) >= BigInt(await readSessionHistoryBytes(tx, this.config))) {
      throw new ConflictException(
        'This conversation reached its history limit. Clear it to start again.',
      );
    }
    const resolved = restart
      ? {
          ...choice,
          driver: AgentDriverIdSchema.parse(current.driver),
          model: current.model,
          effort: current.effort,
          approvalMode: current.approval_mode,
        }
      : await this.withNewSessionApprovalMode(
          tx,
          project,
          'orchestrator',
          await this.resolveProjectAgentChoice(
            tx,
            project,
            current.owner_id,
            'orchestrator',
            choice,
          ),
        );
    const { agent, fields, scripts, automation, sandboxImage } =
      this.projectSettings.prepareSession(project, 'orchestrator', resolved);
    if (!restart) this.requireNewSessionDriver(agent.driver);
    const { policies } = await this.checkStartPolicy(tx, project, agent);
    const scope = { userId: current.owner_id, organizationId: project.organization_id };
    const account = await this.accountForChoice(tx, scope, agent.driver, resolved.accountId, {
      savedAccountId:
        current.agent_account_selected_by === current.owner_id ? current.agent_account_id : null,
      provider: modelProvider(agent.model) ?? (restart ? current.model_gateway_api : null),
      routingOrganizationId: project.organization_id,
    });
    const gatewayApi = requireAvailableAgent(
      await driverAvailabilityFor(tx, this.config, scope.userId, scope, account?.id),
      agent,
    );
    // Same driver and model on a restart: the conversation's options still
    // apply. A first start takes those the home chose, checked as a new
    // session's are, against the catalog its picker showed.
    const firstOptions = normalizeAgentOptions(requestedOptions);
    const agentOptions = restart
      ? normalizeAgentOptions(current.agent_options)
      : Object.keys(firstOptions).length === 0
        ? firstOptions
        : requireAgentOptions(
            agent.driver,
            (
              await readDriverCatalog(
                tx,
                this.config,
                scope.userId,
                scope,
                account?.id,
                project.organization_id,
              )
            ).find(({ id }) => id === agent.driver)?.models ?? [],
            agent.model,
            firstOptions,
          );
    const sandboxId = await this.allocateSandbox(
      tx,
      actor.id,
      project,
      policies,
      agent.driver,
      sandboxImage,
      scope.organizationId,
    );
    await this.sandboxes.requestWorkspaceRetirement(tx, current.sandbox_id);
    await tx
      .updateTable('sessions')
      .set({
        sandbox_id: sandboxId,
        agent_account_id: account?.id ?? null,
        agent_account_selected_by: current.owner_id,
        agent_account_selection_seq: current.last_seq,
        agent_account_organization_id: scope.organizationId,
        driver: agent.driver,
        model: agent.model,
        model_gateway_api: gatewayApi,
        effort: agent.effort,
        approval_mode: agent.approvalMode,
        ended_at: null,
        ...(restart
          ? {}
          : {
              repo_url: repoUrl,
              repository_snapshot: repositories.length === 0 ? null : JSON.stringify(repositories),
              status: 'provisioning',
              activity: INITIAL_SESSION_ACTIVITY,
              automation: JSON.stringify(automation),
              agent_options: JSON.stringify(agentOptions),
            }),
      })
      .where('id', '=', current.id)
      .execute();
    await this.auditSharedAccount(tx, scope, current.id, account);
    await this.attach(tx, {
      sessionId: current.id,
      sandboxId,
      name: current.name,
      repoUrl,
      agent,
      fields,
      agentOptions,
      scripts,
      role: 'orchestrator',
      branches: {},
      restart,
      conversationContext: restart ? await readRestartContext(tx, current.id) : undefined,
    });
    return sandboxId;
  }

  /**
   * Writes the approval mode of a new session that chose none
   * (`newSessionApprovalMode`): Auto for a role its project never set, or
   * for a session without project, lowered to the workspace's maximum; the
   * role's stored mode otherwise. A continuation, or a session with a
   * parent, gets no more than that session's mode.
   *
   * @param tx - The creating transaction.
   * @param project - The session's project, or null.
   * @param role - The session's role.
   * @param choice - What the session chose, its driver resolved.
   * @param sourceId - The session a continuation comes from, or the parent.
   * @returns The choice, with the approval mode when the server sets it.
   */
  private async withNewSessionApprovalMode(
    tx: Tx,
    project: ProjectRow | null,
    role: SessionRole,
    choice: SessionAgentChoice,
    sourceId?: string,
  ): Promise<SessionAgentChoice> {
    if (choice.approvalMode !== undefined) return choice;
    const settings = project === null ? null : projectSettingsOf(project);
    const layers = await this.policies.layers(tx, project?.organization_id ?? null, true);
    const source =
      sourceId === undefined
        ? undefined
        : await tx
            .selectFrom('sessions')
            .select('approval_mode')
            .where('id', '=', sourceId)
            .executeTakeFirst();
    const approvalMode = newSessionApprovalMode(choice, projectRoleAgent(settings, role), {
      policyMax: maxApprovalModeOf(layers),
      sourceMode: source?.approval_mode,
    });
    return approvalMode === undefined ? choice : { ...choice, approvalMode };
  }

  private async resolveProjectAgentChoice(
    tx: Tx,
    project: ProjectRow | null,
    userId: string,
    role: SessionRole,
    choice: SessionAgentChoice,
  ): Promise<SessionAgentChoice> {
    if (this.config.fakeAgentEnabled || project === null || choice.driver !== undefined)
      return choice;
    const settings = projectSettingsOf(project);
    const roleAgent = projectRoleAgent(settings, role);
    if (roleAgent.driver !== 'fake') return choice;

    const organizationId = project.organization_id;
    const scope = { userId, organizationId };
    const accountId = choice.accountId ?? undefined;
    const layers = await this.policies.layers(tx, organizationId, true);
    const catalog = await readDriverCatalog(tx, this.config, userId, scope, accountId);
    const defaults = await driverAvailabilityFor(tx, this.config, userId, scope, accountId);
    const selectedAccount =
      accountId === undefined
        ? undefined
        : (await usableAgentAccounts(tx, scope, { id: accountId }))[0];
    let alternatives: Awaited<ReturnType<typeof usableAgentAccounts>> | undefined;
    const modelPolicy = layers.find(({ policy }) => policy.allowedModels !== undefined);
    for (const driver of catalog) {
      if (!driver.available) continue;
      const allowed = (id: string) =>
        agentAllowlistViolation(layers, driver.id, id) === undefined &&
        (!usesModelProvider(driver.id) ||
          driver.models.some((candidate) => modelProvider(candidate.id) === modelProvider(id)));
      const models = driver.models.map(({ id }) => id);
      if (driver.modelsSource === 'static')
        models.push(...(modelPolicy?.policy.allowedModels?.[driver.id] ?? []));
      const model =
        choice.model === undefined && modelPolicy !== undefined
          ? models.find(allowed)
          : choice.model;
      const resolved = { ...choice, driver: driver.id, ...(model === undefined ? {} : { model }) };
      const agent = resolveSessionAgent(resolved, roleAgent);
      if (agent.driver === 'aider' && agent.approvalMode !== 'auto_approve') continue;
      if (agentPolicyViolations(layers, agent).length > 0) continue;

      const provider = agent.model === null ? null : modelProvider(agent.model);
      const canRun = (info: DriverInfo) =>
        info.id === agent.driver &&
        info.available &&
        (provider === null ||
          !usesModelProvider(agent.driver) ||
          info.models.some(({ id }) => modelProvider(id) === provider));
      if (
        (accountId === undefined || selectedAccount?.agent === agent.driver) &&
        defaults.some(canRun)
      )
        return resolved;
      if (accountId !== undefined) continue;

      alternatives ??= await usableAgentAccounts(tx, scope);
      for (const account of alternatives) {
        if (
          account.agent !== agent.driver ||
          account.is_default ||
          accountStatus(account, this.config.environmentKeys) !== 'ready'
        )
          continue;
        const withAccount = await driverAvailabilityFor(tx, this.config, userId, scope, account.id);
        if (withAccount.some(canRun)) return { ...resolved, accountId: account.id };
      }
    }
    throw new ConflictException(NO_AVAILABLE_ROLE_AGENT);
  }

  private requireNewSessionDriver(driver: AgentDriverId): void {
    if (driver === 'fake' && !this.config.fakeAgentEnabled) {
      throw new ConflictException(
        'The fake agent is disabled on this server. Choose another agent.',
      );
    }
  }

  private async checkStartPolicy(tx: Tx, project: ProjectRow | null, agent: RoleAgent) {
    const settings = project === null ? null : projectSettingsOf(project);
    const layers = await this.policies.layers(tx, project?.organization_id ?? null, true);
    const projectViolations = projectPolicyViolations(
      layers,
      settings,
      this.config,
      await readSandboxSettings(tx, this.config),
    );
    requirePolicy(
      this.config.fakeAgentEnabled || settings === null
        ? projectViolations
        : projectViolations.filter(
            ({ field }) =>
              !SESSION_ROLES.some(
                (role) =>
                  settings.agents[role].driver === 'fake' && field.startsWith(`agents.${role}.`),
              ),
          ),
    );
    requirePolicy(agentPolicyViolations(layers, agent));
    return { policies: layers };
  }

  private async requireActiveOwner(tx: Tx, ownerId: string): Promise<void> {
    // All allocations take the creation lock, which deprovisioning holds until it queues stops.
    const owner = await tx
      .selectFrom('users')
      .select('id')
      .where('id', '=', ownerId)
      .where('disabled_at', 'is', null)
      .executeTakeFirst();
    if (!owner) throw new ForbiddenException('Session owner is disabled');
  }

  private async accountForChoice(
    tx: Tx,
    scope: AgentAccountScope,
    driver: string,
    accountId: string | null | undefined,
    {
      savedAccountId,
      provider,
      routingOrganizationId,
    }: {
      savedAccountId?: string | null;
      provider: ModelGatewayApi | null;
      routingOrganizationId: string | null;
    },
  ): Promise<AgentAccountRow | undefined> {
    const driverId = AgentDriverIdSchema.parse(driver);
    let slot = usesModelProvider(driverId) ? (provider ?? undefined) : null;
    const saved =
      accountId === undefined && savedAccountId != null
        ? await resolveAgentAccount(tx, scope, driver, savedAccountId, slot)
        : undefined;
    if (slot === undefined && saved === undefined && accountId == null) {
      const drivers = await driverAvailabilityFor(
        tx,
        this.config,
        scope.userId,
        scope,
        undefined,
        false,
        routingOrganizationId,
      );
      const available = drivers.find(({ id }) => id === driverId);
      slot = modelProvider(available?.models.find(({ isDefault }) => isDefault)?.id) ?? undefined;
    }
    const account =
      saved ?? (await resolveAgentAccount(tx, scope, driver, accountId ?? undefined, slot));
    const api = MODEL_GATEWAY_API_OF_DRIVER[driverId] ?? slot ?? account?.provider ?? null;
    if (api !== null) {
      const selection = (
        await readModelAccessRouting(tx, this.config, routingOrganizationId)
      ).select(api);
      if (!usesAgentApiKey(selection)) {
        if (accountId != null)
          throw new ConflictException('The configured model route does not use agent accounts');
        return undefined;
      }
    }
    if (accountId != null && account === undefined)
      throw new NotFoundException('No usable account of this agent matches the selection');
    if (account !== undefined && accountStatus(account, this.config.environmentKeys) !== 'ready')
      throw new ConflictException('The selected agent account is not ready');
    return account;
  }

  private async auditSharedAccount(
    tx: Tx,
    scope: AgentAccountScope,
    sessionId: string,
    account: AgentAccountRow | undefined,
  ): Promise<void> {
    if (account === undefined || account.user_id === scope.userId) return;
    await insertAuditEvent(tx, {
      action: 'agent_account.session_use',
      actor: { kind: 'user', userId: scope.userId, label: null },
      target: { kind: 'agent_account', id: account.id },
      organizationId: scope.organizationId,
      outcome: 'success',
      metadata: { sessionId },
    });
  }

  private async lockSharedSandbox(
    tx: Tx,
    ownerId: string,
    project: ProjectRow,
    sourceId: string,
  ): Promise<SandboxRow> {
    await this.requireActiveOwner(tx, ownerId);
    const target = await tx
      .selectFrom('sessions')
      .select('sandbox_id')
      .where('id', '=', sourceId)
      .where('owner_id', '=', ownerId)
      .where('project_id', '=', project.id)
      .executeTakeFirst();
    if (target === undefined) throw new NotFoundException('Sandbox session not found');
    if (target.sandbox_id === null) throw new ConflictException('Session has no sandbox');
    const sandbox = await tx
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', target.sandbox_id)
      .where('owner_id', '=', ownerId)
      .where('organization_id', '=', project.organization_id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (sandbox === undefined) throw new NotFoundException('Sandbox session not found');
    return sandbox;
  }

  private async joinSandbox(
    tx: Tx,
    sandbox: SandboxRow,
    project: ProjectRow,
    sourceId: string,
    session: Parameters<SandboxesService['requiredAgentHome']>[1] & {
      driver: RoleAgent['driver'];
    },
    image: PreparedSession['sandboxImage'],
    policies: Awaited<ReturnType<OrganizationPoliciesService['layers']>>,
    repositories: NonNullable<SessionRow['repository_snapshot']>,
  ): Promise<string> {
    const source = await tx
      .selectFrom('sessions')
      .select(['status', 'archived_at', 'repo_url', 'repository_snapshot'])
      .where('id', '=', sourceId)
      .where('sandbox_id', '=', sandbox.id)
      .where('owner_id', '=', sandbox.owner_id)
      .where('project_id', '=', project.id)
      .forShare()
      .executeTakeFirst();
    if (source !== undefined && source.repo_url !== project.repo_url) {
      throw new ConflictException('This sandbox uses a different primary repository');
    }
    if (
      source !== undefined &&
      (repositories.length > 1 || (source.repository_snapshot?.length ?? 0) > 1) &&
      !isDeepStrictEqual(source.repository_snapshot, repositories)
    ) {
      throw new ConflictException('This sandbox uses a different repository snapshot');
    }
    if (
      source === undefined ||
      source.archived_at !== null ||
      !['ready', 'running', 'waiting_permission'].includes(source.status) ||
      !['running', 'idle_stopping', 'sleeping', 'waking', 'wake_failed'].includes(sandbox.status) ||
      (await this.commands.findDetach(tx, sourceId)) !== undefined ||
      (await tx
        .selectFrom('session_continuations')
        .select('source_id')
        .where('source_id', '=', sourceId)
        .where('status', 'in', ['writing', 'starting'])
        .executeTakeFirst()) !== undefined ||
      (await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('sandbox_id', '=', sandbox.id)
        .where('kind', 'in', ['session.transfer', 'session.handoff'])
        .executeTakeFirst()) !== undefined
    ) {
      throw new ConflictException('This sandbox is unavailable for new sessions');
    }
    if (!sandbox.runner_capabilities.includes(SHARED_SANDBOX_CAPABILITY)) {
      throw new ConflictException('This sandbox runner does not support shared sessions');
    }
    if (
      !isDeepStrictEqual(sandbox.image_source, image) ||
      sandbox.image !== sandboxImageForDriver(this.config, session.driver) ||
      sandbox.agent_home_account_id !==
        ((await this.sandboxes.requiredAgentHome(tx, session))?.accountId ?? null)
    ) {
      throw new ConflictException(
        'This session requires a different sandbox image or credential mount',
      );
    }
    const { count } = await tx
      .selectFrom('sessions')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('sandbox_id', '=', sandbox.id)
      .where('status', 'not in', TERMINAL_SESSION_STATUSES)
      .executeTakeFirstOrThrow();
    if (Number(count) >= this.config.sandbox.maxSessions) {
      throw apiError(HttpStatus.TOO_MANY_REQUESTS, 'This sandbox has reached its session limit', {
        code: 'sandbox_session_limit_reached',
      });
    }
    await checkQuotas(
      tx,
      { organizationId: project.organization_id, projectId: project.id, userId: sandbox.owner_id },
      policies,
      (await readSandboxSettings(tx, this.config)).maxActive,
      'join',
    );
    if (!sandbox.has_shared_sessions) {
      await tx
        .insertInto('sandbox_workspace_branches')
        .columns(['sandbox_id', 'branch'])
        .expression((eb) =>
          eb
            .selectFrom('sessions')
            .select(['sandbox_id', 'branch'])
            .where('sandbox_id', '=', sandbox.id)
            .where('branch', 'is not', null)
            .$narrowType<{ sandbox_id: string; branch: string }>(),
        )
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
    await tx
      .updateTable('sandboxes')
      .set({ has_shared_sessions: true })
      .where('id', '=', sandbox.id)
      .execute();
    return sandbox.id;
  }

  private async allocateSandbox(
    tx: Tx,
    ownerId: string,
    project: ProjectRow | null,
    policies: Awaited<ReturnType<OrganizationPoliciesService['layers']>>,
    agentDriver: RoleAgent['driver'],
    sandboxImage: PreparedSession['sandboxImage'],
    scopeOrganizationId: string | null,
  ): Promise<string> {
    await this.requireActiveOwner(tx, ownerId);
    const sandboxId = randomUUID();
    const organizationId = project?.organization_id ?? null;
    const projectId = project?.id ?? null;
    await checkQuotas(
      tx,
      // A standalone chat counts in the organization it is started in.
      { organizationId: organizationId ?? scopeOrganizationId, projectId, userId: ownerId },
      policies,
      (await readSandboxSettings(tx, this.config)).maxActive,
      'create',
    );
    await tx
      .insertInto('sandboxes')
      .values({
        id: sandboxId,
        organization_id: organizationId,
        project_id: projectId,
        owner_id: ownerId,
        status: 'provisioning',
        provider: this.provider.name,
        image: sandboxImageForDriver(this.config, agentDriver),
        ...(sandboxImage === null ? {} : { image_source: JSON.stringify(sandboxImage) }),
        provider_ref: null,
        volume_ref: null,
        agent_credential_key: null,
        runner_last_seen_at: null,
        status_reason: null,
        exit_code: null,
        oom_killed: null,
        started_at: null,
        ended_at: null,
      })
      .execute();
    return sandboxId;
  }

  private async attach(
    tx: Tx,
    {
      sessionId,
      sandboxId,
      name,
      repoUrl,
      agent,
      fields,
      agentOptions = {},
      scripts,
      role,
      branches,
      restart,
      conversationContext,
      continuedFrom,
      shared = false,
    }: {
      sessionId: string;
      sandboxId: string;
      name: string;
      repoUrl: string | null;
      agent: RoleAgent;
      fields: ReturnType<ProjectSettingsService['prepareSession']>['fields'];
      /** Agent options that are on; absent: none. */
      agentOptions?: AgentOptions;
      scripts: ReturnType<ProjectSettingsService['prepareSession']>['scripts'];
      role: SessionRow['role'];
      branches: ReturnType<typeof attachBranches>;
      restart: boolean;
      conversationContext?: string | undefined;
      continuedFrom?: string | undefined;
      shared?: boolean;
    },
  ): Promise<void> {
    const { agent_instructions: captured, repository_snapshot: repositories } = restart
      ? await tx
          .selectFrom('sessions')
          .select(['agent_instructions', 'repository_snapshot'])
          .where('id', '=', sessionId)
          .executeTakeFirstOrThrow()
      : await tx
          .updateTable('sessions')
          .set((eb) => ({
            agent_instructions: eb.fn.coalesce(
              eb
                .selectFrom('organizations')
                .select('agent_instructions')
                .whereRef('organizations.id', '=', 'sessions.agent_account_organization_id'),
              eb.val(''),
            ),
          }))
          .where('id', '=', sessionId)
          .returning(['agent_instructions', 'repository_snapshot'])
          .executeTakeFirstOrThrow();
    // A new session captures the organization's context, then its project's memory, once.
    const agentInstructions = restart
      ? captured
      : await appendProjectMemory(
          tx,
          sessionId,
          await appendOrganizationContext(tx, sessionId, captured),
        );
    const optionFields = Object.keys(agentOptions).length === 0 ? {} : { agentOptions };
    const event = await this.eventLog.appendServerEvent(
      tx,
      sessionId,
      restart
        ? {
            type: 'session.restarted',
            payload: { sandboxId },
          }
        : {
            type: 'session.created',
            payload: { name, repoUrl, driver: agent.driver, sandboxId, ...fields, ...optionFields },
          },
    );
    if (event === null) throw new Error('Cannot attach a terminal conversation');
    if (continuedFrom !== undefined) {
      await this.eventLog.appendServerEvent(tx, sessionId, {
        type: 'session.continued_from',
        payload: { sessionId: continuedFrom },
      });
    }
    await this.commands.enqueue(tx, sandboxId, {
      kind: 'session.attach',
      ...(shared ? { sharedWorkspace: true as const } : {}),
      sessionId,
      name,
      driver: agent.driver,
      repoUrl,
      ...(repositories === null || repositories.length === 0 ? {} : { repositories }),
      nextSeq: event.seq + (continuedFrom === undefined ? 1 : 2),
      ...(continuedFrom === undefined ? {} : { requireBranch: true }),
      role,
      ...(agentInstructions === '' ? {} : { agentInstructions }),
      ...fields,
      ...optionFields,
      ...branches,
      ...(scripts === null ? {} : { scripts }),
      ...(conversationContext === undefined ? {} : { conversationContext }),
    });
    if (!shared) {
      await this.jobs.send('sandbox.provision', { sandboxId }, { db: tx, singletonKey: sandboxId });
    }
  }

  /**
   * Wakes project and session streams and the runner after creation commits.
   * @param session - Ids returned by the creation transaction.
   */
  notifyCreated(session: {
    sessionId: string;
    sandboxId: string;
    projectId: string | null;
    shared?: boolean;
  }): void {
    this.eventLog.notifyAppended(session.sessionId);
    this.bus.publish('project.changed', { projectId: session.projectId });
    this.commands.notify(session.sandboxId);
    if (session.shared) void this.sandboxes.notifySessions(session.sandboxId);
  }

  /**
   * Lists the actor's sessions, newest first.
   *
   * @param actor - Owner.
   * @param query - Scope (a project id, `none`, or absent for every
   *   session) and whether to list the archived sessions or the others.
   * @returns At most {@link MAX_LISTED_SESSIONS} sessions.
   * @throws NotFoundException when the scope is a project the actor does not own.
   */
  async list(
    actor: Actor,
    query: z.output<typeof SessionListQuerySchema>,
  ): Promise<SessionSummary[]> {
    if (query.projectId !== undefined && query.projectId !== NO_PROJECT) {
      const project = await this.projectOf(this.db, actor, query.projectId, true);
      if (project === undefined) throw new NotFoundException('Project not found');
    }
    return this.listIn(
      this.db,
      actor,
      query.projectId,
      query.archived,
      selectedOrganization(actor, query.organizationId),
      query.mine,
    );
  }

  /**
   * Reads a project scope for the project stream, in one database snapshot.
   *
   * @remarks
   * The project, the active sessions, the archived count and ids, and the
   * other sessions `pick` asks for are read in one repeatable-read
   * transaction, so they agree with each other: an archive or a deletion
   * committed meanwhile is in all of them or in none.
   *
   * @param actor - Owner.
   * @param scope - A project id, or `none`.
   * @param pick - Given the ids of the active sessions and of the archived
   *   ones just read, returns the ids of other sessions to read in the same
   *   snapshot (archived or not).
   * @returns The read, or undefined when the project is gone or not the actor's.
   */
  async readScope(
    actor: Actor,
    scope: ProjectScope,
    pick: (
      active: ReadonlySet<string>,
      archived: readonly string[],
    ) => readonly string[] | Promise<readonly string[]>,
  ): Promise<ScopeRead | undefined> {
    return this.snapshot(async (db) => {
      const project = scope === NO_PROJECT ? null : await this.projectOf(db, actor, scope, true);
      if (project === undefined) return undefined;
      const sessions = await this.listIn(db, actor, scope, false);
      const archived = await this.archivedIn(db, actor, scope);
      const ids = await pick(new Set(sessions.map((session) => session.id)), archived.ids);
      const others = await this.listByIds(db, actor, scope, ids);
      return { project, sessions, archived, others };
    });
  }

  /**
   * Reads sessions of a scope by id (archived or not) and the scope's
   * archived count, in one database snapshot (for the project stream).
   *
   * @param actor - Owner.
   * @param scope - A project id, or `none`.
   * @param ids - Session ids; those outside the scope or deleted are left out.
   * @returns The sessions found, in no particular order, and the count.
   */
  async readSessions(
    actor: Actor,
    scope: ProjectScope,
    ids: readonly string[],
  ): Promise<{ sessions: SessionSummary[]; archivedCount: number }> {
    return this.snapshot(async (db) => ({
      sessions: await this.listByIds(db, actor, scope, ids),
      archivedCount: (await this.archivedIn(db, actor, scope, 0)).count,
    }));
  }

  /**
   * Checks that a scope is visible to the actor: `none` always is, a
   * project only when the actor owns it.
   *
   * @param actor - Owner.
   * @param scope - A project id, or `none`.
   * @returns The project row, or null for `none`.
   * @throws NotFoundException when the project is absent or owned by someone else.
   */
  async requireScope(actor: Actor, scope: ProjectScope): Promise<ProjectRow | null> {
    if (scope === NO_PROJECT) return null;
    const project = await this.projectOf(this.db, actor, scope);
    if (project === undefined) throw new NotFoundException('Project not found');
    return project;
  }

  /**
   * Changes a session's title, pin or archive state.
   *
   * @remarks
   * `pinned: true` and `archived: true` keep the first time when already
   * set. Archiving does not stop the session.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param request - Validated update (at least one field).
   * @returns The updated session.
   * @throws NotFoundException when absent or owned by someone else.
   */
  async update(
    actor: Actor,
    sessionId: string,
    request: z.output<typeof UpdateSessionRequestSchema>,
  ): Promise<SessionDetail> {
    const session = await this.requireWritable(actor, sessionId);
    if (request.archived !== undefined || request.pinned !== undefined) {
      if (session.role === 'orchestrator' && session.project_id !== null) {
        throw new ConflictException('Manage this conversation from the project orchestrator');
      }
    }
    const changes: UpdateObject<Database, 'sessions'> = {};
    if (request.title !== undefined) changes.title = request.title;
    if (request.automation !== undefined) {
      changes.automation = sql`automation || ${JSON.stringify(request.automation)}::jsonb`;
    }
    if (request.archived !== undefined) {
      changes.archived_at = request.archived ? sql<Date>`coalesce(archived_at, now())` : null;
    }
    const updateFields = async (db: DbOrTx) => {
      if (Object.keys(changes).length === 0) return null;
      const row = await db
        .updateTable('sessions')
        .set({ ...changes, updated_at: sql<Date>`now()` })
        .where('id', '=', sessionId)
        .where(sessionWriteAccess(actor.id))
        .returning('project_id')
        .executeTakeFirst()
        // Unarchiving an older orchestrator session while the project has another.
        .catch(rethrowOrchestratorConflict);
      if (row === undefined) throw sessionWriteForbidden();
      return row;
    };
    const pinned = request.pinned;
    const row =
      pinned === undefined
        ? await updateFields(this.db)
        : await this.pins.write(actor.id, async (tx) => {
            const org = await tx
              .selectFrom('users')
              .select('current_organization_id')
              .where('id', '=', actor.id)
              .executeTakeFirst();
            if (org === undefined) throw new NotFoundException('Session not found');
            await this.pins.setIn(
              tx,
              actor.id,
              org.current_organization_id,
              'session',
              sessionId,
              pinned,
            );
            return updateFields(tx);
          });
    this.bus.publish('session.changed', { sessionId });
    if (row !== null) this.bus.publish('project.changed', { projectId: row.project_id });
    return this.detailOf(await this.requireWritable(actor, sessionId), actor.id);
  }

  /**
   * Lists the owner and invited collaborators for a session reader.
   * @param actor - Account reading the people list.
   * @param sessionId - Session id.
   * @returns The people list.
   */
  async collaborators(actor: Actor, sessionId: string): Promise<SessionPeople> {
    await this.requireVisible(actor, sessionId);
    return sessionPeople(this.db, sessionId, actor.id);
  }

  /**
   * Finds eligible collaborators by name.
   * @param actor - Account searching for collaborators.
   * @param sessionId - Session id.
   * @param search - Name to match.
   * @returns Eligible readers.
   */
  collaboratorCandidates(
    actor: Actor,
    sessionId: string,
    search: string,
  ): Promise<SessionPerson[]> {
    return searchSessionPeople(this.db, sessionId, actor.id, search);
  }

  /**
   * Adds or removes a collaborator and signals session viewers.
   * @param actor - Account changing the invitation.
   * @param sessionId - Session id.
   * @param userId - Collaborator account id.
   * @param add - Whether to add the invitation.
   * @param origin - Request audit origin.
   */
  async changeCollaborator(
    actor: Me,
    sessionId: string,
    userId: string,
    add: boolean,
    origin: AuditOrigin,
  ): Promise<void> {
    if (await changeSessionCollaborator(this.db, sessionId, actor, userId, add, origin)) {
      this.bus.publish('session.changed', { sessionId });
    }
  }

  /**
   * Reads one of the actor's sessions with its sandbox.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @returns The session.
   * @throws NotFoundException when absent or owned by someone else.
   */
  async get(actor: Actor, sessionId: string): Promise<SessionDetail> {
    const session = await this.requireVisible(actor, sessionId);
    return this.detailOf(session, actor.id);
  }

  /**
   * Reads a session with its sandbox, without an ownership check (internal).
   *
   * @param sessionId - Session id.
   * @param viewerId - Authorized viewer for peer-session visibility, when needed.
   * @returns The session, or null.
   */
  async detailById(sessionId: string, viewerId?: string): Promise<SessionDetail | null> {
    const session = await selectSessions(this.db, viewerId)
      .select(
        (viewerId === undefined
          ? sql<boolean | null>`null`
          : sessionPromptWriteAccess(viewerId)
        ).as('can_prompt'),
      )
      .where('sessions.id', '=', sessionId)
      .executeTakeFirst();
    return session === undefined ? null : this.detailOf(session, viewerId);
  }

  /**
   * Reads a page of history.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param after - Exclusive lower seq bound.
   * @param limit - Page size (1 to 1000).
   * @returns The page.
   * @throws NotFoundException when the session is absent or not owned.
   */
  async events(actor: Actor, sessionId: string, after: number, limit: number): Promise<EventsPage> {
    await this.requireVisible(actor, sessionId);
    return this.eventLog.listEvents(sessionId, after, limit);
  }

  /**
   * Reads the full output of a truncated tool result or script run.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param seq - Seq of the `tool.result` or `script.finished` event.
   * @returns Inline text or a stream of the full output.
   * @throws NotFoundException when the event or its blob does not exist.
   */
  async toolOutput(actor: Actor, sessionId: string, seq: number): Promise<string | Readable> {
    await this.requireVisible(actor, sessionId);
    const event = await this.eventLog.getEvent(sessionId, seq);
    if (event?.type !== 'tool.result' && event?.type !== 'script.finished') {
      throw new NotFoundException('No tool result or script output at this seq');
    }
    if (event.payload.blobKey === null) return event.payload.output;
    // Only this session's own objects: a key from another namespace (older
    // data, a forged reference) is never followed.
    if (!event.payload.blobKey.startsWith(`sessions/${sessionId}/events/`)) {
      throw new NotFoundException('Tool output blob is missing');
    }
    const blob = await this.blobs.open(event.payload.blobKey);
    if (blob === null) throw new NotFoundException('Tool output blob is missing');
    return blob;
  }

  /**
   * Sends a prompt, resolving any owned attachment ids in the requested order.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param request - Validated prompt.
   * @returns The command id (it appears in the `user.message` event).
   * @throws NotFoundException when an attachment is not the actor's (or was deleted);
   *   ConflictException when one is still uploading; HttpException 409
   *   `kill_switch_engaged` while the organization's kill switch is on.
   */
  async prompt(
    actor: Actor,
    sessionId: string,
    { text, attachmentIds }: z.output<typeof PromptRequestSchema>,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId, true);
    // Refused before it is queued: a queued prompt would wake the sandbox into a refusal.
    await assertTurnAllowed(this.db, sessionId);
    const requireComposer = async (tx: Tx) => {
      // Again where the prompt is inserted, serialized with an engagement.
      await assertTurnAllowedLocked(tx, sessionId);
      await this.presence.requireComposer(tx, sessionId, actor.id);
    };
    if (attachmentIds.length === 0)
      return this.send(
        actor,
        session,
        { kind: 'session.prompt', sessionId, text, authorId: actor.id },
        requireComposer,
        true,
      );
    const attachments = await this.promptAttachments(actor.id, attachmentIds);
    await this.requireCapability(session, 'prompt.attachments');
    return this.send(
      actor,
      session,
      { kind: 'session.prompt', sessionId, text, attachments, authorId: actor.id },
      async (tx) => {
        await requireComposer(tx);
        await this.markPromptAttachments(tx, actor.id, attachmentIds);
      },
      true,
    );
  }

  /**
   * Switches the account a gateway-backed session will use for future turns.
   * @param actor - Session owner.
   * @param sessionId - Session ID.
   * @param accountId - New gateway account, or null to resolve the current default.
   * @returns Session with the saved account selection.
   */
  async selectAccount(
    actor: Actor,
    sessionId: string,
    accountId: string | null,
  ): Promise<SessionDetail> {
    await this.requireWritable(actor, sessionId);
    await this.db.transaction().execute(async (tx) => {
      const session = await tx
        .selectFrom('sessions')
        .selectAll()
        .where('id', '=', sessionId)
        .where(sessionWriteAccess(actor.id))
        .forUpdate()
        .executeTakeFirst();
      if (session === undefined) throw new NotFoundException('Session not found');
      await this.presence.requireComposer(tx, sessionId, actor.id);
      if (
        session.status !== 'ready' ||
        session.sandbox_id === null ||
        (await this.commands.findDetach(tx, sessionId)) !== undefined
      )
        throw new ConflictException('Wait for the session to finish its turn');
      const queued = await tx
        .selectFrom('runner_commands as c')
        .select('c.id')
        .where('c.session_id', '=', sessionId)
        .where('c.sandbox_id', '=', session.sandbox_id)
        .where('c.kind', '=', 'session.prompt')
        .where('c.status', '!=', 'rejected')
        .where(
          sql<boolean>`not exists (
          select 1 from session_events e where e.session_id = c.session_id
            and e.type in ('turn.started', 'prompt.cancelled') and e.payload->>'commandId' = c.id::text
        )`,
        )
        .limit(1)
        .executeTakeFirst();
      if (queued !== undefined) throw new ConflictException('Wait for queued prompts to finish');
      const scope =
        session.agent_account_organization_id === null
          ? await accountScope(tx, actor.id)
          : { userId: actor.id, organizationId: session.agent_account_organization_id };
      const routingOrganizationId = session.project_id === null ? null : scope.organizationId;
      const account = await this.accountForChoice(tx, scope, session.driver, accountId, {
        provider: session.model_gateway_api,
        routingOrganizationId,
      });
      if (account?.id === session.agent_account_id) return;
      const gateway = await tx
        .selectFrom('model_gateway_tokens as token')
        .innerJoin('sandboxes as b', (join) =>
          join
            .onRef('b.id', '=', 'token.sandbox_id')
            .onRef('b.generation', '=', 'token.generation'),
        )
        .select('token.api')
        .where('token.session_id', '=', sessionId)
        .where('token.sandbox_id', '=', session.sandbox_id)
        .where('token.revoked_at', 'is', null)
        .executeTakeFirst();
      if (account?.kind !== 'api_key' || gateway === undefined)
        throw new ConflictException('Switching requires a gateway session and an API key account');
      const selection = (
        await readModelAccessRouting(tx, this.config, routingOrganizationId)
      ).select(gateway.api);
      if (!usesAgentApiKey(selection))
        throw new ConflictException('The configured model route does not use agent accounts');
      await tx
        .updateTable('sessions')
        .set({
          agent_account_id: account.id,
          agent_account_selected_by: actor.id,
          agent_account_selection_seq: session.last_seq,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', sessionId)
        .execute();
      await insertAuditEvent(tx, {
        action: 'agent_account.session_select',
        actor: { kind: 'user', userId: actor.id, label: null },
        target: { kind: 'agent_account', id: account.id },
        organizationId: scope.organizationId,
        outcome: 'success',
        metadata: { sessionId },
      });
    });
    const detail = await this.detailOf(await this.requireWritable(actor, sessionId), actor.id);
    this.bus.publish('project.changed', { projectId: detail.projectId });
    return detail;
  }

  /**
   * Sends a settings update to a runner that can apply it.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param settings - Settings to change.
   * @returns The command id.
   */
  async configure(
    actor: Actor,
    sessionId: string,
    settings: SessionConfigRequest,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    await this.requireCapability(session, 'session.configure');
    if (
      session.driver === 'aider' &&
      settings.approvalMode !== undefined &&
      settings.approvalMode !== 'auto_approve'
    ) {
      throw new ConflictException(
        `Aider requires the ${APPROVAL_MODE_INFO.auto_approve.label} approval mode`,
      );
    }
    if (
      session.model_gateway_api !== null &&
      settings.model !== undefined &&
      settings.model !== null &&
      modelProvider(settings.model) !== session.model_gateway_api
    ) {
      throw new ConflictException('The model provider is selected when the session is created');
    }
    if (settings.approvalMode !== undefined)
      await this.requireCapability(session, 'approval_modes');
    if (settings.agentOptions !== undefined) {
      await this.requireCapability(session, 'agent_options');
      // The options this change turns on, checked against the catalog the
      // session's own runner reported, for the model in effect after it.
      // Options already on are not checked again, so turning one off always
      // works; nor is a change of model alone: the Claude driver knows a
      // model's options only once selected, so the runner refuses (with an
      // `agent.error`) what the model lacks.
      requireAgentOptions(
        AgentDriverIdSchema.parse(session.driver),
        await sessionModelReport(this.db, sessionId),
        settings.model === undefined ? session.model : settings.model,
        applyAgentOptionsPatch({}, settings.agentOptions),
      );
    }
    return this.send(
      actor,
      session,
      { kind: 'session.configure', sessionId, ...settings },
      async (tx) => {
        await this.presence.requireComposer(tx, sessionId, actor.id);
        const project =
          session.project_id === null
            ? undefined
            : await tx
                .selectFrom('projects')
                .select('organization_id')
                .where('id', '=', session.project_id)
                .executeTakeFirst();
        const layers = await this.policies.layers(tx, project?.organization_id ?? null, true);
        requirePolicy(
          agentPolicyViolations(layers, {
            driver: AgentDriverIdSchema.parse(session.driver),
            ...settings,
          }),
        );
      },
    );
  }

  /**
   * Requests cancellation of a prompt still queued in the persisted event log.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param promptCommandId - Command id of the queued prompt.
   * @returns The cancellation command id.
   */
  async cancelPrompt(
    actor: Actor,
    sessionId: string,
    promptCommandId: string,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    await this.requireCapability(session, 'session.cancel_prompt');
    const queue = await this.readPromptQueue(sessionId);
    if (!queue.some((prompt) => prompt.commandId === promptCommandId))
      throw new ConflictException('Prompt is not queued');
    return this.send(actor, session, {
      kind: 'session.cancel_prompt',
      sessionId,
      promptCommandId,
      actorId: actor.id,
    });
  }

  /**
   * Edits a prompt authored by the requesting account before its turn starts.
   *
   * @param actor - Account requesting the edit.
   * @param sessionId - Session containing the prompt.
   * @param promptCommandId - Command id of the queued prompt.
   * @param request - Replacement text and optional replacement attachment ids.
   * @returns The applied edit command id.
   */
  async editQueuedPrompt(
    actor: Actor,
    sessionId: string,
    promptCommandId: string,
    { text, attachmentIds }: EditQueuedPromptRequest,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    await this.requirePromptQueueManagement(session);
    const prompt = (await this.readPromptQueue(sessionId)).find(
      (entry) => entry.commandId === promptCommandId,
    );
    if (prompt === undefined)
      throw apiError(409, 'This message is no longer queued', { code: 'prompt_already_started' });
    if (prompt.authorId !== actor.id)
      throw new ForbiddenException('Only the author can edit a queued message');

    const attachments =
      attachmentIds === undefined
        ? undefined
        : await this.promptAttachments(actor.id, attachmentIds);
    const result = await this.send(
      actor,
      session,
      {
        kind: 'session.edit_prompt',
        sessionId,
        promptCommandId,
        actorId: actor.id,
        text,
        ...(attachments === undefined ? {} : { attachments }),
      },
      attachmentIds === undefined
        ? undefined
        : (tx) => this.markEditedPromptAttachments(tx, actor.id, sessionId, attachmentIds),
    );
    return this.waitForPromptQueueChange(result);
  }

  /**
   * Replaces the order if both the event log and runner have the requested prompts waiting.
   *
   * @param actor - Account requesting the reorder.
   * @param sessionId - Session containing the queue.
   * @param request - All waiting prompt ids in the requested order.
   * @returns The applied reorder command id.
   */
  async reorderQueuedPrompts(
    actor: Actor,
    sessionId: string,
    { promptCommandIds }: ReorderQueuedPromptsRequest,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    await this.requirePromptQueueManagement(session);
    const result = await this.send(
      actor,
      session,
      {
        kind: 'session.reorder_prompts',
        sessionId,
        promptCommandIds,
        actorId: actor.id,
      },
      async (tx) => {
        // Check the event projection under the same session row lock used for appends.
        const queue = await this.readPromptQueue(sessionId, tx);
        const requested = new Set(promptCommandIds);
        if (
          queue.length !== promptCommandIds.length ||
          queue.some(({ commandId }) => !requested.has(commandId))
        ) {
          throw apiError(409, 'The queue changed. Try moving the message again', {
            code: 'queue_changed',
          });
        }
      },
    );
    return this.waitForPromptQueueChange(result);
  }

  private async requirePromptQueueManagement(session: SessionSummaryRow): Promise<void> {
    const sandbox =
      session.sandbox_id === null ? undefined : await this.sandboxes.find(session.sandbox_id);
    if (sandbox?.runner_capabilities.includes('prompt.queue_management') !== true) {
      throw apiError(409, 'The runner does not support editing or reordering queued messages', {
        code: 'prompt_queue_unsupported',
      });
    }
  }

  private async waitForPromptQueueChange(result: CommandAccepted): Promise<CommandAccepted> {
    // The durable receipt is visible across server instances and survives runner reconnects.
    const deadline = performance.now() + 10_000;
    do {
      const row = await this.db
        .selectFrom('runner_commands')
        .select(['status', 'error'])
        .where('id', '=', result.commandId)
        .executeTakeFirst();
      if (row?.status === 'acked') return result;
      if (row?.status === 'rejected') {
        switch (row.error) {
          case 'prompt_edit_forbidden':
            throw new ForbiddenException('Only the author can edit a queued message');
          case 'prompt_already_started':
            throw apiError(409, 'This message is no longer queued', { code: row.error });
          case 'queue_changed':
            throw apiError(409, 'The queue changed. Try moving the message again', {
              code: row.error,
            });
          case 'prompt_queue_unsupported':
            throw apiError(
              409,
              'The runner does not support editing or reordering queued messages',
              {
                code: row.error,
              },
            );
          default:
            throw new ConflictException('The runner could not update the queue');
        }
      }
      await delay(100);
    } while (performance.now() < deadline);
    throw apiError(504, 'The runner has not confirmed the queue update. It may still apply.');
  }

  private async readPromptQueue(sessionId: string, db: DbOrTx = this.db) {
    const rows = await db
      .selectFrom('session_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('type', 'in', [
        'user.message',
        'turn.started',
        'prompt.cancelled',
        'prompt.edited',
        'prompts.reordered',
        'session.recovering',
        'session.detached',
        'session.stopped',
        'session.crashed',
        'session.failed',
      ])
      .orderBy('seq')
      .execute();
    return queuedPrompts(
      rows.map((row) =>
        parseSessionEvent({
          seq: row.seq,
          type: row.type,
          payload: row.payload,
          ts: row.created_at.toISOString(),
        }),
      ),
    );
  }

  private async promptAttachments(userId: string, attachmentIds: string[]) {
    if (attachmentIds.length === 0) return [];
    const rows = await this.db
      .selectFrom('attachments')
      .selectAll()
      .where('owner_id', '=', userId)
      .where('id', 'in', attachmentIds)
      .execute();
    const refs = new Map(
      rows.map(({ id, name, size, media_type, sha256, state }) => [
        id,
        { ref: { id, name, size, mediaType: media_type, sha256 }, state },
      ]),
    );
    return attachmentIds.map((id) => {
      const found = refs.get(id);
      if (found === undefined) throw new NotFoundException('Attachment not found');
      // A pending row's bytes are not written yet: a prompt never names them.
      if (found.state !== 'ready')
        throw new ConflictException(
          'Attachment is still uploading: send the prompt once its upload has finished',
        );
      return found.ref;
    });
  }

  private async markPromptAttachments(
    tx: Tx,
    userId: string,
    attachmentIds: string[],
  ): Promise<void> {
    if (attachmentIds.length === 0) return;
    const used = await tx
      .updateTable('attachments')
      .set({ referenced_at: sql<Date>`now()` })
      .where('owner_id', '=', userId)
      .where('id', 'in', attachmentIds)
      .where('state', '=', 'ready')
      .executeTakeFirstOrThrow();
    if (used.numUpdatedRows !== BigInt(attachmentIds.length))
      throw new NotFoundException('Attachment not found');
  }

  private async markEditedPromptAttachments(
    tx: Tx,
    userId: string,
    sessionId: string,
    attachmentIds: string[],
  ): Promise<void> {
    if (attachmentIds.length === 0) return;
    await this.markPromptAttachments(tx, userId, attachmentIds);

    // lifecycle_track_attachments records new prompts. Give edits the same
    // references for retention, account deletion, and export.
    await tx
      .insertInto('session_attachments')
      .values(attachmentIds.map((id) => ({ session_id: sessionId, attachment_id: id })))
      .onConflict((conflict) => conflict.columns(['session_id', 'attachment_id']).doNothing())
      .execute();
    const project = await tx
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select('projects.organization_id')
      .where('sessions.id', '=', sessionId)
      .executeTakeFirst();
    if (project === undefined) return;
    await tx
      .insertInto('attachment_organization_usage')
      .values(
        attachmentIds.map((id) => ({
          attachment_id: id,
          organization_id: project.organization_id,
        })),
      )
      .onConflict((conflict) =>
        conflict
          .columns(['attachment_id', 'organization_id'])
          .doUpdateSet({ last_used_at: sql<Date>`now()` }),
      )
      .execute();
  }

  /**
   * Stops a task that is running in the persisted event log.
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param taskId - Agent task id.
   * @returns The stop command id.
   * @throws ConflictException when the runner cannot stop the task or the task has ended.
   */
  async stopTask(actor: Actor, sessionId: string, taskId: string): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    await this.requireCapability(session, 'tasks');
    const rows = await this.db
      .selectFrom('session_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where((eb) =>
        eb.or([
          eb('type', 'in', [
            'session.recovering',
            'session.detached',
            'session.stopped',
            'session.crashed',
            'session.failed',
          ]),
          eb.and([
            eb('type', 'in', ['task.started', 'task.updated', 'task.ended']),
            sql<boolean>`payload->>'taskId' = ${taskId}`,
          ]),
        ]),
      )
      .orderBy('seq')
      .execute();
    const tasks = runningTasks(
      rows.map((row) =>
        parseSessionEvent({
          seq: row.seq,
          type: row.type,
          payload: row.payload,
          ts: row.created_at.toISOString(),
        }),
      ),
    );
    if (!tasks.some((task) => task.taskId === taskId && task.canStop)) {
      throw new ConflictException('Task is not running or cannot be stopped');
    }
    return this.send(actor, session, { kind: 'session.stop_task', sessionId, taskId });
  }

  /**
   * Answers a pending permission request.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param requestId - Id from the `permission.requested` event.
   * @param answer - Validated answer.
   * @param external - If called from Slack, the exact request and its authorization check.
   * @returns The command id, and the decision and option it queued (an
   *   answer without an option can fall back to the other decision when the
   *   request offers none for it).
   * @throws NotFoundException when the request does not exist; ConflictException when already answered.
   */
  async answerPermission(
    actor: Actor,
    sessionId: string,
    requestId: string,
    answer: z.output<typeof PermissionAnswerRequestSchema>,
    external?: { requestSeq: number; authorize: (tx: Tx) => Promise<void> },
  ): Promise<PermissionAnswerQueued> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    let queued: Omit<PermissionAnswerQueued, 'accepted'> | undefined;
    const accepted = await this.send(actor, session, async (tx, lastSeq) => {
      await external?.authorize(tx);
      let requests = tx
        .selectFrom('session_events')
        .select(['seq', 'payload'])
        .where('session_id', '=', sessionId)
        .where('type', '=', 'permission.requested')
        .where(sql<string>`payload->>'requestId'`, '=', requestId);
      if (external !== undefined) requests = requests.where('seq', '=', external.requestSeq);
      const event = await requests.orderBy('seq', 'desc').executeTakeFirst();
      if (event === undefined) throw new NotFoundException('Unknown permission request');
      const request = event.payload as EventPayload<'permission.requested'>;
      const open = await openSessionPermissions(tx, sessionId, lastSeq);
      if (open.get(JSON.stringify([request.turnId, requestId])) !== event.seq) {
        throw new ConflictException('Permission request is no longer pending');
      }
      const previous = await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('session_id', '=', sessionId)
        .where('kind', '=', 'session.permission')
        .where((eb) =>
          eb.or([
            eb.and([eb('permission_request_seq', '=', event.seq), eb('status', '<>', 'rejected')]),
            // Answers queued by earlier servers do not have an event anchor.
            eb.and([
              eb('permission_request_seq', 'is', null),
              eb('status', '=', 'pending'),
              eb(sql<string>`command->>'requestId'`, '=', requestId),
            ]),
          ]),
        )
        .executeTakeFirst();
      if (previous !== undefined)
        throw new ConflictException('Permission request already answered');
      const choice = choosePermissionOption(request.options, answer.decision, answer.optionId);
      if (choice.mismatch && answer.optionId !== null) {
        throw new ConflictException(
          'The option is unknown or contradicts the decision for this permission request',
        );
      }
      queued = { decision: choice.decision, optionId: choice.optionId };
      return {
        body: {
          kind: 'session.permission',
          sessionId,
          requestId,
          decision: choice.decision,
          optionId: choice.optionId,
        },
        requestSeq: event.seq,
      };
    });
    // send() ran the callback, which recorded the choice, or threw.
    if (queued === undefined) throw new Error('Permission answer was not queued');
    return { accepted, ...queued };
  }

  /**
   * Cancels the running turn.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @returns The command id.
   * @throws ConflictException when no turn is running.
   */
  async cancel(actor: Actor, sessionId: string): Promise<CommandAccepted> {
    const session = await this.requireWritable(actor, sessionId);
    if (session.status !== 'running' && session.status !== 'waiting_permission') {
      throw new ConflictException('No turn is running');
    }
    return this.send(actor, session, { kind: 'session.cancel', sessionId });
  }

  /**
   * Stops a session: the runner detaches it, then the sandbox's container is
   * removed (its volume is kept until delete). Idempotent.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @returns The session with its current event-projected state.
   * @throws NotFoundException when absent or not owned.
   */
  async stop(actor: Actor, sessionId: string): Promise<SessionDetail> {
    const session = await this.requireWritable(actor, sessionId);
    if (
      isTerminalSessionStatus(session.status) ||
      session.status === 'stopping' ||
      session.sandbox_id === null
    ) {
      return this.detailOf(session, actor.id);
    }
    const sandboxId = await this.db
      .transaction()
      .execute((tx) => this.stopIn(tx, session.id, actor.id));
    if (sandboxId !== null) this.notifyStopping(sessionId, sandboxId);
    return this.detailOf(await this.requireWritable(actor, sessionId), actor.id);
  }

  /**
   * Stops a session and enqueues its detach and cleanup in the caller's transaction.
   * @param tx - Lifecycle transaction.
   * @param sessionId - Session to stop.
   * @param actorId - Account initiating a user-facing stop, if applicable.
   * @returns Sandbox to signal after commit, or null if nothing changed.
   */
  async stopIn(tx: Tx, sessionId: string, actorId?: string): Promise<string | null> {
    const target = await tx
      .selectFrom('sessions')
      .select('sandbox_id')
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (target?.sandbox_id == null) return null;
    const sandboxId = target.sandbox_id;
    // Match the monitor's sandbox-before-session lock order.
    await tx
      .selectFrom('sandboxes')
      .select('id')
      .where('id', '=', sandboxId)
      .forKeyShare()
      .executeTakeFirst();
    const locked = await tx
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (
      locked?.sandbox_id !== sandboxId ||
      isTerminalSessionStatus(locked.status) ||
      locked.status === 'stopping'
    )
      return null;
    if (actorId !== undefined) await requireSessionWriteAccess(tx, sessionId, actorId);
    if (!(await this.commands.requestStop(tx, sandboxId, sessionId, 'user'))) return null;
    await this.notifications.clearSessionPermissions(tx, sessionId);
    return sandboxId;
  }

  /**
   * Wakes the runner and signals notification readers after a stop request commits.
   * @param sessionId - Stopping session.
   * @param sandboxId - Sandbox with a queued detach.
   */
  notifyStopping(sessionId: string, sandboxId: string): void {
    this.commands.notify(sandboxId);
    void this.notifications.signalSession(sessionId);
  }

  /**
   * Deletes a terminal session and its history, schedules blob deletion, and removes
   * its sandbox's container and volume when no other session uses the sandbox.
   * For a worker, reviewer stops are committed before its review history disappears.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @throws ConflictException when the session is not terminal.
   */
  async delete(actor: Actor, sessionId: string): Promise<void> {
    const session = await this.requireWritable(actor, sessionId);
    if (session.role === 'orchestrator' && session.project_id !== null) {
      throw new ConflictException('Manage this conversation from the project orchestrator');
    }
    if (!isTerminalSessionStatus(session.status)) {
      throw new ConflictException('Stop the session before deleting it');
    }
    const sandboxId = session.sandbox_id;
    const { stoppingReviewers, lastUser } = await this.db.transaction().execute(async (tx) => {
      const stopping: { reviewerId: string; sandboxId: string }[] = [];
      let lastUser = false;
      if (sandboxId !== null) {
        // Serialize last-member deletion with joins, stops and other deletes.
        const sandbox = await tx
          .selectFrom('sandboxes')
          .select('id')
          .where('id', '=', sandboxId)
          .forUpdate()
          .executeTakeFirst();
        if (sandbox !== undefined) {
          const other = await tx
            .selectFrom('sessions')
            .select('id')
            .where('sandbox_id', '=', sandboxId)
            .where('id', '!=', sessionId)
            .executeTakeFirst();
          lastUser = other === undefined;
          if (lastUser) {
            await tx
              .selectFrom('sessions')
              .select('id')
              .where('id', '=', sessionId)
              .forUpdate()
              .executeTakeFirstOrThrow();
            await requireSessionWriteAccess(tx, sessionId, actor.id);
            await lockRunnerTokens(tx, sandboxId);
            await this.provider.remove(sandboxId, { removeVolume: true });
          }
        }
      }
      if (session.role === 'worker') {
        // Review requests lock the worker before creating their run.
        await tx
          .selectFrom('sessions')
          .select('id')
          .where('id', '=', sessionId)
          .forUpdate()
          .executeTakeFirst();
        // Final runs may still be waiting for their reviewer stop job.
        const reviewers = await tx
          .selectFrom('review_runs as review')
          .innerJoin('sessions as reviewer', 'reviewer.id', 'review.reviewer_session_id')
          .select('reviewer.id')
          .where('review.session_id', '=', sessionId)
          .where('reviewer.status', 'not in', TERMINAL_SESSION_STATUSES)
          .where('reviewer.status', '!=', 'stopping')
          .orderBy('reviewer.id')
          .execute();
        for (const { id: reviewerId } of reviewers) {
          const reviewerSandboxId = await this.stopIn(tx, reviewerId);
          if (reviewerSandboxId !== null)
            stopping.push({ reviewerId, sandboxId: reviewerSandboxId });
        }
      }
      const activeRun = await tx
        .selectFrom('automation_runs')
        .selectAll()
        .where('session_id', '=', sessionId)
        .where('status', '=', 'running')
        .forUpdate()
        .executeTakeFirst();
      // Preserve the prompt outcome before session deletion cascades to its events.
      // A failure is recorded for event automations before the session goes.
      if (activeRun !== undefined) {
        await followAutomationRun(tx, activeRun, this.automationClock, this.automationEvents);
      }
      await requireSessionWriteAccess(tx, sessionId, actor.id);
      await tx.deleteFrom('sessions').where('id', '=', sessionId).execute();
      await this.gitTokens.revokeOutstanding(tx, { sessionId, reason: 'session_deleted' });
      await this.blobCleanup.enqueue(tx, `sessions/${sessionId}`);
      if (sandboxId !== null && lastUser) {
        await tx.deleteFrom('sandboxes').where('id', '=', sandboxId).execute();
      }
      return { stoppingReviewers: stopping, lastUser };
    });
    for (const reviewer of stoppingReviewers) {
      this.notifyStopping(reviewer.reviewerId, reviewer.sandboxId);
    }
    if (sandboxId !== null) {
      if (lastUser) this.bus.publish('sandbox.ended', { sandboxId });
      else await this.sandboxes.notifySessions(sandboxId);
    }
    this.bus.publish('session.changed', { sessionId });
    this.bus.publish('project.changed', { projectId: session.project_id });
  }

  /**
   * Runs reads in one repeatable-read, read-only transaction: every query
   * sees the same snapshot.
   *
   * @param read - The reads.
   * @returns What they return.
   */
  private snapshot<T>(read: (db: DbOrTx) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(read);
  }

  private projectOf(
    db: DbOrTx,
    actor: Actor,
    projectId: string,
    visibility = false,
  ): Promise<ProjectRow | undefined> {
    return db
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', projectId)
      .where(visibility ? projectVisibility(actor.id) : projectMembership(actor.id))
      .executeTakeFirst();
  }

  private async listIn(
    db: DbOrTx,
    actor: Actor,
    scope: ProjectScope | undefined,
    archived: boolean,
    organizationId?: string | null,
    mine = false,
  ): Promise<SessionSummary[]> {
    let select = selectSessions(db, actor.id)
      .select(sessionPromptWriteAccess(actor.id).as('can_prompt'))
      .where(sessionVisibility(actor.id, scope === undefined ? organizationId : undefined))
      .where((eb) =>
        eb.or([eb('sessions.role', '!=', 'orchestrator'), eb('sessions.project_id', 'is', null)]),
      );
    if (mine) select = select.where('sessions.owner_id', '=', actor.id);
    if (scope === NO_PROJECT) select = select.where('sessions.project_id', 'is', null);
    else if (scope !== undefined) select = select.where('sessions.project_id', '=', scope);
    select = select.where('sessions.archived_at', archived ? 'is not' : 'is', null);
    const rows = await select
      .orderBy('sessions.created_at', 'desc')
      .orderBy('sessions.id', 'desc')
      .limit(MAX_LISTED_SESSIONS)
      .execute();
    return rows.map((row) => ({
      ...toSessionSummary(row),
      canPrompt: row.can_prompt && !row.handoff_pending,
    }));
  }

  private async listByIds(
    db: DbOrTx,
    actor: Actor,
    scope: ProjectScope,
    ids: readonly string[],
  ): Promise<SessionSummary[]> {
    if (ids.length === 0) return [];
    const rows = await selectSessions(db, actor.id)
      .select(sessionPromptWriteAccess(actor.id).as('can_prompt'))
      .where(sessionVisibility(actor.id))
      .where(
        'sessions.project_id',
        scope === NO_PROJECT ? 'is' : '=',
        scope === NO_PROJECT ? null : scope,
      )
      .where((eb) =>
        eb.or([eb('sessions.role', '!=', 'orchestrator'), eb('sessions.project_id', 'is', null)]),
      )
      .where('sessions.id', 'in', ids)
      .execute();
    return rows.map((row) => ({
      ...toSessionSummary(row),
      canPrompt: row.can_prompt && !row.handoff_pending,
    }));
  }

  /**
   * Reads the archived sessions of a scope in one statement: their exact
   * count, and the ids of the newest ones (to notice deletions).
   *
   * @param db - Connection or snapshot transaction.
   * @param actor - Owner.
   * @param scope - A project id, or `none`.
   * @param maxIds - Most ids to return; 0 counts only.
   * @returns The count and the ids, newest first.
   */
  private async archivedIn(
    db: DbOrTx,
    actor: Actor,
    scope: ProjectScope,
    maxIds = MAX_ARCHIVED_IDS,
  ): Promise<{ count: number; ids: string[] }> {
    const inScope = db
      .selectFrom('sessions')
      .where(sessionVisibility(actor.id))
      .where('project_id', scope === NO_PROJECT ? 'is' : '=', scope === NO_PROJECT ? null : scope)
      .where((eb) => eb.or([eb('role', '!=', 'orchestrator'), eb('project_id', 'is', null)]))
      .where('archived_at', 'is not', null);
    if (maxIds === 0) {
      const row = await inScope
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .executeTakeFirstOrThrow();
      return { count: Number(row.count), ids: [] };
    }
    // The window count is computed before the limit: the exact total.
    const rows = await inScope
      .select(['id', sql<string>`count(*) over ()`.as('total')])
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(maxIds)
      .execute();
    return { count: Number(rows[0]?.total ?? 0), ids: rows.map((row) => row.id) };
  }

  private async send(
    actor: Actor,
    session: SessionSummaryRow,
    input:
      | NewRunnerCommand
      | ((tx: Tx, lastSeq: number) => Promise<{ body: NewRunnerCommand; requestSeq: number }>),
    beforeEnqueue?: (tx: Tx) => Promise<void>,
    allowLinkWrite = false,
  ): Promise<CommandAccepted> {
    const sandboxId = session.sandbox_id;
    if (sandboxId === null) throw new ConflictException('Session has no sandbox');
    const command = await this.db.transaction().execute(async (tx) => {
      // Take the locks in the same order as stopIn and sandbox reconciliation.
      await tx
        .selectFrom('sandboxes')
        .select('id')
        .where('id', '=', sandboxId)
        .forKeyShare()
        .executeTakeFirst();
      const current = await tx
        .selectFrom('sessions')
        .select(['status', 'sandbox_id', 'last_seq'])
        .where('id', '=', session.id)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) throw new NotFoundException('Session not found');
      await requireSessionWriteAccess(tx, session.id, actor.id, allowLinkWrite);
      if (current.sandbox_id !== sandboxId) throw new ConflictException('Session sandbox changed');
      const allowed =
        typeof input !== 'function' && input.kind === 'session.cancel'
          ? current.status === 'running' || current.status === 'waiting_permission'
          : (ACCEPTS_INPUT as readonly string[]).includes(current.status);
      if (!allowed) throw new ConflictException(`Session is ${current.status}`);
      if (await this.commands.findDetach(tx, session.id)) {
        throw new ConflictException('Session is stopping');
      }
      await beforeEnqueue?.(tx);
      if (typeof input !== 'function')
        return this.commands.enqueue(tx, sandboxId, input, undefined, allowLinkWrite);
      const { body, requestSeq } = await input(tx, current.last_seq);
      return this.commands.enqueue(tx, sandboxId, body, requestSeq);
    });
    this.commands.notify(sandboxId);
    return { commandId: command.commandId, mayBeCancelledOnStop: true };
  }

  private async requireCapability(
    session: SessionSummaryRow,
    capability: RunnerCapability,
  ): Promise<void> {
    const sandbox =
      session.sandbox_id === null ? undefined : await this.sandboxes.find(session.sandbox_id);
    if (sandbox?.runner_capabilities.includes(capability) !== true) {
      throw new ConflictException('The runner does not support this feature');
    }
  }

  private async requireAcceptingInput(
    actor: Actor,
    sessionId: string,
    allowLink = false,
  ): Promise<SessionSummaryRow> {
    const session = allowLink
      ? await this.requireWritableWithLink(actor, sessionId)
      : await this.requireWritable(actor, sessionId);
    if (!(ACCEPTS_INPUT as readonly string[]).includes(session.status)) {
      throw new ConflictException(`Session is ${session.status}`);
    }
    if (await this.commands.findDetach(this.db, sessionId)) {
      throw new ConflictException('Session is stopping');
    }
    return session;
  }

  /**
   * Loads a session that the actor is allowed to drive.
   * @param actor - Account initiating the write.
   * @param sessionId - Session to mutate.
   * @returns Session with its current write access.
   */
  async requireWritable(actor: Actor, sessionId: string): Promise<SessionSummaryRow> {
    const session = await this.requireOwned(actor, sessionId);
    if (!session.can_write) throw sessionWriteForbidden();
    return session;
  }

  private async requireVisible(
    actor: Actor,
    sessionId: string,
  ): Promise<SessionSummaryRow & { can_prompt: boolean }> {
    const session = await selectSessions(this.db, actor.id)
      .select(sessionPromptWriteAccess(actor.id).as('can_prompt'))
      .where('sessions.id', '=', sessionId)
      .where(sessionVisibility(actor.id))
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    return session;
  }

  private async requireWritableWithLink(
    actor: Actor,
    sessionId: string,
  ): Promise<SessionSummaryRow> {
    const session = await this.requireVisible(actor, sessionId);
    if (!session.can_prompt) throw sessionWriteForbidden();
    return session;
  }

  private async requireOwned(actor: Actor, sessionId: string): Promise<SessionSummaryRow> {
    const session = await selectSessions(this.db, actor.id)
      .where('sessions.id', '=', sessionId)
      .where(sessionMembership(actor.id))
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    return session;
  }

  /**
   * Reads and share-locks the project a session is created in, so its
   * prefix and archive state cannot change before the creation commits.
   *
   * @param tx - The creation transaction.
   * @param actor - Owner.
   * @param projectId - Project id.
   * @returns The project.
   * @throws NotFoundException when absent or owned by someone else.
   * @throws ConflictException when the project is archived.
   */
  private async lockProject(tx: Tx, actor: Actor, projectId: string): Promise<ProjectRow> {
    const project = await tx
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', projectId)
      .where(projectMembership(actor.id))
      .forShare()
      .executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project not found');
    requireAction(await organizationActor(tx, project.organization_id, actor), 'session.create');
    if (project.archived_at !== null) throw new ConflictException('Project is archived');
    return project;
  }

  /**
   * Picks the branch of a new worker: `<prefix>/<slug>/root`, with `-2`,
   * `-3`… appended to the slug while a session of the project has it.
   *
   * @remarks
   * Runs under the creation lock, so two creations cannot pick the same
   * branch; a unique index on `(project_id, branch)` backs it.
   *
   * @param tx - The creation transaction.
   * @param project - The session's project.
   * @param name - The session's name.
   * @param sandboxId - Shared sandbox whose retired worktree branches must stay reserved.
   * @returns The branch.
   */
  private async uniqueBranch(
    tx: Tx,
    project: ProjectRow,
    name: string,
    sandboxId: string | null,
  ): Promise<string> {
    const slug = sessionSlug(name);
    // Prefix and slug hold only [a-z0-9-]: no LIKE wildcard to escape.
    const pattern = `${project.branch_prefix}/${slug}%`;
    const reservedBranches =
      sandboxId === null
        ? []
        : await tx
            .selectFrom('sandbox_workspace_branches')
            .select('branch')
            .where('sandbox_id', '=', sandboxId)
            .where('branch', 'like', pattern)
            .execute();
    const rows = await tx
      .selectFrom('sessions')
      .select('branch')
      .where('project_id', '=', project.id)
      .where('branch', 'like', pattern)
      .execute();
    const taken = new Set([...rows, ...reservedBranches].map(({ branch }) => branch));
    let branch = workerBranchName(project.branch_prefix, slug);
    for (let suffix = 2; taken.has(branch); suffix++) {
      branch = workerBranchName(project.branch_prefix, `${slug}-${suffix.toString()}`);
    }
    return branch;
  }

  private async detailOf(
    session: SessionSummaryRow & { can_prompt?: boolean | null },
    viewerId: string | undefined,
  ): Promise<SessionDetail> {
    const sandbox =
      session.sandbox_id === null ? undefined : await this.sandboxes.find(session.sandbox_id);
    const resourceRequests = await listResourceRequests(this.db, session.id);
    const mergeRequests = await listMergeRequests(this.db, session.id);
    const detail: SessionDetail = {
      ...toSessionDetail(session, sandbox),
      ...(session.can_prompt != null
        ? { canPrompt: session.can_prompt && session.handoff_pending !== true }
        : {}),
      ...(sandbox?.runner_capabilities.includes('prompt.queue_management') === true
        ? { supportsPromptQueueManagement: true }
        : {}),
      ...(resourceRequests.length === 0 ? {} : { resourceRequests }),
      ...(mergeRequests.length === 0 ? {} : { mergeRequests }),
    };
    if (viewerId !== undefined) {
      const [people, { promptAuthors, hasOtherWriter }] = await Promise.all([
        sessionPeople(this.db, session.id, viewerId),
        sessionPromptPeople(this.db, session.id),
      ]);
      detail.people = people;
      detail.promptAuthors = promptAuthors;
      detail.multipleWriters = people.collaborators.length > 0 || hasOtherWriter;
    }
    if (sandbox?.has_shared_sessions && viewerId !== undefined) {
      const sessions = await this.db
        .selectFrom('sessions')
        .select(['id', 'status', sql<string>`coalesce(title, name)`.as('title')])
        .where('sandbox_id', '=', sandbox.id)
        .where('owner_id', '=', session.owner_id)
        .where('project_id', '=', session.project_id)
        .where(sessionMembership(viewerId))
        .orderBy('created_at')
        .limit(MAX_LISTED_SESSIONS)
        .execute();
      detail.sandboxSharing = { limit: this.config.sandbox.maxSessions, sessions };
    }
    if (sandbox === undefined || !sandbox.runner_capabilities.includes('model_gateway'))
      return detail;
    const token = await this.db
      .selectFrom('model_gateway_tokens')
      .select('api')
      .where('session_id', '=', session.id)
      .where('sandbox_id', '=', sandbox.id)
      .where('generation', '=', sandbox.generation)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return { ...detail, accountSwitchable: token !== undefined };
  }

  /**
   * Reads the account recovery actions available for the latest failed turn.
   * @param viewer - Authenticated session member.
   * @param sessionId - Session containing the failure.
   * @param turnId - Failed turn.
   * @returns Recovery status, or null when the failure no longer applies.
   */
  async agentRecovery(viewer: Me, sessionId: string, turnId: string): Promise<AgentRecovery> {
    const visible = await this.requireOwned(viewer, sessionId);
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .where(sessionMembership(viewer.id))
      .executeTakeFirst();
    if (session === undefined) return null;
    const failure = await findAgentRecovery(this.db, sessionId, turnId);
    if (failure === null) return null;
    const account = await recoveryAccount(
      this.db,
      session,
      viewer,
      failure,
      this.config.environmentKeys,
    );
    if (account === null) return null;
    const commandId = recoveryCommandId(sessionId, turnId);
    const retry = await this.db
      .selectFrom('runner_commands')
      .select('id')
      .where('id', '=', commandId)
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    return {
      ...account,
      canRetry:
        !failure.newerTurnStarted &&
        visible.can_write === true &&
        (ACCEPTS_INPUT as readonly string[]).includes(session.status) &&
        session.sandbox_id !== null,
      retryCommandId: retry?.id ?? null,
    };
  }

  /**
   * Replays the persisted prompt from an authentication failure once per turn.
   * @param actor - Account requesting the retry.
   * @param sessionId - Session containing the failure.
   * @param turnId - Failed turn.
   * @returns The original retry receipt when another request already queued it.
   */
  async retryAgentTurn(actor: Me, sessionId: string, turnId: string): Promise<CommandAccepted> {
    const visible = await this.requireWritable(actor, sessionId);
    const sandboxId = visible.sandbox_id;
    if (sandboxId === null) throw new ConflictException('Session has no sandbox');
    const commandId = recoveryCommandId(sessionId, turnId);
    await this.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('sandboxes')
        .select('id')
        .where('id', '=', sandboxId)
        .forKeyShare()
        .executeTakeFirst();
      const session = await tx
        .selectFrom('sessions')
        .selectAll()
        .where('id', '=', sessionId)
        .forUpdate()
        .executeTakeFirst();
      if (session === undefined) throw new NotFoundException('Session not found');
      await requireSessionWriteAccess(tx, sessionId, actor.id);
      const existing = await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('id', '=', commandId)
        .where('session_id', '=', sessionId)
        .executeTakeFirst();
      if (existing !== undefined) return;
      if (
        session.sandbox_id !== sandboxId ||
        !(ACCEPTS_INPUT as readonly string[]).includes(session.status) ||
        (await this.commands.findDetach(tx, sessionId)) !== undefined
      )
        throw new ConflictException('Session cannot accept a retry');
      const failure = await findAgentRecovery(tx, sessionId, turnId);
      if (failure === null || failure.newerTurnStarted)
        throw new ConflictException('This turn no longer needs a retry');
      const account = await recoveryAccount(
        tx,
        session,
        actor,
        failure,
        this.config.environmentKeys,
      );
      if (account?.connected !== true)
        throw new ConflictException('Reconnect the agent account first');
      const original = await tx
        .selectFrom('runner_commands')
        .select('command')
        .where('id', '=', failure.commandId)
        .where('session_id', '=', sessionId)
        .where('kind', '=', 'session.prompt')
        .executeTakeFirst();
      const trusted = RunnerCommandSchema.safeParse(original?.command);
      if (
        !trusted.success ||
        trusted.data.kind !== 'session.prompt' ||
        trusted.data.source !== undefined
      )
        throw new ConflictException('Could not verify the original prompt');
      const { text, attachments, authorId } = trusted.data;
      if (attachments?.length) {
        await this.requireCapability(visible, 'prompt.attachments');
        const used = await tx
          .updateTable('attachments')
          .set({ referenced_at: sql<Date>`now()` })
          .where(
            'id',
            'in',
            attachments.map(({ id }) => id),
          )
          .where('referenced_at', 'is not', null)
          .where('state', '=', 'ready')
          .executeTakeFirstOrThrow();
        if (used.numUpdatedRows !== BigInt(attachments.length))
          throw new ConflictException(
            'An attachment from the original message is no longer available',
          );
      }
      const queued = await this.commands.tryEnqueuePrompt(
        tx,
        sandboxId,
        { kind: 'session.prompt', sessionId, text, authorId: actor.id, attachments },
        { commandId, turnId, originalAuthorId: authorId ?? null },
      );
      if (!('commandId' in queued)) throw budgetRefusalError(queued);
    });
    this.commands.notify(sandboxId);
    return { commandId, mayBeCancelledOnStop: true };
  }
}
