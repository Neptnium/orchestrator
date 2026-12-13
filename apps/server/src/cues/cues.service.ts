import { projectMembership, sessionMembership } from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  type CommandAccepted,
  type CreateCueRequestSchema,
  type Cue,
  CUE_ERROR_HTTP_STATUS,
  CUE_SCRIPT_TIME_LIMIT_MINUTES,
  type CueApiError,
  type CueErrorCode,
  type CueRunAccepted,
  isTerminalEventType,
  isTerminalSessionStatus,
  isValidCueBody,
  MAX_CUES_PER_PROJECT,
  parseSessionEvent,
  runningScripts,
  type SessionEvent,
  type SessionStatus,
  type UpdateCueRequestSchema,
} from '@app/protocol';
import { sql, type UpdateObject } from 'kysely';
import type { z } from 'zod';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { CueRow, Database } from '../db/schema.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { type Actor, SessionsService } from '../sessions/sessions.service.js';

/** Message of each cue refusal. */
const CUE_ERROR_MESSAGES: Readonly<Record<CueErrorCode, string>> = {
  limit_reached: `A project holds at most ${String(MAX_CUES_PER_PROJECT)} cues`,
  session_closed: 'The session is stopping or ended',
  session_not_ready: "The session's agent has not started yet",
  script_running: 'Another command cue of this session is running',
  unsupported: "The session's runner cannot run commands (it does not announce scripts)",
};

/** Event types that start or end script runs, as `runningScripts` reads them. */
const SCRIPT_RUN_EVENT_TYPES = [
  'script.started',
  'script.finished',
  'session.recovering',
  'session.detached',
  'session.stopped',
  'session.crashed',
  'session.failed',
] as const;

/**
 * Builds a `CueApiError`.
 *
 * @param code - The refusal's code.
 * @returns The exception (409).
 */
function cueError(code: CueErrorCode): ReturnType<typeof apiError> {
  const body: Pick<CueApiError, 'code'> = { code };
  return apiError(CUE_ERROR_HTTP_STATUS, CUE_ERROR_MESSAGES[code], body);
}

/**
 * Converts a `cues` row to its API shape.
 *
 * @param row - Database row.
 * @returns The cue.
 */
