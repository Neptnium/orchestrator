import {
  MAX_SCRIPT_COMMAND_LENGTH,
  MAX_SCRIPT_STEP_MINUTES,
  MAX_SCRIPT_STEPS,
  type ScriptStep,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  checkDraft,
  draftMatches,
  dropPosition,
  moveStep,
  newStep,
  toDraft,
  type DraftStep,
} from './script-draft';

/** Two saved Setup steps, as the mockup shows them. */
const saved: ScriptStep[] = [
  { name: null, command: 'pnpm install --frozen-lockfile', timeLimitMinutes: 30, enabled: true },
  { name: 'Checks', command: 'python3 tools/gzctf.py check', timeLimitMinutes: 10, enabled: true },
];

/**
 * A draft step with some fields changed.
 *
 * @param changes - Fields to set.
 * @returns The step.
 */
function step(changes: Partial<DraftStep>): DraftStep {
  return { ...newStep('setup'), command: 'make', ...changes };
}

describe('script drafts', () => {
  it('round-trips saved steps and tells when nothing changed', () => {
    const draft = toDraft(saved, 'setup');
    expect(draft.map((entry) => entry.name)).toEqual(['', 'Checks']);
    expect(checkDraft('setup', draft).steps).toEqual(saved);
    expect(draftMatches(draft, saved)).toBe(true);
    expect(draftMatches([...draft].reverse(), saved)).toBe(false);
    expect(
      draftMatches(
        draft.map((entry) => ({ ...entry, minutes: '31' })),
        saved,
      ),
    ).toBe(false);
  });

  it('gives a new step the phase default time limit', () => {
    expect(newStep('setup').minutes).toBe('30');
    expect(newStep('cleanup').minutes).toBe('5');
    expect(newStep('setup').key).not.toBe(newStep('setup').key);
  });

  it('moves a step, clamping to the list', () => {
    const [a, b, c] = [step({ command: 'a' }), step({ command: 'b' }), step({ command: 'c' })];
    expect(moveStep([a, b, c], 0, 2).map((entry) => entry.command)).toEqual(['b', 'c', 'a']);
    expect(moveStep([a, b, c], 2, 0).map((entry) => entry.command)).toEqual(['c', 'a', 'b']);
    expect(moveStep([a, b, c], 1, 9).map((entry) => entry.command)).toEqual(['a', 'c', 'b']);
  });

  it('drops a dragged step after the steps whose middle is above the pointer', () => {
    const middles = [10, 50, 90];
    expect(dropPosition(5, middles, 1)).toBe(0);
    expect(dropPosition(60, middles, 0)).toBe(1);
    expect(dropPosition(200, middles, 0)).toBe(2);
  });

  it('refuses each per-step limit of the phase on its field', () => {
    const check = checkDraft('cleanup', [
      step({ minutes: String(MAX_SCRIPT_STEP_MINUTES.cleanup + 1) }),
      step({ minutes: 'ten' }),
      step({ command: '   ' }),
      step({ command: 'x'.repeat(MAX_SCRIPT_COMMAND_LENGTH + 1), minutes: '1' }),
      step({ name: 'n'.repeat(101), minutes: '1' }),
    ]);
    expect(check.steps).toBeNull();
    expect(check.stepErrors[0]?.minutes).toBe('1 to 15 minutes');
    expect(check.stepErrors[1]?.minutes).toBe('1 to 15 minutes');
    expect(check.stepErrors[2]?.command).toBe('Command must not be blank');
    expect(check.stepErrors[3]?.command).toBe('At most 4,000 characters');
    expect(check.stepErrors[4]?.name).toBe('At most 100 characters');
  });

  it('refuses enabled steps that last too long together, and ignores disabled ones', () => {
    const long = [step({ minutes: '120' }), step({ minutes: '120' }), step({ minutes: '1' })];
    const refused = checkDraft('setup', long);
    expect(refused.totalMinutes).toBe(241);
    expect(refused.steps).toBeNull();
    expect(refused.listError).toBe('The enabled steps may last 240 minutes in all');
    const disabled = checkDraft('setup', [...long.slice(0, 2), { ...long[2]!, enabled: false }]);
    expect(disabled.totalMinutes).toBe(240);
    expect(disabled.steps).toHaveLength(3);
  });

  it('refuses more steps than a phase holds', () => {
    const many = Array.from({ length: MAX_SCRIPT_STEPS + 1 }, () => step({ minutes: '1' }));
    expect(checkDraft('setup', many).listError).toBe(`At most ${String(MAX_SCRIPT_STEPS)}`);
  });
});
