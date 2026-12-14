import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type ContinueSessionRequest,
  type Continuation,
  type HandoffReceiver,
  cutToLength,
  MAX_PROMPT_LENGTH,
  MAX_TRANSFER_NOTE_LENGTH,
  MODEL_GATEWAY_API_OF_DRIVER,
  modelProvider,
  AgentDriverIdSchema,
  isTerminalSessionStatus,
  type Me,
  SessionTransferredPayloadSchema,
  type TransferSessionRequest,
  type CommandAccepted,
} from '@app/protocol';
import { sql } from 'kysely';
import { lockAccountPolicy, resolveAgentAccount } from '../agent-accounts/agent-account-access.js';
import { accountStatus } from '../agent-accounts/agent-accounts.service.js';
import { checkQuotas, INACTIVE_SANDBOX_STATUSES } from '../budgets/budget-accounting.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SessionContinuationsTable, SessionRow } from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import {
  readModelRouting,
  residencyAllows,
  usesAgentApiKey,
} from '../model-gateway/model-routing-settings.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { readRestartContext } from '../orchestrator/restart-context.js';
import { projectMembership } from '../organizations/resource-membership.js';
import { CommandsService } from './commands.service.js';
import { driverAvailabilityFor, requireAvailableDriver } from './drivers.js';
import { SessionsService } from './sessions.service.js';

const NOTE_PROMPT = [
  'Write a handoff note for the agent who will continue this session.',
  'Summarize what was done, the state of the branch (including uncommitted or unpushed work),',
  'what is left, and pitfalls or verification results the next agent should know.',
  'Return the note as your final answer. Leave the workspace state as it is.',
].join(' ');

type Source = SessionRow & { project_id: string; organization_id: string };
type IdleSource = Source & { sandbox_id: string };

