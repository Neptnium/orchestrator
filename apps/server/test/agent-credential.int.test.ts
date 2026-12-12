// The agent credential route: the runner of a session's sandbox gets the
// credential its agent needs, on demand, and nothing else does. The token
// never goes into a sandbox's environment, a log line, an event, a runner
// command or a database row; a server without it refuses with a reason the
// session fails with.
import { randomUUID } from 'node:crypto';
import {
  AGENT_CREDENTIAL_KEY_ENV,
  agentCredentialAad,
  AgentCredentialErrorSchema,
  type AgentCredentialPayload,
  AgentCredentialPayloadSchema,
  AgentCredentialResponseSchema,
  type EventBody,
  runnerAgentCredentialPath,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLAUDE_TOKEN_NOT_CONFIGURED } from '../src/agent-credentials/env-agent-credential-provider.js';
import { waitForSandboxStart } from './harness.js';
import { openAgentCredential } from './open-agent-credential.js';
import {
  attach,
  connectRunner,
  createSession,
  history,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
  waitForStatus,
} from './settings-harness.js';

/** What a runner that fetches the agent credential announces. */
const CAPABILITY = 'agent_credential.fetch';

// A dummy value: real credentials are never used in tests.
const TOKEN = `dummy-claude-token-${randomUUID()}`;

/** Everything the servers of this file write to stdout and stderr. */
const output: string[] = [];
const capture = (chunk: string | Uint8Array): boolean => {
  output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
  return true;
};
const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(capture);

afterAll(() => {
  stdout.mockRestore();
  stderr.mockRestore();
  // The servers logged at debug level; the token was never written, not
  // even for the redactor to replace.
  const text = output.join('');
  expect(text).toContain('agent credential served');
  expect(text).not.toContain(TOKEN);
  const credentialLines = text
    .split('\n')
    .filter((line) => line.includes('"scope":"agent-credentials"'));
  expect(credentialLines.length).toBeGreaterThan(0);
  for (const line of credentialLines) expect(line).not.toContain('[redacted]');
});

