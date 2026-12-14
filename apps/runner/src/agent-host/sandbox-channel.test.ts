import { randomUUID } from 'node:crypto';
import type { HostedSandboxMessage } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import { HostedSandboxChannel } from './sandbox-channel.js';

const signal = new AbortController().signal;
const request: HostedSandboxMessage = {
  action: 'poll',
  sessionId: randomUUID(),
  turnId: randomUUID(),
};

it('routes tool requests only to the matching pending turn', async () => {
  const send = vi.fn(() => true);
  const channel = new HostedSandboxChannel(send);
  const result = channel.exchange(request, signal);
  const step = { kind: 'tool', callId: randomUUID(), tool: { kind: 'list' } } as const;
  channel.receive({
    type: 'agent_host.sandbox_reply',
    sessionId: request.sessionId,
    turnId: randomUUID(),
    step: { kind: 'failed' },
  });
  channel.receive({
    type: 'agent_host.sandbox_reply',
    sessionId: request.sessionId,
    turnId: request.turnId,
    step,
  });
  expect(send).toHaveBeenCalledOnce();
  expect(await result).toEqual(step);
});

it('fails a disconnected exchange without resending the tool', async () => {
  const send = vi.fn(() => true);
  const channel = new HostedSandboxChannel(send);
  const result = channel.exchange(request, signal);
  channel.disconnect();
  expect(await result).toEqual({ kind: 'failed' });
  expect(send).toHaveBeenCalledOnce();
});
