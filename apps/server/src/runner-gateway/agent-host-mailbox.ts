import {
  type HostedHostMessage,
  type HostedSandboxMessage,
  type ServerMessage,
} from '@app/protocol';
import { sql } from 'kysely';
import type { AgentCredentialsService } from '../agent-credentials/agent-credentials.service.js';
import type { Db } from '../db/database.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';

const queueDeadline = sql<Date>`clock_timestamp() + interval '10 seconds'`;
const queueRenewal = sql<Date>`clock_timestamp() + interval '5 seconds'`;
const oldestQueuedTurn = sql<Date>`clock_timestamp() - interval '35 minutes'`;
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
  constructor(
    private readonly db: Db,
    private readonly credentials: AgentCredentialsService,
  ) {}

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
        .where('driver', 'in', ['fake', 'claude-code'])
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
          catalog_ready: false,
          queued_at: now,
          expires_at: queueDeadline,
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
        .select([
          sql<boolean>`expires_at <= ${queueRenewal}`.as('renew_queue'),
          sql<boolean>`queued_at <= ${oldestQueuedTurn}`.as('queue_timed_out'),
        ])
        .where('turn_id', '=', turnId)
        .where('runner_connection_id', '=', connectionId)
        .where('generation', '=', grant.generation)
        .where('expires_at', '>', now)
        .executeTakeFirst();
      if (current === undefined) return reply({ kind: 'failed' });
      const timedOut =
        request.action === 'poll' && current.host_id === null && current.queue_timed_out;
      if (request.action === 'close' || timedOut) {
        await tx.deleteFrom('agent_host_turns').where('session_id', '=', sessionId).execute();
        return reply(
          timedOut ? { kind: 'failed', reason: 'No agent host accepted the turn.' } : current.step,
        );
      }
      if (request.action === 'poll' && current.host_id === null && current.renew_queue) {
        // A live runner keeps its request queued without renewing a host's lease.
        await tx
          .updateTable('agent_host_turns')
          .set({ expires_at: queueDeadline })
          .where('session_id', '=', sessionId)
          .execute();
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
   * @param claudePeer - TLS peer address when experimental Claude is enabled on both ends.
   * @returns The assigned turn or its current tool result.
   */
  async host(hostId: string, request: HostedHostMessage, claudePeer?: string): Promise<HostReply> {
    const claimed = await this.db.transaction().execute(
      async (
        tx,
      ): Promise<{
        reply: HostReply;
        generation?: number;
      }> => {
        const current = tx
          .selectFrom('agent_host_turns as turn')
          .innerJoin('sandboxes as sandbox', 'sandbox.id', 'turn.sandbox_id')
          .innerJoin('sessions as session', 'session.id', 'turn.session_id')
          .selectAll('turn')
          .select([
            'session.driver as driver',
            'session.model as model',
            'session.role',
            'session.agent_instructions',
            'sandbox.runner_capabilities',
          ])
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
          if (owned !== undefined) return { reply: inactive };
          const turn = await current
            .where('turn.host_id', 'is', null)
            .where('turn.queued_at', '>', oldestQueuedTurn)
            .where(
              'session.driver',
              'in',
              request.claude && claudePeer ? ['fake', 'claude-code'] : ['fake'],
            )
            .orderBy('turn.queued_at')
            .limit(1)
            .skipLocked()
            .executeTakeFirst();
          if (turn === undefined) return { reply: inactive };
          await tx
            .updateTable('agent_host_turns')
            .set({ host_id: hostId, expires_at: leaseDeadline, prompt: '', checkpoint: null })
            .where('session_id', '=', turn.session_id)
            .execute();
          return {
            generation: turn.generation,
            reply: {
              ...inactive,
              active: true,
              turn: {
                sessionId: turn.session_id,
                turnId: turn.turn_id,
                sandboxId: turn.sandbox_id,
                text: turn.prompt,
                checkpoint: turn.checkpoint,
                driver: turn.driver === 'claude-code' ? 'claude-code' : 'fake',
                model: turn.model,
                ...(turn.driver === 'claude-code'
                  ? {
                      instructions: {
                        role: turn.role,
                        markdown: turn.agent_instructions,
                        workers: turn.runner_capabilities.includes('orchestrator.tools'),
                      },
                    }
                  : {}),
              },
            },
          };
        }
        const turn = await current
          .where('turn.host_id', '=', hostId)
          .where('turn.session_id', '=', request.sessionId)
          .where('turn.turn_id', '=', request.turnId)
          .executeTakeFirst();
        if (turn === undefined) return { reply: inactive };

        if (request.action === 'ready' && (turn.driver !== 'claude-code' || turn.step !== null)) {
          return { reply: inactive };
        }
        if (
          request.action === 'step' &&
          (turn.step !== null ||
            (turn.driver === 'claude-code' &&
              !turn.catalog_ready &&
              request.step.kind !== 'failed'))
        ) {
          return { reply: inactive };
        }
        await tx
          .updateTable('agent_host_turns')
          .set({
            expires_at: leaseDeadline,
            ...(request.action === 'ready' && { catalog_ready: true }),
            ...(request.action === 'step' && { step: JSON.stringify(request.step), answer: null }),
          })
          .where('session_id', '=', turn.session_id)
          .execute();
        return {
          reply: {
            ...inactive,
            active: true,
            answer: request.action === 'poll' ? turn.answer : null,
          },
        };
      },
    );
    const turn = claimed.reply.turn;
    if (turn?.driver !== 'claude-code') return claimed.reply;
    if (claudePeer === undefined || claimed.generation === undefined) return inactive;
    const credential = await this.credentials.forHostedClaude({
      api: 'anthropic',
      sessionId: turn.sessionId,
      sandboxId: turn.sandboxId,
      generation: claimed.generation,
      peerAddress: claudePeer,
      hostLease: { hostId, turnId: turn.turnId },
    });
    if (credential === null) {
      await this.host(hostId, {
        action: 'step',
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        step: {
          kind: 'failed',
          reason: 'Hosted Claude requires an available Anthropic model gateway route.',
        },
      });
      return inactive;
    }
    return { ...claimed.reply, credential };
  }

  /** Drops expired mailboxes without ever replaying a claimed tool. */
  async sweep(): Promise<void> {
    await this.db.deleteFrom('agent_host_turns').where('expires_at', '<=', now).execute();
  }
}
