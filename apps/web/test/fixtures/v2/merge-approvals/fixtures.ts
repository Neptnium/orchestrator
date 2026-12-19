import { PolicySettingsSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { teamDirectory } from '../organizations/teams.ts';

/*
 * The "approvals to merge" policy layers: an organization asking for 1
 * approval, its first team for 2, over instance defaults asking for none.
 * The organization policies route (artifacts fixture) answers them under
 * `approvalsPolicy`.
 */

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Serve the organization policy with approvals to merge (policies page, inheritance card). */
    approvalsPolicy?: boolean;
  }
}

/** Policy settings with approvals to merge on the organization and a team. */
export const approvalsPolicySettings = PolicySettingsSchema.parse({
  policy: { approvalsToMerge: 1, teamApprovalsToMerge: { [teamDirectory.teams[0]!.id]: 2 } },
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
