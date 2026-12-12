import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  choosePermissionOption,
  type CommandAccepted,
  type CreateSessionRequestSchema,
  type EventPayload,
  type EventsPage,
  isTerminalSessionStatus,
  type PermissionAnswerRequestSchema,
  type PromptRequestSchema,
  type RunnerCapability,
  type SessionConfigRequest,
  parseSessionEvent,
  queuedPrompts,
  type SessionDetail,
  type SessionSummary,
} from '@app/protocol';
import { sql } from 'kysely';
import type { z } from 'zod';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { CommandsService } from './commands.service.js';
import { driverAvailability } from './drivers.js';
import { toSessionDetail, toSessionSummary } from './mappers.js';

/** The authenticated user a request acts for. */
export interface Actor {
  /** User id. */
  id: string;
}

/** Statuses in which a prompt or a permission answer can be accepted. */
const ACCEPTS_INPUT = ['provisioning', 'ready', 'running', 'waiting_permission'] as const;

/**
 * Sessions: creation (with their sandbox), prompts, permission answers,
 * cancel, stop, delete and history.
 *
 * @remarks
 * Everything that must happen together (rows, first event, attach command,
 * provisioning job) happens in one transaction; signals are published after
 * the commit.
 */
@Injectable()
export class SessionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
  ) {}

  /**
   * Creates a session and its sandbox, and enqueues provisioning.
   *
   * @param actor - Owner.
   * @param request - Validated creation request.
   * @param choseApprovalMode - Whether the request selected an approval mode explicitly.
   * @returns The new session.
   * @throws HttpException 429 when the active sandbox limit is reached.
   */
  async create(
    actor: Actor,
    request: z.output<typeof CreateSessionRequestSchema>,
    choseApprovalMode: boolean,
  ): Promise<SessionDetail> {
    const driver = driverAvailability(this.config).find((d) => d.id === request.driver);
    if (driver?.available !== true) {
      throw new ConflictException(driver?.reason ?? `Driver ${request.driver} is not available`);
    }
    const settings = {
      ...(request.model === null ? {} : { model: request.model }),
      ...(request.effort === null ? {} : { effort: request.effort }),
      ...(choseApprovalMode ? { approvalMode: request.approvalMode } : {}),
    };
    const sessionId = randomUUID();
    const sandboxId = randomUUID();
    await this.db.transaction().execute(async (tx) => {
      // Serialise creations so the limit check cannot race.
      await sql`select pg_advisory_xact_lock(hashtext('orch.sandbox.create'))`.execute(tx);
      if ((await this.sandboxes.countActive(tx)) >= this.config.sandbox.maxActive) {
        throw new HttpException(
          `At most ${this.config.sandbox.maxActive.toString()} active sandboxes; stop a session first`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      await tx
        .insertInto('sandboxes')
        .values({
          id: sandboxId,
          owner_id: actor.id,
          status: 'provisioning',
          provider: this.provider.name,
          image:
            request.driver === 'fake' ? this.config.sandbox.image : this.config.sandbox.agentsImage,
          provider_ref: null,
          volume_ref: null,
          runner_token_hash: null,
          runner_last_seen_at: null,
          status_reason: null,
          exit_code: null,
          oom_killed: null,
          started_at: null,
          ended_at: null,
        })
        .execute();
      await tx
        .insertInto('sessions')
        .values({
          id: sessionId,
          owner_id: actor.id,
          sandbox_id: sandboxId,
          name: request.name,
          driver: request.driver,
          repo_url: request.repoUrl,
          model: request.model,
          effort: request.effort,
          approval_mode: request.approvalMode,
          status: 'provisioning',
          ended_at: null,
        })
        .execute();
      const created = await this.eventLog.appendServerEvent(tx, sessionId, {
        type: 'session.created',
        payload: {
          name: request.name,
          repoUrl: request.repoUrl,
          driver: request.driver,
          sandboxId,
          ...settings,
        },
      });
      await this.commands.enqueue(tx, sandboxId, {
        kind: 'session.attach',
        sessionId,
        name: request.name,
        driver: request.driver,
        repoUrl: request.repoUrl,
        nextSeq: (created?.seq ?? 1) + 1,
        ...settings,
      });
      await this.jobs.send('sandbox.provision', { sandboxId }, { db: tx, singletonKey: sandboxId });
    });
    this.eventLog.notifyAppended(sessionId);
    this.commands.notify(sandboxId);
    return this.get(actor, sessionId);
  }

  /**
   * Lists the actor's sessions, newest first.
   *
   * @param actor - Owner.
   * @returns Sessions.
   */
  async list(actor: Actor): Promise<SessionSummary[]> {
    const rows = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('owner_id', '=', actor.id)
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute();
    return rows.map(toSessionSummary);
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
    const session = await this.requireOwned(actor, sessionId);
    return this.detailOf(session);
  }

  /**
   * Reads a session with its sandbox, without an ownership check (internal).
   *
   * @param sessionId - Session id.
   * @returns The session, or null.
   */
  async detailById(sessionId: string): Promise<SessionDetail | null> {
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .executeTakeFirst();
    return session === undefined ? null : this.detailOf(session);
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
    const session = await this.requireOwned(actor, sessionId);
    const events = await this.eventLog.listEvents(sessionId, after, limit);
    const nextAfter = events.at(-1)?.seq ?? after;
    return { events, nextAfter, hasMore: nextAfter < session.last_seq };
  }

  /**
   * Reads the full output of a truncated tool result.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param seq - Seq of the `tool.result` event.
   * @returns The full output.
   * @throws NotFoundException when the event or its blob does not exist.
   */
  async toolOutput(actor: Actor, sessionId: string, seq: number): Promise<string> {
    await this.requireOwned(actor, sessionId);
    const event = await this.eventLog.getEvent(sessionId, seq);
    if (event?.type !== 'tool.result') throw new NotFoundException('No tool result at this seq');
    if (event.payload.blobKey === null) return event.payload.output;
    // Only this session's own objects: a key from another namespace (older
    // data, a forged reference) is never followed.
    if (!event.payload.blobKey.startsWith(`sessions/${sessionId}/events/`)) {
      throw new NotFoundException('Tool output blob is missing');
    }
    const blob = await this.blobs.get(event.payload.blobKey);
    if (blob === null) throw new NotFoundException('Tool output blob is missing');
    return blob.toString('utf8');
  }

  /**
   * Sends a prompt, resolving any owned attachment ids in the requested order.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param request - Validated prompt.
   * @returns The command id (it appears in the `user.message` event).
   */
  async prompt(
    actor: Actor,
    sessionId: string,
    { text, attachmentIds }: z.output<typeof PromptRequestSchema>,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    if (attachmentIds.length === 0)
      return this.send(session, { kind: 'session.prompt', sessionId, text });
    const rows = await this.db
      .selectFrom('attachments')
      .selectAll()
      .where('owner_id', '=', actor.id)
      .where('id', 'in', attachmentIds)
      .execute();
    const refs = new Map(
      rows.map(({ id, name, size, media_type, sha256 }) => [
        id,
        { id, name, size, mediaType: media_type, sha256 },
      ]),
    );
    const attachments = attachmentIds.map((id) => {
      const ref = refs.get(id);
      if (ref === undefined) throw new NotFoundException('Attachment not found');
      return ref;
    });
    await this.requireCapability(session, 'prompt.attachments');
    return this.send(session, { kind: 'session.prompt', sessionId, text, attachments });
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
    if (settings.approvalMode !== undefined)
      await this.requireCapability(session, 'approval_modes');
    return this.send(session, { kind: 'session.configure', sessionId, ...settings });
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
    const rows = await this.db
      .selectFrom('session_events')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('type', 'in', [
        'user.message',
        'turn.started',
        'prompt.cancelled',
        'session.detached',
        'session.stopped',
        'session.crashed',
        'session.failed',
      ])
      .orderBy('seq')
      .execute();
    const queue = queuedPrompts(
      rows.map((row) =>
        parseSessionEvent({
          seq: row.seq,
          type: row.type,
          payload: row.payload,
          ts: row.created_at.toISOString(),
        }),
      ),
    );
    if (!queue.some((prompt) => prompt.commandId === promptCommandId))
      throw new ConflictException('Prompt is not queued');
    return this.send(session, { kind: 'session.cancel_prompt', sessionId, promptCommandId });
  }

  /**
   * Answers a pending permission request.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param requestId - Id from the `permission.requested` event.
   * @param answer - Validated answer.
   * @returns The command id.
   * @throws NotFoundException when the request does not exist; ConflictException when already answered.
   */
  async answerPermission(
    actor: Actor,
    sessionId: string,
    requestId: string,
    answer: z.output<typeof PermissionAnswerRequestSchema>,
  ): Promise<CommandAccepted> {
    const session = await this.requireAcceptingInput(actor, sessionId);
    const events = await this.db
      .selectFrom('session_events')
      .select(['type', 'payload'])
      .where('session_id', '=', sessionId)
      .where('type', 'in', ['permission.requested', 'permission.resolved'])
      .where(sql<string>`payload->>'requestId'`, '=', requestId)
      .execute();
    const request = events.find((e) => e.type === 'permission.requested')?.payload as
      EventPayload<'permission.requested'> | undefined;
    if (request === undefined) throw new NotFoundException('Unknown permission request');
    if (events.some((e) => e.type === 'permission.resolved')) {
      throw new ConflictException('Permission request already answered');
    }
    // One authoritative choice: an explicit option must exist and agree with
    // the decision. A contradictory answer is refused, never forwarded.
    const choice = choosePermissionOption(request.options, answer.decision, answer.optionId);
    if (choice.mismatch && answer.optionId !== null) {
      throw new ConflictException(
        'The option is unknown or contradicts the decision for this permission request',
      );
    }
    return this.send(session, {
      kind: 'session.permission',
      sessionId,
      requestId,
      decision: choice.decision,
      optionId: choice.optionId,
    });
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
    const session = await this.requireOwned(actor, sessionId);
    if (session.status !== 'running' && session.status !== 'waiting_permission') {
      throw new ConflictException('No turn is running');
    }
    return this.send(session, { kind: 'session.cancel', sessionId });
  }

  /**
   * Stops a session: the runner detaches it, then the sandbox's container is
   * removed (its volume is kept until delete). Idempotent.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @returns The session, now `stopping` (or already terminal).
   * @throws NotFoundException when absent or not owned.
   */
  async stop(actor: Actor, sessionId: string): Promise<SessionDetail> {
    const session = await this.requireOwned(actor, sessionId);
    const sandboxId = session.sandbox_id;
    if (
      isTerminalSessionStatus(session.status) ||
      session.status === 'stopping' ||
      sandboxId === null
    ) {
      return this.detailOf(session);
    }
    await this.db.transaction().execute(async (tx) => {
      const locked = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (isTerminalSessionStatus(locked.status) || locked.status === 'stopping') return;
      await tx
        .updateTable('sessions')
        .set({ status: 'stopping', updated_at: sql<Date>`now()` })
        .where('id', '=', sessionId)
        .execute();
      await this.commands.enqueue(tx, sandboxId, {
        kind: 'session.detach',
        sessionId,
        reason: 'stop_requested',
      });
      await this.jobs.send(
        'sandbox.stop',
        { sandboxId, sessionId, reason: 'user' },
        { db: tx, singletonKey: `stop:${sessionId}` },
      );
    });
    this.commands.notify(sandboxId);
    this.eventLog.notifyAppended(sessionId);
    return this.get(actor, sessionId);
  }

  /**
   * Deletes a terminal session, its history, its blobs, and its sandbox's
   * container and volume when no other session uses the sandbox.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @throws ConflictException when the session is not terminal.
   */
  async delete(actor: Actor, sessionId: string): Promise<void> {
    const session = await this.requireOwned(actor, sessionId);
    if (!isTerminalSessionStatus(session.status)) {
      throw new ConflictException('Stop the session before deleting it');
    }
    const sandboxId = session.sandbox_id;
    let lastUser = false;
    if (sandboxId !== null) {
      const users = await this.db
        .selectFrom('sessions')
        .select('id')
        .where('sandbox_id', '=', sandboxId)
        .where('id', '!=', sessionId)
        .execute();
      lastUser = users.length === 0;
      if (lastUser) await this.provider.remove(sandboxId, { removeVolume: true });
    }
    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('sessions').where('id', '=', sessionId).execute();
      if (sandboxId !== null && lastUser) {
        await tx.deleteFrom('sandboxes').where('id', '=', sandboxId).execute();
      }
    });
    await this.blobs.deletePrefix(`sessions/${sessionId}`);
  }

  private async send(
    session: SessionRow,
    body: Parameters<CommandsService['enqueue']>[2],
  ): Promise<CommandAccepted> {
    if (session.sandbox_id === null) throw new ConflictException('Session has no sandbox');
    const command = await this.commands.enqueue(this.db, session.sandbox_id, body);
    this.commands.notify(session.sandbox_id);
    return { commandId: command.commandId };
  }

  private async requireCapability(
    session: SessionRow,
    capability: RunnerCapability,
  ): Promise<void> {
    const sandbox =
      session.sandbox_id === null ? undefined : await this.sandboxes.find(session.sandbox_id);
    if (sandbox?.runner_capabilities.includes(capability) !== true) {
      throw new ConflictException('The runner does not support this feature');
    }
  }

  private async requireAcceptingInput(actor: Actor, sessionId: string): Promise<SessionRow> {
    const session = await this.requireOwned(actor, sessionId);
    if (!(ACCEPTS_INPUT as readonly string[]).includes(session.status)) {
      throw new ConflictException(`Session is ${session.status}`);
    }
    return session;
  }

  private async requireOwned(actor: Actor, sessionId: string): Promise<SessionRow> {
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .where('owner_id', '=', actor.id)
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    return session;
  }

  private async detailOf(session: SessionRow): Promise<SessionDetail> {
    const sandbox =
      session.sandbox_id === null ? undefined : await this.sandboxes.find(session.sandbox_id);
    return toSessionDetail(session, sandbox);
  }
}
