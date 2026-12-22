import { z } from 'zod';
import { type OrganizationPolicy, OrganizationPolicySchema } from './organization-policies.js';

/*
 * Two subjects of the organization's policy, each saved by its own settings
 * page on its own route: what may run (Settings › Agents and models) and
 * public links (Settings › Data). A save replaces the subject's fields in
 * the stored policy and keeps every other field, so it never writes back the
 * rest of the policy as the browser last read it.
 */

/** The fields of the organization's policy that say what may run. */
export const AGENT_RULE_FIELDS = ['allowedAgents', 'allowedModels', 'maxApprovalMode'] as const;

/**
 * Schema of what may run in an organization's sessions: the agents allowed,
 * the models allowed per agent, and the most permissive approval mode. A
 * field left out is removed from the policy (it adds no limit). Validation is
 * the policy's own.
 */
export const AgentRulesSchema = OrganizationPolicySchema.pick({
  allowedAgents: true,
  allowedModels: true,
  maxApprovalMode: true,
});

/** What may run in an organization's sessions, see {@link AgentRulesSchema}. */
export type AgentRules = z.infer<typeof AgentRulesSchema>;

/** Route of what may run in an organization's sessions (`PUT`). */
export const ORGANIZATION_AGENT_RULES_ROUTE = '/api/organizations/:id/policies/agents';

/**
 * Builds the path of what may run in an organization's sessions.
 *
 * @param organizationId - The organization.
 * @returns `/api/organizations/<id>/policies/agents`.
 */
export function organizationAgentRulesPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies/agents`;
}

/** The fields of the organization's policy about public links. */
export const PUBLIC_LINK_FIELDS = ['allowAnonymousArtifactLinks'] as const;

/**
 * Schema of the public link rules of an organization: whether artifacts may
 * be shared with a link that opens without signing in. Left out, they may;
 * `false` blocks them. Only an organization owner changes it.
 */
export const PublicLinksSchema = OrganizationPolicySchema.pick({
  allowAnonymousArtifactLinks: true,
});

/** The public link rules of an organization, see {@link PublicLinksSchema}. */
export type PublicLinks = z.infer<typeof PublicLinksSchema>;

/** Route of the public link rules of an organization (`PUT`). */
export const ORGANIZATION_PUBLIC_LINKS_ROUTE = '/api/organizations/:id/policies/public-links';

/**
 * Builds the path of the public link rules of an organization.
 *
 * @param organizationId - The organization.
 * @returns `/api/organizations/<id>/policies/public-links`.
 */
export function organizationPublicLinksPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies/public-links`;
}

/**
 * Replaces some fields of a policy and nothing else.
 *
 * @param policy - The policy as it is stored now.
 * @param fields - The fields the subject owns.
 * @param values - Their new values; a field left out is removed.
 * @returns The policy with these fields replaced.
 */
function withFields(
  policy: OrganizationPolicy,
  fields: readonly string[],
  values: OrganizationPolicy,
): OrganizationPolicy {
  const owned: ReadonlySet<string> = new Set(fields);
  const others = Object.fromEntries(
    Object.entries(policy).filter(([field]) => !owned.has(field)),
  ) as OrganizationPolicy;
  return { ...others, ...values };
}

/**
 * Replaces what may run in a policy and nothing else.
 *
 * @param policy - The policy as it is stored now.
 * @param rules - What may run; a field left out is removed.
 * @returns The policy with the {@link AGENT_RULE_FIELDS} replaced and every
 *   other field as it was.
 */
export function withAgentRules(policy: OrganizationPolicy, rules: AgentRules): OrganizationPolicy {
  return withFields(policy, AGENT_RULE_FIELDS, rules);
}

/**
 * Replaces the public link rules of a policy and nothing else.
 *
 * @param policy - The policy as it is stored now.
 * @param rules - The public link rules; a field left out is removed.
 * @returns The policy with the {@link PUBLIC_LINK_FIELDS} replaced and every
 *   other field as it was.
 */
export function withPublicLinks(
  policy: OrganizationPolicy,
  rules: PublicLinks,
): OrganizationPolicy {
  return withFields(policy, PUBLIC_LINK_FIELDS, rules);
}
