import {
  ORCHESTRATOR_PROMPT_SOURCE_KINDS,
  type PromptSource,
  type RunnerCapability,
  type WorkerWaitingReason,
} from '@app/protocol';

/**
 * The capability a runner announces when it knows the prompt sources
 * `orchestrator` and `worker_waiting`.
 */
export const ORCHESTRATOR_PROMPTS_CAPABILITY = 'orchestrator.prompts' satisfies RunnerCapability;

/**
 * Tells whether a prompt may only go to a runner that announced
 * {@link ORCHESTRATOR_PROMPTS_CAPABILITY}.
 *
 * @remarks
 * A runner cannot parse a command whose source it does not know, and the
 * command would be resent on every connection. The gateway rejects such a
 * prompt at delivery instead, even if its image was configured to support it.
 *
 * @param source - Source of a `session.prompt` command; undefined when the user typed it.
 * @returns True for the sources `orchestrator` and `worker_waiting`.
 */
export function isOrchestratorPromptSource(source: PromptSource | undefined): boolean {
  return (
    source !== undefined &&
    (ORCHESTRATOR_PROMPT_SOURCE_KINDS as readonly string[]).includes(source.kind)
  );
}

/**
 * Writes the prompt that tells an orchestrator's agent a worker no longer
 * goes on by itself.
 *
 * @remarks
 * The text is what the agent reads; the timeline shows the prompt's source
 * instead (`promptSourceLabel`). It names the worker by title and id only:
 * nothing the worker's agent wrote is quoted, so a worker cannot put words
 * in the server's mouth. The agent reads the worker's output with its own
 * tool.
 *
 * @param reason - Why the worker waits.
 * @param title - The worker's title.
 * @param workerSessionId - The worker session, as the tools name it.
 * @param options - Extra context about a failed dispatch or a recovered buffer.
 * @returns The prompt text.
 */
export function workerWaitingText(
  reason: WorkerWaitingReason,
  title: string,
  workerSessionId: string,
  options: { initialPromptFailed?: boolean; bufferRecovered?: boolean } = {},
): string {
  const worker = `Worker "${title}" (session ${workerSessionId})`;
  switch (reason) {
    case 'needs_input':
      return `${worker} needs the user's input: a permission request waits for an answer. Only the user can answer it.`;
    case 'idle':
      return `${worker} finished its turn and waits for instructions. Read its output with read_worker_output, then send it a message or stop it.`;
    case 'failed':
      if (options.bufferRecovered) {
        return `${worker} recovered after losing its runner buffer. Read its saved output with read_worker_output, then resend any unfinished work.`;
      }
      if (options.initialPromptFailed) {
        return `${worker}'s initial prompt failed. Read its output with read_worker_output before deciding what to do.`;
      }
      return `${worker} failed: its last turn or its session ended with an error. Read its output with read_worker_output before deciding what to do.`;
  }
}
