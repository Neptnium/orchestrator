import { describe, expect, it } from 'vitest';
import { choosePermissionOption, optionMatchesDecision } from './index.js';

const options = [
  { optionId: 'yes', label: 'Allow', kind: 'allow_once' as const },
  { optionId: 'always', label: 'Always', kind: 'allow_always' as const },
  { optionId: 'no', label: 'Deny', kind: 'reject_once' as const },
];

describe('F05: one authoritative permission choice', () => {
  it('tells whether an option kind agrees with a decision', () => {
    expect(optionMatchesDecision('allow_once', 'allow')).toBe(true);
    expect(optionMatchesDecision('reject_always', 'deny')).toBe(true);
    expect(optionMatchesDecision('allow_always', 'deny')).toBe(false);
    expect(optionMatchesDecision('reject_once', 'allow')).toBe(false);
  });

  it('keeps a consistent explicit choice', () => {
    expect(choosePermissionOption(options, 'allow', 'always')).toEqual({
      decision: 'allow',
      optionId: 'always',
      mismatch: false,
    });
  });

  it('picks the first option of the decided kind when none is given', () => {
    expect(choosePermissionOption(options, 'allow', null)).toEqual({
      decision: 'allow',
      optionId: 'yes',
      mismatch: false,
    });
    expect(choosePermissionOption(options, 'deny', null)).toEqual({
      decision: 'deny',
      optionId: 'no',
      mismatch: false,
    });
  });

  it('resolves a deny carrying an allow option to deny', () => {
    expect(choosePermissionOption(options, 'deny', 'yes')).toEqual({
      decision: 'deny',
      optionId: 'no',
      mismatch: true,
    });
  });

  it('resolves an allow carrying a reject option to deny', () => {
    expect(choosePermissionOption(options, 'allow', 'no')).toEqual({
      decision: 'deny',
      optionId: 'no',
      mismatch: true,
    });
  });

  it('resolves an unknown option to deny', () => {
    expect(choosePermissionOption(options, 'allow', 'missing')).toEqual({
      decision: 'deny',
      optionId: 'no',
      mismatch: true,
    });
  });

  it('denies when an allow is asked but no allow option exists', () => {
    const rejectOnly = [{ optionId: 'no', label: 'Deny', kind: 'reject_once' as const }];
    expect(choosePermissionOption(rejectOnly, 'allow', null)).toEqual({
      decision: 'deny',
      optionId: 'no',
      mismatch: true,
    });
    expect(choosePermissionOption([], 'deny', null)).toEqual({
      decision: 'deny',
      optionId: null,
      mismatch: false,
    });
  });

  it('prefers a one-time option when none is given (no lasting grant by default)', () => {
    // Claude Code's ExitPlanMode request lists mode-raising options first.
    const exitPlan = [
      { optionId: 'exit-plan-auto', kind: 'allow_always' },
      { optionId: 'exit-plan-bypass', kind: 'allow_always' },
      { optionId: 'exit-plan-default', kind: 'allow_once' },
      { optionId: 'reject-always', kind: 'reject_always' },
      { optionId: 'reject', kind: 'reject_once' },
    ] as const;
    expect(choosePermissionOption(exitPlan, 'allow', null)).toEqual({
      decision: 'allow',
      optionId: 'exit-plan-default',
      mismatch: false,
    });
    expect(choosePermissionOption(exitPlan, 'deny', null).optionId).toBe('reject');
    // Without a one-time option, the first of the decided kind is still used.
    expect(choosePermissionOption(exitPlan.slice(0, 2), 'allow', null).optionId).toBe(
      'exit-plan-auto',
    );
  });
});
