// F07 (review round 1): redaction removes secrets from free-form text only.
// Protocol values (enums, identifiers) equal to a secret are kept, so a
// redacted event is still a valid event.
import { rm } from 'node:fs/promises';
import { EventsPageSchema, type SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

// An accepted admin password that is also a protocol value (a tool status).
const PASSWORD = 'completed';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let provider: StubSandboxProvider;
let api: ApiClient;
let config: ReturnType<typeof testConfig>;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url, { ORCH_ADMIN_PASSWORD: PASSWORD });
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login(ADMIN_EMAIL, PASSWORD);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

describe('F07: redaction keeps events valid', () => {
  it('keeps enum values and identifiers equal to a secret, and redacts free text', async () => {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'redaction' });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const token = provider.tokenOf(sandboxId);
    const runner = new FakeRunner(server.url, sandboxId, token);
    await runner.connect();
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      { type: 'turn.started', payload: { turnId: 't1' } },
      {
        type: 'tool.call',
        payload: {
          turnId: 't1',
          toolCallId: `call-${PASSWORD}`,
          name: 'Bash',
          title: `echo ${PASSWORD}`,
          kind: 'execute',
          input: {
            command: `echo ${PASSWORD}`,
            nested: { stepId: PASSWORD, [`${PASSWORD}-flag`]: true },
            [PASSWORD]: 'a credential as a property name',
          },
        },
      },
      {
        type: 'permission.requested',
        payload: {
          turnId: 't1',
          requestId: `perm-${PASSWORD}`,
          toolCallId: `call-${PASSWORD}`,
          title: `Run echo ${PASSWORD}`,
          description: null,
          options: [{ optionId: PASSWORD, label: `Mark ${PASSWORD}`, kind: 'allow_once' }],
        },
      },
      {
        type: 'tool.result',
        payload: {
          turnId: 't1',
          toolCallId: `call-${PASSWORD}`,
          status: 'completed',
          output: `the build ${PASSWORD}; runner token ${token}`,
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    await runner.close();

    // Parsed with the protocol schema, like the web client does.
    const page = EventsPageSchema.parse(
      await api.json('GET', `/api/sessions/${session.id}/events`),
    );
    const byType = (type: string) => page.events.find((event) => event.type === type)?.payload;
    expect(byType('tool.call')).toMatchObject({
      toolCallId: `call-${PASSWORD}`,
      title: 'echo [redacted]',
      kind: 'execute',
    });
    // Property names of a tool's input are free-form too.
    expect(byType('tool.call')).toHaveProperty('input', {
      command: 'echo [redacted]',
      nested: { stepId: '[redacted]', '[redacted]-flag': true },
      '[redacted]': 'a credential as a property name',
    });
    expect(byType('permission.requested')).toMatchObject({
      requestId: `perm-${PASSWORD}`,
      title: 'Run echo [redacted]',
      options: [{ optionId: PASSWORD, label: 'Mark [redacted]', kind: 'allow_once' }],
    });
    const result = byType('tool.result') as { status: string; output: string };
    expect(result.status).toBe('completed');
    expect(result.output.includes(token)).toBe(false);
    expect(result.output).toBe('the build [redacted]; runner token [redacted]');
  });
});
