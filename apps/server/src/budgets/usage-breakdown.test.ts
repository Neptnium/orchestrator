import { BudgetUsageQuerySchema } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { breakdownOutput } from './usage-breakdown.js';

const query = (input: Record<string, string> = {}) =>
  BudgetUsageQuerySchema.parse({ month: '2026-12', ...input });

describe('breakdownOutput', () => {
  it('skips the sources for an unfiltered scope export, which reads the rollups', () => {
    expect(breakdownOutput(query(), false)).toBeNull();
  });

  it('scans the sources only for the filter choices of the unfiltered scope report', () => {
    expect(breakdownOutput(query(), true)).toBe('facets');
  });

  it('computes filtered scope rows and the other groupings from the sources', () => {
    const project = '00000005-0000-4000-8000-000000000001';
    for (const facets of [true, false]) {
      expect(breakdownOutput(query({ projectId: project }), facets)).toBe('scope');
      expect(breakdownOutput(query({ groupBy: 'model' }), facets)).toBe('model');
      expect(breakdownOutput(query({ groupBy: 'account', accountId: 'none' }), facets)).toBe(
        'account',
      );
    }
  });
});
