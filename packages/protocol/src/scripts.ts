import { z } from 'zod';
import { IdSchema } from './common.js';
import type { SessionEvent } from './events.js';

/*
 * Scripts: shell commands the runner runs in a session's workspace that the
 * agent did not ask for. The project's Setup steps run before the agent
 * starts, its Cleanup steps when the session stops, and a command cue when
 * the user runs it (see `cues.ts`). Every run is recorded by the same two
 * events, `script.started` and `script.finished`, so the timeline shows them
 * all as one kind of block. See docs/protocol.md, "Scripts".
 */

/**
 * When a project's script steps run.
 *
 * @remarks
 * `setup`: once per workspace, after the runner cloned the repository and
 * checked out the session's branch, before the agent starts. `cleanup`:
 * when the session is detached (stopped), after the agent closed and before
 * `session.detached`.
 */
export const SCRIPT_PHASES = ['setup', 'cleanup'] as const;

/** Schema of a script phase. */
export const ScriptPhaseSchema = z.enum(SCRIPT_PHASES);

/** A script phase, see {@link SCRIPT_PHASES}. */
export type ScriptPhase = z.infer<typeof ScriptPhaseSchema>;

/** Labels of the phases, as the segmented control of the Scripts tab shows them. */
export const SCRIPT_PHASE_LABELS: Readonly<Record<ScriptPhase, string>> = {
  setup: 'Setup',
  cleanup: 'Cleanup',
};

/** Most steps one phase holds. */
export const MAX_SCRIPT_STEPS = 20;

/** Longest command of a step or a command cue, in characters. */
export const MAX_SCRIPT_COMMAND_LENGTH = 4000;

/** Longest step name, in characters. */
export const MAX_SCRIPT_STEP_NAME_LENGTH = 100;

/** Longest title of a script run (a step name, "Step 3", or a cue name), in characters. */
export const MAX_SCRIPT_TITLE_LENGTH = 200;

/**
 * Time limit a new step gets, per phase, in minutes. The Scripts tab says
 * "30 minutes unless you change it" for Setup; a Cleanup step must fit in
 * {@link MAX_SCRIPT_PHASE_MINUTES}.
 */
export const DEFAULT_SCRIPT_STEP_MINUTES: Readonly<Record<ScriptPhase, number>> = {
  setup: 30,
  cleanup: 5,
};

/** Longest time limit of one step, per phase, in minutes. */
export const MAX_SCRIPT_STEP_MINUTES: Readonly<Record<ScriptPhase, number>> = {
  setup: 120,
  cleanup: 15,
};

/**
 * Most minutes the enabled steps of a phase may add up to.
 *
 * @remarks
 * Setup delays the agent's start; Cleanup delays the stop of the session,
 * whose deadline the server extends by the cleanup's limits
 * ({@link cleanupTimeLimitMs}), so it stays short.
 */
export const MAX_SCRIPT_PHASE_MINUTES: Readonly<Record<ScriptPhase, number>> = {
  setup: 240,
  cleanup: 15,
};

/** Longest time limit of any script run, in minutes. */
export const MAX_SCRIPT_TIME_LIMIT_MINUTES = 120;

/**
 * Schema of the command of a step or a command cue: shell text run with
 * `/bin/sh -c` in the workspace. May hold several lines. Whitespace is preserved.
 */
export const ScriptCommandSchema = z
  .string()
  .max(MAX_SCRIPT_COMMAND_LENGTH)
  .refine((value) => value.trim().length > 0, 'Command must not be blank')
  .refine((value) => !value.includes('\0'), 'Command must not contain a NUL character');

/**
 * Builds the schema of a step of a phase.
 *
 * @param phase - The phase, which sets the default and the largest time limit.
 * @returns Schema of a step.
 */
function scriptStepSchema(phase: ScriptPhase) {
  return z.object({
    /** Name the timeline shows; null: "Step N" ({@link scriptStepTitle}). */
    name: z.string().trim().min(1).max(MAX_SCRIPT_STEP_NAME_LENGTH).nullable().default(null),
    command: ScriptCommandSchema,
    /** Time limit, in whole minutes. */
    timeLimitMinutes: z
      .int()
      .min(1)
      .max(MAX_SCRIPT_STEP_MINUTES[phase])
      .default(DEFAULT_SCRIPT_STEP_MINUTES[phase]),
    /** A disabled step is kept in the list and never runs. */
    enabled: z.boolean().default(true),
  });
}

/** Schema of a Setup step. */
export const SetupStepSchema = scriptStepSchema('setup');

