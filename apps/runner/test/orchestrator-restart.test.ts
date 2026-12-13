import { expect, it } from 'vitest';
import { readBufferedEvents, waitFor } from './helpers.js';
import { runtimeHarness } from './runtime-harness.js';

it('gives the new agent prior context on its first turn and stores only the new prompts', async () => {
  const prior = JSON.stringify([{ role: 'user', text: 'Before stopping' }]);
  const driverPrompts: string[] = [];
  const harness = await runtimeHarness(
    (turn) => {
      driverPrompts.push(turn.text);
      return Promise.resolve({ stopReason: 'end_turn', usage: null });
    },
    { conversationContext: prior },
  );
  try {
    await harness.prompt('Pick up here');
    await harness.prompt('Next question');
    await waitFor(() => driverPrompts.length === 2, 'both driver turns');
    expect(driverPrompts[0]).toContain(prior);
    expect(driverPrompts[0]).toMatch(/Pick up here$/);
    expect(driverPrompts[1]).toBe('Next question');
    const events = await readBufferedEvents(harness.store);
    expect(
      events.flatMap((event) => (event.type === 'user.message' ? [event.payload.text] : [])),
    ).toEqual(['Pick up here', 'Next question']);
  } finally {
    await harness.cleanup();
  }
});
