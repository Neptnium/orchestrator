import { accessDenial, type AuthorizationAction } from '@app/protocol';
import { projectActor } from '../organizations/organization-access.js';
import { readSandboxSettings } from '../sandboxes/sandbox-settings.js';
import { createHash } from 'node:crypto';
import {
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  CreateSessionRequestSchema,
  decideOrchestratorTool,
  MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH,
  MAX_ORCHESTRATOR_LIVE_WORKERS,
  MAX_ORCHESTRATOR_OUTPUT_EVENTS,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  MAX_ORCHESTRATOR_WORKERS_LISTED,
  MAX_SESSION_NAME_LENGTH,
  type ORCHESTRATOR_MUTATING_TOOL_OPS,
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
import { createWorkerChoice } from '../project-settings/session-agent.js';
import { CommandsService } from '../sessions/commands.service.js';
import { sandboxImageForDriver } from '../sessions/drivers.js';
import { toSessionSummary } from '../sessions/mappers.js';
import { selectSessions, type SessionSummaryRow } from '../sessions/session-query.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ORCHESTRATOR_PROMPTS_CAPABILITY } from './orchestrator-prompts.js';
import {
  decideImagePromptSupport,
  readRunnerImageCapabilities,
  RETIRED_PROMPT_RUNNER_IMAGES_WARNING,
} from './runner-image-capabilities.js';

/** A tool request that changes something: idempotent by request id. */
type MutatingRequest = Extract<
  OrchestratorToolRequest,
  { op: (typeof ORCHESTRATOR_MUTATING_TOOL_OPS)[number] }
>;

/** An orchestrator session allowed to ask: it has a project. */
type Caller = SessionSummaryRow & { project_id: string };

/** Error codes the server answers (the two others are the runner's own, never sent). */
export type ServerErrorCode = Exclude<OrchestratorErrorCode, 'server_unavailable' | 'timeout'>;

/** What the agent reads for each error, when the refusal has nothing more precise to say. */
const ERROR_MESSAGES: Readonly<Record<ServerErrorCode, string>> = {
  forbidden: 'Only the orchestrator session of a project may use these tools.',
  not_found: 'No such worker in this project.',
  session_closed: 'This orchestrator session has ended or is stopping.',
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

const TOOL_ACTIONS: Readonly<Record<OrchestratorToolOp, AuthorizationAction>> = {
  list_workers: 'session.read',
  read_worker_output: 'session.read',
  create_worker: 'session.create',
  message_worker: 'session.prompt',
  stop_worker: 'session.manage',
};

/**
 * The tools of an orchestrator's agent: lists, creates, messages and stops
 * the workers of its project, and reads their recent output.
 *
 * @remarks
 * The runner only carries the calls. For every request the server decides
 * from its own rows, in the order the protocol gives:
 * 1. the asking session is attached to the sandbox of the runner connection
 *    the request arrived on (`forbidden` otherwise, whatever the reason);
 * 2. a request that changes something and was already served gets its
 *    stored answer again, as it is: replaying an answer changes nothing;
 * 3. `decideOrchestratorTool`, applied to the rows: the asking session is an
 *    orchestrator session of a project (`forbidden`) that has not ended, and
 *    is not stopping when the request would change something
 *    (`session_closed`); the session named is a worker of the same project
 *    and owner (`not_found`, one answer whatever the reason); the limits
 *    hold.
 *
 * Nothing is kept in memory: the stored answers are rows, written in the
 * transaction of the effect (creation, prompt command), so a request acts
 * once across retries, reconnections and server restarts. A request that
 * changes something share-locks the asking session's row in that
 * transaction: a stop request, which locks it for update, either committed
 * before (the request is refused) or waits for it.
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
    if (config.sandbox.retiredPromptRunnerImagesSet)
      this.logger.warn(RETIRED_PROMPT_RUNNER_IMAGES_WARNING);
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
    const serving = this.serve(sandboxId, message).catch(async (error: unknown) => {
      if (error instanceof Replayed) return error.result;
      if (error instanceof ToolRefusal) return toolFailure(error.code, error.message);
      if (error instanceof HttpException) {
        const refusal = await this.sessionRefusal(error, message.request.op).catch(() => null);
        if (refusal !== null) return toolFailure(refusal.code, refusal.message);
      }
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

  private async sessionRefusal(
    error: HttpException,
    op: OrchestratorToolOp,
  ): Promise<ToolRefusal | null> {
    const response = error.getResponse();
    const code = typeof response === 'object' && 'code' in response ? response.code : undefined;
    if (code === 'budget_exhausted' || code === 'quota_exhausted') {
      return new ToolRefusal('limit_reached', error.message);
    }
    if (op !== 'create_worker') return null;
    if (code === 'sandbox_limit_reached') {
      const { maxActive } = await readSandboxSettings(this.db, this.config);
      return new ToolRefusal(
        'limit_reached',
        `The server already runs ${maxActive.toString()} sandboxes, its limit; stop a worker first.`,
      );
    }
    return new ToolRefusal('invalid_request', error.message);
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
    if (session.role === 'orchestrator' && session.project_id !== null) {
      const action = TOOL_ACTIONS[request.op];
      const actor = await projectActor(this.db, session.project_id, {
        id: session.owner_id,
      }).catch((error: unknown) => {
        if (error instanceof HttpException && error.getStatus() === 404)
          throw new ToolRefusal('not_found');
        throw error;
      });
      const denial = accessDenial(actor, action);
      if (denial !== null)
        throw new ToolRefusal(denial === 'not_found' ? 'not_found' : 'forbidden');
    }
    switch (request.op) {
      case 'list_workers':
        return ok(await this.listWorkers(session, request.includeArchived));
      case 'read_worker_output':
        return ok(await this.readWorkerOutput(session, request.workerSessionId, request.maxChars));
      // A stored outcome is answered first, before any rule.
      case 'create_worker':
        return (
          (await this.replay(this.db, session.id, requestId, request)) ??
          (await this.createWorker(session, requestId, request))
        );
      case 'message_worker':
        return (
          (await this.replay(this.db, session.id, requestId, request)) ??
          (await this.messageWorker(session, requestId, request))
        );
      case 'stop_worker':
        return (
          (await this.replay(this.db, session.id, requestId, request)) ??
          (await this.stopWorker(session, requestId, request))
        );
    }
  }

  /**
   * Applies `decideOrchestratorTool` to the rows of a new request.
   *
   * @param session - The asking session's row.
   * @param op - The tool.
   * @param target - The row of the session the request names; null or
   *   undefined when it names none or when no such session exists.
   * @param liveWorkers - How many workers the asking session created that
   *   have not ended (only `create_worker` reads it).
   * @returns The asking session's row, known to have a project.
   * @throws ToolRefusal with the code the protocol decides.
   */
  private authorize(
    session: SessionSummaryRow,
    op: OrchestratorToolOp,
    target: SessionSummaryRow | null | undefined,
    liveWorkers = 0,
  ): Caller {
    const decision = decideOrchestratorTool(
      {
        status: session.status,
        role: session.role,
        projectId: session.project_id,
        ownerId: session.owner_id,
        liveWorkers,
      },
      op,
      target === null || target === undefined ? null : targetInput(target),
    );
    if (!decision.allowed) throw new ToolRefusal(decision.code as ServerErrorCode);
    // Decided above; said again for the type.
    if (session.project_id === null) throw new ToolRefusal('forbidden');
    return session as Caller;
  }

  /**
   * Reads the session a request names and decides whether the request may
   * reach it.
   *
   * @param db - Connection or transaction.
   * @param session - The asking session's row.
   * @param op - The tool.
   * @param workerSessionId - The session the request names.
   * @param lock - Whether to share-lock the worker's row until the transaction ends.
   * @returns The asking session and the worker.
   * @throws ToolRefusal `session_closed`, `forbidden`, `not_found` (one answer
   *   whatever the reason) or `worker_closed`.
   */
  private async reach(
    db: DbOrTx,
    session: SessionSummaryRow,
    op: OrchestratorToolOp,
    workerSessionId: string,
    lock = false,
  ): Promise<{ caller: Caller; worker: SessionSummaryRow }> {
    const worker = await this.findSession(db, workerSessionId, lock);
    const caller = this.authorize(session, op, worker);
    // Allowed means the worker exists; said again for the type.
    if (worker === undefined) throw new ToolRefusal('not_found');
    if (op === 'message_worker' && (await this.commands.findDetach(db, worker.id))) {
      throw new ToolRefusal('worker_closed');
    }
    return { caller, worker };
  }

  private async listWorkers(
    session: SessionSummaryRow,
    includeArchived: boolean,
  ): Promise<OrchestratorToolResponse> {
    const caller = this.authorize(session, 'list_workers', null);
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

  /**
   * Folds the end of a worker's log into its recent output.
   *
   * @remarks
   * The fold is given the worker's last 2,000 events, every one of them and
   * in order: it tells by itself, from their `seq`, that older events are
   * missing, and it redacts each text after joining its chunks, with the
   * server's secret registry. What the protocol leaves out of the output
   * whatever it holds (tool inputs, tool outputs, reasoning) is not read
   * from the database: those are the long fields, and a log of tool results
   * would otherwise cost tens of megabytes per request.
   *
   * @param session - The asking session's row.
   * @param workerSessionId - The worker to read.
   * @param maxChars - Most characters to return.
   * @returns The worker and its output.
   */
  private async readWorkerOutput(
    session: SessionSummaryRow,
    workerSessionId: string,
    maxChars: number,
  ): Promise<OrchestratorToolResponse> {
    // The guarantee and the log must come from the same snapshot. A legacy
    // runner can reconnect and add events between two read-committed queries.
    const { caller, worker, rows } = await this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const { caller, worker } = await this.reach(
          tx,
          session,
          'read_worker_output',
          workerSessionId,
        );
        const rows = await tx
          .selectFrom('session_events')
          .select([
            'seq',
            'type',
            'created_at',
            sql`case
              when type in ('tool.call', 'tool.updated') then payload - 'input'
              when type = 'tool.result' then payload - 'output'
              when type = 'reasoning.delta' then payload - 'text'
              else payload end`.as('payload'),
          ])
          .where('session_id', '=', worker.id)
          .orderBy('seq', 'desc')
          .limit(MAX_ORCHESTRATOR_OUTPUT_EVENTS)
          .execute();
        return { caller, worker, rows };
      });
    const events = rows.reverse().map(
      (row) =>
        ({
          seq: row.seq,
          type: row.type,
          payload: row.payload,
          ts: row.created_at.toISOString(),
        }) as SessionEvent,
    );
    return {
      op: 'read_worker_output',
      worker: toWorker(toSessionSummary(worker), caller),
      ...recentWorkerOutput(events, {
        redactor: secrets,
        maxChars,
        streamRedacted: worker.runner_stream_redacted === true,
      }),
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
   * asking session is read again and share-locked, and its live workers are
   * counted, so two requests at once cannot both take the last place and a
   * stop request cannot slip in between the decision and the worker.
   *
   * @param session - The asking session's row.
   * @param requestId - The request id.
   * @param request - The request.
   * @returns The answer, stored with the worker.
   */
  private async createWorker(
    session: SessionSummaryRow,
    requestId: string,
    request: Extract<OrchestratorToolRequest, { op: 'create_worker' }>,
  ): Promise<OrchestratorToolResult> {
    // Decided once before any work, and again under the lock with the count.
    const caller = this.authorize(session, 'create_worker', null);
    const body = CreateSessionRequestSchema.safeParse({
      name: request.name ?? workerNameFromTitle(request.title),
      projectId: caller.project_id,
      role: 'worker',
      title: request.title,
      parentSessionId: caller.id,
    });
    if (!body.success) throw new ToolRefusal('invalid_request');
    // Set by the `after` hook, in the transaction that stores it.
    const answer: { result: OrchestratorToolResult | null } = { result: null };
    // What the runners of the configured images announced at their last hello.
    const announced = await readRunnerImageCapabilities(this.db, [
      this.config.sandbox.image,
      this.config.sandbox.agentsImage,
    ]);
    try {
      const choice = createWorkerChoice(request, caller.approval_mode);
      await this.sessions.create({ id: caller.owner_id }, body.data, choice, {
        shareParentSandbox: true,
        before: async (tx) => {
          await this.lockRequest(tx, caller.id, requestId);
          const stored = await this.replay(tx, caller.id, requestId, request);
          if (stored !== null) throw new Replayed(stored);
          // Creation may join this sandbox. Keep lifecycle locks before session locks.
          if (caller.sandbox_id !== null) {
            await tx
              .selectFrom('sandboxes')
              .select('id')
              .where('id', '=', caller.sandbox_id)
              .forNoKeyUpdate()
              .executeTakeFirst();
          }
          const current = await this.findSession(tx, caller.id, true);
          if (current === undefined) throw new ToolRefusal('session_closed');
          if (await this.commands.findDetach(tx, current.id))
            throw new ToolRefusal('session_closed');
          this.authorize(
            current,
            'create_worker',
            null,
            await this.countLiveWorkers(tx, current.id),
          );
        },
        beforeProvision: ({ driver }, drivers) => {
          const availability = drivers.find((entry) => entry.id === driver);
          if (availability?.available !== true) {
            throw new ToolRefusal('driver_unavailable', availability?.reason ?? undefined);
          }
          const image = sandboxImageForDriver(this.config, driver);
          if (!decideImagePromptSupport(announced.get(image)).allowed) {
            throw new ToolRefusal(
              'unsupported',
              `The runner of the sandbox image ${image} did not announce orchestrator prompt support when it last connected. Use an image whose runner supports them.`,
            );
          }
        },
        after: async (tx, created) => {
          const prompt = await this.commands.enqueue(tx, created.sandboxId, {
            kind: 'session.prompt',
            sessionId: created.sessionId,
            text: request.prompt,
            authorId: caller.owner_id,
            source: { kind: 'orchestrator', sessionId: caller.id },
          });
          await tx
            .updateTable('sessions')
            .set({ orchestrator_initial_prompt_id: prompt.commandId })
            .where('id', '=', created.sessionId)
            .execute();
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
      if (error instanceof HttpException) throw error;
      // The creation may have committed before something after it failed
      // (reading the session back). The stored answer tells: the worker
      // exists, so the tool call succeeded.
      const stored =
        answer.result === null
          ? null
          : await this.replay(this.db, caller.id, requestId, request).catch(() => null);
      if (stored !== null) return stored;
      throw error;
    }
    if (answer.result === null) throw new Error('The worker was created without an answer');
    return answer.result;
  }

  /**
   * Queues a prompt of the orchestrator for a worker, and stores the answer
   * in the same transaction.
   *
   * @remarks
   * The rows of the asking session and of the worker are share-locked: a
   * stop request for either, which locks its row for update, either came
   * first (the request is refused) or waits, and then detaches after this
   * prompt.
   *
   * @param session - The asking session's row.
   * @param requestId - The request id.
   * @param request - The request.
   * @returns The answer: the worker and the id of the prompt command.
   */
  private async messageWorker(
    session: SessionSummaryRow,
    requestId: string,
    request: Extract<OrchestratorToolRequest, { op: 'message_worker' }>,
  ): Promise<OrchestratorToolResult> {
    const outcome = await this.db.transaction().execute(async (tx) => {
      await this.lockRequest(tx, session.id, requestId);
      const stored = await this.replay(tx, session.id, requestId, request);
      if (stored !== null) return { result: stored, sandboxId: null };
      const current = await this.findSession(tx, session.id, true);
      if (current === undefined) throw new ToolRefusal('session_closed');
      if (await this.commands.findDetach(tx, current.id)) throw new ToolRefusal('session_closed');
      const { caller, worker } = await this.reach(
        tx,
        current,
        'message_worker',
        request.workerSessionId,
        true,
      );
      const sandboxId = worker.sandbox_id;
      if (sandboxId === null || (await this.commands.isContinuing(tx, worker.id))) {
        throw new ToolRefusal('worker_closed');
      }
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
        authorId: caller.owner_id,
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
   * @param session - The asking session's row.
   * @param requestId - The request id.
   * @param request - The request.
   * @returns The worker with its current event-projected state.
   */
  private async stopWorker(
    session: SessionSummaryRow,
    requestId: string,
    request: Extract<OrchestratorToolRequest, { op: 'stop_worker' }>,
  ): Promise<OrchestratorToolResult> {
    const { caller } = await this.reach(this.db, session, 'stop_worker', request.workerSessionId);
    if (await this.commands.findDetach(this.db, caller.id)) throw new ToolRefusal('session_closed');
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
      const stored = await this.replay(tx, caller.id, requestId, request);
      if (stored !== null) return stored;
      await this.remember(tx, caller.id, requestId, request, result);
      return result;
    });
  }

  /**
   * Reads the stored answer of a request that changes something.
   *
   * @param db - Connection or transaction.
   * @param sessionId - The asking session.
   * @param requestId - The request id.
   * @param request - The request as asked now.
   * @returns The answer the same request got before, or null when it is new.
   * @throws ToolRefusal `invalid_request` when the id was used for another request.
   */
  private async replay(
    db: DbOrTx,
    sessionId: string,
    requestId: string,
    request: MutatingRequest,
  ): Promise<OrchestratorToolResult | null> {
    const row = await db
      .selectFrom('orchestrator_requests')
      .select(['op', 'request_digest', 'result'])
      .where('session_id', '=', sessionId)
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
    // The pull request is optional. Only the session row can be locked.
    return (lock ? select.forShare('sessions') : select).executeTakeFirst();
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
