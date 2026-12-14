import {
  type CreatedInvitation,
  MAX_AGENT_INSTRUCTIONS_BYTES,
  type Me,
  organizationAgentInstructionsPath,
  RunnerCommandSchema,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ApiClient } from './harness.js';
import {
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

let test: SettingsTestServer;
let organizationId: string;

beforeAll(async () => {
  test = await startSettingsServer();
  const account = await test.api.json<Me>('GET', '/api/auth/me');
  organizationId = account.currentOrganization!.id;
});

afterAll(async () => {
  await stopSettingsServer(test);
});

it('allows an organization admin to read and save instructions and audits only the field', async () => {
  const path = organizationAgentInstructionsPath(organizationId);
  expect(await test.api.json('GET', path)).toEqual({ markdown: '' });
  const invitation = await test.api.json<CreatedInvitation>(
    'POST',
    `/api/organizations/${organizationId}/invitations`,
    { email: 'instructions-admin@example.test', role: 'admin' },
  );
  const editor = new ApiClient(test.server.url);
  await editor.json('POST', '/api/invitations/register', {
    token: invitation.token,
    password: 'instructions-fixture-password',
  });
  expect((await editor.login(invitation.email, 'instructions-fixture-password')).status).toBe(200);
  expect((await test.other.request('GET', path)).status).toBe(403);
  expect((await test.other.request('PUT', path, { markdown: 'Refused' })).status).toBe(403);

  const markdown = '# Organization rules\n\nRun the focused tests.\n';
  expect(await editor.json('PUT', path, { markdown })).toEqual({ markdown });
  expect(await editor.json('GET', path)).toEqual({ markdown });
  const audit = await test.db
    .selectFrom('audit_events')
    .select(['metadata', 'organization_id'])
    .where('action', '=', 'organization.update')
    .where('outcome', '=', 'success')
    .execute();
  expect(audit).toEqual([
    { organization_id: organizationId, metadata: { fields: ['agentInstructions'] } },
  ]);
});

it('caps decoded UTF-8 bytes and snapshots the saved value in new attach commands', async () => {
  const path = organizationAgentInstructionsPath(organizationId);
  const first = '"'.repeat(MAX_AGENT_INSTRUCTIONS_BYTES);
  expect(await test.api.json('PUT', path, { markdown: first })).toEqual({ markdown: first });
  const oversize = { markdown: 'é'.repeat(MAX_AGENT_INSTRUCTIONS_BYTES / 2 + 1) };
  expect((await test.api.request('PUT', path, oversize)).status).toBe(400);
  const originalSession = await createSession(test.api);
  const updated = 'Review migration changes.';
  await test.api.json('PUT', path, { markdown: updated });
  const newSession = await createSession(test.api);

  for (const [session, markdown] of [
    [originalSession, first],
    [newSession, updated],
  ] as const) {
    const row = await test.db
      .selectFrom('runner_commands')
      .select('command')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.attach')
      .executeTakeFirstOrThrow();
    expect(RunnerCommandSchema.parse(row.command)).toMatchObject({ agentInstructions: markdown });
    const snapshot = await test.db
      .selectFrom('sessions')
      .select('agent_instructions')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    expect(snapshot.agent_instructions).toBe(markdown);
  }
  expect(await test.api.json('PUT', path, { markdown: '' })).toEqual({ markdown: '' });
});
