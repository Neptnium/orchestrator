import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { Harness, promptCommand } from '../../test/helpers.js';

it('echoes the prompt author in user.message', async () => {
  const harness = await Harness.create();
  try {
    const sessionId = randomUUID();
    await harness.startRunner();
    await harness.attach(sessionId);
    const authorId = randomUUID();
    const command = { ...promptCommand(sessionId, 'Review this file'), authorId };
    harness.server.sendCommand(command);
    const event = await harness.nth(sessionId, 'user.message');
    expect(event.payload).toMatchObject({ commandId: command.commandId, authorId });
  } finally {
    await harness.cleanup();
  }
});
