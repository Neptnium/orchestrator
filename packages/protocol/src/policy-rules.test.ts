import { describe, expect, it } from 'vitest';
import { OrganizationPolicySchema, type OrganizationPolicy } from './organization-policies.js';
import {
  AGENT_RULE_FIELDS,
  AgentRulesSchema,
  organizationAgentRulesPath,
  organizationPublicLinksPath,
  PUBLIC_LINK_FIELDS,
  PublicLinksSchema,
  withAgentRules,
  withPublicLinks,
} from './policy-rules.js';

const stored: OrganizationPolicy = {
  allowedAgents: ['claude-code'],
  allowedModels: { 'claude-code': ['claude-opus-4-1'] },
  maxApprovalMode: 'auto',
  requireRestrictedEgress: true,
  allowAnonymousArtifactLinks: false,
  approvalsToMerge: 1,
};

describe('AgentRulesSchema', () => {
  it('takes the three fields of what may run, each optional, and nothing else', () => {
    expect(Object.keys(AgentRulesSchema.shape).sort()).toEqual([...AGENT_RULE_FIELDS].sort());
    expect(AgentRulesSchema.parse({})).toEqual({});
    expect(AgentRulesSchema.safeParse({ approvalsToMerge: 1 }).success).toBe(false);
    expect(AgentRulesSchema.safeParse({ allowedAgents: ['not-an-agent'] }).success).toBe(false);
    expect(AgentRulesSchema.safeParse({ maxApprovalMode: 'anything' }).success).toBe(false);
  });
});

describe('PublicLinksSchema', () => {
  it('takes the anonymous links rule only', () => {
    expect(Object.keys(PublicLinksSchema.shape)).toEqual([...PUBLIC_LINK_FIELDS]);
    expect(PublicLinksSchema.parse({ allowAnonymousArtifactLinks: false })).toEqual({
      allowAnonymousArtifactLinks: false,
    });
    expect(PublicLinksSchema.safeParse({ allowedAgents: ['fake'] }).success).toBe(false);
  });
});

describe('withAgentRules and withPublicLinks', () => {
  it('replace their own fields, remove those left out, and keep every other field', () => {
    expect(withAgentRules(stored, { allowedAgents: ['codex'] })).toEqual({
      requireRestrictedEgress: true,
      allowAnonymousArtifactLinks: false,
      approvalsToMerge: 1,
      allowedAgents: ['codex'],
    });
    expect(withPublicLinks(stored, {})).toEqual({
      allowedAgents: ['claude-code'],
      allowedModels: { 'claude-code': ['claude-opus-4-1'] },
      maxApprovalMode: 'auto',
      requireRestrictedEgress: true,
      approvalsToMerge: 1,
    });
  });

  it('give what a full replacement with the same fields gives, once parsed', () => {
    const rules = { allowedAgents: ['fake' as const], maxApprovalMode: 'approve_for_me' as const };
    // In the order the Policies page builds its replacement.
    const full = OrganizationPolicySchema.parse({
      ...rules,
      requireRestrictedEgress: true,
      allowAnonymousArtifactLinks: false,
      approvalsToMerge: 1,
    });
    expect(JSON.stringify(OrganizationPolicySchema.parse(withAgentRules(stored, rules)))).toBe(
      JSON.stringify(full),
    );
  });

  it('build the routes of an organization', () => {
    expect(organizationAgentRulesPath('o1')).toBe('/api/organizations/o1/policies/agents');
    expect(organizationPublicLinksPath('o1')).toBe('/api/organizations/o1/policies/public-links');
  });
});
