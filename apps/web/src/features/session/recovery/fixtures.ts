import { AGENT_AUTH_EXPIRED, AgentRecoverySchema, SessionDetailSchema } from '@app/protocol';
import type { FixtureContribution } from '../../../../test/fixtures/v2/contracts';
import { json } from '../../../../test/fixtures/v2/responses';
import { fixtureId } from '../../../../test/fixtures/v2/shared/ids';
import { sessionDetail, workerBySlug } from '../../../../test/fixtures/v2/shared/sessions';
import { makeEvent } from '../../../../test/fixtures';

declare module '../../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    /** Recovery status returned by the mock for the failed turn. */
    recoveryState?: 'owner' | 'collaborator' | 'connected';
  }
}

/** Id of the chat whose account disconnected. */
export const recoverySessionId = fixtureId(92, 80);
/** Matching chat before structured authentication errors. */
export const beforeRecoverySessionId = fixtureId(92, 81);
/** Turn that requires sign-in. */
export const recoveryTurnId = 'auth-turn';
/** Sample personal CLI account owned by the session owner. */
export const recoveryOwnerStatus = AgentRecoverySchema.unwrap().parse({
  label: 'Claude work account',
  ownerName: 'Alex Chen',
  connected: false,
  canRetry: true,
  retryCommandId: null,
  signIn: { agent: 'claude-code', accountId: fixtureId(80, 50), organizationId: null },
});
/** Status shown to a collaborator when the owner needs to reconnect. */
export const recoveryCollaboratorStatus = AgentRecoverySchema.unwrap().parse({
  ...recoveryOwnerStatus,
  signIn: null,
});
/** Status shown after a successful sign-in. */
export const recoveryConnectedStatus = AgentRecoverySchema.unwrap().parse({
  ...recoveryCollaboratorStatus,
  connected: true,
});

const commandId = fixtureId(92, 82);

function session(id: string, code: string | null) {
  const events = [
    makeEvent(1, 'user.message', { commandId, text: 'Summarize the changes in the last commit.' }),
    makeEvent(2, 'turn.started', { turnId: recoveryTurnId, commandId }),
    makeEvent(3, 'agent.error', {
      turnId: recoveryTurnId,
      message: 'Authentication required',
      code,
      fatal: false,
    }),
    makeEvent(4, 'turn.completed', { turnId: recoveryTurnId, stopReason: 'error' }),
  ];
  return {
    status: SessionDetailSchema.parse({
      ...sessionDetail(workerBySlug('star-trails')),
      id,
      name: 'Summarize the last commit',
      title: 'Summarize the last commit',
      driver: 'claude-code',
      lastSeq: events.length,
      canWrite: true,
    }),
    events,
  };
}

export default {
  sessionStreams: () => ({
    [recoverySessionId]: session(recoverySessionId, AGENT_AUTH_EXPIRED),
    [beforeRecoverySessionId]: session(beforeRecoverySessionId, null),
  }),
  samples: [recoveryOwnerStatus, recoveryCollaboratorStatus, recoveryConnectedStatus].map(
    (value) => ({ name: 'agent recovery', schema: AgentRecoverySchema, value }),
  ),
  routes: [
    {
      method: 'GET',
      path: `/api/sessions/${recoverySessionId}/agent-recovery/${recoveryTurnId}`,
      respond: (_request, { recoveryState }) =>
        json(
          200,
          recoveryState === 'connected'
            ? recoveryConnectedStatus
            : recoveryState === 'collaborator'
              ? recoveryCollaboratorStatus
              : recoveryOwnerStatus,
        ),
    },
    {
      method: 'POST',
      path: `/api/sessions/${recoverySessionId}/agent-recovery/${recoveryTurnId}`,
      respond: () => json(202, { commandId: fixtureId(92, 83), mayBeCancelledOnStop: true }),
    },
  ],
} satisfies FixtureContribution;
