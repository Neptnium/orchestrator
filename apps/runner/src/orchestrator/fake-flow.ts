import { OrchestratorToolResultSchema, type OrchestratorToolResponse } from '@app/protocol';
import type { TurnContext, TurnResult } from '../drivers/agent-driver.js';
import { WORKER_COMMAND_NAME } from './commands.js';

/** A fake prompt marker that runs the sandbox's orchestrator commands. */
export const FAKE_ORCHESTRATOR_FLOW_MARKER = '[fake:orchestrator]';

/**
 * Exercises the same command wrappers as the agent, using a worker ID from the create result.
 * @param turn - The fake turn.
 * @param command - Executes a command in the fake agent's environment.
 * @returns A normal turn completion after success or a reported tool failure.
 */
export async function runFakeOrchestratorTurn(
  turn: TurnContext,
  command: (executable: string, args: string[]) => Promise<{ exitCode: number; output: string }>,
): Promise<TurnResult> {
  const { turnId, signal } = turn;
  const call = async (
    subcommand: 'list' | 'create' | 'send',
    args: string[],
  ): Promise<OrchestratorToolResponse | null> => {
    const toolCallId = `${turnId}-${subcommand}`;
    turn.emit({
      type: 'tool.call',
      payload: {
        turnId,
        toolCallId,
        name: WORKER_COMMAND_NAME,
        title: `${WORKER_COMMAND_NAME} ${subcommand}`,
        kind: 'other',
        input: { args: [subcommand, ...args] },
      },
    });
    const { exitCode, output } = await command(WORKER_COMMAND_NAME, [subcommand, ...args]);
    signal.throwIfAborted();
    turn.emit({
      type: 'tool.result',
      payload: {
        turnId,
        toolCallId,
        status: exitCode === 0 ? 'completed' : 'failed',
        output,
        exitCode,
      },
    });
    if (exitCode !== 0) return null;
    const result = OrchestratorToolResultSchema.parse(JSON.parse(output));
    return result.status === 'ok' ? result.response : null;
  };
  let messaged = false;
  if ((await call('list', []))?.op === 'list_workers') {
    const created = await call('create', [
      '--title',
      'Fake worker',
      '--prompt',
      'Inspect the workspace',
    ]);
    if (created?.op === 'create_worker') {
      const message = await call('send', [
        '--worker',
        created.worker.sessionId,
        '--text',
        'Report what you found',
      ]);
      messaged = message?.op === 'message_worker';
    }
  }
  turn.emit({
    type: 'assistant.delta',
    payload: {
      turnId,
      messageId: `${turnId}-orchestration`,
      text: messaged
        ? 'I listed the workers, created one, and sent it a follow-up.'
        : 'An orchestrator command failed.',
    },
  });
  return { stopReason: 'end_turn', usage: null };
}
