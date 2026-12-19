import { PolicySettingsSchema, ResourceRequestSchema, SessionDetailSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { json } from '../responses.ts';
import {
  deniedResourceRequest,
  instanceEmptyPolicy,
  instanceTierPolicy,
  legacyResourceRequest,
  pendingResourceRequest,
  RESOURCE_SESSION_ID,
  resourceSession,
  resourceSessionEvents,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Serve the instance policy with no sandbox resource tiers set. */
    emptySandboxTiers?: boolean;
  }
}

export default {
  samples: [
    { name: 'instance tier policy', schema: PolicySettingsSchema, value: instanceTierPolicy },
    { name: 'instance empty policy', schema: PolicySettingsSchema, value: instanceEmptyPolicy },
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
  routes: [
    {
      method: 'GET',
      path: '/api/settings/policy-defaults',
      respond: (_request, { emptySandboxTiers }) =>
        json(200, emptySandboxTiers === true ? instanceEmptyPolicy : instanceTierPolicy),
    },
    {
      method: 'PUT',
      path: '/api/settings/policy-defaults',
      respond: ({ body }) => json(200, { ...instanceTierPolicy, policy: body }),
    },
  ],
} satisfies FixtureContribution;
