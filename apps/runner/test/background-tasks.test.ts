import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverSessionContext } from '../src/drivers/agent-driver.js';
import { readBufferedEvents, waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

let harness: RuntimeHarness | null = null;

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
});

describe('background task commands', () => {
  it('rejects a stop for an unknown task', async () => {
    harness = await runtimeHarness(() => Promise.resolve({ stopReason: 'end_turn', usage: null }));
    const sessionId = harness.store.sessionId;
    const before = (await readBufferedEvents(harness.store)).length;
    const stopTask = await harness.command({
      kind: 'session.stop_task',
      commandId: randomUUID(),
      sessionId,
      taskId: 'bg-1',
    });
    expect(stopTask).toEqual({
      acked: false,
      rejected: 'Task is not running or cannot be stopped',
    });
    expect(await readBufferedEvents(harness.store)).toHaveLength(before);
  });

  it('records a stop once even when the driver reports the end before acknowledging it', async () => {
    let report: DriverSessionContext['emit'];
    const runTurn = () => Promise.resolve({ stopReason: 'end_turn' as const, usage: null });
    const stopTask = vi.fn((taskId: string) => {
      report?.({
        type: 'task.ended',
        payload: { taskId, status: 'stopped', exitCode: null, summary: 'Stopped', commandId: null },
      });
      return Promise.resolve();
    });
    harness = await runtimeHarness(runTurn, {
      startSession: (ctx) => {
        report = ctx.emit;
        return Promise.resolve({ runTurn, stopTask, close: () => Promise.resolve() });
      },
    });
    const task = {
      taskId: 'bg-1',
      turnId: null,
      toolCallId: null,
      kind: 'shell' as const,
      title: 'watch',
      command: 'watch',
      canStop: true,
    };
    report?.({ type: 'task.started', payload: { ...task, taskId: 'monitor', canStop: false } });
    report?.({ type: 'task.started', payload: task });
    report?.({ type: 'task.updated', payload: { taskId: task.taskId, summary: 'watching' } });
    const command = {
      kind: 'session.stop_task' as const,
      commandId: randomUUID(),
      sessionId: harness.store.sessionId,
      taskId: task.taskId,
    };
    expect(await harness.command({ ...command, taskId: 'monitor' })).toMatchObject({
      acked: false,
    });
    expect(await harness.command(command)).toEqual({ acked: true, rejected: null });
    expect(harness.store.hasCommand(command.commandId)).toBe(true);
    expect(await harness.command({ ...command, commandId: randomUUID() })).toMatchObject({
      acked: false,
    });
    expect(stopTask).toHaveBeenCalledExactlyOnceWith(task.taskId);
    expect(
      (await readBufferedEvents(harness.store))
        .filter((event) => event.type.startsWith('task.'))
        .slice(-3),
    ).toMatchObject([
      { type: 'task.started', payload: task },
      { type: 'task.updated', payload: { taskId: task.taskId, summary: 'watching' } },
      {
        type: 'task.ended',
        payload: {
          taskId: task.taskId,
          status: 'stopped',
          commandId: command.commandId,
          summary: 'Stopped',
        },
      },
    ]);

    const store = harness.store;
    await harness.command({
      kind: 'session.detach',
      commandId: randomUUID(),
      sessionId: store.sessionId,
      reason: 'test',
    });
    await waitFor(
      async () => (await readBufferedEvents(store)).at(-1)?.type === 'session.detached',
      'detached',
    );
    expect(
      (await readBufferedEvents(store)).filter((event) => event.type === 'task.ended'),
    ).toMatchObject([
      { payload: { taskId: task.taskId, status: 'stopped' } },
      { payload: { taskId: 'monitor', status: 'lost', commandId: null } },
    ]);
  });
});
