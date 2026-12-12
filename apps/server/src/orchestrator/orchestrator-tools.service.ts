import { createHash } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  type AgentDriverId,
  capWorkerApprovalMode,
  CreateSessionRequestSchema,
  decideOrchestratorTool,
  MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH,
  MAX_ORCHESTRATOR_LIVE_WORKERS,
  MAX_ORCHESTRATOR_OUTPUT_EVENTS,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  MAX_ORCHESTRATOR_WORKERS_LISTED,
  MAX_SESSION_NAME_LENGTH,
  ORCHESTRATOR_REQUEST_REPLAY_MS,
  type OrchestratorErrorCode,
  type OrchestratorRequestMessage,
  type OrchestratorTargetInput,
  type OrchestratorToolOp,
  type OrchestratorToolRequest,
  type OrchestratorToolResponse,
  type OrchestratorToolResult,
  type OrchestratorWorker,
  recentWorkerOutput,
  type SessionEvent,
  type SessionSummary,
  TERMINAL_SESSION_STATUSES,
  toOrchestratorWorker,
} from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { CommandsService } from '../sessions/commands.service.js';
import { driverAvailability } from '../sessions/drivers.js';
import { toSessionSummary } from '../sessions/mappers.js';
import { selectSessions, type SessionSummaryRow } from '../sessions/session-query.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ORCHESTRATOR_PROMPTS_CAPABILITY } from './orchestrator-prompts.js';

/** A tool request that changes something: idempotent by request id. */
type MutatingRequest = Extract<
  OrchestratorToolRequest,
  { op: 'create_worker' | 'message_worker' | 'stop_worker' }
>;

/** An orchestrator session allowed to ask: it has a project. */
type Caller = SessionSummaryRow & { project_id: string };

/** Error codes the server answers (the two others are the runner's own, never sent). */
export type ServerErrorCode = Exclude<OrchestratorErrorCode, 'server_unavailable' | 'timeout'>;

/** What the agent reads for each error, when the refusal has nothing more precise to say. */
const ERROR_MESSAGES: Readonly<Record<ServerErrorCode, string>> = {
  forbidden: 'Only the orchestrator session of a project may use these tools.',
  not_found: 'No such worker in this project.',
  session_closed: 'This orchestrator session has ended.',
  worker_closed: 'This worker is stopping or has ended; it takes no message.',
  limit_reached: `This orchestrator already has ${MAX_ORCHESTRATOR_LIVE_WORKERS.toString()} workers alive.`,
  driver_unavailable: 'The server cannot start a session with this driver.',
  unsupported: "The worker's runner cannot record a message of the orchestrator.",
  invalid_request: 'The request cannot be served as asked.',
  busy: `Already ${MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT.toString()} requests in progress; try again.`,
  internal: 'The server could not serve this request.',
};

/**
 * How long the answer of a request that changed something is kept, in
 * milliseconds: a day, well above the 10 minutes the protocol asks for, so a
 * runner that was cut off for a while still gets its answer.
 */
export const ORCHESTRATOR_REQUEST_RETENTION_MS = Math.max(
  ORCHESTRATOR_REQUEST_REPLAY_MS,
  24 * 60 * 60_000,
);

/** Event types `recentWorkerOutput` reads; the others are not fetched. */
const OUTPUT_EVENT_TYPES = [
  'user.message',
  'assistant.delta',
  'tool.call',
  'tool.updated',
  'tool.result',
  'permission.requested',
  'permission.resolved',
  'agent.error',
  'turn.completed',
  'session.detached',
  'session.stopped',
  'session.crashed',
  'session.failed',
] as const satisfies readonly SessionEvent['type'][];

/** A refusal: the error a request is answered with. Rolls back a transaction it is thrown in. */
class ToolRefusal extends Error {
  constructor(
    readonly code: ServerErrorCode,
    message: string = ERROR_MESSAGES[code],
  ) {
    super(message);
  }
}

/** Thrown inside a transaction when the request was already served: carries its stored answer. */
class Replayed extends Error {
  constructor(readonly result: OrchestratorToolResult) {
    super('This request was already served');
  }
}

/**
 * Builds the error result of an orchestrator tool request.
 *
 * @param code - Error code.
 * @param message - What the agent reads; defaults to the code's standard message.
 * @returns The `result` of the `orchestrator.response`, without known secret values.
 */
