import {
  type HostedHostMessage,
  type HostedSandboxMessage,
  type ServerMessage,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';

const claimDeadline = sql<Date>`clock_timestamp() + interval '10 seconds'`;
const leaseDeadline = sql<Date>`clock_timestamp() + interval '5 seconds'`;
const now = sql<Date>`clock_timestamp()`;

type SandboxReply = Extract<ServerMessage, { type: 'agent_host.sandbox_reply' }>;
type HostReply = Extract<ServerMessage, { type: 'agent_host.host_reply' }>;

const inactive: HostReply = {
  type: 'agent_host.host_reply',
  turn: null,
  answer: null,
  active: false,
};

/**
 * Relays one in-flight step per hosted turn across gateways. A host lease
 * cannot be reassigned: tool side effects may already have taken place.
 */
export class AgentHostMailbox {
  constructor(private readonly db: Db) {}

  /**
   * Exchanges a sandbox runner frame for the next step from its session's host.
   *
   * @param grant - The authenticated runner connection's generation and scopes.
   * @param request - The runner's bounded frame.
   * @returns The step, or a terminal failure when the turn no longer belongs to the runner.
   */
  sandbox(grant: RunnerGrant, request: HostedSandboxMessage): Promise<SandboxReply> {
    const { sessionId, turnId } = request;
    const reply = (step: SandboxReply['step']): SandboxReply => ({
      type: 'agent_host.sandbox_reply',
      sessionId,
      turnId,
      step,
    });
    const connectionId = grant.connectionId;
    if (!grant.scopes.includes('agent_host') || connectionId === undefined) {
      return Promise.resolve(reply({ kind: 'failed' }));
    }
    return this.db.transaction().execute(async (tx) => {
      if ((await checkRunnerGrant(tx, grant, true)) !== null) return reply({ kind: 'failed' });
      const session = await tx
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', grant.sandboxId)
        .where('driver', '=', 'fake')
        .where('agent_execution_mode', '=', 'agent_host')
        .forKeyShare()
        .executeTakeFirst();
      if (session === undefined) return reply({ kind: 'failed' });
      const mailbox = tx
        .selectFrom('agent_host_turns')
        .selectAll()
        .where('session_id', '=', sessionId)
        .forUpdate();
      if (request.action === 'start') {
        const previous = await mailbox.executeTakeFirst();
        if (previous?.turn_id === turnId && previous.runner_connection_id === connectionId) {
          return reply(previous.step);
        }
        const data = {
          turn_id: turnId,
          sandbox_id: grant.sandboxId,
          runner_connection_id: connectionId,
          generation: grant.generation,
          prompt: request.text,
          checkpoint: request.checkpoint,
          host_id: null,
          expires_at: claimDeadline,
          step: null,
          answer: null,
        };
        await tx
          .insertInto('agent_host_turns')
          .values({ session_id: sessionId, ...data })
          .onConflict((conflict) => conflict.column('session_id').doUpdateSet(data))
          .execute();
        return reply(null);
      }
      const current = await mailbox
        .where('turn_id', '=', turnId)
        .where('runner_connection_id', '=', connectionId)
        .where('generation', '=', grant.generation)
        .where('expires_at', '>', now)
        .executeTakeFirst();
      if (current === undefined) return reply({ kind: 'failed' });
      if (request.action === 'close') {
        await tx.deleteFrom('agent_host_turns').where('session_id', '=', sessionId).execute();
      }
      if (
        request.action === 'answer' &&
        current.step?.kind === 'tool' &&
        current.step.callId === request.answer.callId
      ) {
        await tx
          .updateTable('agent_host_turns')
          .set({ step: null, answer: JSON.stringify(request.answer) })
          .where('session_id', '=', sessionId)
          .execute();
        return reply(null);
      }
      return reply(current.step);
    });
  }

  /**
   * Claims an unstarted turn or exchanges a frame for an already leased turn.
   *
   * @param hostId - Id of the authenticated WebSocket, assigned by this gateway.
   * @param request - The host's bounded frame.
   * @returns The assigned turn or its current tool result.
   */
  host(hostId: string, request: HostedHostMessage): Promise<HostReply> {
    return this.db.transaction().execute(async (tx) => {
      const current = tx
        .selectFrom('agent_host_turns as turn')
        .innerJoin('sandboxes as sandbox', 'sandbox.id', 'turn.sandbox_id')
        .innerJoin('sessions as session', 'session.id', 'turn.session_id')
        .selectAll('turn')
        .whereRef('turn.generation', '=', 'sandbox.generation')
        .whereRef('turn.runner_connection_id', '=', 'sandbox.runner_connection_id')
        .whereRef('turn.sandbox_id', '=', 'session.sandbox_id')
        .where('sandbox.status', '=', 'running')
        .where('sandbox.runner_connected', '=', true)
        .where('turn.expires_at', '>', now)
        .forUpdate('turn');
      if (request.action === 'claim') {
        const owned = await tx
          .selectFrom('agent_host_turns')
          .select('session_id')
          .where('host_id', '=', hostId)
          .where('expires_at', '>', now)
          .executeTakeFirst();
        if (owned !== undefined) return inactive;
        const turn = await current
          .where('turn.host_id', 'is', null)
          .orderBy('turn.expires_at')
          .limit(1)
          .skipLocked()
          .executeTakeFirst();
        if (turn === undefined) return inactive;
        await tx
          .updateTable('agent_host_turns')
          .set({ host_id: hostId, expires_at: leaseDeadline, prompt: '', checkpoint: null })
          .where('session_id', '=', turn.session_id)
          .execute();
        return {
          ...inactive,
          active: true,
          turn: {
            sessionId: turn.session_id,
            turnId: turn.turn_id,
            sandboxId: turn.sandbox_id,
            text: turn.prompt,
            checkpoint: turn.checkpoint,
          },
        };
      }
      const turn = await current
        .where('turn.host_id', '=', hostId)
        .where('turn.session_id', '=', request.sessionId)
        .where('turn.turn_id', '=', request.turnId)
        .executeTakeFirst();
      if (turn === undefined) return inactive;

      if (request.action === 'step' && turn.step !== null) {
        return inactive;
      }
      await tx
        .updateTable('agent_host_turns')
        .set({
          expires_at: leaseDeadline,
          ...(request.action === 'step' && { step: JSON.stringify(request.step), answer: null }),
        })
        .where('session_id', '=', turn.session_id)
        .execute();
      return { ...inactive, active: true, answer: request.action === 'poll' ? turn.answer : null };
    });
  }

  /** Drops expired mailboxes without ever replaying a claimed tool. */
  async sweep(): Promise<void> {
    await this.db.deleteFrom('agent_host_turns').where('expires_at', '<=', now).execute();
  }
}