/** Schema of a Cleanup step. */
export const CleanupStepSchema = scriptStepSchema('cleanup');

/** A step of a phase (Setup and Cleanup steps have the same fields). */
export type ScriptStep = z.infer<typeof SetupStepSchema>;

/**
 * Adds up the time limits of the enabled steps of a list.
 *
 * @param steps - Steps of one phase.
 * @returns The sum, in minutes.
 */
export function enabledStepMinutes(
  steps: readonly Pick<ScriptStep, 'enabled' | 'timeLimitMinutes'>[],
): number {
  return steps.reduce((total, step) => total + (step.enabled ? step.timeLimitMinutes : 0), 0);
}

/**
 * Builds the schema of the steps of a phase.
 *
 * @param phase - The phase.
 * @returns Schema of the ordered list of its steps.
 */
function scriptStepListSchema(phase: ScriptPhase) {
  return z
    .array(phase === 'setup' ? SetupStepSchema : CleanupStepSchema)
    .max(MAX_SCRIPT_STEPS)
    .refine(
      (steps) => enabledStepMinutes(steps) <= MAX_SCRIPT_PHASE_MINUTES[phase],
      `The enabled steps may last ${String(MAX_SCRIPT_PHASE_MINUTES[phase])} minutes in all`,
    );
}

/** Schema of the Setup steps, in run order. */
export const SetupStepListSchema = scriptStepListSchema('setup');

/** Schema of the Cleanup steps, in run order. */
export const CleanupStepListSchema = scriptStepListSchema('cleanup');

/**
 * Schema of a project's scripts, the `scripts` of its settings.
 *
 * @remarks
 * Changed with `PATCH /api/projects/:id` (`settings.scripts`): a phase that
 * is present replaces the whole list ("Save changes"). Every field has a
 * default, so a project without scripts parses to two empty lists.
 */
export const ProjectScriptsSchema = z.object({
  setup: SetupStepListSchema.default([]),
  cleanup: CleanupStepListSchema.default([]),
});

/** A project's scripts. */
export type ProjectScripts = z.infer<typeof ProjectScriptsSchema>;

/** No scripts: the scripts of a project that never saved any. */
export const NO_PROJECT_SCRIPTS: Readonly<ProjectScripts> = { setup: [], cleanup: [] };

/**
 * Returns the title of a step, as the timeline shows it.
 *
 * @param step - The step's name.
 * @param index - Its position in its phase's list, from 0.
 * @returns Its name, or "Step N" (N from 1) when it has none.
 */
export function scriptStepTitle(step: Pick<ScriptStep, 'name'>, index: number): string {
  return step.name ?? `Step ${String(index + 1)}`;
}

/** Schema of a step as the runner receives it in `session.attach`. */
export const RunnerScriptStepSchema = z.object({
  /** Title of the step ({@link scriptStepTitle}), resolved by the server. */
  title: z.string().min(1).max(MAX_SCRIPT_TITLE_LENGTH),
  command: ScriptCommandSchema,
  timeLimitMinutes: z.int().min(1).max(MAX_SCRIPT_TIME_LIMIT_MINUTES),
});

/** A step as the runner receives it. */
export type RunnerScriptStep = z.infer<typeof RunnerScriptStepSchema>;

/**
 * Schema of the `scripts` of `session.attach`: the enabled steps of the
 * project when the session was created, in run order.
 */
export const RunnerScriptsSchema = z.object({
  setup: z.array(RunnerScriptStepSchema).max(MAX_SCRIPT_STEPS),
  cleanup: z.array(RunnerScriptStepSchema).max(MAX_SCRIPT_STEPS),
});

/** The scripts a runner receives. */
export type RunnerScripts = z.infer<typeof RunnerScriptsSchema>;

/**
 * Turns a project's scripts into what `session.attach` carries.
 *
 * @remarks
 * Disabled steps are left out; a step keeps the title of its place in the
 * project's list ("Step 3" stays "Step 3" when step 2 is disabled).
 *
 * @param scripts - The project's scripts.
 * @returns The enabled steps of each phase, with resolved titles.
 */
export function toRunnerScripts(scripts: ProjectScripts): RunnerScripts {
  const enabled = (steps: readonly ScriptStep[]): RunnerScriptStep[] =>
    steps.flatMap((step, index) =>
      step.enabled
        ? [
            {
              title: scriptStepTitle(step, index),
              command: step.command,
              timeLimitMinutes: step.timeLimitMinutes,
            },
          ]
        : [],
    );
  return { setup: enabled(scripts.setup), cleanup: enabled(scripts.cleanup) };
}