/** Calls the route with a sandbox's token. */
function credentialRequest(
  test: SettingsTestServer,
  sessionId: string,
  token: string | null,
  body: unknown = { requestId: randomUUID() },
): Promise<Response> {
  return fetch(`${test.server.url}/api/runner/sessions/${sessionId}/agent-credential`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

/**
 * Asks for a session's credential as its runner does, checks the answer's
 * envelope, and opens it with the private key the server put in the
 * sandbox's container environment.
 */
async function credentialOf(
  test: SettingsTestServer,
  session: SessionDetail,
): Promise<AgentCredentialPayload['variables']> {
  await waitForSandboxStart(test.api, session.id);
  const requestId = randomUUID();
  const response = await credentialRequest(
    test,
    session.id,
    test.provider.tokenOf(session.sandboxId ?? ''),
    { requestId },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const text = await response.text();
  // Sealed: the value never crosses the network in clear.
  expect(text).not.toContain(TOKEN);
  const body = AgentCredentialResponseSchema.parse(JSON.parse(text));
  expect(body.requestId).toBe(requestId);
  if (body.sealed === null) return [];
  const privateKey = test.provider.specs.get(session.sandboxId ?? '')?.env[
    AGENT_CREDENTIAL_KEY_ENV
  ];
  expect(privateKey).toBeDefined();
  const opened = openAgentCredential(
    privateKey ?? '',
    body.sealed,
    agentCredentialAad(session.id, requestId),
  );
  return AgentCredentialPayloadSchema.parse(JSON.parse(opened)).variables;
}

/** Checks a refusal's status, code and headers; returns its message. */
async function refusal(response: Response, status: number, code: string): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = AgentCredentialErrorSchema.parse(await response.json());
  expect(body.code).toBe(code);
  return body.message;
}

/** Tells whether any row of the database holds the value, in any text column. */
async function databaseHolds(test: SettingsTestServer, value: string): Promise<boolean> {
  const { rows } = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'`.execute(test.db);
  for (const { table_name } of rows) {
    const found = await sql<{ found: boolean }>`
      select exists (
        select 1 from ${sql.table(table_name)} as t
        where position(${value} in t::text) > 0
      ) as found`.execute(test.db);
    if (found.rows[0]?.found === true) return true;
  }
  return false;
}

describe('with the Claude token configured', () => {
  let test: SettingsTestServer;

  beforeAll(async () => {
    test = await startSettingsServer({
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test',
      ORCH_LOG_LEVEL: 'debug',
    });
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  it('serves the token to the runner of a claude-code session only, never in its container', async () => {
    const claude = await createSession(test.api, { driver: 'claude-code' });
    const codex = await createSession(test.api, { driver: 'codex' });
    const fake = await createSession(test.api, {});

    expect(await credentialOf(test, claude)).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    // No server credential is an answer, not a failure: Codex logs in from
    // inside the sandbox, the fake driver needs none.
    expect(await credentialOf(test, codex)).toEqual([]);
    expect(await credentialOf(test, fake)).toEqual([]);

    // What the server asked the sandbox provider to create: the container's
    // environment and everything else Docker would show in `docker inspect`.
    // Each container gets its own key; the server keeps the public half only.
    const keys = new Set<string>();
    for (const session of [claude, codex, fake]) {
      const spec = test.provider.specs.get(session.sandboxId ?? '');
      expect(spec).toBeDefined();
      expect(spec?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(JSON.stringify(spec)).not.toContain(TOKEN);
      const privateKey = spec?.env[AGENT_CREDENTIAL_KEY_ENV] ?? '';
      keys.add(privateKey);
      expect(await databaseHolds(test, privateKey)).toBe(false);
      const row = await test.db
        .selectFrom('sandboxes')
        .select('agent_credential_key')
        .where('id', '=', session.sandboxId ?? '')
        .executeTakeFirstOrThrow();
      expect(row.agent_credential_key).toMatch(/^MCowBQYDK2VuAyEA/);
    }
    expect(keys.size).toBe(3);
    expect(test.provider.specs.get(claude.sandboxId ?? '')?.image).toBe('agents-image:test');

    // Nor in the attach command, the session's events or any row.
    const { runner, command } = await attach(test, claude, [CAPABILITY]);
    expect(JSON.stringify(command)).not.toContain(TOKEN);
    await runner.emit(claude.id, 2, READY);
    expect(JSON.stringify(await history(test.api, claude.id))).not.toContain(TOKEN);
    expect(JSON.stringify(runner.received)).not.toContain(TOKEN);
    expect(await databaseHolds(test, claude.id)).toBe(true);
    expect(await databaseHolds(test, TOKEN)).toBe(false);
  });

  it('refuses another sandbox, a missing or wrong token, an ended session and a malformed request', async () => {
    const session = await createSession(test.api, { driver: 'claude-code' });
    const other = await createSession(test.api, {});
    await waitForSandboxStart(test.api, session.id);
    await waitForSandboxStart(test.api, other.id);
    const ownToken = test.provider.tokenOf(session.sandboxId ?? '');
    const otherToken = test.provider.tokenOf(other.sandboxId ?? '');

    // A session not attached to the token's sandbox: one code for "not
    // yours" and "does not exist".
    await refusal(await credentialRequest(test, session.id, otherToken), 404, 'not_found');
    await refusal(await credentialRequest(test, randomUUID(), ownToken), 404, 'not_found');
    await refusal(await credentialRequest(test, 'not-a-uuid', ownToken), 404, 'not_found');
    await refusal(await credentialRequest(test, session.id, null), 401, 'unauthorized');
    await refusal(
      await credentialRequest(test, session.id, `runner_${randomUUID()}`),
      401,
      'unauthorized',
    );
    const malformed = await credentialRequest(test, session.id, ownToken, { requestId: 'x' });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('cache-control')).toBe('no-store');
    expect(runnerAgentCredentialPath(session.id)).toBe(
      `/api/runner/sessions/${session.id}/agent-credential`,
    );

    // A sandbox created before sandboxes had a key: nothing to seal to.
    const key = await test.db
      .selectFrom('sandboxes')
      .select('agent_credential_key')
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirstOrThrow();
    await test.db
      .updateTable('sandboxes')
      .set({ agent_credential_key: null })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    await refusal(await credentialRequest(test, session.id, ownToken), 409, 'no_sandbox_key');
    await test.db
      .updateTable('sandboxes')
      .set({ agent_credential_key: key.agent_credential_key })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    expect(await credentialOf(test, session)).toHaveLength(1);

    // A session that ended while its sandbox lives on.
    await test.db
      .updateTable('sessions')
      .set({ status: 'stopped' })
      .where('id', '=', session.id)
      .execute();
    await refusal(await credentialRequest(test, session.id, ownToken), 410, 'session_closed');
  });

  it('fails a claude-code session rather than attach it to a runner that cannot fetch the credential', async () => {
    const session = await createSession(test.api, { driver: 'claude-code' });
    // An agents image older than the server: its runner only reads the
    // container environment, which no longer holds the token.
    const runner = await connectRunner(test, session, ['session.configure', 'scripts']);
    const failed = await waitForStatus(test.api, session.id, 'failed');
    expect(failed.sandbox?.status).toBe('failed');
    const last = (await history(test.api, session.id)).at(-1);
    expect(last?.type).toBe('session.failed');
    expect(last?.payload).toMatchObject({ reason: 'provision_failed' });
    expect(JSON.stringify(last?.payload)).toContain('agent_credential.fetch');
    expect(JSON.stringify(last?.payload)).toContain('rebuild the agents image');
    expect(runner.received.some((m) => m.type === 'command')).toBe(false);
    // A fake session needs no credential: any runner attaches it.
    const fake = await createSession(test.api, {});
    const { command } = await attach(test, fake, ['session.configure']);
    expect(command.driver).toBe('fake');
  });

  it('still attaches a claude-code sandbox provisioned before keys to its old runner', async () => {
    // Created by the previous server: no key on its row, the token in its
    // container environment, which its old runner reads.
    const session = await createSession(test.api, { driver: 'claude-code' });
    await waitForSandboxStart(test.api, session.id);
    await test.db
      .updateTable('sandboxes')
      .set({ agent_credential_key: null })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    const { command } = await attach(test, session, ['session.configure', 'scripts']);
    expect(command).toMatchObject({ sessionId: session.id, driver: 'claude-code' });
    const sandbox = await test.db
      .selectFrom('sandboxes')
      .select('status')
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirstOrThrow();
    expect(sandbox.status).not.toBe('failed');
  });

  it('refuses a token without the agent_credential scope, and one of an earlier generation', async () => {
    const session = await createSession(test.api, { driver: 'claude-code' });
    await waitForSandboxStart(test.api, session.id);
    const token = test.provider.tokenOf(session.sandboxId ?? '');
    expect(await credentialOf(test, session)).toHaveLength(1);
    const scopes = (values: string[]) =>
      test.db
        .updateTable('runner_tokens')
        .set({ scopes: values })
        .where('sandbox_id', '=', session.sandboxId ?? '')
        .execute();

    await scopes(['events', 'git']);
    const withoutScope = await credentialRequest(test, session.id, token);
    expect(await withoutScope.clone().text()).not.toContain(TOKEN);
    await refusal(withoutScope, 403, 'insufficient_scope');

    await scopes(['agent_credential']);
    expect(await credentialOf(test, session)).toHaveLength(1);
    // A new generation of the sandbox (a new container): the token no longer holds.
    await test.db
      .updateTable('sandboxes')
      .set({ generation: sql<number>`generation + 1` })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    const superseded = await credentialRequest(test, session.id, token);
    expect(await superseded.clone().text()).not.toContain(TOKEN);
    await refusal(superseded, 401, 'token_superseded');
  });

  it('refuses once a stop is queued, before the session has ended', async () => {
    const session = await createSession(test.api, { driver: 'claude-code' });
    const { runner } = await attach(test, session, [CAPABILITY]);
    await runner.emit(session.id, 2, READY);
    expect(await credentialOf(test, session)).toHaveLength(1);
    expect((await test.api.request('POST', `/api/sessions/${session.id}/stop`)).status).toBe(202);
    expect((await runner.nextCommand('session.detach')).reason).toBe('stop_requested');
    // Cleanup can still run in the sandbox and ask: the session has not ended.
    const detail = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(['stopped', 'crashed', 'failed']).not.toContain(detail.status);
    await refusal(
      await credentialRequest(test, session.id, test.provider.tokenOf(session.sandboxId ?? '')),
      410,
      'session_closed',
    );
  });

  it('seals each answer to the asking sandbox and request only', async () => {
    const session = await createSession(test.api, { driver: 'claude-code' });
    const other = await createSession(test.api, { driver: 'claude-code' });
    await waitForSandboxStart(test.api, session.id);
    const requestId = randomUUID();
    const response = await credentialRequest(
      test,
      session.id,
      test.provider.tokenOf(session.sandboxId ?? ''),
      { requestId },
    );
    const { sealed } = AgentCredentialResponseSchema.parse(await response.json());
    expect(sealed).not.toBeNull();
    if (sealed === null) return;
    const own = test.provider.specs.get(session.sandboxId ?? '')?.env[AGENT_CREDENTIAL_KEY_ENV];
    const foreign = test.provider.specs.get(other.sandboxId ?? '')?.env[AGENT_CREDENTIAL_KEY_ENV];
    const aad = agentCredentialAad(session.id, requestId);
    expect(openAgentCredential(own ?? '', sealed, aad)).toContain(TOKEN);
    // A network observer, another sandbox or a replay to another request cannot open it.
    expect(() => openAgentCredential(foreign ?? '', sealed, aad)).toThrow();
    expect(() =>
      openAgentCredential(own ?? '', sealed, agentCredentialAad(session.id, randomUUID())),
    ).toThrow();
  });
});

describe('without the Claude token', () => {
  let test: SettingsTestServer;

  beforeAll(async () => {
    test = await startSettingsServer({ ORCH_LOG_LEVEL: 'debug' });
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  it('refuses with not_configured, and the session fails with that reason', async () => {
    // A claude-code session cannot be created without the token; one created
    // before the server lost it is simulated by changing a session's driver.
    const session = await createSession(test.api, {});
    await test.db
      .updateTable('sessions')
      .set({ driver: 'claude-code' })
      .where('id', '=', session.id)
      .execute();
    await waitForSandboxStart(test.api, session.id);
    const message = await refusal(
      await credentialRequest(test, session.id, test.provider.tokenOf(session.sandboxId ?? '')),
      409,
      'not_configured',
    );
    expect(message).toBe(CLAUDE_TOKEN_NOT_CONFIGURED);

    // The runner reports it as a fatal error; the server fails the session.
    const { runner } = await attach(test, session, [CAPABILITY]);
    const fatal: EventBody = {
      type: 'agent.error',
      payload: { turnId: null, message, code: 'agent_credential_missing', fatal: true },
    };
    await runner.emit(session.id, 2, [READY[0] as EventBody, fatal]);
    const detach = await runner.nextCommand('session.detach');
    expect(detach.reason).toBe('driver_failed');
    await runner.emit(session.id, 4, [
      { type: 'session.detached', payload: { reason: detach.reason } },
    ]);
    await waitForStatus(test.api, session.id, 'failed');
    expect((await history(test.api, session.id)).at(-1)).toMatchObject({
      type: 'session.failed',
      payload: { reason: 'driver_failed', message: CLAUDE_TOKEN_NOT_CONFIGURED },
    });
  });
});
