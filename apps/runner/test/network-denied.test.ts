import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { Harness, waitFor } from './helpers.js';

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

it('writes network.denied for each refusal the server reports, and refuses it once detached', async () => {
  const h = await Harness.create();
  harness = h;
  await h.startRunner();
  const sessionId = randomUUID();
  await h.attach(sessionId);

  const denied = {
    kind: 'session.network_denied' as const,
    commandId: randomUUID(),
    sessionId,
    host: 'denied.example.com',
    port: 443,
  };
  h.server.sendCommand(denied);
  expect((await h.nth(sessionId, 'network.denied')).payload).toEqual({
    host: 'denied.example.com',
    port: 443,
  });
  await waitFor(() => h.storage.commands.get(denied.commandId)?.status === 'acked', 'notice ack');
  // A resent command is not written twice.
  h.server.sendCommand(denied);
  h.server.sendCommand({ ...denied, commandId: randomUUID(), port: 80 });
  expect((await h.nth(sessionId, 'network.denied', 2)).payload.port).toBe(80);

  h.server.sendCommand({
    sessionId,
    commandId: randomUUID(),
    kind: 'session.detach',
    reason: 'stopped',
  });
  await h.nth(sessionId, 'session.detached');
  const late = { ...denied, commandId: randomUUID() };
  h.server.sendCommand(late);
  await waitFor(
    () => h.storage.commands.get(late.commandId)?.status === 'rejected',
    'notice refused once detached',
  );
  expect(h.storage.ofType(sessionId, 'network.denied')).toHaveLength(2);
});
