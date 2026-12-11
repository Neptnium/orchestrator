import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { PermissionDecision } from '../src/drivers/agent-driver.js';
import { waitFor } from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

let harness: RuntimeHarness | null = null;

afterEach(async () => {
  await harness?.cleanup();
  harness = null;
});

// A driver that asks once and reports what it was told.
async function askOnce(): Promise<{
  harness: RuntimeHarness;
  answer: Promise<PermissionDecision>;
}> {
  let resolveAnswer: (answer: PermissionDecision) => void = () => undefined;
  const answer = new Promise<PermissionDecision>((resolve) => {
    resolveAnswer = resolve;
  });
  const h = await runtimeHarness(async (turn) => {
    resolveAnswer(
      await turn.requestPermission({
        toolCallId: null,
        title: 'Run a command',
        description: null,
        options: [
          { optionId: 'yes', label: 'Allow', kind: 'allow_once' },
          { optionId: 'no', label: 'Deny', kind: 'reject_once' },
        ],
      }),
    );
    return { stopReason: 'end_turn', usage: null };
  });
  await h.prompt();
  await waitFor(
    () => h.store.eventsAfter(0).some((e) => e.type === 'permission.requested'),
    'request',
  );
  return { harness: h, answer };
}

function requestIdOf(h: RuntimeHarness): string {
  const event = h.store.eventsAfter(0).find((e) => e.type === 'permission.requested');
  if (event?.type !== 'permission.requested') throw new Error('no request');
  return event.payload.requestId;
}

describe('F05: the runtime resolves a contradictory permission answer to deny', () => {
  it('a deny carrying an allow option reaches the driver and the log as deny', async () => {
    const run = await askOnce();
    harness = run.harness;
    await harness.command({
      kind: 'session.permission',
      commandId: randomUUID(),
      sessionId: harness.store.sessionId,
      requestId: requestIdOf(harness),
      decision: 'deny',
      optionId: 'yes',
    });
    expect(await run.answer).toEqual({ decision: 'deny', optionId: 'no' });
    const store = harness.store;
    await waitFor(
      () => store.eventsAfter(0).some((e) => e.type === 'permission.resolved'),
      'resolved',
    );
    const resolved = store.eventsAfter(0).find((e) => e.type === 'permission.resolved');
    expect(resolved?.payload).toMatchObject({ decision: 'deny', optionId: 'no' });
  });

  it('an allow carrying a reject option is denied', async () => {
    const run = await askOnce();
    harness = run.harness;
    await harness.command({
      kind: 'session.permission',
      commandId: randomUUID(),
      sessionId: harness.store.sessionId,
      requestId: requestIdOf(harness),
      decision: 'allow',
      optionId: 'no',
    });
    expect(await run.answer).toEqual({ decision: 'deny', optionId: 'no' });
  });

  it('a consistent allow is kept', async () => {
    const run = await askOnce();
    harness = run.harness;
    await harness.command({
      kind: 'session.permission',
      commandId: randomUUID(),
      sessionId: harness.store.sessionId,
      requestId: requestIdOf(harness),
      decision: 'allow',
      optionId: 'yes',
    });
    expect(await run.answer).toEqual({ decision: 'allow', optionId: 'yes' });
  });
});
