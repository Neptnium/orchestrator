import { PolicySettingsSchema, ResourceRequestSchema, SessionDetailSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import {
  deniedResourceRequest,
  emptyTierPolicy,
  legacyResourceRequest,
  pendingResourceRequest,
  RESOURCE_SESSION_ID,
  resourceSession,
  resourceSessionEvents,
  tierPolicy,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /**
     * Serve the organization's policy with every sandbox resource tier set,
     * or with none. The route itself is mocked with the other policy
     * fixtures (`features/artifacts/fixtures.ts`).
     */
    sandboxTiers?: 'set' | 'empty';
  }
}

export default {
  samples: [
    { name: 'tier policy', schema: PolicySettingsSchema, value: tierPolicy },
    { name: 'empty tier policy', schema: PolicySettingsSchema, value: emptyTierPolicy },
    {
      name: 'resource requests',
      schema: ResourceRequestSchema.array(),
      value: [pendingResourceRequest, deniedResourceRequest, legacyResourceRequest],
    },
    { name: 'resource request session', schema: SessionDetailSchema, value: resourceSession },
  ],
  sessionStreams: () => ({
    [RESOURCE_SESSION_ID]: { status: resourceSession, events: resourceSessionEvents },
  }),
} satisfies FixtureContribution;
