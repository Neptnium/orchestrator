import { describe, expect, it } from 'vitest';
import { mergeOptions } from '../../../../test/fixtures/v2/session/merge/data';
import { APPROVALS_REFRESH_MS, approvalsRefreshMs, approvalsState } from './readiness';

describe('approvalsRefreshMs', () => {
  it('asks again while the approvals hold the merge, so a lowered requirement unblocks it', () => {
    expect(approvalsRefreshMs(mergeOptions['needs-approvals'])).toBe(APPROVALS_REFRESH_MS);
  });

  it('stays quiet when nothing holds the merge, or before the first answer', () => {
    expect(approvalsRefreshMs(mergeOptions['enough-approvals'])).toBe(false);
    expect(approvalsRefreshMs(mergeOptions.writer)).toBe(false);
    expect(approvalsRefreshMs(undefined)).toBe(false);
  });
});

describe('approvalsState', () => {
  it('names the layer that asks for the most', () => {
    const approvals = mergeOptions['needs-approvals'].approvals!;
    expect(approvalsState(approvals, approvals.headSha ?? '').line).toBe(
      '1 of 2 approvals · set by the project',
    );
  });

  it('reads the team layer an older server still sends, without its name', () => {
    const approvals = mergeOptions['needs-approvals'].approvals!;
    const older = {
      ...approvals,
      sources: approvals.sources.map((source) =>
        source.scope === 'project'
          ? { ...source, scope: 'team' as const, name: 'Platform' }
          : source,
      ),
    };
    expect(approvalsState(older, approvals.headSha ?? '').line).toBe(
      '1 of 2 approvals · set by the team',
    );
  });
});
