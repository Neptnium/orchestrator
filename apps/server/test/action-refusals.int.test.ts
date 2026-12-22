// In Auto, an action Claude Code's classifier refused (`action.refused`,
// written by the runner): an audit event, a warning in the server log, and
// one notification per short window that counts a burst.
import { randomUUID } from 'node:crypto';
import type { EventBody, Me } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { JsonLogger } from '../src/common/logger.js';
import {
  attach,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const logs: unknown[][] = [];
class RecordingLogger extends JsonLogger {
  override child(): JsonLogger {
    return this;
  }
  override warn(...values: unknown[]): void {
    logs.push(values);
  }
}

let test: SettingsTestServer;
let owner: Me;

beforeAll(async () => {
  test = await startSettingsServer({}, { logger: new RecordingLogger() });
  owner = await test.api.json<Me>('GET', '/api/auth/me');
});

afterAll(async () => {
  await stopSettingsServer(test);
});

it('audits, logs and notifies once for a burst of refusals', async () => {
  const session = await createSession(test.api, { name: 'cleanup' });
  const { runner, command } = await attach(test, session, ['approval_modes']);
  const refusal = (n: number) => ({
    type: 'action.refused' as const,
    payload: { turnId: 'turn-1', toolCallId: `call-${String(n)}`, reason: 'Deletes the disk' },
  });
  const batch: EventBody[] = [
    ...READY,
    { type: 'turn.started', payload: { turnId: 'turn-1' } },
    ...[1, 2, 3].flatMap((n) => [
      {
        type: 'tool.call' as const,
        payload: {
          turnId: 'turn-1',
          toolCallId: `call-${String(n)}`,
          kind: 'execute' as const,
          name: 'Bash',
          title: 'rm -rf /',
          input: { command: 'rm -rf /' },
        },
      },
      refusal(n),
    ]),
  ];
  await runner.emit(session.id, command.nextSeq, batch);
  // The runner resends the same events (a reconnect): stored once, so no
  // second audit, warning or notification.
  await runner.emit(session.id, command.nextSeq, batch);

  const audits = await test.db
    .selectFrom('audit_events')
    .select(['actor_kind', 'actor_session_id', 'target_kind', 'target_id', 'outcome', 'metadata'])
    .where('action', '=', 'session.action_refused')
    .where('target_id', '=', session.id)
    .execute();
  expect(audits).toHaveLength(3);
  expect(audits[0]).toMatchObject({
    actor_kind: 'runner',
    actor_session_id: session.id,
    target_kind: 'session',
    outcome: 'denied',
    metadata: {
      turnId: 'turn-1',
      tool: 'Bash',
      kind: 'execute',
      title: 'rm -rf /',
      reason: 'Deletes the disk',
    },
  });

  // The log line names the session, never the command.
  const warnings = logs.filter(([message]) => message === 'agent action refused in auto');
  expect(warnings).toHaveLength(3);
  expect(JSON.stringify(warnings)).not.toContain('rm -rf');
  expect(warnings[0]?.[1]).toMatchObject({ sessionId: session.id, turnId: 'turn-1' });

  const notifications = await test.db
    .selectFrom('notifications')
    .select(['type', 'title', 'description', 'read_at'])
    .where('user_id', '=', owner.id)
    .where('session_id', '=', session.id)
    .where('type', '=', 'action_blocked')
    .execute();
  expect(notifications).toEqual([
    {
      type: 'action_blocked',
      title: 'cleanup: action blocked',
      description: 'In Auto, the agent refused 3 actions it judged dangerous.',
      read_at: null,
    },
  ]);
});

it('notifies a request the agent asks about, even one the fixed Auto rule would allow', async () => {
  const session = await createSession(test.api, { name: 'edits' });
  expect(session.approvalMode).toBe('auto');
  const { runner, command } = await attach(test, session, ['session.configure', 'approval_modes']);
  const edit = (n: number): EventBody => ({
    type: 'tool.call',
    payload: {
      turnId: 'turn-1',
      toolCallId: `edit-${String(n)}`,
      kind: 'edit',
      name: 'Edit',
      title: 'Edit README.md',
      input: null,
    },
  });
  const request = (n: number, agentDecides: boolean): EventBody => ({
    type: 'permission.requested',
    payload: {
      turnId: 'turn-1',
      requestId: randomUUID(),
      toolCallId: `edit-${String(n)}`,
      title: 'Edit README.md',
      description: null,
      options: [{ optionId: 'once', label: 'Allow once', kind: 'allow_once' }],
      ...(agentDecides ? { agentDecides: true as const } : {}),
    },
  });
  const needsInput = () =>
    test.db
      .selectFrom('notifications')
      .select('id')
      .where('session_id', '=', session.id)
      .where('type', '=', 'needs_input')
      .execute();
  // Without the flag, the fixed rule allows an edit in Auto: no notification.
  await runner.emit(session.id, command.nextSeq, [
    ...READY,
    { type: 'turn.started', payload: { turnId: 'turn-1' } },
    edit(1),
    request(1, false),
  ]);
  expect(await needsInput()).toEqual([]);
  // With it, the person answers: notified.
  await runner.emit(session.id, command.nextSeq + 5, [edit(2), request(2, true)]);
  expect(await needsInput()).toHaveLength(1);
});
