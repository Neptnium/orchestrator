import { randomUUID } from 'node:crypto';
import {
  type EventBody,
  type EventPayload,
  MAX_SCRIPT_OUTPUT_CHARS,
  type RunnerCommand,
  type RunnerScripts,
  type RunnerScriptStep,
  type ScriptOrigin,
  type ScriptOutcome,
  setupProgress,
} from '@app/protocol';
import { sandboxEnvironment, secrets } from '../secrets.js';
import { runScriptProcess, scriptOutputTail } from './script-process.js';
import type { ScriptRecovery } from './script-recovery.js';

/** The prepared checkout and in-memory project environment of a script. */
export interface ScriptWorkspace {
  workdir: string;
  branch: string | undefined;
  environment: Readonly<Record<string, string>>;
}

/** Starts a script and tracks the events for its lifetime. */
export class SessionScripts {
  /**
   * Creates the script runner for a session.
   *
   * @param options - Frozen steps, event writer and event size budget.
   */
  constructor(
    private readonly options: {
      scripts: RunnerScripts | undefined;
      emit: (body: EventBody) => Promise<boolean>;
      payloadBudget: number;
    },
  ) {}

  /**
   * Closes every run left open by the previous runner.
   *
   * @param recovery - Script markers from the event log.
   */
  async interrupt(recovery: ScriptRecovery): Promise<void> {
    for (const { runId, startedAt } of recovery.open) {
      await this.options.emit({
        type: 'script.finished',
        payload: {
          runId,
          outcome: 'interrupted',
          exitCode: null,
          durationMs: Math.max(0, Date.now() - Date.parse(startedAt)),
          output: '',
          truncated: false,
          blobKey: null,
        },
      });
    }
  }

  /**
   * Runs the remaining Setup steps in order, stopping at the first failure.
   *
   * @param workspace - Where to run the steps.
   * @param recovery - Script markers from the event log.
   * @param signal - Aborted by detach or halt.
   * @returns A failure message for the agent start path, or null on success or abort.
   */
  async setup(
    workspace: ScriptWorkspace,
    recovery: ScriptRecovery,
    signal: AbortSignal,
  ): Promise<string | null> {
    const steps = this.options.scripts?.setup ?? [];
    const progress = setupProgress(recovery.setup);
    if (progress.state === 'succeeded') return null;
    if (progress.state === 'stopped') return 'Setup was stopped';
    let failed = progress.state === 'failed' ? steps[progress.stepIndex ?? 0] : undefined;
    if (failed === undefined) {
      for (const [stepIndex, step] of steps.entries()) {
        if (stepIndex < (progress.stepIndex ?? 0)) continue;
        const run = await this.start(
          step,
          { kind: 'setup', stepIndex, stepCount: steps.length },
          workspace,
          signal,
        );
        const outcome = await run?.finished;
        if (signal.aborted || outcome === undefined) return null;
        if (outcome !== 'succeeded') {
          failed = step;
          break;
        }
      }
    }
    if (failed === undefined) return null;
    const message = `Setup step failed: ${failed.title}`;
    if (!recovery.setupErrorEmitted) {
      await this.options.emit({
        type: 'agent.error',
        payload: { turnId: null, code: 'setup_failed', fatal: true, message },
      });
    }
    return message;
  }

  /**
   * Runs every Cleanup step during an orderly detach, even after a failure.
   *
   * @param workspace - Where to run the steps.
   * @param signal - Aborted if the runner halts before the detach completes.
   */
  async cleanup(workspace: ScriptWorkspace, signal: AbortSignal): Promise<void> {
    const steps = this.options.scripts?.cleanup ?? [];
    for (const [stepIndex, step] of steps.entries()) {
      const run = await this.start(
        step,
        { kind: 'cleanup', stepIndex, stepCount: steps.length },
        workspace,
        signal,
      );
      if (run === null) return;
      await run.finished;
    }
  }

  /**
   * Starts a command cue using the same executor and events as a project step.
   *
   * @param command - The server's cue command.
   * @param workspace - Where to run the cue.
   * @param signal - Aborted by a stop command, detach or halt.
   * @returns The cue's completion once its start has been recorded, or null if it could not start.
   */
  startCue(
    command: Extract<RunnerCommand, { kind: 'session.run_script' }>,
    workspace: ScriptWorkspace,
    signal: AbortSignal,
  ): Promise<{ finished: Promise<ScriptOutcome> } | null> {
    return this.start(
      command,
      {
        kind: 'cue',
        cueId: command.cueId,
        commandId: command.commandId,
      },
      workspace,
      signal,
    );
  }

  /**
   * Records a run before launching the process, so a crash after a command's
   * side effects can be recovered as an interrupted run.
   *
   * @param step - Shell command, title and time limit.
   * @param origin - Setup, Cleanup or cue origin.
   * @param workspace - Working directory and project environment.
   * @param signal - Aborted when the run must stop.
   * @returns The in-flight result, or null when the run was never recorded.
   */
  private async start(
    { title, command, timeLimitMinutes }: RunnerScriptStep,
    origin: ScriptOrigin,
    { workdir, branch, environment }: ScriptWorkspace,
    signal: AbortSignal,
  ): Promise<{ finished: Promise<ScriptOutcome> } | null> {
    if (signal.aborted) return null;
    const runId = randomUUID();
    const recorded = await this.options.emit({
      type: 'script.started',
      payload: { runId, origin, title, command, timeLimitMinutes },
    });
    if (!recorded) return null;
    const finished = runScriptProcess(
      command,
      workdir,
      {
        ...sandboxEnvironment(process.env),
        ...environment,
        ORCH_WORKTREE: workdir,
        ORCH_PROJECT_ROOT: workdir,
        ORCH_BRANCH: branch ?? '',
      },
      timeLimitMinutes * 60_000,
      signal,
    ).then(async (result) => {
      const payload = this.boundResult({ runId, ...result });
      const written = await this.options.emit({ type: 'script.finished', payload });
      return written ? payload.outcome : 'stopped';
    });
    return { finished };
  }

  /**
   * Fits the output within a runner's configured delivery budget.
   *
   * @param payload - Finished script event with the redacted output tail.
   * @returns The bounded event payload.
   */
  private boundResult(payload: EventPayload<'script.finished'>): EventPayload<'script.finished'> {
    // Redact the complete capture again before applying the event budget.
    const output = secrets.redact(payload.output);
    const empty = { ...payload, output: '', truncated: true };
    const available = this.options.payloadBudget - Buffer.byteLength(JSON.stringify(empty)) - 1;
    let limit = Math.min(MAX_SCRIPT_OUTPUT_CHARS, available);
    while (limit > 0) {
      const tail = scriptOutputTail(output, limit);
      const truncated = payload.truncated || tail !== output;
      if (Buffer.byteLength(JSON.stringify(tail)) - 2 <= available) {
        return { ...payload, output: tail, truncated };
      }
      // JSON escapes and UTF-8 bytes can be longer than a character count.
      limit = Math.floor(limit / 2);
    }
    return empty;
  }
}
