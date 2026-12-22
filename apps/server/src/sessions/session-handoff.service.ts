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
  HandoffRequestSchema,
  type AcceptHandoff,
  type HandoffRequest,
  type RunnerCommand,
  isTerminalSessionStatus,
  type Me,
  type TransferSessionRequest,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { lockAccountPolicy } from '../agent-accounts/agent-account-access.js';
import { readSandboxSettings } from '../sandboxes/sandbox-settings.js';
import { SYSTEM_ACTOR } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { checkQuotas, INACTIVE_SANDBOX_STATUSES } from '../budgets/budget-accounting.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type {
  SessionContinuationsTable,
  SessionHandoffRequestsTable,
  SessionRow,
} from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { readRestartContext } from '../orchestrator/restart-context.js';
import { projectMembership } from '../organizations/resource-membership.js';
import { CommandsService } from './commands.service.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { sandboxImageForDriver } from './drivers.js';
import { openHandoff } from './handoff/fence.js';
import { handoffSelection, handoffUsesServerCredentials } from './handoff/selection.js';
import { HANDOFF_LIFETIME_MS, handoffPeople, handoffView } from './handoff/view.js';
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
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
  ) {}

  /** Registers the durable job that finishes a continuation as soon as its successor is ready. */
  async start(): Promise<void> {
    await this.jobs.work('session.handoff_expire', ({ sessionId, handoffId }) =>
      this.expire(sessionId, handoffId),
    );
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
   * Lists teammates who can read the project session.
   * @param user - Current owner or an organization owner.
   * @param sessionId - Source worker.
   * @returns Eligible teammates other than the session owner.
   */
  async receivers(user: Me, sessionId: string): Promise<HandoffReceiver[]> {
    const source = await this.authorize(this.db, user, sessionId);
    await this.requireSender(this.db, user, source);
    return this.eligible(this.db, source).orderBy('users.email').execute();
  }

  /**
   * Opens a durable invitation and fences the session before dispatching its pause.
   * @param user - Current owner or an organization owner.
   * @param sessionId - Source worker.
   * @param input - Recipient and optional note.
   * @returns The invitation.
   */
  async transfer(
    user: Me,
    sessionId: string,
    input: TransferSessionRequest,
  ): Promise<HandoffRequest> {
    const result = await this.db.transaction().execute(async (tx) => {
      const locked = await this.lockSession(tx, sessionId);
      if (locked === undefined) throw new NotFoundException('Session not found');
      const source = await this.authorize(tx, user, sessionId, locked);
      await this.requireSender(tx, user, source);
      if (await openHandoff(tx, sessionId))
        throw new ConflictException('This session already has a handoff in progress');
      const draft = await this.read(tx, sessionId);
      if (draft?.status === 'starting' || draft?.status === 'writing')
        throw new ConflictException('This session already has a continuation in progress');
      if (
        source.sandbox_id === null ||
        source.archived_at !== null ||
        !['ready', 'running', 'waiting_permission'].includes(source.status) ||
        (await this.commands.findDetach(tx, sessionId)) !== undefined
      ) {
        throw new ConflictException('This session cannot be handed off in its current state');
      }
      const sandbox = await tx
        .selectFrom('sandboxes')
        .selectAll()
        .where('id', '=', source.sandbox_id)
        .executeTakeFirstOrThrow();
      if (
        sandbox.has_shared_sessions ||
        !['running', 'sleeping'].includes(sandbox.status) ||
        !sandbox.runner_capabilities.includes('session.handoff')
      ) {
        throw new ConflictException('This sandbox is unavailable for handoff');
      }
      const receiver = await this.eligible(tx, source)
        .where('users.id', '=', input.receiverId)
        .forShare('organization_members')
        .executeTakeFirst();
      if (receiver === undefined)
        throw new ForbiddenException('Choose a teammate who can read this session');
      const handoffId = randomUUID();
      const note =
        input.note === undefined
          ? null
          : cutToLength(secrets.redact(input.note), MAX_TRANSFER_NOTE_LENGTH);
      const people = await handoffPeople(
        tx,
        {
          id: handoffId,
          from_user_id: source.owner_id,
          to_user_id: receiver.id,
          note,
        },
        user.id,
      );
      const pause = await this.commands.enqueue(tx, sandbox.id, {
        kind: 'session.handoff',
        sessionId,
        transition: { ...people, action: 'requested' },
      });
      const expiresAt = new Date(Date.now() + HANDOFF_LIFETIME_MS);
      await tx
        .insertInto('session_handoff_requests')
        .values({
          id: handoffId,
          session_id: sessionId,
          from_user_id: source.owner_id,
          to_user_id: receiver.id,
          requested_by: user.id,
          note,
          state: 'pending',
          pause_command_id: pause.commandId,
          resolution_command_id: null,
          rotation_generation: null,
          expires_at: expiresAt,
          paused_at: null,
          resolved_at: null,
          ready_at: null,
          closed_at: null,
        })
        .execute();
      await this.gitTokens.revokeOutstanding(tx, { sessionId, reason: 'session_transferred' });
      await tx
        .updateTable('model_gateway_tokens')
        .set({ revoked_at: sql<Date>`now()` })
        .where('session_id', '=', sessionId)
        .where('revoked_at', 'is', null)
        .execute();
      await this.jobs.send(
        'session.handoff_expire',
        { sessionId, handoffId },
        {
          db: tx,
          startAfter: expiresAt,
          singletonKey: handoffId,
        },
      );
      await this.notifications.raise(
        {
          sessionId,
          recipientId: receiver.id,
          dedupeKey: handoffId,
          subject: { type: 'session_handoff_requested', sender: people.actorEmail },
        },
        tx,
      );
      return {
        sandboxId: sandbox.id,
        request: HandoffRequestSchema.parse({
          ...people,
          state: 'pending',
          driver: source.driver,
          usesServerCredentials: await handoffUsesServerCredentials(
            tx,
            this.config,
            source.organization_id,
            source,
          ),
          expiresAt: expiresAt.toISOString(),
          paused: false,
          ready: false,
        }),
      };
    });
    this.commands.notify(result.sandboxId);
    this.bus.publish('session.changed', { sessionId });
    this.notifications.signal(input.receiverId);
    return result.request;
  }

  /**
   * Reads the latest handoff while its pause or credential barrier is open.
   * @param sessionId - Session already authorized for read access.
   * @returns The current invitation or null.
   */
  async request(sessionId: string): Promise<HandoffRequest | null> {
    const row = await openHandoff(this.db, sessionId);
    if (row === undefined) return null;
    const source = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'sessions.driver',
        'sessions.status',
        'sessions.model_gateway_api',
        'projects.organization_id',
      ])
      .where('sessions.id', '=', sessionId)
      .executeTakeFirstOrThrow();
    if (isTerminalSessionStatus(source.status)) return null;
    const usesServerCredentials = await handoffUsesServerCredentials(
      this.db,
      this.config,
      source.organization_id,
      source,
    );
    return handoffView(this.db, row, source.driver, usesServerCredentials);
  }

  /**
   * Accepts, declines or cancels an invitation with the session locked.
   * @param user - User acting on the invitation.
   * @param sessionId - Invited session.
   * @param action - Requested resolution.
   * @param input - Current invitation id and optional recipient selection.
   * @returns The resolved invitation and current runner readiness.
   */
  async resolve(
    user: Me,
    sessionId: string,
    action: 'accepted' | 'declined' | 'cancelled',
    input: AcceptHandoff,
  ): Promise<HandoffRequest> {
    const result = await this.db.transaction().execute(async (tx) => {
      if (action === 'accepted') await this.sessions.lockCreation(tx);
      const locked = await this.lockSession(tx, sessionId);
      if (locked === undefined) throw new NotFoundException('Session not found');
      const row = await openHandoff(tx, sessionId);
      if (row?.id !== input.handoffId)
        throw new ConflictException('This handoff request is no longer pending');
      if (action === 'cancelled') {
        const source = await this.authorize(tx, user, sessionId, locked);
        await this.requireSender(tx, user, source);
      } else if (row.to_user_id !== user.id) {
        throw new ForbiddenException('Only the recipient can answer this handoff request');
      }
      const retrying =
        action === 'accepted' &&
        row.state === 'accepted' &&
        (await handoffView(tx, row, locked.driver)).error !== null;
      if (row.state !== 'pending' && !retrying)
        throw new ConflictException('This handoff request is no longer pending');
      if (!retrying && row.expires_at.getTime() <= Date.now())
        throw new ConflictException('This handoff request has expired');
      if (
        locked.sandbox_id === null ||
        isTerminalSessionStatus(locked.status) ||
        (await this.commands.findDetach(tx, sessionId)) !== undefined
      )
        throw new ConflictException('This session is closing');
      const selection =
        action === 'accepted'
          ? await this.accept(tx, locked, locked.sandbox_id, row, input)
          : undefined;
      const next = await this.resolveIn(tx, row, locked.sandbox_id, action, user.id, selection);
      return {
        request: await handoffView(tx, next, selection?.driver ?? locked.driver),
        sandboxId: locked.sandbox_id,
        projectId: locked.project_id,
      };
    });
    this.commands.notify(result.sandboxId);
    if (result.projectId !== null)
      this.bus.publish('project.changed', { projectId: result.projectId });
    return result.request;
  }

  private async accept(
    tx: Tx,
    source: SessionRow,
    sandboxId: string,
    row: Selectable<SessionHandoffRequestsTable>,
    input: AcceptHandoff,
  ) {
    if (row.paused_at === null)
      throw new ConflictException('Wait for the runner to pause the session');
    const project = await tx
      .selectFrom('projects')
      .select('organization_id')
      .where('id', '=', source.project_id)
      .where(projectMembership(row.to_user_id))
      .forShare()
      .executeTakeFirst();
    if (project === undefined || source.project_id === null)
      throw new ForbiddenException('The recipient cannot access this project');
    const sandbox = await tx
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
    if (sandbox.status !== 'running' && sandbox.status !== 'sleeping')
      throw new ConflictException('Wait for the sandbox to finish its current transition');
    const scope = { userId: row.to_user_id, organizationId: project.organization_id };
    await lockAccountPolicy(tx, scope.organizationId);
    const selection = await handoffSelection(tx, this.config, scope, source, input);
    if (source.owner_id !== scope.userId)
      await checkQuotas(
        tx,
        {
          organizationId: scope.organizationId,
          projectId: source.project_id,
          userId: scope.userId,
        },
        await this.policies.layers(tx, scope.organizationId, true),
        (await readSandboxSettings(tx, this.config)).maxActive,
        'transfer',
        !INACTIVE_SANDBOX_STATUSES.includes(sandbox.status),
      );
    const updated = {
      owner_id: scope.userId,
      driver: selection.driver,
      model: selection.model,
      effort: null,
      model_gateway_api: selection.api,
      agent_account_id: selection.account?.id ?? null,
      agent_account_organization_id: scope.organizationId,
      agent_account_selected_by: scope.userId,
      agent_account_selection_seq: source.last_seq,
      codex_gateway_only: null,
    };
    const nextHome = await this.sandboxes.requiredAgentHome(tx, { ...source, ...updated });
    const rotate =
      (nextHome?.accountId ?? null) !== sandbox.agent_home_account_id ||
      selection.driver !== source.driver;
    if (rotate && sandbox.status === 'running') {
      await this.sandboxes.sleepForHandoff(tx, sandboxId, source.id);
    }
    await tx
      .updateTable('sessions')
      // The runner drops the options on the same transition: they belong to
      // the previous driver and model, like the effort.
      .set({ ...updated, agent_options: '{}', updated_at: sql<Date>`now()` })
      .where('id', '=', source.id)
      .execute();
    await tx
      .updateTable('sandboxes')
      .set({
        owner_id: scope.userId,
        ...(sandbox.image_source === null && selection.driver !== source.driver
          ? { image: sandboxImageForDriver(this.config, selection.driver) }
          : {}),
      })
      .where('id', '=', sandboxId)
      .execute();
    await tx
      .deleteFrom('session_continuations')
      .where('source_id', '=', source.id)
      .where('status', 'in', ['draft', 'failed'])
      .execute();
    return {
      driver: selection.driver,
      model: selection.model,
      rotationGeneration: rotate && sandbox.status === 'running' ? sandbox.generation : null,
    };
  }

  private async resolveIn(
    tx: Tx,
    row: Selectable<SessionHandoffRequestsTable>,
    sandboxId: string,
    action: Exclude<HandoffRequest['state'], 'pending'>,
    actorId: string,
    selection?: NonNullable<Extract<RunnerCommand, { kind: 'session.handoff' }>['selection']> & {
      rotationGeneration: number | null;
    },
  ) {
    const { session_id: sessionId } = row;
    const people = await handoffPeople(tx, row, actorId);
    const conversationContext =
      action === 'accepted' ? await readRestartContext(tx, sessionId) : undefined;
    const command = await this.commands.enqueue(tx, sandboxId, {
      kind: 'session.handoff',
      sessionId,
      transition: { ...people, action },
      ...(selection === undefined
        ? {}
        : { selection: { driver: selection.driver, model: selection.model } }),
      ...(conversationContext === undefined ? {} : { conversationContext }),
    });
    return tx
      .updateTable('session_handoff_requests')
      .set({
        state: action,
        resolved_at: sql<Date>`now()`,
        resolution_command_id: command.commandId,
        rotation_generation: selection?.rotationGeneration ?? null,
      })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  private async expire(sessionId: string, handoffId: string): Promise<void> {
    const sandboxId = await this.db.transaction().execute(async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      const row = await openHandoff(tx, sessionId);
      if (row?.id !== handoffId || row.state !== 'pending' || row.expires_at.getTime() > Date.now())
        return null;
      if (session?.sandbox_id == null || isTerminalSessionStatus(session.status)) {
        await tx
          .updateTable('session_handoff_requests')
          .set({ state: 'expired', ready_at: sql<Date>`now()`, resolved_at: sql<Date>`now()` })
          .where('id', '=', handoffId)
          .execute();
      } else {
        await this.resolveIn(tx, row, session.sandbox_id, 'expired', row.requested_by);
      }
      await this.audit.recordIn(tx, {
        action: 'session.handoff_expire',
        actor: SYSTEM_ACTOR,
        outcome: 'success',
        target: { kind: 'session', id: sessionId },
        metadata: { handoffId },
      });
      return session?.sandbox_id ?? null;
    });
    if (sandboxId !== null) this.commands.notify(sandboxId);
  }

  private async requireSender(db: DbOrTx, user: Me, source: Source): Promise<void> {
    if (user.id === source.owner_id) return;
    const owner = await db
      .selectFrom('organization_members')
      .select('user_id')
      .where('organization_id', '=', source.organization_id)
      .where('user_id', '=', user.id)
      .where('role', '=', 'owner')
      .executeTakeFirst();
    if (owner === undefined)
      throw new ForbiddenException(
        'Only the session owner or an organization owner can request or cancel handoff',
      );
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
      .where('users.id', '<>', source.owner_id);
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
    if (source.owner_id !== user.id && member.role !== 'owner' && member.role !== 'admin') {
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

  private async requireIdle(tx: Tx, source: Source): Promise<IdleSource> {
    if (
      (await openHandoff(tx, source.id)) !== undefined ||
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
