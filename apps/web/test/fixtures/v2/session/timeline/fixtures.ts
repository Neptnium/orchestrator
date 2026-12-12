import type { CommandAccepted } from '@app/protocol';
import type { FixtureContribution } from '../../contracts.ts';
import { json } from '../../responses.ts';
import { fixtureId } from '../../shared/ids.ts';
import { sessionEndpoint } from '../route.ts';

export default {
  routes: [
    sessionEndpoint('POST', /\/permissions\/.*/, () =>
      json(202, { commandId: fixtureId(4, 98) } satisfies CommandAccepted),
    ),
  ],
} satisfies FixtureContribution;
