import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { AGENT_HOST_TOOL_BYTES, type HostedStep, type HostedToolAnswer } from '@app/protocol';
import { expect, it } from 'vitest';
import { createLogger } from '../log.js';
import { HostedSandboxChannel } from './sandbox-channel.js';
import { HostedSandboxDriver } from './sandbox-driver.js';

async function runShell(command: string): Promise<HostedToolAnswer | undefined> {
  const sessionId = randomUUID();
  const callId = randomUUID();
  let answer: HostedToolAnswer | undefined;
  const channel = new HostedSandboxChannel((frame) => {
    if (frame.type !== 'agent_host.sandbox' || frame.request.action === 'close') return true;
    const { request } = frame;
    let step: HostedStep | null = null;
    if (request.action === 'start') {
      step = { kind: 'tool', callId, tool: { kind: 'shell', command } };
    } else if (request.action === 'answer') {
      answer = request.answer;
      step = { kind: 'done', text: 'Finished' };
    }
    queueMicrotask(() => {
      channel.receive({
        type: 'agent_host.sandbox_reply',
        sessionId,
        turnId: request.turnId,
        step,
      });
    });
    return true;
  });
  const dir = tmpdir();
  const session = await new HostedSandboxDriver('claude-code', dir, channel).startSession({
    sessionId,
    workdir: dir,
    log: createLogger('error'),
  });
  await session.runTurn({
    turnId: randomUUID(),
    text: 'Run the approved workspace command',
    signal: new AbortController().signal,
    emit: () => undefined,
    requestPermission: () => Promise.resolve({ decision: 'allow', optionId: 'allow' }),
  });
  return answer;
}

it('returns stdout, stderr and the exit code to the agent when a command fails', async () => {
  const result = await runShell(
    "printf 'standard output\\n'; printf 'test failure\\n' >&2; exit 23",
  );
  expect(result).toMatchObject({ ok: false });
  expect(result?.output).toContain('23');
  expect(result?.output).toContain('standard output');
  expect(result?.output).toContain('test failure');
});

it('truncates large output without stopping the command', async () => {
  const result = await runShell("printf '%020000d\\n' 0; printf 'finished\\n'");
  expect(result).toMatchObject({ ok: true });
  expect(Buffer.byteLength(result?.output ?? '')).toBeLessThanOrEqual(AGENT_HOST_TOOL_BYTES);
  expect(result?.output).toContain('earlier output dropped');
  expect(result?.output).toContain('finished');
});

it('reports when a workspace command exits by signal', async () => {
  expect(await runShell('kill -TERM $$')).toMatchObject({
    ok: false,
    output: 'Workspace command terminated by SIGTERM',
  });
});

it('allows commands to finish past five seconds', async () => {
  const result = await runShell("sleep 5.1; printf 'finished\\n'");
  expect(result).toMatchObject({ ok: true, output: 'finished\n' });
}, 10_000);