export function toolFailure(
  code: ServerErrorCode,
  message: string = ERROR_MESSAGES[code],
): OrchestratorToolResult {
  return {
    status: 'error',
    error: {
      code,
      message: secrets.redact(message).slice(0, MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH),
    },
  };
}

/**
 * Derives a session name from a title, for a worker created without one: the
 * start of the title, within the length of a name.
 *
 * @param title - The worker's title (trimmed, not empty).
 * @returns The name, the source of the branch's slug.
 */
export function workerNameFromTitle(title: string): string {
  let name = title.slice(0, MAX_SESSION_NAME_LENGTH);
  // Never end on the first half of a surrogate pair.
  const last = name.charCodeAt(name.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) name = name.slice(0, -1);
  return name.trim();
}

/**
 * The tools of an orchestrator's agent: lists, creates, messages and stops
 * the workers of its project, and reads their recent output.
 *
 * @remarks
 * The runner only carries the calls. For every request the server decides
 * from its own rows, in this order:
 * 1. the asking session is attached to the sandbox of the runner connection
 *    the request arrived on (`forbidden` otherwise, whatever the reason);
 * 2. it is an orchestrator session of a project that has not ended and is
 *    not stopping (`session_closed`, `forbidden`);
 * 3. a request that changes something and was already served gets its
 *    stored answer again, and acts once;
 * 4. the session named is a worker of the same project and owner
 *    (`not_found`), and the limits hold (`decideOrchestratorTool`).
 *
 * Nothing is kept in memory: the stored answers are rows, written in the
 * transaction of the effect (creation, prompt command), so a request acts
 * once across retries, reconnections and server restarts.
 */
