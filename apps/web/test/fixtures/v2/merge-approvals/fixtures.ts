import { PolicySettingsSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';

/*
 * The "approvals to merge" policy: an organization asking for 1 approval. A
 * project can ask for more in its own settings. The organization policies
 * route (artifacts fixture) answers it under `approvalsPolicy`.
 */

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Serve the organization policy with approvals to merge (policies page, inheritance card). */
    approvalsPolicy?: boolean;
  }
}

/** Policy settings with approvals to merge on the organization. */
export const approvalsPolicySettings = PolicySettingsSchema.parse({
  policy: { approvalsToMerge: 1 },
  instanceDefaults: {},
  affectedProjects: [],
});

export default {
  samples: [
    {
      name: 'approvals policy settings',
      schema: PolicySettingsSchema,
      value: approvalsPolicySettings,
    },
  ],
} satisfies FixtureContribution;