export function toCue(row: CueRow): Cue {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    kind: row.kind,
    body: row.body,
    description: row.description,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * A project's cues (the Cues tab) and running them in a session.
 *
 * @remarks
 * docs/protocol.md, "Cues". A prompt cue goes through the prompt path
 * unchanged (`SessionsService.prompt`, no source: it shows as the user's
 * message). A command cue becomes a `session.run_script` built from the
 * cue's row, so the browser never sends shell text to run; one command cue
 * runs at a time per session.
 */
@Injectable()
export class CuesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
  ) {}

  /**
   * Lists a project's cues, oldest first.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @returns The cues.
   * @throws NotFoundException when the project is not the actor's.
   */
  async list(actor: Actor, projectId: string): Promise<Cue[]> {
    await this.ownedProject(this.db, actor, projectId, false);
    const rows = await this.db
      .selectFrom('cues')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map(toCue);
  }

  /**
   * Creates a cue.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param request - Validated `CreateCueRequest`.
   * @returns The new cue.
   * @throws NotFoundException when the project is not the actor's.
   * @throws HttpException 409 `CueApiError` (`limit_reached`).
   */
  async create(
    actor: Actor,
    projectId: string,
    request: z.output<typeof CreateCueRequestSchema>,
  ): Promise<Cue> {
    return this.db.transaction().execute(async (tx) => {
      await this.ownedProject(tx, actor, projectId, true);
      const { count } = await tx
        .selectFrom('cues')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('project_id', '=', projectId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= MAX_CUES_PER_PROJECT) throw cueError('limit_reached');
      const row = await tx
        .insertInto('cues')
        .values({
          id: randomUUID(),
          project_id: projectId,
          name: request.name,
          kind: request.kind,
          body: request.body,
          description: request.description,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toCue(row);
    });
  }

  /**
   * Changes a cue.
   *
   * @param actor - Owner of its project.
   * @param cueId - Cue id.
   * @param request - Validated `UpdateCueRequest` (at least one field).
   * @returns The updated cue.
   * @throws NotFoundException when the cue is not in one of the actor's projects.
   * @throws UnprocessableEntityException when the body does not fit the cue's kind after the change.
   */
  async update(
    actor: Actor,
    cueId: string,
    request: z.output<typeof UpdateCueRequestSchema>,
  ): Promise<Cue> {
    return this.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('cues')
        .selectAll()
        .where('id', '=', cueId)
        .where('project_id', 'in', (eb) =>
          eb.selectFrom('projects').select('id').where(projectMembership(actor.id)),
        )
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) throw new NotFoundException('Cue not found');
      if (!isValidCueBody(request.kind ?? current.kind, request.body ?? current.body)) {
        throw new UnprocessableEntityException('Body too long for this kind of cue');
      }
      const changes: UpdateObject<Database, 'cues'> = { updated_at: sql<Date>`now()` };
      if (request.name !== undefined) changes.name = request.name;
      if (request.kind !== undefined) changes.kind = request.kind;
      if (request.body !== undefined) changes.body = request.body;
      if (request.description !== undefined) changes.description = request.description;
      const row = await tx
        .updateTable('cues')
        .set(changes)
        .where('id', '=', cueId)
        .returningAll()
        .executeTakeFirstOrThrow();
      return toCue(row);
    });
  }

  /**
   * Deletes a cue. Runs it started keep their own title and command.
   *
   * @param actor - Owner of its project.
   * @param cueId - Cue id.
   * @throws NotFoundException when the cue is not in one of the actor's projects.
   */
  async remove(actor: Actor, cueId: string): Promise<void> {
    const deleted = await this.db
      .deleteFrom('cues')
      .where('id', '=', cueId)
      .where('project_id', 'in', (eb) =>
        eb.selectFrom('projects').select('id').where(projectMembership(actor.id)),
      )
      .executeTakeFirst();
    if (deleted.numDeletedRows === 0n) throw new NotFoundException('Cue not found');
  }

  /**
   * Runs a cue in a session.
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param cueId - Cue of the session's project.
   * @returns The command the cue became and its kind.
   * @throws NotFoundException when the session is not the actor's, has no
   *   project, or the cue is not of its project.
   * @throws HttpException 409 `CueApiError`: `session_closed`, and for a
   *   command cue `session_not_ready`, `unsupported`, `script_running`.
   */
  async run(actor: Actor, sessionId: string, cueId: string): Promise<CueRunAccepted> {
    const session = await this.ownedSession(actor, sessionId);
    if (session.project_id === null) throw new NotFoundException('Cue not found');
    const cue = await this.db
      .selectFrom('cues')
      .selectAll()
      .where('id', '=', cueId)
      .where('project_id', '=', session.project_id)
      .executeTakeFirst();
    if (cue === undefined) throw new NotFoundException('Cue not found');
    if (await this.isClosing(this.db, sessionId, session.status)) throw cueError('session_closed');
    if (cue.kind === 'prompt') {
      const { commandId } = await this.sessions.prompt(actor, sessionId, {
        text: cue.body,
        attachmentIds: [],
      });
      return { commandId, kind: 'prompt' };
    }
    if (session.status === 'provisioning') throw cueError('session_not_ready');
    const sandboxId = session.sandbox_id;
    const sandbox = sandboxId === null ? undefined : await this.sandboxes.find(sandboxId);
    if (sandboxId === null || sandbox?.runner_capabilities.includes('scripts') !== true) {
      throw cueError('unsupported');
    }
    const commandId = await this.db.transaction().execute(async (tx) => {
      // One run request at a time per session: the check and the command agree.
      const locked = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', sessionId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (await this.isClosing(tx, sessionId, locked.status)) throw cueError('session_closed');
      if (await this.cueScriptRuns(tx, sessionId)) throw cueError('script_running');
      const command = await this.commands.enqueue(tx, sandboxId, {
        kind: 'session.run_script',
        sessionId,
        cueId: cue.id,
        title: cue.name,
        command: cue.body,
        timeLimitMinutes: CUE_SCRIPT_TIME_LIMIT_MINUTES,
      });
      return command.commandId;
    });
    this.commands.notify(sandboxId);
    return { commandId, kind: 'command' };
  }

  /**
   * Stops a command cue that runs (`session.stop_script`).
   *
   * @param actor - Owner.
   * @param sessionId - Session id.
   * @param scriptCommandId - The `session.run_script` command of the run.
   * @returns The stop command's id.
   * @throws NotFoundException when the session is not the actor's or the
   *   command is not one of its command cue runs.
   * @throws ConflictException when the session is closing or the run is not running.
   */
  async stopScript(
    actor: Actor,
    sessionId: string,
    scriptCommandId: string,
  ): Promise<CommandAccepted> {
    const session = await this.ownedSession(actor, sessionId);
    const run = await this.db
      .selectFrom('runner_commands')
      .select(['status', 'sandbox_id'])
      .where('id', '=', scriptCommandId)
      .where('session_id', '=', sessionId)
      .where('kind', '=', 'session.run_script')
      .executeTakeFirst();
    if (run === undefined) throw new NotFoundException('Script run not found');
    if (await this.isClosing(this.db, sessionId, session.status)) {
      throw new ConflictException(CUE_ERROR_MESSAGES.session_closed);
    }
    const events = await this.scriptEvents(this.db, sessionId);
    const started = events.find(
      (event) =>
        event.type === 'script.started' &&
        event.payload.origin.kind === 'cue' &&
        event.payload.origin.commandId === scriptCommandId,
    );
    const running =
      started?.type === 'script.started'
        ? runningScripts(events).some((script) => script.runId === started.payload.runId)
        : run.status !== 'rejected' && !sessionDetached(events);
    if (!running) throw new ConflictException('The script is not running');
    const command = await this.commands.enqueue(this.db, run.sandbox_id, {
      kind: 'session.stop_script',
      sessionId,
      scriptCommandId,
    });
    this.commands.notify(run.sandbox_id);
    return { commandId: command.commandId, mayBeCancelledOnStop: true };
  }

  private async isClosing(db: DbOrTx, sessionId: string, status: SessionStatus): Promise<boolean> {
    return (
      status === 'stopping' ||
      isTerminalSessionStatus(status) ||
      (await this.commands.findDetach(db, sessionId)) !== undefined
    );
  }

  /**
   * Tells whether a command cue of a session runs, or was sent and has not
   * started yet.
   *
   * @param tx - The transaction holding the session's lock.
   * @param sessionId - Session id.
   * @returns True when one runs or waits to start.
   */
  private async cueScriptRuns(tx: Tx, sessionId: string): Promise<boolean> {
    const events = await this.scriptEvents(tx, sessionId);
    if (runningScripts(events).some((run) => run.origin.kind === 'cue')) return true;
    const started = new Set(
      events.flatMap((event) =>
        event.type === 'script.started' && event.payload.origin.kind === 'cue'
          ? [event.payload.origin.commandId]
          : [],
      ),
    );
    const waiting = await tx
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('kind', '=', 'session.run_script')
      .where('status', 'in', ['pending', 'acked'])
      .execute();
    return waiting.some((command) => !started.has(command.id));
  }

  /**
   * Reads the events that start and end a session's script runs.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session id.
   * @returns The events, in seq order.
   */
  private async scriptEvents(db: DbOrTx, sessionId: string): Promise<SessionEvent[]> {
    const rows = await db
      .selectFrom('session_events')
      .select(['seq', 'type', 'payload', 'created_at'])
      .where('session_id', '=', sessionId)
      .where('type', 'in', SCRIPT_RUN_EVENT_TYPES)
      .orderBy('seq')
      .execute();
    return rows.map((row) =>
      parseSessionEvent({
        seq: row.seq,
        type: row.type,
        payload: row.payload,
        ts: row.created_at.toISOString(),
      }),
    );
  }

  private async ownedSession(
    actor: Actor,
    sessionId: string,
  ): Promise<{ project_id: string | null; status: SessionStatus; sandbox_id: string | null }> {
    const session = await this.db
      .selectFrom('sessions')
      .select(['project_id', 'status', 'sandbox_id'])
      .where('id', '=', sessionId)
      .where(sessionMembership(actor.id))
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    return session;
  }

  private async ownedProject(
    db: DbOrTx,
    actor: Actor,
    projectId: string,
    lock: boolean,
  ): Promise<void> {
    let query = db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where(projectMembership(actor.id));
    if (lock) query = query.forUpdate();
    if ((await query.executeTakeFirst()) === undefined) {
      throw new NotFoundException('Project not found');
    }
  }
}

/**
 * Tells whether a session's runner wrote its last event or the session ended.
 *
 * @param events - Script run events of the session (they include those).
 * @returns True after `session.detached` or a terminal event.
 */
function sessionDetached(events: readonly SessionEvent[]): boolean {
  return events.some(
    (event) => event.type === 'session.detached' || isTerminalEventType(event.type),
  );
}
