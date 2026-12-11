import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODES,
  type ApprovalMode,
  choosePermissionOption,
  decideApproval,
  TOOL_KINDS,
  type ToolKind,
} from './index.js';

const ONCE = [
  { optionId: 'yes', kind: 'allow_once' },
  { optionId: 'always', kind: 'allow_always' },
  { optionId: 'no', kind: 'reject_once' },
] as const;

type Expected = 'allow' | 'ask';
type KindKey = ToolKind | 'null';

/** The whole rule, written out: mode × tool kind (or no kind) → outcome. */
const TABLE: Record<ApprovalMode, Record<KindKey, Expected>> = {
  approve_for_me: {
    read: 'allow',
    search: 'allow',
    think: 'allow',
    edit: 'ask',
    move: 'ask',
    delete: 'ask',
    execute: 'ask',
    fetch: 'ask',
    other: 'ask',
    null: 'ask',
  },
  auto: {
    read: 'allow',
    search: 'allow',
    think: 'allow',
    edit: 'allow',
    move: 'allow',
    delete: 'ask',
    execute: 'ask',
    fetch: 'ask',
    other: 'ask',
    null: 'ask',
  },
  auto_approve: {
    read: 'allow',
    search: 'allow',
    think: 'allow',
    edit: 'allow',
    move: 'allow',
    delete: 'allow',
    execute: 'allow',
    fetch: 'allow',
    other: 'allow',
    null: 'allow',
  },
};

describe('decideApproval', () => {
  it('covers every mode and tool kind in the table', () => {
    expect(Object.keys(TABLE).sort()).toEqual([...APPROVAL_MODES].sort());
    for (const mode of APPROVAL_MODES) {
      expect(Object.keys(TABLE[mode]).sort()).toEqual([...TOOL_KINDS, 'null'].sort());
    }
  });

  it.each(
    APPROVAL_MODES.flatMap((mode) =>
      [...TOOL_KINDS, null].map((toolKind) => ({
        mode,
        toolKind,
        expected: TABLE[mode][toolKind ?? 'null'],
      })),
    ),
  )('$mode, kind $toolKind → $expected', ({ mode, toolKind, expected }) => {
    const outcome = decideApproval(mode, { toolKind, options: ONCE });
    expect(outcome.action).toBe(expected);
    if (outcome.action === 'allow') {
      // Always the one-time option, through the shared permission rule.
      expect(outcome.choice).toEqual({ decision: 'allow', optionId: 'yes', mismatch: false });
      expect(outcome.choice).toEqual(choosePermissionOption(ONCE, 'allow', 'yes'));
    }
  });

  it('asks when the request offers no one-time allow option, whatever the mode', () => {
    const lastingOnly = [
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'no', kind: 'reject_once' },
    ] as const;
    const rejectOnly = [{ optionId: 'no', kind: 'reject_once' }] as const;
    for (const mode of APPROVAL_MODES) {
      expect(decideApproval(mode, { toolKind: 'read', options: lastingOnly })).toEqual({
        action: 'ask',
      });
      expect(decideApproval(mode, { toolKind: 'read', options: rejectOnly })).toEqual({
        action: 'ask',
      });
      expect(decideApproval(mode, { toolKind: 'read', options: [] })).toEqual({ action: 'ask' });
    }
  });

  it('picks the one-time option even when a lasting one is listed first', () => {
    // Claude Code lists mode-raising options first when asking to leave plan mode.
    const exitPlan = [
      { optionId: 'exit-plan-auto', kind: 'allow_always' },
      { optionId: 'exit-plan-default', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
    ] as const;
    expect(decideApproval('auto_approve', { toolKind: null, options: exitPlan })).toEqual({
      action: 'allow',
      choice: { decision: 'allow', optionId: 'exit-plan-default', mismatch: false },
    });
  });

  it('never denies on its own', () => {
    for (const mode of APPROVAL_MODES) {
      for (const toolKind of [...TOOL_KINDS, null]) {
        for (const options of [ONCE, [], [{ optionId: 'no', kind: 'reject_once' }] as const]) {
          const outcome = decideApproval(mode, { toolKind, options });
          if (outcome.action === 'allow') expect(outcome.choice.decision).toBe('allow');
        }
      }
    }
  });
});
