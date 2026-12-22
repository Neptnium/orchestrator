import { z } from 'zod';
import { type OrganizationPolicy, OrganizationPolicySchema } from './organization-policies.js';

/*
 * The merge rules of an organization, as the Source control settings page
 * edits them: three fields of the organization's policy, saved on their own
 * so a save never writes back the rest of the policy as the browser last
 * read it.
 */

/** The fields of the organization's policy that are its merge rules. */
export const MERGE_RULE_FIELDS = [
  'requirePullRequestReview',
  'approvalsToMerge',
  'teamApprovalsToMerge',
] as const;

/**
 * Schema of the merge rules of an organization: whether worker pull requests
 * need a review, the approvals every merge needs, and the approvals per
 * team. A field left out is removed from the policy (it adds no rule).
 */
export const MergeRulesSchema = OrganizationPolicySchema.pick({
  requirePullRequestReview: true,
  approvalsToMerge: true,
  teamApprovalsToMerge: true,
});

/** The merge rules of an organization, see {@link MergeRulesSchema}. */
export type MergeRules = z.infer<typeof MergeRulesSchema>;

/** Route of the merge rules of an organization (`PUT`). */
export const ORGANIZATION_MERGE_RULES_ROUTE = '/api/organizations/:id/merge-rules';

/**
 * Builds the path of the merge rules of an organization.
 *
 * @param organizationId - The organization.
 * @returns `/api/organizations/<id>/merge-rules`.
 */
export function organizationMergeRulesPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/merge-rules`;
}

/**
 * Replaces the merge rules of a policy and nothing else.
 *
 * @param policy - The policy as it is stored now.
 * @param rules - The merge rules to save; a field left out is removed.
 * @returns The policy with these three fields replaced and every other
 *   field as it was.
 */
export function withMergeRules(policy: OrganizationPolicy, rules: MergeRules): OrganizationPolicy {
  const merge: ReadonlySet<string> = new Set(MERGE_RULE_FIELDS);
  const others = Object.fromEntries(
    Object.entries(policy).filter(([field]) => !merge.has(field)),
  ) as OrganizationPolicy;
  return { ...others, ...rules };
}
