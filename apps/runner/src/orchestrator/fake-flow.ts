import {
  OrchestratorToolResultSchema,
  type OrchestratorToolOp,
  type OrchestratorToolResponse,
} from '@app/protocol';
import type { TurnContext, TurnResult } from '../drivers/agent-driver.js';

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
  command: (
    op: OrchestratorToolOp,
    args: string[],
  ) => Promise<{ exitCode: number; output: string }>,
): Promise<TurnResult> {
  const { turnId, signal } = turn;
  const call = async (
    op: OrchestratorToolOp,
    args: string[],
  ): Promise<OrchestratorToolResponse | null> => {
    const toolCallId = `${turnId}-${op}`;
    turn.emit({
      type: 'tool.call',
      payload: { turnId, toolCallId, name: op, title: op, kind: 'other', input: { args } },
    });
    const { exitCode, output } = await command(op, args);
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
  if ((await call('list_workers', []))?.op === 'list_workers') {
    const created = await call('create_worker', [
      '--title',
      'Fake worker',
      '--prompt',
      'Inspect the workspace',
    ]);
    if (created?.op === 'create_worker') {
      const message = await call('message_worker', [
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
