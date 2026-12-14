import { expect, it } from 'vitest';
import { HostedHostReplySchema } from './agent-host.js';

it('carries the optional organization instructions from the server to a hosted Claude turn', () => {
  const reply = {
    type: 'agent_host.host_reply',
    active: true,
    answer: null,
    turn: {
      sessionId: '01900000-0000-7000-8000-000000002e71',
      turnId: '01900000-0000-7000-8000-000000002e72',
      sandboxId: '01900000-0000-7000-8000-000000002e73',
      driver: 'claude-code',
      text: 'Start the task',
      checkpoint: null,
    },
  };
  expect(HostedHostReplySchema.parse(reply)).toEqual(reply);
  const instructions = { role: 'orchestrator', markdown: '# Shared rules', workers: true };
  expect(
    HostedHostReplySchema.parse({ ...reply, turn: { ...reply.turn, instructions } }),
  ).toMatchObject({ turn: { instructions } });
});
