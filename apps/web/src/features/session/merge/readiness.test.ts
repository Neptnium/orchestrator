import { describe, expect, it } from 'vitest';
import { mergeOptions } from '../../../../test/fixtures/v2/session/merge/data';
import { APPROVALS_REFRESH_MS, approvalsRefreshMs } from './readiness';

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
