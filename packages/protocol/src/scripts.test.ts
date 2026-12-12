import { describe, expect, it } from 'vitest';
import {
  cleanupTimeLimitMs,
  consistentScriptFinished,
  DEFAULT_SCRIPT_STEP_MINUTES,
  enabledStepMinutes,
  hasRunnerScripts,
  MAX_SCRIPT_COMMAND_LENGTH,
  MAX_SCRIPT_STEPS,
  parseEventPayload,
  parseServerMessage,
  parseSessionEvent,
  ProjectScriptsSchema,
  RUNNER_CAPABILITIES,
  RunnerScriptsSchema,
  runningScripts,
  SCRIPT_PATH_VARIABLES,
  ScriptOriginSchema,
  scriptStepTitle,
  type SessionEvent,
  SetupStepSchema,
  setupProgress,
  toRunnerScripts,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const CUE = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1';
const TS = '2026-12-12T09:00:00.000Z';

/**
 * Builds a numbered event, parsed like a stored one.
 *
 * @param seq - Its seq.
 * @param type - Its type.
 * @param payload - Its payload.
 * @returns The event.
 */
function event(seq: number, type: string, payload: unknown): SessionEvent {
  return parseSessionEvent({ seq, type, payload, ts: TS });
}

/**
 * Builds the `script.started` of a setup step.
 *
 * @param seq - Seq of the event.
 * @param runId - Run id.
 * @param stepIndex - Step, from 0.
 * @param stepCount - Steps of the setup.
 * @returns The event.
 */
function setupStarted(seq: number, runId: string, stepIndex: number, stepCount: number) {
  return event(seq, 'script.started', {
    runId,
    origin: { kind: 'setup', stepIndex, stepCount },
    title: `Step ${String(stepIndex + 1)}`,
    command: 'pnpm install --frozen-lockfile',
    timeLimitMinutes: 30,
  });
}

/**
 * Builds a `script.finished`.
 *
 * @param seq - Seq of the event.
 * @param runId - Run id.
 * @param outcome - How it ended.
 * @param exitCode - Exit code.
 * @returns The event.
 */
function finished(seq: number, runId: string, outcome: string, exitCode: number | null) {
  return event(seq, 'script.finished', {
    runId,
    outcome,
    exitCode,
    durationMs: 1200,
    output: 'done\n',
    truncated: false,
    blobKey: null,
  });
}

describe('project scripts', () => {
  it('default to two empty phases, and a step to its phase defaults', () => {
    expect(ProjectScriptsSchema.parse({})).toEqual({ setup: [], cleanup: [] });
    expect(
      ProjectScriptsSchema.parse({ setup: [{ command: ' pnpm i ' }], cleanup: [{ command: 'x' }] }),
    ).toEqual({
      setup: [
        {
          name: null,
          command: ' pnpm i ',
          timeLimitMinutes: DEFAULT_SCRIPT_STEP_MINUTES.setup,
          enabled: true,
        },
      ],
      cleanup: [
        {
          name: null,
          command: 'x',
          timeLimitMinutes: DEFAULT_SCRIPT_STEP_MINUTES.cleanup,
          enabled: true,
        },
      ],
    });
  });

  it('refuse empty or oversized commands, NUL characters and bad time limits', () => {
    const step = (patch: Record<string, unknown>) =>
      SetupStepSchema.safeParse({ command: 'ok', ...patch }).success;
    expect(step({})).toBe(true);
    expect(step({ command: '   ' })).toBe(false);
    expect(step({ command: 'x'.repeat(MAX_SCRIPT_COMMAND_LENGTH + 1) })).toBe(false);
    expect(step({ command: 'echo \0' })).toBe(false);
    expect(step({ timeLimitMinutes: 0 })).toBe(false);
    expect(step({ timeLimitMinutes: 1.5 })).toBe(false);
    expect(step({ timeLimitMinutes: 121 })).toBe(false);
    expect(step({ name: '' })).toBe(false);
    expect(
      ProjectScriptsSchema.safeParse({ cleanup: [{ command: 'x', timeLimitMinutes: 16 }] }).success,
    ).toBe(false);
  });

  it('bound the number of steps and the minutes of the enabled ones', () => {
    const many = Array.from({ length: MAX_SCRIPT_STEPS + 1 }, () => ({ command: 'x' }));
    expect(ProjectScriptsSchema.safeParse({ setup: many }).success).toBe(false);
    const long = Array.from({ length: 3 }, () => ({ command: 'x', timeLimitMinutes: 90 }));
    expect(ProjectScriptsSchema.safeParse({ setup: long }).success).toBe(false);
    expect(
      ProjectScriptsSchema.safeParse({
        setup: [...long.slice(0, 2), { command: 'x', timeLimitMinutes: 90, enabled: false }],
      }).success,
    ).toBe(true);
    expect(
      enabledStepMinutes([
        { enabled: true, timeLimitMinutes: 10 },
        { enabled: false, timeLimitMinutes: 99 },
      ]),
    ).toBe(10);
  });

  it('become what session.attach carries: enabled steps with their titles', () => {
    const scripts = ProjectScriptsSchema.parse({
      setup: [
        { command: 'pnpm install --frozen-lockfile' },
        { command: 'make seed', enabled: false },
        { name: 'Check', command: 'python3 tools/gzctf.py check', timeLimitMinutes: 10 },
      ],
      cleanup: [{ command: 'docker compose down', timeLimitMinutes: 2 }],
    });
    const runner = toRunnerScripts(scripts);
    expect(runner).toEqual({
      setup: [
        { title: 'Step 1', command: 'pnpm install --frozen-lockfile', timeLimitMinutes: 30 },
        { title: 'Check', command: 'python3 tools/gzctf.py check', timeLimitMinutes: 10 },
      ],
      cleanup: [{ title: 'Step 1', command: 'docker compose down', timeLimitMinutes: 2 }],
    });
    expect(RunnerScriptsSchema.parse(runner)).toEqual(runner);
    expect(hasRunnerScripts(runner)).toBe(true);
    expect(hasRunnerScripts(toRunnerScripts(ProjectScriptsSchema.parse({})))).toBe(false);
    expect(cleanupTimeLimitMs(runner.cleanup)).toBe(120_000);
    expect(scriptStepTitle({ name: null }, 2)).toBe('Step 3');
  });

  it('name the path variables with the reserved prefix', () => {
    expect(SCRIPT_PATH_VARIABLES.map((variable) => variable.name)).toEqual([
      'ORCH_WORKTREE',
      'ORCH_PROJECT_ROOT',
      'ORCH_BRANCH',
    ]);
  });
});

describe('script events', () => {
  it('parse a setup step, a cleanup step and a cue run', () => {
    expect(setupStarted(5, 'r-1', 0, 2).type).toBe('script.started');
    expect(
      parseEventPayload('script.started', {
        runId: 'r-2',
        origin: { kind: 'cue', commandId: ID, cueId: CUE },
        title: 'Run checks',
        command: 'python3 tools/gzctf.py check',
        timeLimitMinutes: 30,
      }).origin,
    ).toEqual({ kind: 'cue', commandId: ID, cueId: CUE });
    expect(ScriptOriginSchema.parse({ kind: 'cleanup', stepIndex: 0, stepCount: 1 })).toEqual({
      kind: 'cleanup',
      stepIndex: 0,
      stepCount: 1,
    });
  });

  it('refuse a step outside its phase, and an outcome that contradicts the exit code', () => {
    expect(() => setupStarted(5, 'r-1', 2, 2)).toThrow();
    expect(() => finished(6, 'r-1', 'succeeded', 1)).toThrow();
    expect(() => finished(6, 'r-1', 'failed', 0)).toThrow();
    expect(finished(6, 'r-1', 'failed', null).type).toBe('script.finished');
    expect(finished(6, 'r-1', 'timed_out', null).type).toBe('script.finished');
    expect(consistentScriptFinished({ outcome: 'stopped', exitCode: 143 })).toBe(true);
  });

  it('require every field of script.finished, with no default', () => {
    const payload = {
      runId: 'r-1',
      outcome: 'succeeded',
      exitCode: 0,
      durationMs: 5,
      output: '',
      truncated: false,
      blobKey: null,
    };
    for (const key of Object.keys(payload)) {
      const rest = Object.fromEntries(Object.entries(payload).filter(([name]) => name !== key));
      expect(() => parseEventPayload('script.finished', rest)).toThrow();
    }
  });
});

describe('runningScripts', () => {
  it('lists started runs until they finish, and none after the session is detached', () => {
    const cue = event(9, 'script.started', {
      runId: 'r-cue',
      origin: { kind: 'cue', commandId: ID, cueId: CUE },
      title: 'Run checks',
      command: 'make check',
      timeLimitMinutes: 30,
    });
    const events = [setupStarted(3, 'r-1', 0, 1), finished(4, 'r-1', 'succeeded', 0), cue];
    expect(runningScripts(events.slice(0, 1)).map((run) => run.runId)).toEqual(['r-1']);
    expect(runningScripts(events)).toEqual([
      {
        runId: 'r-cue',
        origin: { kind: 'cue', commandId: ID, cueId: CUE },
        title: 'Run checks',
        command: 'make check',
        timeLimitMinutes: 30,
        seq: 9,
        startedAt: TS,
      },
    ]);
    expect(runningScripts([...events, event(10, 'session.detached', { reason: 'stop' })])).toEqual(
      [],
    );
  });
});

describe('setupProgress', () => {
  it('is none without a setup step, and ignores cue runs', () => {
    expect(setupProgress([])).toEqual({ state: 'none', stepIndex: null, stepCount: null });
    const cue = event(2, 'script.started', {
      runId: 'r-cue',
      origin: { kind: 'cue', commandId: ID, cueId: CUE },
      title: 'Run checks',
      command: 'make check',
      timeLimitMinutes: 30,
    });
    expect(setupProgress([cue, finished(3, 'r-cue', 'failed', 2)]).state).toBe('none');
  });

  it('follows the steps in order to success', () => {
    const events = [
      setupStarted(3, 'r-1', 0, 2),
      finished(4, 'r-1', 'succeeded', 0),
      setupStarted(5, 'r-2', 1, 2),
      finished(6, 'r-2', 'succeeded', 0),
    ];
    expect(setupProgress(events.slice(0, 1))).toEqual({
      state: 'running',
      stepIndex: 0,
      stepCount: 2,
    });
    expect(setupProgress(events.slice(0, 2))).toEqual({
      state: 'running',
      stepIndex: 1,
      stepCount: 2,
    });
    expect(setupProgress(events)).toEqual({ state: 'succeeded', stepIndex: 1, stepCount: 2 });
  });

  it('stops at a failed or timed-out step, and at a stop', () => {
    expect(setupProgress([setupStarted(3, 'r-1', 0, 2), finished(4, 'r-1', 'failed', 1)])).toEqual({
      state: 'failed',
      stepIndex: 0,
      stepCount: 2,
    });
    expect(
      setupProgress([setupStarted(3, 'r-1', 0, 2), finished(4, 'r-1', 'timed_out', null)]).state,
    ).toBe('failed');
    expect(
      setupProgress([setupStarted(3, 'r-1', 0, 2), finished(4, 'r-1', 'stopped', null)]).state,
    ).toBe('stopped');
  });

  it('runs an interrupted step again', () => {
    const events = [setupStarted(3, 'r-1', 0, 2), finished(4, 'r-1', 'interrupted', null)];
    expect(setupProgress(events)).toEqual({ state: 'running', stepIndex: 0, stepCount: 2 });
    expect(
      setupProgress([
        ...events,
        setupStarted(5, 'r-1b', 0, 2),
        finished(6, 'r-1b', 'succeeded', 0),
      ]),
    ).toEqual({ state: 'running', stepIndex: 1, stepCount: 2 });
  });
});

describe('script commands', () => {
  const command = (body: Record<string, unknown>) =>
    parseServerMessage(
      JSON.stringify({ type: 'command', command: { commandId: ID, sessionId: CUE, ...body } }),
    );

  it('parse run_script and stop_script, and attach with scripts', () => {
    expect(
      command({
        kind: 'session.run_script',
        cueId: CUE,
        title: 'Run checks',
        command: 'make check',
        timeLimitMinutes: 30,
      }).type,
    ).toBe('command');
    expect(command({ kind: 'session.stop_script', scriptCommandId: ID }).type).toBe('command');
    expect(
      command({
        kind: 'session.attach',
        name: 'n',
        driver: 'fake',
        repoUrl: null,
        nextSeq: 2,
        scripts: {
          setup: [{ title: 'Step 1', command: 'pnpm i', timeLimitMinutes: 30 }],
          cleanup: [],
        },
      }).type,
    ).toBe('command');
  });

  it('refuse a cue run over its time limit or without a command', () => {
    const run = { kind: 'session.run_script', cueId: CUE, title: 'Run checks', command: 'x' };
    expect(() => command({ ...run, timeLimitMinutes: 31 })).toThrow();
    expect(() => command({ ...run, command: '', timeLimitMinutes: 5 })).toThrow();
  });

  it('preserves shell source across step request, attach and cue command parsing', () => {
    const source = 'touch report\\ ';
    const scripts = toRunnerScripts(ProjectScriptsSchema.parse({ setup: [{ command: source }] }));
    expect(
      command({
        kind: 'session.attach',
        name: 'n',
        driver: 'fake',
        repoUrl: null,
        nextSeq: 2,
        scripts,
      }),
    ).toMatchObject({ command: { scripts: { setup: [{ command: source }] } } });
    expect(
      command({
        kind: 'session.run_script',
        cueId: CUE,
        title: 'Run checks',
        command: source,
        timeLimitMinutes: 5,
      }),
    ).toMatchObject({ command: { command: source } });
  });

  it('are behind the scripts capability', () => {
    expect(RUNNER_CAPABILITIES).toContain('scripts');
  });
});