/**
 * Tells whether a project's scripts give a runner anything to run.
 *
 * @param scripts - What `session.attach` would carry.
 * @returns True when a phase has a step.
 */
export function hasRunnerScripts(scripts: RunnerScripts): boolean {
  return scripts.setup.length > 0 || scripts.cleanup.length > 0;
}

/**
 * How long the cleanup of a session may take, in milliseconds.
 *
 * @remarks
 * The server waits for `session.detached` this much longer than its own
 * detach deadline when the session has cleanup steps.
 *
 * @param cleanup - The cleanup steps the session was attached with.
 * @returns The sum of their time limits.
 */
export function cleanupTimeLimitMs(
  cleanup: readonly Pick<RunnerScriptStep, 'timeLimitMinutes'>[],
): number {
  return cleanup.reduce((total, step) => total + step.timeLimitMinutes, 0) * 60_000;
}

/**
 * Environment variables the runner sets for every script run, on top of the
 * project's environment (see `environment.ts`), with what the Scripts tab
 * says about each.
 *
 * @remarks
 * `ORCH_WORKTREE`: the workspace, which is also the working directory.
 * `ORCH_PROJECT_ROOT`: the same path (a sandbox has one checkout).
 * `ORCH_BRANCH`: the session's branch, empty when it has none.
 */
export const SCRIPT_PATH_VARIABLES = [
  {
    name: 'ORCH_WORKTREE',
    description: "The session's worktree, the working directory of every step",
  },
  { name: 'ORCH_PROJECT_ROOT', description: "The project's checkout in the sandbox" },
  { name: 'ORCH_BRANCH', description: 'The session branch, e.g. orch/speed-trap/root' },
] as const;

/** Longest time limit of a command cue, in minutes. */
export const CUE_SCRIPT_TIME_LIMIT_MINUTES = 30;

/**
 * Schema of what started a script run.
 *
 * @remarks
 * - `setup` and `cleanup`: step `stepIndex` (from 0) of the `stepCount`
 *   steps of that phase the session was attached with;
 * - `cue`: a command cue the user ran: `commandId` is the
 *   `session.run_script` command, `cueId` the cue (which may have changed or
 *   been deleted since: the run carries its own title and command).
 */
export const ScriptOriginSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('setup'),
    stepIndex: z
      .int()
      .min(0)
      .max(MAX_SCRIPT_STEPS - 1),
    stepCount: z.int().min(1).max(MAX_SCRIPT_STEPS),
  }),
  z.object({
    kind: z.literal('cleanup'),
    stepIndex: z
      .int()
      .min(0)
      .max(MAX_SCRIPT_STEPS - 1),
    stepCount: z.int().min(1).max(MAX_SCRIPT_STEPS),
  }),
  z.object({
    kind: z.literal('cue'),
    commandId: IdSchema,
    cueId: IdSchema,
  }),
]);

/** What started a script run. */
export type ScriptOrigin = z.infer<typeof ScriptOriginSchema>;

/**
 * Tells whether a step origin names a step inside its phase.
 *
 * @param origin - The origin of a `script.started`.
 * @returns False for a step whose index is not below its count.
 */
export function consistentScriptOrigin(origin: ScriptOrigin): boolean {
  return origin.kind === 'cue' || origin.stepIndex < origin.stepCount;
}

/**
 * How a script run ended.
 *
 * @remarks
 * `succeeded`: it exited with 0. `failed`: it exited with another code, or
 * could not be started (then `exitCode` is null). `timed_out`: the runner
 * stopped it at its time limit. `stopped`: the user stopped it
 * (`session.stop_script`), or the session was detached while it ran.
 * `interrupted`: the runner restarted while it ran; written by the new
 * runner process, which then runs the step again (Setup, Cleanup) or not (a
 * cue).
 */
export const SCRIPT_OUTCOMES = [
  'succeeded',
  'failed',
  'timed_out',
  'stopped',
  'interrupted',
] as const;

/** Schema of a script outcome. */
export const ScriptOutcomeSchema = z.enum(SCRIPT_OUTCOMES);

/** How a script run ended, see {@link SCRIPT_OUTCOMES}. */
export type ScriptOutcome = z.infer<typeof ScriptOutcomeSchema>;

/**
 * Most characters of output a runner keeps for one script run: the end of
 * the output, after a line `[earlier output dropped by the runner]`.
 */
export const MAX_SCRIPT_OUTPUT_CHARS = 1024 * 1024;

