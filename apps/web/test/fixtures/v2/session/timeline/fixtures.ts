import type { CommandAccepted } from '@app/protocol';
import type { FixtureContribution } from '../../contracts.ts';
import { error, json } from '../../responses.ts';
import { fixtureId } from '../../shared/ids.ts';
import { fixtureSessionPath } from '../../shared/sessions.ts';
import { sessionEndpoint } from '../route.ts';

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /** Server conflict to return when stopping the simulator task in a timeline shot. */
    taskStopConflict?: string;
  }
}

export default {
  routes: [
    sessionEndpoint('POST', /\/permissions\/.*/, () =>
      json(202, {
        commandId: fixtureId(4, 98),
        mayBeCancelledOnStop: true,
      } satisfies CommandAccepted),
    ),
    {
      method: 'POST',
      path: `/api${fixtureSessionPath('santa-badge')}/tasks/bg-1/stop`,
      respond: (_request, { taskStopConflict }) =>
        taskStopConflict === undefined
          ? json(202, {
              commandId: fixtureId(4, 99),
              mayBeCancelledOnStop: true,
            } satisfies CommandAccepted)
          : error(409, 'Conflict', taskStopConflict),
    },
  ],
} satisfies FixtureContribution;
