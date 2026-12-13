import { randomUUID } from 'node:crypto';
import type { RunnerCommand } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import type { AgentDriver, TurnContext, TurnResult } from '../src/drivers/agent-driver.js';
import { Harness, promptCommand } from './helpers.js';

it('runs a note request as a normal turn and reloads the driver before the next prompt after transfer', async () => {
  const h = await Harness.create();
  const close = vi.fn(() => Promise.resolve());
  const runTurn = vi.fn((turn: TurnContext): Promise<TurnResult> => {
    turn.emit({
      type: 'assistant.delta',
      payload: {
        turnId: turn.turnId,
        messageId: 'message',
        text: 'Branch is ready for the next agent.',
      },
    });
    return Promise.resolve({ stopReason: 'end_turn', usage: null });
  });
  const startSession = vi.fn<AgentDriver['startSession']>(() =>
    Promise.resolve({ close, runTurn }),
  );
  try {
    await h.startRunner({ driverFactory: () => ({ id: 'fake', startSession }) });
    const sessionId = randomUUID();
    await h.attach(sessionId);
    const note = promptCommand(
      sessionId,
      'Write a handoff note for the agent who will continue this session.',
    );
    h.server.sendCommand(note);
    expect((await h.nth(sessionId, 'turn.started')).payload.commandId).toBe(note.commandId);
    await h.nth(sessionId, 'turn.completed');
    expect(h.storage.ofType(sessionId, 'assistant.delta').at(-1)?.payload.text).toBe(
      'Branch is ready for the next agent.',
    );

    const from = randomUUID();
    const transfer: RunnerCommand = {
      kind: 'session.transfer',
      commandId: randomUUID(),
      sessionId,
      actorId: from,
      fromUserId: from,
      toUserId: randomUUID(),
      actorEmail: 'from@example.test',
      fromEmail: 'from@example.test',
      toEmail: 'to@example.test',
      note: 'Continue the work.',
      conversationContext: '[{"role":"user","text":"Earlier conversation"}]',
    };
    h.server.sendCommand(transfer);
    h.server.sendCommand(promptCommand(sessionId, 'Next message'));
    expect((await h.nth(sessionId, 'session.transferred')).payload).toMatchObject({
      commandId: transfer.commandId,
      toUserId: transfer.toUserId,
    });
    await h.nth(sessionId, 'turn.completed', 2);
    expect(startSession).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(runTurn.mock.calls[1]?.[0].text).toContain('Earlier conversation');
    expect(runTurn.mock.calls[1]?.[0].text).toContain('Next message');
  } finally {
    await h.cleanup();
  }
});
