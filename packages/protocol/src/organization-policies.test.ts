import { describe, expect, it } from 'vitest';
import {
  effectiveApprovalsToMerge,
  MAX_APPROVALS_TO_MERGE,
  OrganizationPolicySchema,
  type PolicyLayers,
} from './organization-policies.js';

const RED = { id: '00000000-0000-4000-8000-000000000001', name: 'Red team' };
const BLUE = { id: '00000000-0000-4000-8000-000000000002', name: 'Blue team' };

function layers(instance: number | undefined, organization: Record<string, unknown>): PolicyLayers {
  return [
    {
      scope: 'instance',
      policy: OrganizationPolicySchema.parse(
        instance === undefined ? {} : { approvalsToMerge: instance },
      ),
    },
    { scope: 'organization', policy: OrganizationPolicySchema.parse(organization) },
  ];
}

describe('approvals to merge', () => {
  it('needs none when no layer sets a number', () => {
    expect(effectiveApprovalsToMerge(layers(undefined, {}), [], null)).toEqual({
      required: 0,
      sources: [],
    });
  });

  it('lets a team tighten the organization, never loosen it', () => {
    const policy = { approvalsToMerge: 1, teamApprovalsToMerge: { [RED.id]: 2, [BLUE.id]: 0 } };
    expect(effectiveApprovalsToMerge(layers(undefined, policy), [RED], null)).toEqual({
      required: 2,
      sources: [
        { scope: 'organization', name: null, approvals: 1 },
        { scope: 'team', name: 'Red team', approvals: 2 },
      ],
    });
    // A team asking for fewer leaves the organization's number.
    expect(effectiveApprovalsToMerge(layers(undefined, policy), [BLUE], null).required).toBe(1);
    // Only the teams granted on the project apply.
    expect(effectiveApprovalsToMerge(layers(undefined, policy), [], null).required).toBe(1);
  });

  it('lets a project tighten, never loosen, and the organization never loosen the instance', () => {
    expect(effectiveApprovalsToMerge(layers(2, { approvalsToMerge: 1 }), [], 0).required).toBe(2);
    expect(effectiveApprovalsToMerge(layers(1, { approvalsToMerge: 0 }), [], 3).required).toBe(3);
  });

  it('accepts 0 to 10 approvals and team entries keyed by team id', () => {
    expect(
      OrganizationPolicySchema.safeParse({ approvalsToMerge: MAX_APPROVALS_TO_MERGE }).success,
    ).toBe(true);
    expect(OrganizationPolicySchema.safeParse({ approvalsToMerge: 11 }).success).toBe(false);
    expect(OrganizationPolicySchema.safeParse({ approvalsToMerge: -1 }).success).toBe(false);
    expect(
      OrganizationPolicySchema.safeParse({ teamApprovalsToMerge: { 'not-an-id': 1 } }).success,
    ).toBe(false);
  });
});