@Injectable()
export class OrchestratorToolsService implements OnModuleDestroy {
  private readonly logger: JsonLogger;
  /** Requests being served, so shutdown can wait for them. */
  private readonly serving = new Set<Promise<unknown>>();
  /** Set at shutdown: a request that starts afterwards is not served. */
  private closed = false;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('orchestrator-tools');
  }

  /**
   * Serves one tool request of a runner.
   *
   * @param sandboxId - Sandbox of the runner connection (from its token, never from a message).
   * @param message - The validated `orchestrator.request`.
   * @returns The `result` to answer; never rejects.
   */
  handle(sandboxId: string, message: OrchestratorRequestMessage): Promise<OrchestratorToolResult> {
    // Its connection is closing: the runner repeats the request, with the
    // same id, to the server that answers next.
    if (this.closed) return Promise.resolve(toolFailure('internal', 'The server is stopping.'));
    const serving = this.serve(sandboxId, message).catch((error: unknown) => {
      if (error instanceof Replayed) return error.result;
      if (error instanceof ToolRefusal) return toolFailure(error.code, error.message);
      this.logger.error('orchestrator request failed', {
        sessionId: message.sessionId,
        op: message.request.op,
        error: error instanceof Error ? error.message : String(error),
      });
      return toolFailure('internal');
    });
    this.serving.add(serving);
    void serving.finally(() => this.serving.delete(serving));
    return serving;
  }

  /** Waits for the requests being served, so none runs on a closed database pool. */
  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.serving]);
  }

  private async serve(
    sandboxId: string,
    { requestId, sessionId, request }: OrchestratorRequestMessage,
  ): Promise<OrchestratorToolResult> {
    const session = await this.findSession(this.db, sessionId);
    // The session a runner names is only believed when it is attached to the
    // sandbox its token belongs to. One answer for "unknown" and "not yours".
    if (session?.sandbox_id !== sandboxId) {
      throw new ToolRefusal('forbidden', 'This runner may not ask for that session.');
    }
    const caller = this.requireCaller(session);
    switch (request.op) {
      case 'list_workers':
        return ok(await this.listWorkers(caller, request.includeArchived));
      case 'read_worker_output':
        return ok(await this.readWorkerOutput(caller, request.workerSessionId, request.maxChars));
      case 'create_worker':
        return (
          (await this.replay(this.db, caller, requestId, request)) ??
          (await this.createWorker(caller, requestId, request))
        );
      case 'message_worker':
        return (
          (await this.replay(this.db, caller, requestId, request)) ??
          (await this.messageWorker(caller, requestId, request))
        );
      case 'stop_worker':
        return (
          (await this.replay(this.db, caller, requestId, request)) ??
          (await this.stopWorker(caller, requestId, request))
        );
    }
  }

  /**
   * Applies the rules about the asking session alone.
   *
   * @remarks
   * `decideOrchestratorTool` for `list_workers`, the tool that needs nothing
   * but a caller allowed to ask. One rule is stricter than the protocol's
   * function: a session whose stop was requested (`stopping`) is refused like
   * one that ended, so a stop is never followed by a new worker or message.
   *
   * @param session - The asking session's row.
   * @returns The row, known to have a project.
   * @throws ToolRefusal `session_closed` or `forbidden`.
   */
  private requireCaller(session: SessionSummaryRow): Caller {
    if (session.status === 'stopping') throw new ToolRefusal('session_closed');
    const decision = decideOrchestratorTool(callerInput(session, 0), 'list_workers', null);
    if (!decision.allowed) throw new ToolRefusal(decision.code as ServerErrorCode);
    if (session.project_id === null) throw new ToolRefusal('forbidden');
    return session as Caller;
  }

  /**
   * Reads the session a request names and applies the rules about it.
   *
   * @param db - Connection or transaction.
   * @param caller - The asking session.
   * @param op - The tool.
   * @param workerSessionId - The session the request names.
   * @param lock - Whether to share-lock the row until the transaction ends.
   * @returns The worker's row.
   * @throws ToolRefusal `not_found` (one answer whatever the reason) or `worker_closed`.
   */
  private async requireWorker(
    db: DbOrTx,
    caller: Caller,
    op: OrchestratorToolOp,
    workerSessionId: string,
    lock = false,
  ): Promise<SessionSummaryRow> {
    const target = await this.findSession(db, workerSessionId, lock);
    const decision = decideOrchestratorTool(
      callerInput(caller, 0),
      op,
      target === undefined ? null : targetInput(target),
    );
    if (!decision.allowed) throw new ToolRefusal(decision.code as ServerErrorCode);
    if (target === undefined) throw new ToolRefusal('not_found');
    return target;
  }

  private async listWorkers(
    caller: Caller,
    includeArchived: boolean,
  ): Promise<OrchestratorToolResponse> {
    let select = selectSessions(this.db)
      .where('sessions.project_id', '=', caller.project_id)
      .where('sessions.owner_id', '=', caller.owner_id)
      .where('sessions.role', '=', 'worker');
    if (!includeArchived) select = select.where('sessions.archived_at', 'is', null);
    const rows = await select
      .orderBy('sessions.created_at', 'desc')
      .orderBy('sessions.id', 'desc')
      .limit(MAX_ORCHESTRATOR_WORKERS_LISTED + 1)
      .execute();
    return {
      op: 'list_workers',
      workers: rows
        .slice(0, MAX_ORCHESTRATOR_WORKERS_LISTED)
        .map((row) => toWorker(toSessionSummary(row), caller)),
      truncated: rows.length > MAX_ORCHESTRATOR_WORKERS_LISTED,
    };
  }

  private async readWorkerOutput(
    caller: Caller,
    workerSessionId: string,
    maxChars: number,
  ): Promise<OrchestratorToolResponse> {
    const worker = await this.requireWorker(this.db, caller, 'read_worker_output', workerSessionId);
    // The worker's last events only: the answer is about what it did last.
    const after = Math.max(0, worker.last_seq - MAX_ORCHESTRATOR_OUTPUT_EVENTS);
    const rows = await this.db
      .selectFrom('session_events')
      .select([
        'seq',
        'type',
        'created_at',
        // Tool inputs and outputs are long and never part of the output.
        sql`case when type in ('tool.call', 'tool.updated', 'tool.result')
          then payload - '{input,output,command,description,paths,files}'::text[]
          else payload end`.as('payload'),
      ])
      .where('session_id', '=', worker.id)
      .where('seq', '>', after)
      .where('type', 'in', OUTPUT_EVENT_TYPES)
      .orderBy('seq')
      .execute();
    const view = recentWorkerOutput(
      rows.map(
        (row) =>
          ({
            seq: row.seq,
            type: row.type,
            payload: row.payload,
            ts: row.created_at.toISOString(),
          }) as SessionEvent,
      ),
      maxChars,
    );
    return {
      op: 'read_worker_output',
      worker: toWorker(toSessionSummary(worker), caller),
      entries: view.entries,
      truncated: view.truncated || after > 0,
    };
  }

  /**
   * Creates a worker through the same path as the user's "+ Task"
   * ({@link SessionsService.create}), with the orchestrator session as its
   * parent and its first prompt queued in the same transaction.
   *
   * @remarks
   * Under the creation lock, which serialises every creation: the request is
   * looked up again (a repeated request waits here for the first one), the
   * caller is read again and its live workers are counted, so two requests
   * at once cannot both take the last place.
   *
   * @param caller - The asking session.
   * @param requestId - The request id.
   * @param request - The request.
   * @returns The answer, stored with the worker.
   */
  private async createWorker(
    caller: Caller,
    requestId: string,
    request: Extract<OrchestratorToolRequest, { op: 'create_worker' }>,
  ): Promise<OrchestratorToolResult> {
    // Null: the project's worker agent once project settings define one;
    // until then the orchestrator session's own driver.
    const driver = request.driver ?? (caller.driver as AgentDriverId);
    const availability = driverAvailability(this.config).find((entry) => entry.id === driver);
    if (availability?.available !== true) {
      throw new ToolRefusal('driver_unavailable', availability?.reason ?? undefined);
    }
    const body = CreateSessionRequestSchema.safeParse({
      name: request.name ?? workerNameFromTitle(request.title),
      driver,
      projectId: caller.project_id,
      role: 'worker',
      title: request.title,
      parentSessionId: caller.id,
      model: request.model,
      effort: request.effort,
      // Never more permissive than the orchestrator session's own mode.
      approvalMode: capWorkerApprovalMode(request.approvalMode, caller.approval_mode),
    });
    if (!body.success) throw new ToolRefusal('invalid_request');
    // Set by the `after` hook, in the transaction that stores it.
    const answer: { result: OrchestratorToolResult | null } = { result: null };
    try {
      await this.sessions.create({ id: caller.owner_id }, body.data, true, {
        before: async (tx) => {
          await this.lockRequest(tx, caller.id, requestId);
          const stored = await this.replay(tx, caller, requestId, request);
          if (stored !== null) throw new Replayed(stored);
          const session = await this.findSession(tx, caller.id);
          if (session === undefined) throw new ToolRefusal('session_closed');
          const current = this.requireCaller(session);
          const decision = decideOrchestratorTool(
            callerInput(current, await this.countLiveWorkers(tx, current.id)),
            'create_worker',
            null,
          );
          if (!decision.allowed) throw new ToolRefusal(decision.code as ServerErrorCode);
        },
        after: async (tx, created) => {
          await this.commands.enqueue(tx, created.sandboxId, {
            kind: 'session.prompt',
            sessionId: created.sessionId,
            text: request.prompt,
            source: { kind: 'orchestrator', sessionId: caller.id },
          });
          const worker = await this.findSession(tx, created.sessionId);
          if (worker === undefined) throw new Error('The created worker cannot be read');
          answer.result = ok({
            op: 'create_worker',
            worker: toWorker(toSessionSummary(worker), caller),
          });
          await this.remember(tx, caller.id, requestId, request, answer.result);
        },
      });
    } catch (error) {
      if (!(error instanceof HttpException)) {
        // The creation may have committed before something after it failed
        // (reading the session back). The stored answer tells: the worker
        // exists, so the tool call succeeded.
        const stored =
          answer.result === null
            ? null
            : await this.replay(this.db, caller, requestId, request).catch(() => null);
        if (stored !== null) return stored;
        throw error;
      }
      // The session rules of "+ Task" refused: say why in the tools' terms.
      if (error.getStatus() === (HttpStatus.TOO_MANY_REQUESTS as number)) {
        throw new ToolRefusal(
          'limit_reached',
          `The server already runs ${this.config.sandbox.maxActive.toString()} sandboxes, its limit; stop a worker first.`,
        );
      }
      throw new ToolRefusal('invalid_request', error.message);
    }
    if (answer.result === null) throw new Error('The worker was created without an answer');
    return answer.result;
  }

  /**
   * Queues a prompt of the orchestrator for a worker, and stores the answer
   * in the same transaction.
   *
   * @remarks
   * The worker's row is share-locked: a stop request, which locks it for
   * update, either came first (the worker then takes no message) or waits
   * and detaches after this prompt.
   *
   * @param caller - The asking session.
   * @param requestId - The request id.
   * @param request - The request.
   * @returns The answer: the worker and the id of the prompt command.
   */
  private async messageWorker(
    caller: Caller,
    requestId: string,
    request: Extract<OrchestratorToolRequest, { op: 'message_worker' }>,
  ): Promise<OrchestratorToolResult> {
    const outcome = await this.db.transaction().execute(async (tx) => {
      await this.lockRequest(tx, caller.id, requestId);
      const stored = await this.replay(tx, caller, requestId, request);
      if (stored !== null) return { result: stored, sandboxId: null };
      const worker = await this.requireWorker(
        tx,
        caller,
        'message_worker',
        request.workerSessionId,
        true,
      );
      const sandboxId = worker.sandbox_id;
      if (sandboxId === null) throw new ToolRefusal('worker_closed');
      const sandbox = await tx
        .selectFrom('sandboxes')
        .select(['runner_capabilities', 'runner_last_seen_at'])
        .where('id', '=', sandboxId)
        .executeTakeFirst();
      // A runner that never connected has announced nothing yet: the prompt
      // is queued like a worker's first one, and rejected at delivery if the
      // runner turns out not to know its source.
      if (
        sandbox !== undefined &&
        sandbox.runner_last_seen_at !== null &&
        !sandbox.runner_capabilities.includes(ORCHESTRATOR_PROMPTS_CAPABILITY)
      ) {
        throw new ToolRefusal('unsupported');
      }
      const command = await this.commands.enqueue(tx, sandboxId, {
        kind: 'session.prompt',
        sessionId: worker.id,
        text: request.text,
        source: { kind: 'orchestrator', sessionId: caller.id },
      });
      const result = ok({
        op: 'message_worker',
        worker: toWorker(toSessionSummary(worker), caller),
        commandId: command.commandId,
      });
      await this.remember(tx, caller.id, requestId, request, result);
      return { result, sandboxId };
    });
    if (outcome.sandboxId !== null) this.commands.notify(outcome.sandboxId);
    return outcome.result;
  }

  /**
   * Stops a worker as the user's "Stop" does ({@link SessionsService.stop}),
   * then stores the answer.
   *
   * @remarks
   * Stopping is idempotent by itself, so the answer is stored after the
   * effect and not with it: a request repeated before the answer was stored
   * stops nothing more and reports the worker as it is then.
   *
   * @param caller - The asking session.
   * @param requestId - The request id.
   * @param request - The request.
   * @returns The answer: the worker, `stopping` or already ended.
   */
  private async stopWorker(
    caller: Caller,
    requestId: string,
    request: Extract<OrchestratorToolRequest, { op: 'stop_worker' }>,
  ): Promise<OrchestratorToolResult> {
    await this.requireWorker(this.db, caller, 'stop_worker', request.workerSessionId);
    const stopped = await this.sessions
      .stop({ id: caller.owner_id }, request.workerSessionId)
      .catch((error: unknown) => {
        // Deleted between the check and the stop.
        if (error instanceof NotFoundException) throw new ToolRefusal('not_found');
        throw error;
      });
    const result = ok({ op: 'stop_worker', worker: toWorker(stopped, caller) });
    return this.db.transaction().execute(async (tx) => {
      await this.lockRequest(tx, caller.id, requestId);
      const stored = await this.replay(tx, caller, requestId, request);
      if (stored !== null) return stored;
      await this.remember(tx, caller.id, requestId, request, result);
      return result;
    });
  }

  /**
   * Reads the stored answer of a request that changes something.
   *
   * @param db - Connection or transaction.
   * @param caller - The asking session.
   * @param requestId - The request id.
   * @param request - The request as asked now.
   * @returns The answer the same request got before, or null when it is new.
   * @throws ToolRefusal `invalid_request` when the id was used for another request.
   */
  private async replay(
    db: DbOrTx,
    caller: Caller,
    requestId: string,
    request: MutatingRequest,
  ): Promise<OrchestratorToolResult | null> {
    const row = await db
      .selectFrom('orchestrator_requests')
      .select(['op', 'request_digest', 'result'])
      .where('session_id', '=', caller.id)
      .where('request_id', '=', requestId)
      .executeTakeFirst();
    if (row === undefined) return null;
    if (row.op !== request.op || row.request_digest !== requestDigest(request)) {
      throw new ToolRefusal('invalid_request', 'This request id was used for another request.');
    }
    return row.result;
  }

  /**
   * Stores the answer of a request, and drops the session's answers older
   * than {@link ORCHESTRATOR_REQUEST_RETENTION_MS}.
   *
   * @param tx - The transaction of the effect.
   * @param sessionId - The asking session.
   * @param requestId - The request id.
   * @param request - The request.
   * @param result - Its answer.
   */
  private async remember(
    tx: Tx,
    sessionId: string,
    requestId: string,
    request: MutatingRequest,
    result: OrchestratorToolResult,
  ): Promise<void> {
    await tx
      .deleteFrom('orchestrator_requests')
      .where('session_id', '=', sessionId)
      .where(
        'created_at',
        '<',
        sql<Date>`now() - make_interval(secs => ${ORCHESTRATOR_REQUEST_RETENTION_MS / 1000})`,
      )
      .execute();
    await tx
      .insertInto('orchestrator_requests')
      .values({
        session_id: sessionId,
        request_id: requestId,
        op: request.op,
        request_digest: requestDigest(request),
        result: JSON.stringify(result),
      })
      .execute();
  }

  /**
   * Makes the requests of one session with one id take turns, until the
   * transaction ends: the second one then finds the answer of the first.
   *
   * @param tx - Open transaction.
   * @param sessionId - The asking session.
   * @param requestId - The request id.
   */
  private async lockRequest(tx: Tx, sessionId: string, requestId: string): Promise<void> {
    const key = `orch.orchestrator.request:${sessionId}:${requestId}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
  }

  private async countLiveWorkers(db: DbOrTx, callerId: string): Promise<number> {
    const row = await db
      .selectFrom('sessions')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('parent_session_id', '=', callerId)
      .where('role', '=', 'worker')
      .where('status', 'not in', TERMINAL_SESSION_STATUSES)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  private findSession(
    db: DbOrTx,
    sessionId: string,
    lock = false,
  ): Promise<SessionSummaryRow | undefined> {
    const select = selectSessions(db).where('sessions.id', '=', sessionId);
    return (lock ? select.forShare() : select).executeTakeFirst();
  }
}

/**
 * Wraps a tool response as a successful result.
 *
 * @param response - The body of the request's `op`.
 * @returns The `result` of the `orchestrator.response`.
 */
function ok(response: OrchestratorToolResponse): OrchestratorToolResult {
  return { status: 'ok', response };
}

/**
 * Reduces a session to what the tools show of it.
 *
 * @param session - A worker session.
 * @param caller - The asking session.
 * @returns The worker.
 */
function toWorker(session: SessionSummary, caller: Caller): OrchestratorWorker {
  return toOrchestratorWorker(session, caller.id);
}

/**
 * What `decideOrchestratorTool` needs to know of the asking session.
 *
 * @param session - Its row.
 * @param liveWorkers - How many workers it created that have not ended.
 * @returns The decision input.
 */
function callerInput(
  session: SessionSummaryRow,
  liveWorkers: number,
): Parameters<typeof decideOrchestratorTool>[0] {
  return {
    status: session.status,
    role: session.role,
    projectId: session.project_id,
    ownerId: session.owner_id,
    liveWorkers,
  };
}

/**
 * What `decideOrchestratorTool` needs to know of the session a request names.
 *
 * @param session - Its row.
 * @returns The decision input.
 */
function targetInput(session: SessionSummaryRow): OrchestratorTargetInput {
  return {
    status: session.status,
    role: session.role,
    projectId: session.project_id,
    ownerId: session.owner_id,
  };
}

/**
 * Fingerprint of a request, to tell a repeated request from another request
 * under the same id. Keys are sorted, so it does not depend on their order.
 *
 * @param request - The request (flat: no nested object).
 * @returns Hex SHA-256.
 */
function requestDigest(request: MutatingRequest): string {
  return createHash('sha256')
    .update(JSON.stringify(request, Object.keys(request).sort()))
    .digest('hex');
}
