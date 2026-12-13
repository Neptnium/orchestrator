import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  HostedToolAnswerSchema,
  HostedTurnInputSchema,
  type HostedStep,
  type HostedTool,
  type HostedToolAnswer,
} from '@app/protocol';

function send(step: HostedStep): void {
  process.stdout.write(JSON.stringify(step) + '\n');
}

/**
 * Runs the scripted agent on stdin/stdout in a confined child. It has no
 * workspace, socket credentials, or ability to launch a tool locally.
 */
export async function runHostedFakeProcess(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    if (first.done) return;
    const { text, checkpoint } = HostedTurnInputSchema.parse(JSON.parse(first.value));
    const invoke = async (tool: HostedTool): Promise<HostedToolAnswer> => {
      const callId = randomUUID();
      send({ kind: 'tool', callId, tool });
      const reply = await lines.next();
      if (reply.done) throw new Error('Hosted turn closed');
      const answer = HostedToolAnswerSchema.parse(JSON.parse(reply.value));
      if (answer.callId !== callId) throw new Error('Wrong hosted tool result');
      return answer;
    };

    send(await scriptedHostedTurn(text, invoke, checkpoint));
  } finally {
    input.close();
    process.stdin.destroy();
  }
}

/**
 * Runs the fake agent's script through the supplied client tool function.
 *
 * @param prompt - Prompt text, treated as data by the script.
 * @param invoke - Executes a tool in the session sandbox.
 * @param checkpoint - Fake conversation text saved at the previous turn.
 * @returns The terminal step reported by the child.
 */
export async function scriptedHostedTurn(
  prompt: string,
  invoke: (tool: HostedTool) => Promise<HostedToolAnswer>,
  checkpoint: string | null = null,
): Promise<Extract<HostedStep, { kind: 'done' | 'failed' }>> {
  const remember = /^\[fake:remember\] (.+)$/.exec(prompt)?.[1];
  if (remember !== undefined && remember.length <= 4096) {
    return { kind: 'done', text: remember, checkpoint: remember };
  }
  if (prompt === '[fake:recall]') {
    return { kind: 'done', text: checkpoint ?? 'There is no saved conversation text.' };
  }
  const listed = await invoke({ kind: 'list' });
  if (!listed.ok) {
    return { kind: 'failed' };
  }

  if (prompt === '[fake:host-files]') {
    const path = 'fake-host-tool.txt';
    const text = 'Written by the sandbox runner';
    if (!(await invoke({ kind: 'write', path, text })).ok) {
      return { kind: 'done', text: 'The workspace write was declined or failed.' };
    }
    const read = await invoke({ kind: 'read', path });
    const search = await invoke({ kind: 'search', text });
    return { kind: 'done', text: read.ok && search.ok ? read.output : 'A workspace tool failed.' };
  }

  const browse = /^browse\s+(https?:\/\/\S+)$/i.exec(prompt)?.[1];
  const command =
    browse === undefined ? ['echo', 'hello from the sandbox'] : ['orch-browser', 'open', browse];
  const result = await invoke({ kind: 'exec', argv: command });
  return {
    kind: 'done',
    text: result.ok
      ? 'The workspace tool finished in the sandbox.'
      : 'The workspace tool was declined or failed.',
  };
}
