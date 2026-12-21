import {
  AgentDriverIdSchema,
  isTerminalSessionStatus,
  RecoveryBranchStateSchema,
  RunnerCommandSchema,
  type RunnerMessage,
} from '@app/protocol';
import type { Db, Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import type { EventLogService } from '../events/event-log.service.js';
import type { JobsService } from '../jobs/jobs.service.js';
import { readRestartContext } from '../orchestrator/restart-context.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import type { CommandsService } from '../sessions/commands.service.js';
import { openHandoff } from '../sessions/handoff/fence.js';
import { recoverHandoffCommands } from '../sessions/handoff/recovery.js';
import { agentOptionsField } from '../sessions/agent-options.js';

const WORKSPACE_UNAVAILABLE =
  'The runner lost its buffer and could not verify the sandbox workspace. Saved history is available. Start or restart a session to continue.';

/** Durable services used to reconcile a lost runner buffer. */
export interface RecoveryServices {
  db: Db;
  eventLog: EventLogService;
  commands: CommandsService;
  jobs: JobsService;
}

const superseded = new Error('Runner superseded during session recovery');

/**
 * Reconciles missing buffers after previous writers have settled, before sending welcome.
 *
 * @param services - Services that persist events, commands and cleanup.
 * @param grant - Authenticated connection's current sandbox generation.
 * @param hello - The runner's inventory of buffers and prepared workspaces.
 * @param isCurrent - Connection fence.
 * @returns Committed session ids whose history changed.
 */
export async function recoverSessions(
  services: RecoveryServices,
  grant: RunnerGrant,
  hello: Extract<RunnerMessage, { type: 'hello' }>,
  isCurrent: () => boolean,
): Promise<string[]> {
  const local = new Map(hello.sessions.map(({ sessionId, lastSeq }) => [sessionId, lastSeq]));
  const workspaces = new Set(hello.recoveryWorkspaces);
  try {
    return await services.db.transaction().execute(async (tx) => {
      if (!isCurrent() || (await checkRunnerGrant(tx, grant, true)) !== null) return [];
      const sessions = await tx
        .selectFrom('sessions')
        .selectAll()
        .where('sandbox_id', '=', grant.sandboxId)
        .orderBy('id')
        .forUpdate()
        .execute();
      const changed: string[] = [];
      for (const session of sessions) {
        if (isTerminalSessionStatus(session.status) || session.status === 'stopping') continue;
        const seq = local.get(session.id);
        if (seq !== undefined && seq >= session.last_seq) continue;
        if (
          await recoverSession(services, tx, grant.sandboxId, session, workspaces.has(session.id))
        ) {
          changed.push(session.id);
        }
      }
      if (!isCurrent()) throw superseded;
      return changed;
    });
  } catch (error) {
    if (error === superseded) return [];
    throw error;
  }
}

async function recoverSession(
  { eventLog, commands, jobs }: RecoveryServices,
  tx: Tx,
  sandboxId: string,
  session: SessionRow,
  workspace: boolean,
): Promise<boolean> {
  const { id, last_seq: lastStoredSeq } = session;
  // A concurrent Stop owns the terminal transition and must never be cancelled.
  if ((await commands.findDetach(tx, id)) !== undefined) return false;
  const previous = await tx
    .selectFrom('runner_commands')
    .select(['command', 'status'])
    .where('sandbox_id', '=', sandboxId)
    .where('session_id', '=', id)
    .where('kind', '=', 'session.attach')
    .orderBy('position', 'desc')
    .executeTakeFirst();
  const attach = RunnerCommandSchema.safeParse(previous?.command);
  if (!attach.success || attach.data.kind !== 'session.attach') return false;

  if (
    previous?.status === 'pending' &&
    attach.data.nextSeq === lastStoredSeq + 1 &&
    (attach.data.recovery ? workspace : !workspace)
  ) {
    // A brand new attach, or a recovery committed before its command arrived.
    return false;
  }
  await commands.cancelPendingForSession(tx, id, 'runner buffer lost');
  if (!workspace) {
    await eventLog.appendServerEvent(tx, id, {
      type: 'session.history_incomplete',
      payload: { reason: 'runner_buffer_lost', lastStoredSeq, message: WORKSPACE_UNAVAILABLE },
    });
    await eventLog.appendServerEvent(tx, id, {
      type: 'session.failed',
      payload: { reason: 'workspace_unavailable', message: WORKSPACE_UNAVAILABLE },
    });
    await jobs.send(
      'sandbox.stop',
      { sandboxId, sessionId: id, reason: 'workspace_unavailable' },
      { db: tx, singletonKey: `stop:${id}` },
    );
    return true;
  }

  const marker = await eventLog.appendServerEvent(tx, id, {
    type: 'session.recovering',
    payload: {
      lastStoredSeq,
      message:
        'The runner lost its buffer. Saved history and the workspace remain available. The agent starts a new conversation. Resend any unfinished prompts.',
    },
  });
  const {
    commandId: _commandId,
    conversationContext: _oldContext,
    handoffPauseId: _oldPause,
    recoveryBranch: _oldBranch,
    agentOptions: _oldOptions,
    ...body
  } = attach.data;
  const branch =
    session.branch === null
      ? undefined
      : await tx
          .selectFrom('session_branches')
          .select([
            'branch',
            'base_branch as baseBranch',
            'base_commit as baseCommit',
            'head_commit as headCommit',
          ])
          .where('session_id', '=', id)
          .where('branch', '=', session.branch)
          .executeTakeFirst();
  const recoveryBranch = RecoveryBranchStateSchema.safeParse(branch);
  const conversationContext =
    session.role === 'orchestrator' ? await readRestartContext(tx, id) : undefined;
  const handoff = await openHandoff(tx, id);
  await commands.enqueue(tx, sandboxId, {
    ...body,
    driver: AgentDriverIdSchema.parse(session.driver),
    ...(handoff === undefined ? {} : { handoffPauseId: handoff.id }),
    model: session.model,
    effort: session.effort,
    approvalMode: session.approval_mode,
    ...agentOptionsField(session.agent_options),
    ...(conversationContext === undefined ? {} : { conversationContext }),
    ...(recoveryBranch.success ? { recoveryBranch: recoveryBranch.data } : {}),
    nextSeq: (marker?.seq ?? lastStoredSeq) + 1,
    recovery: true,
  });
  if (handoff !== undefined) await recoverHandoffCommands(tx, commands, sandboxId, handoff);
  return true;
}
