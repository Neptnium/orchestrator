import {
  CleanupStepListSchema,
  DEFAULT_SCRIPT_STEP_MINUTES,
  enabledStepMinutes,
  MAX_SCRIPT_STEP_MINUTES,
  SetupStepListSchema,
  type ScriptPhase,
  type ScriptStep,
} from '@app/protocol';
import { issueMessage, type CheckingSchema } from './validation';

/*
 * The Scripts tab's drafts: a phase's steps as the user edits them (text
 * fields, so a half-typed time limit is kept as typed), turned back into
 * protocol steps and checked with the protocol's list schemas, which carry
 * every limit (steps, per-step and total minutes, command and name
 * lengths). Nothing here repeats a limit.
 */

/** A step as edited. */
export interface DraftStep {
  /** Stable key (React key, drag and focus target); not saved. */
  key: string;
  /** Name typed; blank means none ("Step N"). */
  name: string;
  /** Command typed. */
  command: string;
  /** Time limit typed, in minutes. */
  minutes: string;
  /** Whether the step runs. */
  enabled: boolean;
}

/** Messages of a step's fields. */
export interface StepErrors {
  /** Name issue. */
  name?: string;
  /** Command issue. */
  command?: string;
  /** Time limit issue. */
  minutes?: string;
}

/** What {@link checkDraft} found. */
export interface DraftCheck {
  /** The steps to save, or null while one is invalid. */
  steps: ScriptStep[] | null;
  /** Issues per step, by position. */
  stepErrors: StepErrors[];
  /** Issue of the whole list (too many steps, too many minutes), or null. */
  listError: string | null;
  /** Minutes of the enabled steps whose limit reads as a number. */
  totalMinutes: number;
}

/** Counter for the keys of new steps. */
let created = 0;

/**
 * Turns saved steps into drafts.
 *
 * @param steps - A phase's saved steps.
 * @param phase - The phase, for keys that stay the same across renders.
 * @returns The drafts.
 */
export function toDraft(steps: readonly ScriptStep[], phase: ScriptPhase): DraftStep[] {
  return steps.map((step, index) => ({
    key: `${phase}-saved-${String(index)}`,
    name: step.name ?? '',
    command: step.command,
    minutes: String(step.timeLimitMinutes),
    enabled: step.enabled,
  }));
}

/**
 * A new step of a phase: empty command, the phase's default time limit, enabled.
 *
 * @param phase - The phase.
 * @returns The draft.
 */
export function newStep(phase: ScriptPhase): DraftStep {
  created += 1;
  return {
    key: `${phase}-new-${String(created)}`,
    name: '',
    command: '',
    minutes: String(DEFAULT_SCRIPT_STEP_MINUTES[phase]),
    enabled: true,
  };
}

/**
 * Moves a step to another position.
 *
 * @param steps - The drafts.
 * @param from - Position of the step.
 * @param to - Its new position (clamped to the list).
 * @returns The reordered drafts (the same array when nothing moves).
 */
export function moveStep(steps: readonly DraftStep[], from: number, to: number): DraftStep[] {
  const target = Math.max(0, Math.min(steps.length - 1, to));
  const step = steps[from];
  if (step === undefined || target === from) return [...steps];
  const rest = steps.filter((_, index) => index !== from);
  return [...rest.slice(0, target), step, ...rest.slice(target)];
}

/**
 * Where a dragged step lands: after every other step whose middle is above
 * the pointer.
 *
 * @param pointerY - The pointer's vertical position.
 * @param middles - Vertical middle of each step, in list order.
 * @param from - Position of the dragged step.
 * @returns Its new position.
 */
export function dropPosition(pointerY: number, middles: readonly number[], from: number): number {
  return middles.filter((middle, index) => index !== from && middle < pointerY).length;
}

/**
 * Reads a time limit as typed.
 *
 * @param text - The field's text.
 * @returns Whole minutes, or null when it is not a whole number.
 */
function readMinutes(text: string): number | null {
  const trimmed = text.trim();
  return /^\d{1,4}$/.test(trimmed) ? Number(trimmed) : null;
}

/**
 * Checks a phase's drafts with the protocol's list schema.
 *
 * @param phase - The phase.
 * @param draft - The drafts.
 * @returns The steps to save (or null) and the issues to show.
 */
export function checkDraft(phase: ScriptPhase, draft: readonly DraftStep[]): DraftCheck {
  const stepErrors: StepErrors[] = draft.map(() => ({}));
  const max = MAX_SCRIPT_STEP_MINUTES[phase];
  const input = draft.map((step, index) => {
    const minutes = readMinutes(step.minutes);
    if (minutes === null) {
      const errors = stepErrors[index];
      if (errors !== undefined) errors.minutes = `1 to ${String(max)} minutes`;
    }
    return {
      name: step.name.trim() === '' ? null : step.name,
      command: step.command,
      timeLimitMinutes: minutes ?? 0,
      enabled: step.enabled,
    };
  });
  const totalMinutes = enabledStepMinutes(
    input.filter((_, index) => stepErrors[index]?.minutes === undefined),
  );
  const schema = (
    phase === 'setup' ? SetupStepListSchema : CleanupStepListSchema
  ) as CheckingSchema<ScriptStep[]>;
  const result = schema.safeParse(input);
  if (result.success) {
    const invalid = stepErrors.some((errors) => Object.keys(errors).length > 0);
    return { steps: invalid ? null : result.data, stepErrors, listError: null, totalMinutes };
  }
  let listError: string | null = null;
  for (const issue of result.error.issues) {
    const [position, field] = issue.path;
    const errors = typeof position === 'number' ? stepErrors[position] : undefined;
    if (errors === undefined) {
      listError ??= issueMessage(issue, 'a step');
      continue;
    }
    if (field === 'command') errors.command ??= issueMessage(issue, 'a command');
    else if (field === 'name') errors.name ??= issueMessage(issue, 'a name');
    else if (field === 'timeLimitMinutes') errors.minutes ??= `1 to ${String(max)} minutes`;
  }
  return { steps: null, stepErrors, listError, totalMinutes };
}

/**
 * Tells whether drafts hold exactly the saved steps.
 *
 * @param draft - The drafts.
 * @param saved - The saved steps.
 * @returns True when saving would change nothing.
 */
export function draftMatches(draft: readonly DraftStep[], saved: readonly ScriptStep[]): boolean {
  return (
    draft.length === saved.length &&
    draft.every((step, index) => {
      const original = saved[index];
      return (
        original !== undefined &&
        (step.name.trim() === '' ? null : step.name.trim()) === original.name &&
        step.command.trim() === original.command &&
        step.minutes.trim() === String(original.timeLimitMinutes) &&
        step.enabled === original.enabled
      );
    })
  );
}
