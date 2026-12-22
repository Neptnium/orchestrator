import { describe, expect, it } from 'vitest';
import {
  MERGE_RULE_FIELDS,
  MergeRulesSchema,
  organizationMergeRulesPath,
  withMergeRules,
} from './source-control-settings.js';

const ORGANIZATION = '11111111-1111-4111-8111-111111111111';

describe('MergeRulesSchema', () => {
  it('takes the two merge fields, each optional, and nothing else', () => {
    expect(Object.keys(MergeRulesSchema.shape).sort()).toEqual([...MERGE_RULE_FIELDS].sort());
    expect(MergeRulesSchema.parse({})).toEqual({});
    expect(MergeRulesSchema.parse({ requirePullRequestReview: true, approvalsToMerge: 2 })).toEqual(
      { requirePullRequestReview: true, approvalsToMerge: 2 },
    );
    expect(MergeRulesSchema.safeParse({ allowedAgents: ['claude-code'] }).success).toBe(false);
    // The removed approvals per team are refused like any other field.
    expect(
      MergeRulesSchema.safeParse({ teamApprovalsToMerge: { [ORGANIZATION]: 1 } }).success,
    ).toBe(false);
  });

  it('bounds the approvals as the policy does', () => {
    expect(MergeRulesSchema.safeParse({ approvalsToMerge: 11 }).success).toBe(false);
    expect(MergeRulesSchema.safeParse({ approvalsToMerge: -1 }).success).toBe(false);
  });
});

describe('withMergeRules', () => {
  const stored = {
    allowedAgents: ['claude-code' as const],
    maxApprovalMode: 'auto' as const,
    requirePullRequestReview: true,
    approvalsToMerge: 1,
  };

  it('replaces the merge fields and keeps every other field', () => {
    expect(withMergeRules(stored, { approvalsToMerge: 3 })).toEqual({
      allowedAgents: ['claude-code'],
      maxApprovalMode: 'auto',
      approvalsToMerge: 3,
    });
  });

  it('removes the merge fields that are left out, and leaves the input alone', () => {
    expect(withMergeRules(stored, {})).toEqual({
      allowedAgents: ['claude-code'],
      maxApprovalMode: 'auto',
    });
    expect(stored.approvalsToMerge).toBe(1);
  });
});

describe('organizationMergeRulesPath', () => {
  it('names the organization', () => {
    expect(organizationMergeRulesPath(ORGANIZATION)).toBe(
      `/api/organizations/${ORGANIZATION}/merge-rules`,
    );
  });
});
