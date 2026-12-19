import { insertAuditEvent, SYSTEM_ACTOR } from '../audit/audit-record.js';
import { requireSessionWriteAccess } from '../organizations/resource-membership.js';
import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { AGENT_ACCOUNT_REVOKED, type RunnerCommand } from '@app/protocol';
import { sql } from 'kysely';
import {
  type BudgetRefusal,
  budgetRefusalError,
  budgetSubject,
  findBudgetRefusal,
} from '../budgets/budget-accounting.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  JobsService,
  type JobPayloads,
  SANDBOX_STOP_EXPIRE_IN_SECONDS,
} from '../jobs/jobs.service.js';
import { cleanupAllowanceMs } from '../project-settings/project-settings.service.js';
import {
  checkRunnerGrant,
  type RunnerGrant,
  type RunnerGrantRefusal,
} from '../sandboxes/runner-tokens.js';
import { openHandoff } from './handoff/fence.js';

/** A runner command without its id, as built by callers. */
export type NewRunnerCommand = RunnerCommand extends infer C
  ? C extends RunnerCommand
    ? Omit<C, 'commandId'>
    : never
  : never;

/**
 * Derives the same command id for every retry of one failed turn.
 * @param sessionId - Session containing the failure.
 * @param turnId - Failed turn id.
 * @returns A version 8 UUID in the agent recovery namespace.
 */
export function recoveryCommandId(sessionId: string, turnId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['agent-recovery', sessionId, turnId]))
    .digest('hex');
  const variant = ((Number.parseInt(digest.charAt(16), 16) & 3) | 8).toString(16);
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `8${digest.slice(13, 16)}`,
    variant + digest.slice(17, 20),
    digest.slice(20, 32),
  ].join('-');
}

/**
 * Persistent outbox of commands to runners.
 *
 * @remarks
 * A command is a row first and a WebSocket frame second: it survives server
 * restarts and runner reconnections, and is resent on every connection until
 * the runner acks or rejects it. The bus signal `sandbox.commands` wakes the
 * instance holding the runner's socket between outbox polls.
 */
