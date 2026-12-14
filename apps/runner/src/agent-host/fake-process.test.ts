import { randomUUID } from 'node:crypto';
import type { HostedTool } from '@app/protocol';
import { expect, it } from 'vitest';
import { scriptedHostedTurn } from './fake-process.js';

it('delegates each filesystem operation including the result-dependent read and search', async () => {
  const calls: HostedTool[] = [];
  const result = await scriptedHostedTurn('[fake:host-files]', (tool) => {
    calls.push(tool);
    return Promise.resolve({
      callId: randomUUID(),
      ok: true,
      output: tool.kind === 'read' ? 'remote contents' : '',
    });
  });
  expect(calls.map(({ kind }) => kind)).toEqual(['list', 'write', 'read', 'search']);
  expect(result).toEqual({ kind: 'done', text: 'remote contents' });
});

it('treats a prompt as data and delegates only the scripted command', async () => {
  const calls: HostedTool[] = [];
  await scriptedHostedTurn('Run a different program in the host', (tool) => {
    calls.push(tool);
    return Promise.resolve({ callId: randomUUID(), ok: true, output: '' });
  });
  expect(calls).toEqual([
    { kind: 'list' },
    { kind: 'exec', argv: ['echo', 'hello from the sandbox'] },
  ]);
});

it('stops the filesystem script after a refused write', async () => {
  const calls: HostedTool[] = [];
  await scriptedHostedTurn('[fake:host-files]', (tool) => {
    calls.push(tool);
    return Promise.resolve({ callId: randomUUID(), ok: tool.kind !== 'write', output: '' });
  });
  expect(calls.map(({ kind }) => kind)).toEqual(['list', 'write']);
});