/**
 * Checks that an outcome agrees with an exit code.
 *
 * @param finished - Outcome and exit code of a `script.finished`.
 * @returns False for `succeeded` without exit code 0, or `failed` with it.
 */
export function consistentScriptFinished(finished: {
  outcome: ScriptOutcome;
  exitCode: number | null;
}): boolean {
  if (finished.outcome === 'succeeded') return finished.exitCode === 0;
  if (finished.outcome === 'failed') return finished.exitCode !== 0;
  return true;
}

/** A script that runs now, from {@link runningScripts}. */
export interface RunningScriptView {
  /** Run id, as in `script.started`. */
  runId: string;
  origin: ScriptOrigin;
  /** Step name, "Step N", or the cue's name. */
  title: string;
  command: string;
  timeLimitMinutes: number;
  /** Seq of its `script.started` event. */
  seq: number;
  /** When it started (`ts` of `script.started`). */
  startedAt: string;
}

/**
 * Lists the script runs that have started and not finished, oldest first.
 *
 * @remarks
 * A run lasts from its `script.started` to the `script.finished` with the
 * same `runId`. The terminal events end every run (the sandbox is gone);
 * `session.detached` too, since the runner writes it after the cleanup.
 * The server uses it to refuse a second command cue while one runs.
 *
 * @param events - The session's events, in seq order.
 * @returns The running scripts, in start order.
 */
export function runningScripts(events: readonly SessionEvent[]): RunningScriptView[] {
  const runs = new Map<string, RunningScriptView>();
  for (const event of events) {
    switch (event.type) {
      case 'script.started': {
        const { runId, origin, title, command, timeLimitMinutes } = event.payload;
        runs.delete(runId);
        runs.set(runId, {
          runId,
          origin,
          title,
          command,
          timeLimitMinutes,
          seq: event.seq,
          startedAt: event.ts,
        });
        break;
      }
      case 'script.finished':
        runs.delete(event.payload.runId);
        break;
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        runs.clear();
        break;
      default:
        break;
    }
  }
  return [...runs.values()];
}

/**
 * Where a session's Setup stands.
 *
 * @remarks
 * `none`: no setup step started (the project has none, or the runner did
 * not reach it yet). `running`: a step runs, or one was interrupted and
 * runs again. `succeeded`: the last step succeeded; the agent starts.
 * `failed`: a step failed or timed out; the agent never starts. `stopped`:
 * the session was detached during the setup.
 */
export const SETUP_STATES = ['none', 'running', 'succeeded', 'failed', 'stopped'] as const;

/** Where a session's Setup stands, see {@link SETUP_STATES}. */
export type SetupState = (typeof SETUP_STATES)[number];

/** The Setup of a session, from {@link setupProgress}. */
export interface SetupProgress {
  state: SetupState;
  /** The step that runs, ended last, or runs again next; null with `none`. */
  stepIndex: number | null;
  /** Steps of the setup; null with `none`. */
  stepCount: number | null;
}

/**
 * Folds a session's events into where its Setup stands.
 *
 * @remarks
 * A runner that reloads a session reads it to know whether to run the
 * setup (`none`), resume it at `stepIndex` (`running`), start the agent
 * (`succeeded`) or not (`failed`, `stopped`). Steps run in order and a
 * failed one stops the setup, so the last setup event decides.
 *
 * @param events - The session's events, in seq order.
 * @returns The setup's state and step.
 */
export function setupProgress(events: readonly SessionEvent[]): SetupProgress {
  let progress: SetupProgress = { state: 'none', stepIndex: null, stepCount: null };
  const setupRuns = new Map<string, { stepIndex: number; stepCount: number }>();
  for (const event of events) {
    if (event.type === 'script.started' && event.payload.origin.kind === 'setup') {
      const { stepIndex, stepCount } = event.payload.origin;
      setupRuns.set(event.payload.runId, { stepIndex, stepCount });
      progress = { state: 'running', stepIndex, stepCount };
    } else if (event.type === 'script.finished') {
      const step = setupRuns.get(event.payload.runId);
      if (step === undefined) continue;
      const last = step.stepIndex === step.stepCount - 1;
      switch (event.payload.outcome) {
        case 'succeeded':
          progress = last
            ? { state: 'succeeded', ...step }
            : { state: 'running', stepIndex: step.stepIndex + 1, stepCount: step.stepCount };
          break;
        case 'failed':
        case 'timed_out':
          progress = { state: 'failed', ...step };
          break;
        case 'stopped':
          progress = { state: 'stopped', ...step };
          break;
        case 'interrupted':
          progress = { state: 'running', ...step };
          break;
      }
    }
  }
  return progress;
}