@Injectable()
export class CommandsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(JobsService) private readonly jobs: JobsService,
  ) {}

  /**
   * Reads the durable stop intent, including once its command has been acknowledged.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session that may be stopping.
   * @returns The last detach request, or undefined.
   */
  findDetach(db: DbOrTx, sessionId: string) {
    return db
      .selectFrom('runner_commands')
      .innerJoin('sessions', (join) =>
        join
          .onRef('sessions.id', '=', 'runner_commands.session_id')
          .onRef('sessions.sandbox_id', '=', 'runner_commands.sandbox_id'),
      )
      .select(['runner_commands.created_at', sql<string>`command->>'reason'`.as('reason')])
      .where('runner_commands.session_id', '=', sessionId)
      .where('kind', '=', 'session.detach')
      .orderBy('position', 'desc')
      .executeTakeFirst();
  }

  /**
   * Checks whether a continuation has fenced the source session against prompts.
   * @param tx - Transaction holding a lock on the session that conflicts with handoff.
   * @param sessionId - Session that might be continuing.
   * @returns True once a successor starts, or when the handoff has completed.
   */
  async isContinuing(tx: DbOrTx, sessionId: string): Promise<boolean> {
    const continuation = await tx
      .selectFrom('session_continuations')
      .select('source_id')
      .where('source_id', '=', sessionId)
      .where('status', 'in', ['starting', 'continued'])
      .executeTakeFirst();
    return continuation !== undefined;
  }

  /**
   * Requests detach and schedules cleanup once, without taking the runner's event sequence.
   *
   * @param tx - Transaction holding the session row lock.
   * @param sandboxId - Sandbox hosting the session.
   * @param sessionId - Session to stop.
   * @param reason - What requested the stop.
   * @returns Whether this call queued the detach.
   */
  async requestStop(
    tx: Tx,
    sandboxId: string,
    sessionId: string,
    reason: Extract<
      JobPayloads['sandbox.stop']['reason'],
      'user' | 'driver_failed' | typeof AGENT_ACCOUNT_REVOKED
    >,
  ): Promise<boolean> {
    if ((await this.findDetach(tx, sessionId)) !== undefined) return false;
    await this.enqueue(tx, sandboxId, {
      kind: 'session.detach',
      sessionId,
      reason: reason === 'user' ? 'stop_requested' : reason,
    });
    const cleanupMs =
      reason === AGENT_ACCOUNT_REVOKED ? 0 : await cleanupAllowanceMs(tx, sessionId);
    await this.jobs.send(
      'sandbox.stop',
      { sandboxId, sessionId, reason },
      {
        db: tx,
        singletonKey: `stop:${sessionId}`,
        ...(cleanupMs > 0
          ? { expireInSeconds: SANDBOX_STOP_EXPIRE_IN_SECONDS + Math.ceil(cleanupMs / 1000) }
          : {}),
      },
    );
    return true;
  }

  /**
   * Stores a command. Call {@link notify} after the transaction commits.
   *
   * @param db - Connection or transaction.
   * @param sandboxId - Sandbox whose runner receives the command.
   * @param body - Command without id.
   * @param permissionRequestSeq - Event seq for a permission answer.
   * @param allowLinkWrite - Whether this user prompt accepts a session Write link.
   * @returns The stored command, with its new id.
   */
  async enqueue(
    db: DbOrTx,
    sandboxId: string,
    body: NewRunnerCommand,
    permissionRequestSeq?: number,
    allowLinkWrite = false,
  ): Promise<RunnerCommand> {
    if (body.kind === 'session.prompt') {
      const admit = async (tx: Tx) => {
        const result = await this.tryEnqueuePrompt(tx, sandboxId, body, undefined, allowLinkWrite);
        if (!('commandId' in result)) throw budgetRefusalError(result);
        return result;
      };
      return db.isTransaction ? admit(db as Tx) : db.transaction().execute(admit);
    }
    if (body.kind === 'session.run_script' && (await openHandoff(db, body.sessionId)))
      throw new ConflictException('Commands are paused during the session handoff');
    return this.insertCommand(db, sandboxId, body, permissionRequestSeq);
  }

  /**
   * Attempts to queue a prompt while allowing the caller to commit other work at the hard limit.
   * @param tx - The caller's transaction.
   * @param sandboxId - Sandbox whose runner receives the prompt.
   * @param body - Prompt without its command id.
   * @param retry - Recovery metadata, set only while holding the exclusive session lock.
   * @param allowLinkWrite - Whether this user prompt accepts a session Write link.
   * @returns The queued command or the budget refusal. Database failures propagate.
   */
  async tryEnqueuePrompt(
    tx: Tx,
    sandboxId: string,
    body: Extract<NewRunnerCommand, { kind: 'session.prompt' }>,
    retry?: { commandId: string; turnId: string; originalAuthorId: string | null },
    allowLinkWrite = false,
  ): Promise<RunnerCommand | BudgetRefusal> {
    // Handoff takes FOR UPDATE. Prompt producers can share the row lock,
    // including orchestrator tool calls that already hold a share lock.
    await tx
      .selectFrom('sessions')
      .select('id')
      .where('id', '=', body.sessionId)
      .forShare()
      .executeTakeFirst();
    if (body.authorId !== undefined)
      await requireSessionWriteAccess(tx, body.sessionId, body.authorId, allowLinkWrite);
    if (await this.isContinuing(tx, body.sessionId))
      throw new ConflictException('This session is continuing in a new session');
    if (await openHandoff(tx, body.sessionId))
      throw new ConflictException('Prompts are paused during the session handoff');
    const subject = await budgetSubject(tx, body.sessionId);
    const refusal = subject === undefined ? null : await findBudgetRefusal(tx, subject);
    if (refusal !== null) return refusal;
    const command = await this.insertCommand(tx, sandboxId, body, undefined, retry?.commandId);
    await insertAuditEvent(tx, {
      action: 'session.prompt',
      actor: body.authorId === undefined ? SYSTEM_ACTOR : { kind: 'user', userId: body.authorId },
      target: { kind: 'session', id: body.sessionId },
      organizationId: subject?.organizationId ?? null,
      outcome: 'success',
      metadata: {
        commandId: command.commandId,
        ...(retry === undefined
          ? {}
          : { retryOfTurnId: retry.turnId, originalAuthorId: retry.originalAuthorId }),
      },
    });
    return command;
  }

  private async insertCommand(
    db: DbOrTx,
    sandboxId: string,
    body: NewRunnerCommand,
    permissionRequestSeq?: number,
    commandId: string = randomUUID(),
  ): Promise<RunnerCommand> {
    const command: RunnerCommand = { ...body, commandId };
    await db
      .insertInto('runner_commands')
      .values({
        id: command.commandId,
        sandbox_id: sandboxId,
        session_id: command.sessionId,
        kind: command.kind,
        command: JSON.stringify(command),
        error: null,
        acked_at: null,
        permission_request_seq: permissionRequestSeq,
      })
      .execute();
    return command;
  }

  /**
   * Stores the answer to an agent's pull request request, unless that
   * request already has one. Call {@link notify} after the transaction
   * commits.
   *
   * @remarks
   * A unique index allows one `session.link_pull_request` or
   * `session.fail_pull_request` per session and `requestId` (migration
   * `0011-git`), so the job that handles a request can run twice and the
   * runner still gets one answer.
   *
   * @param db - Connection or transaction.
   * @param sandboxId - Sandbox whose runner receives the command.
   * @param body - The answer, naming the request.
   * @returns The stored command, or null when the request was already answered.
   */
  async enqueueAnswer(
    db: DbOrTx,
    sandboxId: string,
    body: Extract<
      NewRunnerCommand,
      { kind: 'session.link_pull_request' | 'session.fail_pull_request' }
    > & { requestId: string },
  ): Promise<RunnerCommand | null> {
    const command = { ...body, commandId: randomUUID() } as RunnerCommand;
    const stored = await db
      .insertInto('runner_commands')
      .values({
        id: command.commandId,
        sandbox_id: sandboxId,
        session_id: command.sessionId,
        kind: command.kind,
        command: JSON.stringify(command),
        error: null,
        acked_at: null,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning('id')
      .executeTakeFirst();
    return stored === undefined ? null : command;
  }

  /**
   * Signals that a sandbox has pending commands.
   *
   * @param sandboxId - Sandbox.
   */
  notify(sandboxId: string): void {
    this.bus.publish('sandbox.commands', { sandboxId });
  }

  /**
   * Lists the pending commands of a sandbox in creation order.
   *
   * @param sandboxId - Sandbox.
   * @returns Pending commands.
   */
  async pending(sandboxId: string): Promise<RunnerCommand[]> {
    const rows = await this.db
      .selectFrom('runner_commands')
      .innerJoin('sandboxes', 'sandboxes.id', 'runner_commands.sandbox_id')
      .select('runner_commands.command')
      .where('runner_commands.sandbox_id', '=', sandboxId)
      .where('runner_commands.status', '=', 'pending')
      .where((eb) =>
        eb.or([
          eb('sandboxes.wake_attempt_id', 'is', null),
          eb.and([
            eb('runner_commands.kind', '=', 'session.attach'),
            eb.or([
              sql<boolean>`runner_commands.command->'recovery' = 'true'::jsonb`,
              eb.and([
                eb('sandboxes.has_shared_sessions', '=', true),
                eb('sandboxes.wake_session_id', '=', eb.ref('runner_commands.session_id')),
              ]),
            ]),
          ]),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb('sandboxes.status', '!=', 'idle_stopping'),
          eb('runner_commands.kind', '=', 'sandbox.sleep'),
        ]),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('session_handoff_requests')
              .select('id')
              .whereRef('resolution_command_id', '=', 'runner_commands.id')
              .whereRef('rotation_generation', '=', 'sandboxes.generation'),
          ),
        ),
      )
      .orderBy('runner_commands.position')
      .execute();
    return rows.map((row) => row.command as RunnerCommand);
  }

  /**
   * Reserves a pending automation prompt before sending it. A sync may retire
   * it up to this point. Once reserved it can be replayed until the runner acks.
   *
   * @param sandboxId - Sandbox whose runner will receive the command.
   * @param commandId - Pending automation command.
   * @returns Whether the command was still pending and can be sent.
   */
  async reserveAutomationPrompt(sandboxId: string, commandId: string): Promise<boolean> {
    const result = await this.db
      .updateTable('runner_commands')
      .set({ first_dispatched_at: sql<Date>`coalesce(first_dispatched_at, now())` })
      .where('id', '=', commandId)
      .where('sandbox_id', '=', sandboxId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Records a runner's ack or rejection. Ignores unknown ids and ids of other sandboxes.
   *
   * @param sandboxId - Sandbox of the runner that answered.
   * @param commandId - Command id.
   * @param error - Rejection message, or null for an ack.
   * @param db - Connection or transaction holding a related lifecycle change.
   * @returns Whether this call settled a pending command.
   */
  async settle(
    sandboxId: string,
    commandId: string,
    error: string | null,
    db: DbOrTx = this.db,
  ): Promise<boolean> {
    const result = await db
      .updateTable('runner_commands')
      .set({
        status: error === null ? 'acked' : 'rejected',
        error,
        acked_at: sql<Date>`now()`,
      })
      .where('id', '=', commandId)
      .where('sandbox_id', '=', sandboxId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Records a runner's ack or rejection, only while the token of its
   * connection still holds (F10).
   *
   * @remarks
   * The tokens of the grant's generation are locked first
   * (`checkRunnerGrant`): the end of the sandbox (a new generation) waits
   * for this write, or refuses it once it has committed.
   *
   * @param grant - The grant of the connection that answered.
   * @param commandId - Command id.
   * @param error - Rejection message, or null for an ack.
   * @returns The refusal when the grant no longer holds (nothing is
   *   recorded), otherwise null.
   */
  settleFromRunner(
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'>,
    commandId: string,
    error: string | null,
  ): Promise<RunnerGrantRefusal | null> {
    return this.db.transaction().execute(async (tx) => {
      const refusal = await checkRunnerGrant(tx, grant, true);
      if (refusal !== null) return refusal;
      await this.settle(grant.sandboxId, commandId, error, tx);
      return null;
    });
  }

  /**
   * Looks up durable settlements in the authenticated sandbox's outbox.
   *
   * @param sandboxId - Sandbox of the runner asking.
   * @param commandIds - Command receipts to reconcile.
   * @returns Requested commands that are already settled, with their sessions.
   */
  settled(sandboxId: string, commandIds: string[]): Promise<{ id: string; session_id: string }[]> {
    return this.db
      .selectFrom('runner_commands')
      .select(['id', 'session_id', 'command'])
      .where('sandbox_id', '=', sandboxId)
      .where('id', 'in', commandIds)
      .where('status', '!=', 'pending')
      .execute()
      .then((rows) =>
        rows.flatMap(({ id, session_id, command }) => {
          const body = command as RunnerCommand;
          const sessions =
            body.kind === 'sandbox.sleep' ? (body.sessionIds ?? [session_id]) : [session_id];
          return sessions.map((sessionId) => ({ id, session_id: sessionId }));
        }),
      );
  }

  /**
   * Retires pending commands after a session ends or loses its runtime.
   *
   * @param db - Connection or transaction.
   * @param sessionId - Session.
   * @param error - Recorded reason the commands will not be delivered.
   */
  async cancelPendingForSession(
    db: DbOrTx,
    sessionId: string,
    error = 'session ended',
  ): Promise<void> {
    await db
      .updateTable('runner_commands')
      .set({ status: 'rejected', error, acked_at: sql<Date>`now()` })
      .where('session_id', '=', sessionId)
      .where('status', '=', 'pending')
      .execute();
  }
}