/** Coordinates project worker handoffs through the command outbox and the session event log. */
@Injectable()
export class SessionHandoffService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(EventLogService) private readonly events: EventLogService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
  ) {}

  /** Registers the durable job that finishes a continuation as soon as its successor is ready. */
  async start(): Promise<void> {
    await this.jobs.work('session.continue', async ({ successorId }, job) => {
      const result = await this.db.transaction().execute(async (tx) => {
        const signal = await this.jobs.attemptSignal(tx, job);
        const draft = await tx
          .selectFrom('session_continuations')
          .select('source_id')
          .where('successor_id', '=', successorId)
          .executeTakeFirst();
        if (draft === undefined) return null;
        const source = await this.lockSession(tx, draft.source_id);
        if (source === undefined)
          throw new Error('Continuation source changed while taking its lock');
        const changed = await tx
          .updateTable('session_continuations')
          .set({ status: 'continued' })
          .where('source_id', '=', source.id)
          .where('successor_id', '=', successorId)
          .where('status', '=', 'starting')
          .where('ready_seq', 'is not', null)
          .returning('source_id')
          .executeTakeFirst();
        if (changed === undefined) return null;
        const sandboxId = await this.sessions.stopIn(tx, source.id);
        // A terminal source no longer has a writer. Otherwise its sandbox's
        // terminal event will record the link after the runner has drained.
        if (isTerminalSessionStatus(source.status)) {
          await this.events.appendServerEvent(tx, source.id, {
            type: 'session.continued_in',
            payload: { sessionId: successorId },
          });
        }
        await this.jobs.complete(tx, job, signal);
        return { sourceId: source.id, sandboxId };
      });
      if (result === null) return;
      this.events.notifyAppended(result.sourceId);
      if (result.sandboxId !== null)
        this.sessions.notifyStopping(result.sourceId, result.sandboxId);
    });
  }

  /**
   * Lists organization members who can operate this project session.
   * @param user - Current owner or an organization admin.
   * @param sessionId - Source worker.
   * @returns Eligible receivers, excluding the current owner.
   */
  async receivers(user: Me, sessionId: string): Promise<HandoffReceiver[]> {
    const source = await this.authorize(this.db, user, sessionId);
    const candidates = await this.eligible(this.db, source).orderBy('users.email').execute();
    const checked = await Promise.all(
      candidates.map(async (candidate) => {
        const drivers = await this.receiverDrivers(this.db, source, candidate.id);
        const driver = drivers.find(({ id }) => id === source.driver);
        return driver?.available === true ? candidate : null;
      }),
    );
    return checked.filter((candidate) => candidate !== null);
  }

  /**
   * Changes the owner of the idle session and schedules credential refresh.
   * @param user - Current owner or an organization admin.
   * @param sessionId - Source worker.
   * @param input - Receiver and optional timeline note.
   * @returns The id of the runner's durable transfer command.
   */
  async transfer(
    user: Me,
    sessionId: string,
    input: TransferSessionRequest,
  ): Promise<CommandAccepted> {
    const result = await this.db.transaction().execute(async (tx) => {
      await this.sessions.lockCreation(tx);
      const source = await this.idle(tx, user, sessionId);
      const receiver = await this.eligible(tx, source)
        .where('users.id', '=', input.receiverId)
        .forShare('organization_members')
        .executeTakeFirst();
      if (receiver === undefined) {
        throw new ForbiddenException(
          'Choose another member who can operate sessions in this project',
        );
      }
      const sandbox = await tx
        .selectFrom('sandboxes')
        .select(['agent_home_account_id', 'runner_capabilities', 'status'])
        .where('id', '=', source.sandbox_id)
        .executeTakeFirstOrThrow();
      const scope = { userId: receiver.id, organizationId: source.organization_id };
      await lockAccountPolicy(tx, scope.organizationId);
      const api =
        source.model_gateway_api ??
        MODEL_GATEWAY_API_OF_DRIVER[AgentDriverIdSchema.parse(source.driver)];
      const routing =
        api == null ? null : (await readModelRouting(tx, source.organization_id)).select(api);
      const receiverAccount =
        api != null && routing !== null && !usesAgentApiKey(this.config, api, routing.upstream)
          ? undefined
          : await resolveAgentAccount(
              tx,
              scope,
              source.driver,
              undefined,
              source.model_gateway_api,
            );
      if (
        receiverAccount !== undefined &&
        accountStatus(receiverAccount, this.config.environmentKeys) !== 'ready'
      ) {
        throw new ConflictException('The receiver’s default agent account is not ready');
      }
      const needsMount = routing !== null && routing.upstream === null && residencyAllows(routing);
      if (
        sandbox.agent_home_account_id !== null ||
        (receiverAccount?.kind === 'cli_login' && needsMount)
      ) {
        throw new ConflictException(
          'This transfer requires a different agent credential mount. Choose Continue in a new session instead.',
        );
      }
      if (source.driver === 'codex' && source.codex_gateway_only !== true) {
        throw new ConflictException(
          'This Codex session may use a ChatGPT login stored in its sandbox. Choose Continue in a new session instead.',
        );
      }
      if (!sandbox.runner_capabilities.includes('session.transfer')) {
        throw new ConflictException(
          'This runner cannot refresh ownership credentials. Choose Continue in a new session instead.',
        );
      }
      requireAvailableDriver(
        await this.receiverDrivers(tx, source, receiver.id),
        source.driver,
        '. Add a usable agent account for the teammate or choose Continue in a new session.',
      );
      await checkQuotas(
        tx,
        {
          organizationId: source.organization_id,
          projectId: source.project_id,
          userId: receiver.id,
        },
        await this.policies.layers(tx, source.organization_id, true),
        this.config.sandbox.maxActive,
        'transfer',
        !INACTIVE_SANDBOX_STATUSES.includes(sandbox.status),
      );
      const previous = await tx
        .selectFrom('users')
        .select('email')
        .where('id', '=', source.owner_id)
        .executeTakeFirstOrThrow();
      const conversationContext = await readRestartContext(tx, sessionId);
      const payload = SessionTransferredPayloadSchema.omit({ commandId: true }).parse({
        actorId: user.id,
        actorEmail: secrets.redact(user.email),
        fromUserId: source.owner_id,
        fromEmail: secrets.redact(previous.email),
        toUserId: receiver.id,
        toEmail: secrets.redact(receiver.email),
        note:
          input.note === undefined
            ? null
            : cutToLength(secrets.redact(input.note), MAX_TRANSFER_NOTE_LENGTH),
      });
      const command = await this.commands.enqueue(tx, source.sandbox_id, {
        kind: 'session.transfer',
        sessionId,
        ...payload,
        ...(conversationContext === undefined ? {} : { conversationContext }),
      });
      await tx
        .updateTable('sessions')
        .set({
          owner_id: receiver.id,
          agent_account_id: receiverAccount?.id ?? null,
          agent_account_organization_id: scope.organizationId,
          agent_account_selected_by: receiver.id,
          agent_account_selection_seq: source.last_seq,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', sessionId)
        .execute();
      await tx
        .updateTable('sandboxes')
        .set({ owner_id: receiver.id })
        .where('id', '=', source.sandbox_id)
        .execute();
      await this.gitTokens.revokeOutstanding(tx, { sessionId, reason: 'session_transferred' });
      // A draft belongs to the source conversation. Invalidate an unused
      // draft so a new owner can request a current note.
      await tx
        .deleteFrom('session_continuations')
        .where('source_id', '=', sessionId)
        .where('status', 'in', ['draft', 'failed'])
        .execute();
      await this.notifications.raise(
        {
          sessionId,
          dedupeKey: command.commandId,
          subject: { type: 'session_transferred' },
        },
        tx,
      );
      return {
        commandId: command.commandId,
        sandboxId: source.sandbox_id,
        projectId: source.project_id,
      };
    });
    this.commands.notify(result.sandboxId);
    this.notifications.signal(input.receiverId);
    this.bus.publish('project.changed', { projectId: result.projectId });
    return { commandId: result.commandId, mayBeCancelledOnStop: true };
  }

  /**
   * Reads the current note draft or launched continuation.
   * @param user - Current owner or an organization admin.
   * @param sessionId - Source worker.
   * @returns The current draft and status, or null before a note was requested.
   */
  async continuation(user: Me, sessionId: string): Promise<Continuation | null> {
    await this.authorize(this.db, user, sessionId);
    const draft = await this.read(this.db, sessionId);
    return draft === undefined ? null : this.view(draft);
  }

  /**
   * Requests a handoff note as an ordinary turn.
   * @param user - Current owner or an organization admin.
   * @param sessionId - Source worker.
   * @returns The durable note request.
   */
  async requestNote(user: Me, sessionId: string): Promise<Continuation> {
    const result = await this.db.transaction().execute(async (tx) => {
      const locked = await this.lockSession(tx, sessionId);
      if (locked === undefined) throw new NotFoundException('Project worker session not found');
      const source = await this.authorize(tx, user, sessionId, locked);
      const current = await this.read(tx, sessionId);
      if (current !== undefined && current.status !== 'failed') {
        return { draft: this.view(current), sandboxId: null };
      }
      const idle = await this.requireIdle(tx, source);
      if (idle.branch === null)
        throw new ConflictException('This session has no branch to continue');
      const command = await this.commands.enqueue(tx, idle.sandbox_id, {
        kind: 'session.prompt',
        sessionId,
        text: NOTE_PROMPT,
      });
      const next = {
        source_id: sessionId,
        id: randomUUID(),
        command_id: command.commandId,
        start_seq: idle.last_seq,
        ready_seq: null,
        note: null,
        successor_id: null,
        status: 'writing',
        error: null,
      } as const;
      await tx
        .insertInto('session_continuations')
        .values(next)
        .onConflict((conflict) => conflict.column('source_id').doUpdateSet(next))
        .execute();
      return { draft: this.view(next), sandboxId: idle.sandbox_id };
    });
    if (result.sandboxId !== null) this.commands.notify(result.sandboxId);
    return result.draft;
  }

  /**
   * Starts the successor with the reviewed note as its first prompt.
   * @param user - Current owner or an organization admin.
   * @param sessionId - Source worker.
   * @param input - Draft id, agent selection and edited note.
   * @returns The continuation with its allocated successor id.
   */
  async continue(
    user: Me,
    sessionId: string,
    input: ContinueSessionRequest,
  ): Promise<Continuation> {
    const result = await this.db.transaction().execute(async (tx) => {
      await this.sessions.lockCreation(tx);
      const locked = await this.lockSession(tx, sessionId);
      if (locked === undefined) throw new NotFoundException('Project worker session not found');
      const source = await this.authorize(tx, user, sessionId, locked);
      const draft = await this.read(tx, sessionId);
      if (draft?.id !== input.draftId)
        throw new ConflictException('This handoff draft has changed');
      if (draft.status === 'starting' || draft.status === 'continued') {
        return { draft: this.view(draft), created: null };
      }
      if (draft.status !== 'draft' && (draft.status !== 'failed' || draft.note === null)) {
        throw new ConflictException('The handoff note is not ready');
      }
      const idle = await this.requireIdle(tx, source);
      if (idle.branch === null)
        throw new ConflictException('This session has no branch to continue');
      // Keep the worker's owner when an organization admin initiates the handoff.
      const created = await this.sessions.createIn(
        tx,
        { id: idle.owner_id },
        {
          name: idle.name,
          title: idle.title,
          role: 'worker',
          projectId: idle.project_id,
          repoUrl: null,
          parentSessionId: null,
        },
        {
          driver: input.driver,
          model: input.model,
          ...(input.effort === undefined ? {} : { effort: input.effort }),
        },
        undefined,
        {
          sourceId: sessionId,
          branch: idle.branch,
        },
      );
      const note = cutToLength(secrets.redact(input.note), MAX_PROMPT_LENGTH);
      await this.commands.enqueue(tx, created.sandboxId, {
        kind: 'session.prompt',
        sessionId: created.sessionId,
        text: note,
      });
      const next = await tx
        .updateTable('session_continuations')
        .set({
          note,
          successor_id: created.sessionId,
          status: 'starting',
          error: null,
          ready_seq: null,
        })
        .where('source_id', '=', sessionId)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { draft: this.view(next), created };
    });
    if (result.created !== null) this.sessions.notifyCreated(result.created);
    return result.draft;
  }

  private eligible(db: DbOrTx, source: Source) {
    return db
      .selectFrom('organization_members')
      .innerJoin('users', 'users.id', 'organization_members.user_id')
      .innerJoin('projects', 'projects.organization_id', 'organization_members.organization_id')
      .select(['users.id', 'users.email'])
      .where('projects.id', '=', source.project_id)
      .where((eb) => projectMembership(eb.ref('users.id')))
      .where('organization_members.role', 'in', ['owner', 'admin', 'member'])
      .where('users.id', '<>', source.owner_id);
  }

  private async receiverDrivers(db: DbOrTx, source: Source, receiverId: string) {
    const drivers = await driverAvailabilityFor(db, this.config, receiverId, {
      userId: receiverId,
      organizationId: source.organization_id,
    });
    const api = source.model_gateway_api;
    if (api === null) return drivers;
    return drivers.map((driver) => {
      if (
        driver.id !== source.driver ||
        !driver.available ||
        driver.models.some(({ id }) => modelProvider(id) === api)
      ) {
        return driver;
      }
      return {
        ...driver,
        available: false,
        reason: 'The selected model provider has no gateway route or API key',
      };
    });
  }

  private async authorize(
    db: DbOrTx,
    user: Me,
    sessionId: string,
    locked?: SessionRow,
  ): Promise<Source> {
    const source =
      locked ??
      (await db.selectFrom('sessions').selectAll().where('id', '=', sessionId).executeTakeFirst());
    if (source === undefined || source.project_id === null || source.role !== 'worker') {
      throw new NotFoundException('Project worker session not found');
    }
    let projectQuery = db
      .selectFrom('projects')
      .select('organization_id')
      .where('id', '=', source.project_id)
      .where(projectMembership(user.id));
    if (locked !== undefined) projectQuery = projectQuery.forShare();
    const project = await projectQuery.executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project worker session not found');
    let membership = db
      .selectFrom('organization_members')
      .select('role')
      .where('organization_id', '=', project.organization_id)
      .where('user_id', '=', user.id);
    if (locked !== undefined) membership = membership.forShare();
    const member = await membership.executeTakeFirst();
    if (member === undefined) throw new NotFoundException('Project worker session not found');
    if (member.role === 'viewer' || (source.owner_id !== user.id && member.role === 'member')) {
      throw new ForbiddenException(
        'Only the session owner or an organization admin can hand it off',
      );
    }
    return { ...source, project_id: source.project_id, organization_id: project.organization_id };
  }

  private async lockSession(tx: Tx, sessionId: string): Promise<SessionRow | undefined> {
    const target = await tx
      .selectFrom('sessions')
      .select('sandbox_id')
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (target?.sandbox_id != null) {
      // The ownership transfer also writes the sandbox row. Take its write
      // lock before the session, matching provisioning and sandbox teardown.
      await tx
        .selectFrom('sandboxes')
        .select('id')
        .where('id', '=', target.sandbox_id)
        .forNoKeyUpdate()
        .executeTakeFirst();
    }
    return tx
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .where('sandbox_id', target?.sandbox_id == null ? 'is' : '=', target?.sandbox_id ?? null)
      .forUpdate()
      .executeTakeFirst();
  }

  private async idle(tx: Tx, user: Me, sessionId: string): Promise<IdleSource> {
    const locked = await this.lockSession(tx, sessionId);
    if (locked === undefined) throw new NotFoundException('Project worker session not found');
    const session = await this.authorize(tx, user, sessionId, locked);
    const draft = await this.read(tx, sessionId);
    if (
      draft?.status === 'starting' ||
      draft?.status === 'continued' ||
      draft?.status === 'writing'
    ) {
      throw new ConflictException('This session already has a handoff in progress');
    }
    return this.requireIdle(tx, session);
  }

  private async requireIdle(tx: Tx, source: Source): Promise<IdleSource> {
    if (
      source.sandbox_id === null ||
      source.status !== 'ready' ||
      (await this.commands.findDetach(tx, source.id)) !== undefined
    ) {
      throw new ConflictException('Wait for the session to be idle before handing it off');
    }
    const sandbox = await tx
      .selectFrom('sandboxes')
      .select('has_shared_sessions')
      .where('id', '=', source.sandbox_id)
      .executeTakeFirst();
    if (sandbox?.has_shared_sessions) {
      throw new ConflictException(
        'Handoff is unavailable for a sandbox that has hosted shared sessions',
      );
    }
    // A prompt ACK precedes its user.message. Treat it as queued until a
    // matching turn started or it was cancelled. The session lock also
    // serializes admission of new prompts and ingestion of turn events.
    const { rows } = await sql<{ queued: boolean }>`
      select exists (
        select 1 from runner_commands cmd
        where cmd.session_id = ${source.id} and cmd.sandbox_id = ${source.sandbox_id}
          and cmd.status <> 'rejected' and cmd.kind in ('session.prompt', 'session.transfer')
          and not exists (
            select 1 from session_events ev
            where ev.session_id = cmd.session_id
              and ev.type in ('turn.started', 'prompt.cancelled', 'session.transferred')
              and ev.payload->>'commandId' = cmd.id::text
          )
      ) as queued
    `.execute(tx);
    if (rows[0]?.queued === true)
      throw new ConflictException('Wait for queued work before handing off');
    return { ...source, sandbox_id: source.sandbox_id };
  }

  private async read(
    db: DbOrTx,
    sessionId: string,
  ): Promise<SessionContinuationsTable | undefined> {
    const draft = await db
      .selectFrom('session_continuations')
      .selectAll()
      .where('source_id', '=', sessionId)
      .executeTakeFirst();
    if (draft?.status !== 'writing') return draft;
    const rejected = await db
      .selectFrom('runner_commands')
      .select('id')
      .where('id', '=', draft.command_id)
      .where('status', '=', 'rejected')
      .executeTakeFirst();
    return rejected === undefined
      ? draft
      : { ...draft, status: 'failed', error: 'The runner rejected the note request.' };
  }

  private view(row: SessionContinuationsTable): Continuation {
    return {
      id: row.id,
      status: row.status,
      note: row.note,
      successorId: row.successor_id,
      error: row.error,
    };
  }
}
