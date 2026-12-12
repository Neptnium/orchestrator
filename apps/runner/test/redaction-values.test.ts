// F07 (review round 1): redaction removes secrets from free-form text only.
// Protocol values (enums, identifiers) equal to a secret are kept, so events
// and frames stay valid. A separate file: the redactor is process-wide, and
// these secrets are ordinary words.
import { randomUUID } from 'node:crypto';
import { parseSessionEvent } from '@app/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { PermissionDecision } from '../src/drivers/agent-driver.js';
import { secrets } from '../src/secrets.js';
import {
  expectCompleteLog,
  Harness,
  permissionCommand,
  promptCommand,
  readBufferedEvents,
  waitFor,
} from './helpers.js';
import { type RuntimeHarness, runtimeHarness } from './runtime-harness.js';

// Accepted as secrets (8 characters or more) and equal to protocol values.
const STATUS = 'completed';
const OPTION_KIND = 'allow_once';

let h: Harness | null = null;
let runtime: RuntimeHarness | null = null;

afterEach(async () => {
  await h?.cleanup();
  await runtime?.cleanup();
  h = null;
  runtime = null;
});

describe('F07: redaction keeps events and frames valid', () => {
  it('sends a turn whose enum values equal secrets as valid frames', async () => {
    secrets.add(STATUS);
    secrets.add(OPTION_KIND);
    const harness = await Harness.create();
    h = harness;
    const sessionId = randomUUID();
    await harness.startRunner();
    await harness.attach(sessionId);
    harness.server.sendCommand(promptCommand(sessionId, `report when ${STATUS}`));
    await waitFor(
      () =>
        harness.storage.ofType(sessionId, 'permission.requested').length === 1 ||
        harness.storage.protocolErrors.length > 0,
      'permission request',
    );
    expect(harness.storage.protocolErrors).toEqual([]);
    const [requested] = harness.storage.ofType(sessionId, 'permission.requested');
    expect(requested!.payload.options.map((option) => option.kind)).toContain(OPTION_KIND);
    harness.server.sendCommand(permissionCommand(sessionId, requested!.payload.requestId, 'allow'));
    await harness.nth(sessionId, 'turn.completed');
    expectCompleteLog(harness.storage, sessionId);
    const results = harness.storage.ofType(sessionId, 'tool.result');
    expect(results.some((event) => event.payload.status === STATUS)).toBe(true);
    expect(harness.storage.ofType(sessionId, 'user.message')[0]!.payload.text).toBe(
      'report when [redacted]',
    );
  });

  it('keeps identifiers equal to secrets, so a permission answer reaches the driver', async () => {
    secrets.add(STATUS);
    const answers: PermissionDecision[] = [];
    const harness = await runtimeHarness(async (turn) => {
      turn.emit({
        type: 'tool.call',
        payload: {
          turnId: turn.turnId,
          toolCallId: `call-${STATUS}`,
          name: 'Bash',
          title: 'Bash',
          kind: 'execute',
          input: { [STATUS]: 'yes', args: [{ [`${STATUS}-at`]: 1 }] },
        },
      });
      answers.push(
        await turn.requestPermission({
          toolCallId: `call-${STATUS}`,
          title: `Mark the task ${STATUS}`,
          description: null,
          options: [
            { optionId: `opt-${STATUS}`, label: `Mark ${STATUS}`, kind: 'allow_once' },
            { optionId: 'reject', label: 'Reject', kind: 'reject_once' },
          ],
        }),
      );
      turn.emit({
        type: 'tool.result',
        payload: {
          turnId: turn.turnId,
          toolCallId: `call-${STATUS}`,
          status: 'completed',
          output: `task ${STATUS}`,
        },
      });
      return { stopReason: 'end_turn', usage: null };
    });
    runtime = harness;
    await harness.prompt();
    await waitFor(
      async () =>
        (await readBufferedEvents(harness.store)).some((e) => e.type === 'permission.requested'),
      'permission request',
    );
    const requested = (await readBufferedEvents(harness.store)).find(
      (e) => e.type === 'permission.requested',
    );
    if (requested?.type !== 'permission.requested') throw new Error('no permission request');
    // Answered with the option id as stored (what the web client sends).
    const option = requested.payload.options[0]!;
    await harness.command({
      ...permissionCommand(harness.store.sessionId, requested.payload.requestId, 'allow'),
      kind: 'session.permission',
      optionId: option.optionId,
    } as Parameters<RuntimeHarness['command']>[0]);
    await waitFor(
      async () =>
        (await readBufferedEvents(harness.store)).some((e) => e.type === 'turn.completed'),
      'turn completed',
    );

    expect(answers).toEqual([{ decision: 'allow', optionId: `opt-${STATUS}` }]);
    const events = (await readBufferedEvents(harness.store)).map((event) =>
      parseSessionEvent(event),
    );
    const stored = events.find((e) => e.type === 'permission.requested');
    expect(stored?.payload).toMatchObject({
      toolCallId: `call-${STATUS}`,
      title: 'Mark the task [redacted]',
      options: [
        { optionId: `opt-${STATUS}`, label: 'Mark [redacted]', kind: 'allow_once' },
        { optionId: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(events.find((e) => e.type === 'tool.call')?.payload).toHaveProperty('input', {
      '[redacted]': 'yes',
      args: [{ '[redacted]-at': 1 }],
    });
    expect(events.find((e) => e.type === 'tool.result')?.payload).toMatchObject({
      status: 'completed',
      output: 'task [redacted]',
    });
  });
});
