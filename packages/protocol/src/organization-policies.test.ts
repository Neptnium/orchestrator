import { describe, expect, it } from 'vitest';
import {
  effectiveApprovalsToMerge,
  MAX_APPROVALS_TO_MERGE,
  OrganizationPolicySchema,
  type PolicyLayers,
  RETIRED_POLICY_FIELDS,
  StoredOrganizationPolicySchema,
} from './organization-policies.js';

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
    expect(effectiveApprovalsToMerge(layers(undefined, {}), null)).toEqual({
      required: 0,
      sources: [],
    });
  });

  it('is the larger of the organization and the project, with where each number comes from', () => {
    expect(effectiveApprovalsToMerge(layers(undefined, { approvalsToMerge: 1 }), 2)).toEqual({
      required: 2,
      sources: [
        { scope: 'organization', name: null, approvals: 1 },
        { scope: 'project', name: null, approvals: 2 },
      ],
    });
  });

  it('lets a project tighten, never loosen, and the organization never loosen the instance', () => {
    expect(effectiveApprovalsToMerge(layers(2, { approvalsToMerge: 1 }), 0).required).toBe(2);
    expect(effectiveApprovalsToMerge(layers(1, { approvalsToMerge: 0 }), 3).required).toBe(3);
  });

  it('accepts 0 to 10 approvals', () => {
    expect(
      OrganizationPolicySchema.safeParse({ approvalsToMerge: MAX_APPROVALS_TO_MERGE }).success,
    ).toBe(true);
    expect(OrganizationPolicySchema.safeParse({ approvalsToMerge: 11 }).success).toBe(false);
    expect(OrganizationPolicySchema.safeParse({ approvalsToMerge: -1 }).success).toBe(false);
  });

  it('refuses the removed approvals per team in a request, and drops them from a stored policy', () => {
    const team = '00000000-0000-4000-8000-000000000001';
    const stored = { approvalsToMerge: 1, teamApprovalsToMerge: { [team]: 2 } };
    expect(OrganizationPolicySchema.safeParse(stored).success).toBe(false);
    expect(RETIRED_POLICY_FIELDS).toContain('teamApprovalsToMerge');
    expect(StoredOrganizationPolicySchema.parse(stored)).toEqual({ approvalsToMerge: 1 });
  });
});
