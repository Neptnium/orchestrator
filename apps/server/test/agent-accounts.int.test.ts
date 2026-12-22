// Agent accounts (docs/protocol.md, "Agent accounts"): pasted keys and
// tokens sealed at rest and listed masked, the credential provider and its
// environment fallback, and the CLI sign-in in a short-lived sandbox. No
// secret ever appears in an answer, an event, a log line or a database row
// in clear. Real credentials and real agent CLIs are never used: the last
// part runs the built runner (`pnpm build`) with a fake CLI.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_CREDENTIAL_KEY_ENV,
  type AgentAccount,
  type AgentAccountOptions,
  type Me,
  AgentAccountErrorSchema,
  type AgentAccountsList,
  type AgentLogin,
  agentCredentialAad,
  AgentCredentialErrorSchema,
  type AgentCredentialPayload,
  AgentCredentialPayloadSchema,
  AgentCredentialResponseSchema,
  type DriverInfo,
  RUNNER_WS_PATH,
  type OrchestratorHome,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  AGENT_CREDENTIAL_PROVIDER,
  type AgentCredentialProvider,
} from '../src/agent-credentials/agent-credential-provider.js';
import { AgentLoginsService } from '../src/agent-accounts/agent-logins.service.js';
import { ENVIRONMENT_AGENT_ACCOUNT_IDS } from '../src/agent-accounts/environment-accounts.js';
import { CLAUDE_CODE_NO_ACCOUNT } from '../src/sessions/drivers.js';
import {
  SandboxImageIncompatibleError,
  SandboxImageMissingError,
  type SandboxSpec,
} from '../src/sandbox/sandbox-provider.js';
import {
  FakeRunner,
  RUNNER_EPOCH_HEADERS,
  StubSandboxProvider,
  waitFor,
  waitForSandboxStart,
} from './harness.js';
import { openAgentCredential } from './open-agent-credential.js';
import {
  createProject,
  createSession,
  history,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const KEY = randomBytes(32).toString('base64');
const KEY2 = randomBytes(32).toString('base64');
const KEY3 = randomBytes(32).toString('base64');

/*
 * Dummy values in each vendor's format, built at run time so no source line
 * looks like a credential (the pre-commit hook refuses those).
 */
const body = (): string => `Dummy${randomUUID().replaceAll('-', '')}Value`;
const ANTHROPIC_KEY = ['sk', 'ant', `api03-${body()}`].join('-');
const CLAUDE_TOKEN = ['sk', 'ant', `oat01-${body()}`].join('-');
const OPENAI_KEY = ['sk', `proj-${body()}`].join('-');
/** What a user pastes back from Claude's page. */
const CODE = `fakeAuthCode${randomUUID().replaceAll('-', '')}#fakeState0123`;
/** What the fake CLI writes in its home. */
const CLI_CREDENTIAL = `dummy-cli-credential-${randomUUID()}`;
/** The server's own token, the fallback. */
const ENV_TOKEN = `dummy-env-claude-token-${randomUUID()}`;
const GEMINI_KEY = `AIza${randomUUID().replaceAll('-', '')}xyz`;
const ENV_OPENAI_KEY = `dummy-env-openai-key-${randomUUID()}`;
const SECRETS = [
  GEMINI_KEY,
  ANTHROPIC_KEY,
  CLAUDE_TOKEN,
  OPENAI_KEY,
  CODE,
  CLI_CREDENTIAL,
  ENV_TOKEN,
  ENV_OPENAI_KEY,
];

const CLAUDE_URL = 'https://claude.com/cai/oauth/authorize?code=true&state=fakeState0123';

/** Everything the servers (and the real runner) of this file print. */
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
  const text = output.join('');
  expect(text).toContain('agent account added');
  expect(text).toContain('agent sign-in ended');
  // Never written, not even for the redactor to replace.
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  const lines = text
    .split('\n')
    .filter((line) => /"scope":"(agent-accounts|agent-logins|runner-agent-login)"/.test(line));
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(line).not.toContain('[redacted]');
});

/** Tells whether any row of the database holds the value in clear, in any column. */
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
  // Bytea columns print as hex above: look for the raw bytes too.
  const sealed = await sql<{ found: boolean }>`
    select exists (
      select 1 from agent_accounts where position(convert_to(${value}, 'UTF8') in sealed) > 0
      union all
      select 1 from agent_logins where position(convert_to(${value}, 'UTF8') in code_sealed) > 0
    ) as found`.execute(test.db);
  return sealed.rows[0]?.found === true;
}

/** Reads an error body and checks its status and code. */
async function refusal(response: Response, status: number, code: string): Promise<string> {
  expect(response.status).toBe(status);
  const text = await response.text();
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  const parsed = AgentAccountErrorSchema.parse(JSON.parse(text));
  expect(parsed.code).toBe(code);
  return parsed.message;
}

/** Calls an agent account route and checks no secret is in the answer. */
async function call<T>(
  api: SettingsTestServer['api'],
  method: string,
  path: string,
  body?: unknown,
  expected = [200, 201, 204],
): Promise<T> {
  const response = await api.request(method, path, body);
  const text = await response.text();
  expect(expected, `${method} ${path}: ${text}`).toContain(response.status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

const list = (test: SettingsTestServer): Promise<AgentAccountsList> =>
  call<AgentAccountsList>(test.api, 'GET', '/api/agent-accounts');

/** Asks for a session's credential as its runner does and opens the sealed answer. */
async function credentialOf(
  test: SettingsTestServer,
  session: SessionDetail,
  api = test.api,
): Promise<AgentCredentialPayload['variables'] | { refused: string }> {
  await waitForSandboxStart(api, session.id);
  const requestId = randomUUID();
  const sandboxId = session.sandboxId ?? '';
  const response = await fetch(
    `${test.server.url}/api/runner/sessions/${session.id}/agent-credential`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${test.provider.tokenOf(sandboxId)}`,
      },
      body: JSON.stringify({ requestId }),
    },
  );
  const text = await response.text();
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  if (response.status !== 200) {
    const error = AgentCredentialErrorSchema.parse(JSON.parse(text));
    expect(error.code).toBe('not_configured');
    return { refused: error.message };
  }
  const answer = AgentCredentialResponseSchema.parse(JSON.parse(text));
  if (answer.sealed === null) return [];
  const opened = openAgentCredential(
    test.provider.specs.get(sandboxId)?.env[AGENT_CREDENTIAL_KEY_ENV] ?? '',
    answer.sealed,
    agentCredentialAad(session.id, requestId),
  );
  return AgentCredentialPayloadSchema.parse(JSON.parse(opened)).variables;
}

/** Calls a sign-in runner route with the sign-in's token. */
function runnerCall(
  test: SettingsTestServer,
  loginId: string,
  route: 'prompt' | 'code' | 'result',
  payload: unknown = {},
  token: string | null = test.provider.tokenOf(loginId),
  currentImage = true,
): Promise<Response> {
  return fetch(`${test.server.url}/api/runner/agent-logins/${loginId}/${route}`, {
    method: 'POST',
    headers: {
      ...(currentImage ? RUNNER_EPOCH_HEADERS : {}),
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(payload),
  });
}

/** Dials the event channel as a runner built before sign-in mode and epoch negotiation. */
function oldRunnerUpgrade(
  test: SettingsTestServer,
  sandboxId: string,
): Promise<number | undefined> {
  const socket = new WebSocket(`${test.server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
    headers: { authorization: `Bearer ${test.provider.tokenOf(sandboxId)}` },
  });
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('open', () => {
      socket.close();
      reject(new Error('The old runner was admitted'));
    });
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      response.once('end', () => {
        resolve(response.statusCode);
      });
    });
  });
}

/** Ends every sign-in of an account, so it holds no place in the count. */
async function resetLogins(test: SettingsTestServer, accountId: string | null): Promise<void> {
  if (accountId === null) return;
  await test.db
    .updateTable('agent_logins')
    .set({ status: 'cancelled', finished_at: sql<Date>`now()` })
    .where('account_id', '=', accountId)
    .where('status', 'in', ['starting', 'waiting', 'verifying'])
    .execute();
}

/** A gateway token, as the credential route answers an API-key account (never the key). */
const GATEWAY_TOKEN = expect.stringMatching(/^mgw_/) as string;

/** Marks a session's runner as able to use the model gateway (what its hello would announce). */
async function gatewayCapable(test: SettingsTestServer, session: SessionDetail): Promise<void> {
  await waitForSandboxStart(test.api, session.id);
  await test.db
    .updateTable('sandboxes')
    .set({ runner_capabilities: ['agent_credential.fetch', 'model_gateway'] })
    .where('id', '=', session.sandboxId ?? '')
    .execute();
}

async function resetAccounts(test: SettingsTestServer): Promise<void> {
  await test.db.deleteFrom('agent_logins').execute();
  // The accounts imported from the server's environment stay, as they do
  // between two requests of a running server.
  await test.db
    .deleteFrom('agent_accounts')
    .where('id', 'not in', Object.values(ENVIRONMENT_AGENT_ACCOUNT_IDS))
    .execute();
}

describe('pasted keys and tokens', () => {
  let test: SettingsTestServer;
  let provider: AgentCredentialProvider;

  beforeAll(async () => {
    test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY, ORCH_LOG_LEVEL: 'debug' });
    provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
  });

  beforeEach(async () => {
    await resetAccounts(test);
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  it('stores a key sealed, lists it masked and never answers it back', async () => {
    const account = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: `  ${ANTHROPIC_KEY}\n`,
    });
    expect(account).toMatchObject({
      agent: 'claude-code',
      kind: 'api_key',
      label: 'Anthropic API key',
      hint: `${['sk', 'ant', 'api03-'].join('-')}…${ANTHROPIC_KEY.slice(-4)}`,
      status: 'ready',
      isDefault: true,
      lastSignInAt: null,
    });
    const listed = await list(test);
    expect(listed.accounts).toEqual([account]);
    expect(listed.encryptionAvailable).toBe(true);
    expect(listed.agents).toEqual([
      { agent: 'claude-code', defaultAccountId: account.id, source: 'account' },
      { agent: 'codex', defaultAccountId: null, source: 'in_session_sign_in' },
      ...(['gemini-cli', 'opencode', 'aider'] as const).map((agent) => ({
        agent,
        defaultAccountId: null,
        source: 'none',
      })),
    ]);
    // Sealed at rest: no column of any table holds it in clear.
    expect(await databaseHolds(test, ANTHROPIC_KEY)).toBe(false);
    const row = await test.db
      .selectFrom('agent_accounts')
      .select(['sealed', 'key_id'])
      .executeTakeFirstOrThrow();
    expect(row.sealed?.length).toBeGreaterThan(ANTHROPIC_KEY.length);
    expect(row.key_id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('serves Gemini only its sealed key and limits the catalog to the account owner', async () => {
    await call(test.api, 'POST', '/api/agent-accounts', {
      agent: 'gemini-cli',
      secret: GEMINI_KEY,
    });
    const mine = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(mine.find(({ id }) => id === 'gemini-cli')).toMatchObject({
      available: true,
      modelsSource: 'static',
    });
    const theirs = await test.other.json<DriverInfo[]>('GET', '/api/drivers');
    expect(theirs.find(({ id }) => id === 'gemini-cli')?.available).toBe(false);
    const session = await createSession(test.api, { driver: 'gemini-cli' });
    expect(await credentialOf(test, session)).toEqual([
      { name: 'GEMINI_API_KEY', value: GEMINI_KEY },
    ]);
    expect(JSON.stringify(test.provider.specs.get(session.sandboxId ?? ''))).not.toContain(
      GEMINI_KEY,
    );
  });

  it('keeps both OpenCode provider defaults and issues a token for the selected model', async () => {
    const anthropic = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'opencode',
      secret: ANTHROPIC_KEY,
    });
    const openai = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'opencode',
      secret: OPENAI_KEY,
    });
    expect(openai).toMatchObject({ provider: 'openai', isDefault: true });
    expect(anthropic).toMatchObject({ provider: 'anthropic', isDefault: true });
    const catalog = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(catalog.find(({ id }) => id === 'opencode')?.models.map(({ id }) => id)).toEqual([
      'openai/gpt-5.2',
      'anthropic/claude-sonnet-4-6',
    ]);
    expect(await createSession(test.api, { driver: 'opencode' })).toMatchObject({
      accountId: openai.id,
    });
    const session = await createSession(test.api, {
      driver: 'opencode',
      model: 'anthropic/claude-sonnet-4-6',
    });
    await gatewayCapable(test, session);
    expect(await credentialOf(test, session)).toEqual([
      { name: 'ANTHROPIC_AUTH_TOKEN', value: GATEWAY_TOKEN },
    ]);
    await expect(
      provider.apiKeyFor({ sessionId: session.id, driver: 'opencode', api: 'anthropic' }),
    ).resolves.toEqual({ vendor: 'anthropic', value: ANTHROPIC_KEY, accountId: anthropic.id });
  });

  it('blocks direct Gemini credentials in gateway-only mode', async () => {
    const secured = await startSettingsServer({
      ORCH_ENVIRONMENT_KEY: KEY,
      ORCH_MODEL_GATEWAY_ONLY: 'true',
    });
    try {
      await call(secured.api, 'POST', '/api/agent-accounts', {
        agent: 'gemini-cli',
        secret: GEMINI_KEY,
      });
      const drivers = await secured.api.json<DriverInfo[]>('GET', '/api/drivers');
      expect(drivers.find(({ id }) => id === 'gemini-cli')).toMatchObject({
        available: false,
        reason: 'Gemini CLI needs direct Google API access',
      });
      const attempt = await secured.api.request('POST', '/api/sessions', {
        name: 'gateway-only',
        driver: 'gemini-cli',
      });
      expect(attempt.status).toBe(409);
    } finally {
      await stopSettingsServer(secured);
    }
  });

  it('refuses a text that is not a key or token, without quoting it', async () => {
    const pasted = `sessionKey=${body()}`;
    const message = await refusal(
      await test.api.request('POST', '/api/agent-accounts', {
        agent: 'claude-code',
        secret: pasted,
      }),
      400,
      'invalid_secret',
    );
    expect(message).not.toContain(pasted);
    await refusal(
      await test.api.request('POST', '/api/agent-accounts', {
        agent: 'codex',
        secret: ANTHROPIC_KEY,
      }),
      400,
      'invalid_secret',
    );
    // A body the schema refuses says so without echoing it.
    const response = await test.api.request('POST', '/api/agent-accounts', {
      agent: 'fake',
      secret: OPENAI_KEY,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(OPENAI_KEY);
    expect((await list(test)).accounts).toEqual([]);
  });

  it("keeps each user's accounts to themselves", async () => {
    const account = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
    });
    expect(
      (await call<AgentAccountsList>(test.other, 'GET', '/api/agent-accounts')).accounts,
    ).toEqual([]);
    await refusal(
      await test.other.request('DELETE', `/api/agent-accounts/${account.id}`),
      404,
      'not_found',
    );
    await refusal(
      await test.other.request('PUT', '/api/agent-accounts/default', {
        agent: 'codex',
        accountId: account.id,
      }),
      404,
      'not_found',
    );
    expect((await list(test)).accounts).toHaveLength(1);
  });

  it('switches the default, and promotes another account when the default goes', async () => {
    const key = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: ANTHROPIC_KEY,
    });
    const token = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: CLAUDE_TOKEN,
      label: 'My subscription',
    });
    expect(token).toMatchObject({
      kind: 'oauth_token',
      label: 'My subscription',
      isDefault: false,
    });
    let listed = await call<AgentAccountsList>(test.api, 'PUT', '/api/agent-accounts/default', {
      agent: 'claude-code',
      accountId: token.id,
    });
    expect(listed.agents[0]?.defaultAccountId).toBe(token.id);
    await call(test.api, 'DELETE', `/api/agent-accounts/${token.id}`);
    listed = await list(test);
    expect(listed.accounts.map(({ id, isDefault }) => ({ id, isDefault }))).toEqual([
      { id: key.id, isDefault: true },
    ]);
    listed = await call<AgentAccountsList>(test.api, 'PUT', '/api/agent-accounts/default', {
      agent: 'claude-code',
      accountId: null,
    });
    expect(listed.agents[0]).toEqual({
      agent: 'claude-code',
      defaultAccountId: null,
      source: 'none',
    });
  });

  it('keeps the session account after the user changes defaults', async () => {
    // No account and no server token: Claude Code sessions cannot start.
    let drivers = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.find(({ id }) => id === 'claude-code')).toMatchObject({
      available: false,
      reason: CLAUDE_CODE_NO_ACCOUNT,
    });
    const key = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: ANTHROPIC_KEY,
    });
    drivers = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.find(({ id }) => id === 'claude-code')?.available).toBe(true);
    // The other user has no account: still unavailable for them.
    drivers = await test.other.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.find(({ id }) => id === 'claude-code')?.available).toBe(false);

    const session = await createSession(test.api, { driver: 'claude-code' });
    await gatewayCapable(test, session);
    // The key stays on the server: the agent gets a model gateway token.
    expect(await credentialOf(test, session)).toEqual([
      { name: 'ANTHROPIC_AUTH_TOKEN', value: GATEWAY_TOKEN },
    ]);
    // The container never holds it.
    const spec = test.provider.specs.get(session.sandboxId ?? '');
    expect(JSON.stringify(spec)).not.toContain(ANTHROPIC_KEY);
    expect(spec?.agentHome).toBeUndefined();
    await expect(
      provider.apiKeyFor({ sessionId: session.id, driver: 'claude-code' }),
    ).resolves.toEqual({ vendor: 'anthropic', value: ANTHROPIC_KEY, accountId: key.id });

    const token = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: CLAUDE_TOKEN,
      makeDefault: true,
    });
    expect(token.isDefault).toBe(true);
    const subscription = await createSession(test.api, { driver: 'claude-code' });
    expect(subscription.accountId).toBe(token.id);
    expect(await credentialOf(test, subscription)).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: CLAUDE_TOKEN },
    ]);
    await expect(
      provider.apiKeyFor({ sessionId: session.id, driver: 'claude-code' }),
    ).resolves.toEqual({ vendor: 'anthropic', value: ANTHROPIC_KEY, accountId: key.id });

    await call(test.api, 'PUT', '/api/agent-accounts/default', {
      agent: 'claude-code',
      accountId: null,
    });
    expect(
      (
        await test.api.request('POST', '/api/sessions', {
          name: 'no-default',
          driver: 'claude-code',
        })
      ).ok,
    ).toBe(false);
    expect(await credentialOf(test, subscription)).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: CLAUDE_TOKEN },
    ]);
    // Nothing secret went into the session's history.
    expect(JSON.stringify(await history(test.api, session.id))).not.toContain(ANTHROPIC_KEY);
  });

  it('switches an idle gateway session to another key', async () => {
    const first = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
      label: 'First',
    });
    const second = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
      label: 'Second',
    });
    const session = await createSession(test.api, { driver: 'codex', accountId: first.id });
    await gatewayCapable(test, session);
    expect(await credentialOf(test, session)).toEqual([
      { name: 'OPENAI_API_KEY', value: GATEWAY_TOKEN },
    ]);
    const path = `/api/sessions/${session.id}/agent-account`;
    expect((await test.api.request('PUT', path, { accountId: second.id })).status).toBe(409);
    await test.db
      .updateTable('sessions')
      .set({ status: 'ready' })
      .where('id', '=', session.id)
      .execute();
    expect(await test.api.json('PUT', path, { accountId: second.id })).toMatchObject({
      accountId: second.id,
      accountSelectionSeq: session.lastSeq,
    });
    await expect(
      provider.apiKeyFor({ sessionId: session.id, driver: 'codex' }),
    ).resolves.toMatchObject({
      accountId: second.id,
    });
  });

  it('hands an OpenAI key to a Codex session', async () => {
    const key = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
    });
    const session = await createSession(test.api, { driver: 'codex' });
    await gatewayCapable(test, session);
    expect(await credentialOf(test, session)).toEqual([
      { name: 'OPENAI_API_KEY', value: GATEWAY_TOKEN },
    ]);
    await expect(provider.apiKeyFor({ sessionId: session.id, driver: 'codex' })).resolves.toEqual({
      vendor: 'openai',
      value: OPENAI_KEY,
      accountId: key.id,
    });
    await call(test.api, 'DELETE', `/api/agent-accounts/${key.id}`);
    // Without an account, Codex signs in inside the session as before.
    expect(await credentialOf(test, session)).toEqual({
      refused: 'The selected agent account is no longer available',
    });
    const next = await createSession(test.api, { driver: 'codex' });
    expect(await credentialOf(test, next)).toEqual([]);
  });

  it('allows more than one page of accounts', async () => {
    const filler = (count: number, removing: boolean) =>
      Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        user_id: sql<string>`(select id from users where email = 'admin@example.com')`,
        agent: 'codex' as const,
        kind: 'api_key' as const,
        label: `Filler ${index.toString()}`,
        sealed: Buffer.from('not a real envelope'),
        key_id: 'unknown-key-id',
        hint: 'sk-…0000',
        removing,
      }));
    await test.db
      .insertInto('agent_accounts')
      .values([...filler(19, false), ...filler(5, true)])
      .execute();
    await call(test.api, 'POST', '/api/agent-accounts', { agent: 'codex', secret: OPENAI_KEY });
    await call(test.api, 'POST', '/api/agent-accounts', { agent: 'codex', secret: OPENAI_KEY });
    expect((await list(test)).accounts).toHaveLength(21);
  });
});

it.each([
  { fallback: 'a replacement default', change: 'removed', replace: true },
  { fallback: 'the imported server credential', change: 'removed', replace: false },
  { fallback: 'the imported server credential', change: 'revoked', replace: false },
])(
  'restarts an orchestrator with $fallback after its saved account is $change',
  async ({ change, replace }) => {
    const test = await startSettingsServer({
      ORCH_ENVIRONMENT_KEY: KEY,
      OPENAI_API_KEY: ENV_OPENAI_KEY,
    });
    try {
      const owner = change === 'revoked' ? test.other : test.api;
      const saved = await call<AgentAccount>(owner, 'POST', '/api/agent-accounts', {
        agent: 'codex',
        secret: OPENAI_KEY,
      });
      let sharingPath: string | undefined;
      if (change === 'revoked') {
        const recipient = await test.api.json<Me>('GET', '/api/auth/me');
        const organizationId = recipient.currentOrganization?.id ?? '';
        const accountsPath = `/api/organizations/${organizationId}/agent-accounts`;
        sharingPath = `${accountsPath}/${saved.id}/sharing`;
        await call(owner, 'PUT', sharingPath, { everyone: false, memberIds: [recipient.id] });
        await call(test.api, 'PUT', `${accountsPath}/default`, {
          agent: 'codex',
          accountId: saved.id,
        });
      }
      const project = await createProject(test.api);
      const path = `/api/projects/${project.id}/orchestrator`;
      const { session } = await test.api.json<OrchestratorHome>('POST', path, { driver: 'codex' });
      if (session === null) throw new Error('Expected an orchestrator session');
      expect(session.accountId).toBe(saved.id);
      await waitForSandboxStart(test.api, session.id);
      await test.api.json('POST', `/api/sessions/${session.id}/stop`);
      await waitFor(async () => {
        const current = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
        return current.sandbox?.status === 'stopped' ? true : undefined;
      }, 'orchestrator sandbox to stop');

      const replacement = replace
        ? await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
            agent: 'codex',
            secret: OPENAI_KEY,
            makeDefault: true,
          })
        : null;
      if (sharingPath === undefined) {
        await call(owner, 'DELETE', `/api/agent-accounts/${saved.id}`);
      } else {
        await call(owner, 'PUT', sharingPath, { everyone: false, memberIds: [] });
      }
      const rejected = await test.api.request('POST', path, {
        sessionId: session.id,
        accountId: saved.id,
      });
      expect(rejected.status).toBe(404);

      const restarted = await test.api.json<OrchestratorHome>('POST', path, {
        sessionId: session.id,
      });
      expect(restarted.session).toMatchObject({
        id: session.id,
        accountId: replacement?.id ?? ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiCodex,
      });
      expect(restarted.session?.sandboxId).not.toBe(session.sandboxId);
      const provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
      await expect(provider.apiKeyFor({ sessionId: session.id, driver: 'codex' })).resolves.toEqual(
        replacement === null
          ? {
              vendor: 'openai',
              value: ENV_OPENAI_KEY,
              accountId: ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiCodex,
            }
          : { vendor: 'openai', value: OPENAI_KEY, accountId: replacement.id },
      );
    } finally {
      await stopSettingsServer(test);
    }
  },
);

describe('organization account access', () => {
  let test: SettingsTestServer;
  let organizationId: string;
  let memberId: string;

  beforeAll(async () => {
    test = await startSettingsServer({
      ORCH_ENVIRONMENT_KEY: KEY,
      ORCH_MONITOR_INTERVAL_MS: '3600000',
    });
    const owner = await test.api.json<Me>('GET', '/api/auth/me');
    organizationId = owner.currentOrganization?.id ?? '';
    memberId = (await test.other.json<Me>('GET', '/api/auth/me')).id;
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  const base = () => `/api/organizations/${organizationId}/agent-accounts`;
  const options = () => test.other.json<AgentAccountOptions>('GET', `${base()}/options`);

  it('allows an owner to share a gateway key, keeps its hint private, and immediately revokes new gateway requests', async () => {
    const account = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
      label: 'Selected account',
    });
    expect((await options()).accounts).toEqual([]);
    const sharing = `${base()}/${account.id}/sharing`;
    await call(test.api, 'PUT', sharing, { everyone: false, memberIds: [memberId] });
    expect((await options()).accounts).toMatchObject([
      { id: account.id, source: 'shared', label: 'Selected account', hint: null, isDefault: false },
    ]);
    expect(
      (await test.other.request('PUT', sharing, { everyone: false, memberIds: [] })).status,
    ).toBe(404);
    await call(test.other, 'PUT', `${base()}/default`, { agent: 'codex', accountId: account.id });
    const session = await createSession(test.other, { driver: 'codex' });
    expect(session.accountId).toBe(account.id);
    const provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
    await expect(
      provider.apiKeyFor({ sessionId: session.id, driver: 'codex' }),
    ).resolves.toMatchObject({ accountId: account.id });
    await call(test.api, 'PUT', sharing, { everyone: false, memberIds: [] });
    await expect(provider.apiKeyFor({ sessionId: session.id, driver: 'codex' })).rejects.toThrow(
      'no longer available',
    );
    expect((await options()).accounts).toEqual([]);
    const audit = await test.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', account.id)
      .execute();
    expect(audit.map(({ action }) => action)).toEqual(
      expect.arrayContaining([
        'agent_account.create',
        'agent_account.grant',
        'agent_account.session_use',
        'agent_account.revoke',
      ]),
    );
  });

  it('lets administrators publish organization accounts and prevents a member from managing them', async () => {
    expect(
      (await test.other.request('POST', base(), { agent: 'codex', secret: OPENAI_KEY })).status,
    ).toBe(403);
    const account = await call<AgentAccount>(test.api, 'POST', base(), {
      agent: 'codex',
      secret: OPENAI_KEY,
      label: 'Organization key',
    });
    const sharing = `${base()}/${account.id}/sharing?owner=organization`;
    await call(test.api, 'PUT', sharing, { everyone: true, memberIds: [] });
    expect((await options()).accounts).toMatchObject([
      { id: account.id, source: 'organization', hint: null },
    ]);
    expect((await test.other.request('GET', sharing)).status).toBe(403);
    await call(test.api, 'DELETE', `${base()}/${account.id}?owner=organization`);
  });

  it.each([
    { agent: 'claude-code', secret: CLAUDE_TOKEN, env: 'CLAUDE_CODE_OAUTH_TOKEN' },
    { agent: 'gemini-cli', secret: GEMINI_KEY, env: 'GEMINI_API_KEY' },
  ] as const)(
    'gates $agent grants and detaches sandbox credentials when the policy is disabled',
    async ({ agent, secret, env }) => {
      const policy = `${base()}/policy`;
      expect(await test.api.json('GET', policy)).toEqual({ allowSandboxSharing: false });
      const account = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
        agent,
        secret,
      });
      const sharing = `${base()}/${account.id}/sharing`;
      const grant = { everyone: false, memberIds: [memberId] };
      expect((await test.api.request('PUT', sharing, grant)).status).toBe(403);
      await call(test.api, 'PUT', policy, { allowSandboxSharing: true });
      await call(test.api, 'PUT', sharing, grant);
      const session = await createSession(test.other, {
        driver: agent,
        accountId: account.id,
      });
      expect(session.accountId).toBe(account.id);
      expect(await credentialOf(test, session, test.other)).toEqual([{ name: env, value: secret }]);
      await call(test.api, 'PUT', policy, { allowSandboxSharing: false });
      await test.server.app.get(AgentLoginsService).tick();
      expect(
        await test.db
          .selectFrom('runner_commands')
          .select('command')
          .where('session_id', '=', session.id)
          .where('kind', '=', 'session.detach')
          .executeTakeFirst(),
      ).toMatchObject({
        command: { reason: 'agent_account_revoked' },
      });
      expect((await options()).accounts).toEqual([]);
    },
  );

  it('mounts a shared CLI sign-in read-only and detaches it after removing the grant', async () => {
    await call(test.api, 'PUT', `${base()}/policy`, { allowSandboxSharing: true });
    const login = await call<AgentLogin>(test.api, 'POST', `${base()}/logins`, { agent: 'codex' });
    expect(
      (
        await runnerCall(test, login.id, 'prompt', {
          url: 'https://auth.openai.com/codex/device',
          userCode: 'ABCD-12345',
        })
      ).ok,
    ).toBe(true);
    const email = 'codex@example.com';
    expect((await runnerCall(test, login.id, 'result', { outcome: 'succeeded', email })).ok).toBe(
      true,
    );

    const accountId = login.accountId ?? '';
    const sharing = `${base()}/${accountId}/sharing?owner=organization`;
    await call(test.api, 'PUT', sharing, { everyone: false, memberIds: [memberId] });
    const managed = await test.api.json<AgentAccountsList>('GET', base());
    expect(managed.accounts.find(({ id }) => id === accountId)?.email).toBe(email);
    const shared = (await options()).accounts.find(({ id }) => id === accountId);
    expect(shared).toBeDefined();
    expect(shared).not.toHaveProperty('email');
    const session = await createSession(test.other, { driver: 'codex', accountId });
    expect(await credentialOf(test, session, test.other)).toEqual([]);
    const spec = test.provider.specs.get(session.sandboxId ?? '');
    expect(spec?.agentHome).toEqual({ accountId, readOnly: true });

    await call(test.api, 'PUT', sharing, { everyone: false, memberIds: [] });
    await test.server.app.get(AgentLoginsService).tick();
    expect(
      await test.db
        .selectFrom('runner_commands')
        .select('command')
        .where('session_id', '=', session.id)
        .where('kind', '=', 'session.detach')
        .executeTakeFirst(),
    ).toMatchObject({
      command: { reason: 'agent_account_revoked' },
    });
    await waitFor(async () => {
      const current = await test.other.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return current.sandbox?.status === 'stopped' ? true : undefined;
    }, 'revoked sandbox stopped');
    expect(await history(test.other, session.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'session.stopped',
          payload: { reason: 'agent_account_revoked' },
        }),
      ]),
    );
    await call(test.api, 'PUT', `${base()}/policy`, { allowSandboxSharing: false });
  });

  it('restores a ready personal account when its preferred shared account is revoked', async () => {
    const personal = await call<AgentAccount>(test.other, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
    });
    const shared = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
    });
    const sharing = `${base()}/${shared.id}/sharing`;
    await call(test.api, 'PUT', sharing, { everyone: false, memberIds: [memberId] });
    await call(test.other, 'PUT', `${base()}/default`, { agent: 'codex', accountId: shared.id });
    expect((await createSession(test.other, { driver: 'codex' })).accountId).toBe(shared.id);

    await call(test.api, 'PUT', sharing, { everyone: false, memberIds: [] });
    expect((await createSession(test.other, { driver: 'codex' })).accountId).toBe(personal.id);
  });

  it('retries removal of an organization sign-in volume and preserves personal accounts', async () => {
    const personal = await call<AgentAccount>(test.api, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
    });
    await call(test.api, 'PUT', `${base()}/policy`, { allowSandboxSharing: true });
    const login = await call<AgentLogin>(test.api, 'POST', `${base()}/logins`, { agent: 'codex' });
    expect(
      (
        await runnerCall(test, login.id, 'prompt', {
          url: 'https://auth.openai.com/codex/device',
          userCode: 'ABCD-12345',
        })
      ).ok,
    ).toBe(true);
    expect((await runnerCall(test, login.id, 'result', { outcome: 'succeeded' })).ok).toBe(true);
    const accountId = login.accountId ?? '';
    const logins = test.server.app.get(AgentLoginsService);

    test.provider.failRemoveHomeWith = new Error('test volume still in use');
    try {
      await call(test.api, 'DELETE', `${base()}/${accountId}?owner=organization`);
      await logins.tick();
      expect(test.provider.removedHomes).not.toContain(accountId);
      expect(
        await test.db
          .selectFrom('agent_accounts')
          .select('removing')
          .where('id', '=', accountId)
          .executeTakeFirst(),
      ).toEqual({ removing: true });
    } finally {
      test.provider.failRemoveHomeWith = null;
    }
    await logins.tick();
    expect(test.provider.removedHomes).toContain(accountId);
    expect((await list(test)).accounts).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: personal.id })]),
    );
    await call(test.api, 'PUT', `${base()}/policy`, { allowSandboxSharing: false });
  });

  it.each(['shared', 'organization'] as const)(
    'restores the member’s newest ready personal default after removal of their %s account',
    async (source) => {
      await call(test.other, 'POST', '/api/agent-accounts', {
        agent: 'codex',
        secret: OPENAI_KEY,
      });
      const personal = await call<AgentAccount>(test.other, 'POST', '/api/agent-accounts', {
        agent: 'codex',
        secret: OPENAI_KEY,
      });
      await test.db
        .insertInto('agent_accounts')
        .values({
          id: randomUUID(),
          user_id: memberId,
          agent: 'codex',
          kind: 'cli_login',
          label: 'Incomplete sign-in',
          sealed: null,
          key_id: null,
          hint: null,
        })
        .execute();
      const organizationOwned = source === 'organization';
      const account = await call<AgentAccount>(
        test.api,
        'POST',
        organizationOwned ? base() : '/api/agent-accounts',
        { agent: 'codex', secret: OPENAI_KEY },
      );
      const ownerQuery = organizationOwned ? '?owner=organization' : '';
      await call(test.api, 'PUT', `${base()}/${account.id}/sharing${ownerQuery}`, {
        everyone: false,
        memberIds: [memberId],
      });
      await call(test.other, 'PUT', `${base()}/default`, { agent: 'codex', accountId: account.id });
      await call(test.api, 'DELETE', `${base()}/${account.id}${ownerQuery}`);

      expect((await options()).accounts.filter(({ isDefault }) => isDefault)).toMatchObject([
        { id: personal.id, source: 'personal' },
      ]);
      const session = await createSession(test.other, { driver: 'codex' });
      expect(session.accountId).toBe(personal.id);
      const provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
      await expect(
        provider.apiKeyFor({ sessionId: session.id, driver: 'codex' }),
      ).resolves.toMatchObject({
        accountId: personal.id,
      });
    },
  );

  it('revokes a disabled owner’s personal grants for gateway requests and delivered subscriptions', async () => {
    const orgAccounts = base();
    const recipient = await test.api.json<Me>('GET', '/api/auth/me');
    await call(test.api, 'PUT', `${orgAccounts}/policy`, { allowSandboxSharing: true });
    const key = await call<AgentAccount>(test.other, 'POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: OPENAI_KEY,
    });
    const token = await call<AgentAccount>(test.other, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: CLAUDE_TOKEN,
    });
    for (const account of [key, token]) {
      await call(test.other, 'PUT', `${orgAccounts}/${account.id}/sharing`, {
        everyone: false,
        memberIds: [recipient.id],
      });
    }

    const gateway = await createSession(test.api, { driver: 'codex', accountId: key.id });
    const subscription = await createSession(test.api, {
      driver: 'claude-code',
      accountId: token.id,
    });
    const provider = test.server.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
    await expect(
      provider.apiKeyFor({ sessionId: gateway.id, driver: 'codex' }),
    ).resolves.toMatchObject({
      accountId: key.id,
    });
    expect(await credentialOf(test, subscription)).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: CLAUDE_TOKEN },
    ]);

    await test.db
      .updateTable('users')
      .set({ disabled_at: sql<Date>`now()` })
      .where('id', '=', memberId)
      .execute();
    const available = await test.api.json<AgentAccountOptions>('GET', `${orgAccounts}/options`);
    expect(available.accounts.some(({ id }) => id === key.id || id === token.id)).toBe(false);
    await expect(provider.apiKeyFor({ sessionId: gateway.id, driver: 'codex' })).rejects.toThrow(
      'no longer available',
    );
    await test.server.app.get(AgentLoginsService).tick();
    expect(
      await test.db
        .selectFrom('runner_commands')
        .select('command')
        .where('session_id', '=', subscription.id)
        .where('kind', '=', 'session.detach')
        .executeTakeFirst(),
    ).toMatchObject({ command: { reason: 'agent_account_revoked' } });
  });
});

describe('the encryption key', () => {
  let first: SettingsTestServer;

  afterAll(async () => {
    await stopSettingsServer(first);
  });

  it('seals again with a new key, and lists an account no key opens as unreadable', async () => {
    first = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY, ORCH_LOG_LEVEL: 'debug' });
    const account = await call<AgentAccount>(first.api, 'POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: ANTHROPIC_KEY,
    });
    const before = await first.db.selectFrom('agent_accounts').select('key_id').executeTakeFirst();
    await stopSettingsServer(first, true);

    first = await startSettingsServer(
      { ORCH_ENVIRONMENT_KEY: KEY2, ORCH_ENVIRONMENT_PREVIOUS_KEYS: KEY, ORCH_LOG_LEVEL: 'debug' },
      { database: first.database, provider: first.provider },
    );
    const after = await first.db.selectFrom('agent_accounts').select('key_id').executeTakeFirst();
    expect(after?.key_id).not.toBe(before?.key_id);
    const session = await createSession(first.api, { driver: 'claude-code' });
    await gatewayCapable(first, session);
    expect(await credentialOf(first, session)).toEqual([
      { name: 'ANTHROPIC_AUTH_TOKEN', value: GATEWAY_TOKEN },
    ]);
    await expect(
      first.server.app
        .get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER)
        .apiKeyFor({ sessionId: session.id, driver: 'claude-code' }),
    ).resolves.toMatchObject({ value: ANTHROPIC_KEY });
    await stopSettingsServer(first, true);

    first = await startSettingsServer(
      { ORCH_ENVIRONMENT_KEY: KEY3, ORCH_LOG_LEVEL: 'debug' },
      { database: first.database, provider: first.provider },
    );
    const listed = await list(first);
    expect(listed.accounts[0]).toMatchObject({ id: account.id, status: 'unreadable' });
    expect(listed.agents[0]?.source).toBe('none');
    await refusal(
      await first.api.request('PUT', '/api/agent-accounts/default', {
        agent: 'claude-code',
        accountId: account.id,
      }),
      409,
      'not_ready',
    );
    const refused = await credentialOf(first, session);
    expect(refused).toEqual({ refused: expect.stringContaining('paste it again') as string });
  });

  it('without a key, refuses to store a key or to relay a Claude sign-in code', async () => {
    const test = await startSettingsServer({ ORCH_LOG_LEVEL: 'debug' });
    try {
      expect((await list(test)).encryptionAvailable).toBe(false);
      await refusal(
        await test.api.request('POST', '/api/agent-accounts', {
          agent: 'claude-code',
          secret: ANTHROPIC_KEY,
        }),
        409,
        'encryption_key_missing',
      );
      await refusal(
        await test.api.request('POST', '/api/agent-accounts/logins', { agent: 'claude-code' }),
        409,
        'encryption_key_missing',
      );
      // Codex's device code needs nothing stored.
      const login = await call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
        agent: 'codex',
      });
      expect(login.status).toBe('starting');
    } finally {
      await stopSettingsServer(test);
    }
  });
});

describe('CLI sign-in', () => {
  let test: SettingsTestServer;
  let logins: AgentLoginsService;

  beforeAll(async () => {
    test = await startSettingsServer({
      ORCH_ENVIRONMENT_KEY: KEY,
      ORCH_LOG_LEVEL: 'debug',
      ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test',
      // The fallback, so a Claude Code session can start before any sign-in.
      CLAUDE_CODE_OAUTH_TOKEN: ENV_TOKEN,
      // The test drives the background pass itself.
      ORCH_MONITOR_INTERVAL_MS: '3600000',
    });
    logins = test.server.app.get(AgentLoginsService);
  });

  beforeEach(async () => {
    await resetAccounts(test);
    test.provider.failCreateWith = null;
    test.provider.imageRefusals.clear();
    test.provider.failRemoveHomeWith = null;
    test.provider.runnerAddress = '127.0.0.1';
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  const start = (
    agent: 'claude-code' | 'codex' = 'claude-code',
    accountId?: string | null,
  ): Promise<AgentLogin> =>
    call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
      agent,
      accountId: accountId ?? undefined,
    });
  const read = (id: string): Promise<AgentLogin> =>
    call<AgentLogin>(test.api, 'GET', `/api/agent-accounts/logins/${id}`);

  it('serves a connected account catalog before any session and refreshes its fetch time on reconnect and reports', async () => {
    const initial = [
      { id: 'login-model', label: 'Login model', isDefault: true, supportedEfforts: [] },
    ];
    const reconnected = [{ ...initial[0]!, id: 'reconnected-model', label: 'Reconnected model' }];
    const reported = [{ ...initial[0]!, id: 'reported-model', label: 'Reported model' }];
    const login = await start('codex');
    const accountId = login.accountId ?? '';
    const catalog = async (explicitAccount = false): Promise<DriverInfo | undefined> =>
      (
        await test.api.json<DriverInfo[]>(
          'GET',
          `/api/drivers${explicitAccount ? `?accountId=${accountId}` : ''}`,
        )
      ).find(({ id }) => id === 'codex');
    const finish = async (id: string, models: DriverInfo['models']): Promise<void> => {
      expect((await runnerCall(test, id, 'result', { outcome: 'succeeded', models })).status).toBe(
        204,
      );
    };

    await finish(login.id, initial);
    expect(await test.api.json('GET', '/api/sessions')).toEqual([]);
    const stored = await test.db
      .selectFrom('agent_account_model_catalogs')
      .select(['models', 'fetched_at'])
      .where('account_id', '=', accountId)
      .executeTakeFirstOrThrow();
    expect(stored.models).toEqual(initial);
    expect(stored.fetched_at).toBeInstanceOf(Date);
    expect(await catalog()).toMatchObject({
      models: initial,
      modelsSource: 'reported',
      modelsFetchedAt: stored.fetched_at?.toISOString(),
    });
    expect(await catalog(true)).toEqual(await catalog());

    const reconnect = await start('codex', accountId);
    await finish(reconnect.id, reconnected);
    const connected = await catalog(true);
    expect(connected).toMatchObject({ models: reconnected, modelsSource: 'reported' });
    expect(connected?.modelsFetchedAt).not.toBe(stored.fetched_at?.toISOString());

    const session = await createSession(test.api, { driver: 'codex', accountId });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(test.api, session.id);
    const runner = new FakeRunner(test.server.url, sandboxId, test.provider.tokenOf(sandboxId));
    try {
      await runner.connect([], ['agent.models']);
      const attach = await runner.nextCommand('session.attach');
      const report = {
        type: 'agent.models' as const,
        payload: { driver: 'codex' as const, models: reported, currentModelId: 'reported-model' },
      };
      await runner.emit(session.id, attach.nextSeq, [
        {
          type: 'session.ready',
          payload: { workdir: '/w', runnerVersion: 'test', driver: 'codex' },
        },
        report,
      ]);
      const changed = await catalog(true);
      expect(changed).toMatchObject({ models: reported, modelsSource: 'reported' });
      expect(changed?.modelsFetchedAt).not.toBe(connected?.modelsFetchedAt);
      await runner.emit(session.id, attach.nextSeq + 2, [report]);
      const repeated = await catalog(true);
      expect(repeated).toMatchObject({
        models: changed?.models,
        newModelExpirations: changed?.newModelExpirations,
      });
      expect(Date.parse(repeated?.modelsFetchedAt ?? '')).toBeGreaterThan(
        Date.parse(changed?.modelsFetchedAt ?? ''),
      );
    } finally {
      await runner.close();
    }

    const legacy = await start('codex', accountId);
    expect((await runnerCall(test, legacy.id, 'result', { outcome: 'succeeded' })).status).toBe(
      204,
    );
    expect(await catalog(true)).toMatchObject({ models: [], modelsSource: 'static' });
  });

  it('refuses an outdated provider image before creating either kind of sandbox', async () => {
    const message =
      'The sandbox image agents-image:test is older than the server. Rebuild with --profile agents.';
    test.provider.imageRefusals.set(
      'agents-image:test',
      new SandboxImageIncompatibleError(message),
    );
    const login = await start();
    expect(login).toMatchObject({
      status: 'failed',
      failure: { code: 'image_incompatible' },
    });
    expect(login.failure?.message).toContain('agents-image:test');
    expect(login.failure?.message).toContain('--profile agents');
    expect(test.provider.specs.has(login.id)).toBe(false);

    const session = await createSession(test.api, { driver: 'claude-code' });
    await waitFor(async () => {
      const current = await test.api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return current.sandbox?.status === 'failed' ? current : undefined;
    }, 'session image refusal');
    expect((await history(test.api, session.id)).at(-1)).toMatchObject({
      type: 'session.failed',
      payload: { reason: 'provision_failed', message },
    });
    expect(test.provider.specs.has(session.sandboxId ?? '')).toBe(false);
  });

  it('warns once at startup for configured images that are missing or incompatible', async () => {
    const provider = new StubSandboxProvider();
    provider.imageRefusals.set('base:test', new SandboxImageMissingError('base:test is missing'));
    provider.imageRefusals.set(
      'agents:test',
      new SandboxImageIncompatibleError('agents:test is incompatible'),
    );
    const firstLine = output.length;
    const started = await startSettingsServer(
      {
        ORCH_SANDBOX_IMAGE: 'base:test',
        ORCH_SANDBOX_AGENTS_IMAGE: 'agents:test',
        ORCH_LOG_LEVEL: 'warn',
      },
      { provider },
    );
    try {
      const warnings = output
        .slice(firstLine)
        .filter((line) => line.includes('Sandbox images need attention'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('base:test is missing');
      expect(warnings[0]).toContain('agents:test is incompatible');
    } finally {
      await stopSettingsServer(started);
    }
  });

  it('fails a starting sign-in as soon as its old runner is refused on the event channel', async () => {
    const login = await start();
    test.provider.runnerAddress = '192.0.2.1';
    expect(await oldRunnerUpgrade(test, login.id)).toBe(401);
    expect((await read(login.id)).status).toBe('starting');
    test.provider.runnerAddress = '127.0.0.1';
    expect(await oldRunnerUpgrade(test, login.id)).toBe(401);
    const failed = await read(login.id);
    expect(failed).toMatchObject({
      status: 'failed',
      failure: { code: 'image_incompatible' },
    });
    expect(failed.failure?.message).toContain('agents-image:test');
    expect(
      await test.db
        .selectFrom('audit_events')
        .select('metadata')
        .where('action', '=', 'runner.token_refused')
        .where('target_id', '=', login.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      metadata: {
        scope: 'events',
        code: 'unauthorized',
        reason: 'sign_in_runner_on_events_channel',
      },
    });
    await logins.tick();
    expect(test.provider.states.has(login.id)).toBe(false);
  });

  it('refuses a sign-in runner that knows its routes but does not declare the current epoch', async () => {
    const login = await start();
    const token = test.provider.tokenOf(login.id);
    const prompt = { url: CLAUDE_URL, userCode: null };
    expect((await runnerCall(test, login.id, 'prompt', prompt, token, false)).status).toBe(410);
    expect(await read(login.id)).toMatchObject({
      status: 'failed',
      failure: { code: 'image_incompatible' },
    });
  });

  it('fails a regular session as soon as its outdated runner reaches the event channel', async () => {
    const session = await createSession(test.api, {});
    await waitForSandboxStart(test.api, session.id);
    expect(await oldRunnerUpgrade(test, session.sandboxId ?? '')).toBe(401);
    const event = (await history(test.api, session.id)).at(-1);
    expect(event).toMatchObject({
      type: 'session.failed',
      payload: { reason: 'provision_failed' },
    });
    expect(JSON.stringify(event?.payload)).toContain('Rebuild it with up --build');
  });

  it('times out a silent sign-in during startup without waiting for user authorization expiry', async () => {
    const login = await start();
    await test.db
      .updateTable('agent_logins')
      .set({ created_at: sql<Date>`now() - interval '4 minutes'` })
      .where('id', '=', login.id)
      .execute();
    await logins.tick();
    const failed = await read(login.id);
    expect(failed).toMatchObject({
      status: 'failed',
      failure: { code: 'runner_timeout' },
    });
    expect(failed.failure?.message).toContain('in time');
    expect(test.provider.states.has(login.id)).toBe(false);
  });

  it('runs the CLI in a sandbox on the account volume, relays the address and the code, and signs the account in', async () => {
    const login = await start();
    expect(login).toMatchObject({ agent: 'claude-code', status: 'starting', needsCode: true });
    const spec = test.provider.specs.get(login.id) as SandboxSpec;
    expect(spec.image).toBe('agents-image:test');
    expect(spec.agentHome).toEqual({ accountId: login.accountId });
    expect(spec.env).toMatchObject({
      ORCH_AGENT_LOGIN: 'claude-code',
      ORCH_AGENT_HOME: '/agent-home',
      ORCH_SANDBOX_ID: login.id,
    });
    expect(spec.env).not.toHaveProperty(AGENT_CREDENTIAL_KEY_ENV);
    let listed = await list(test);
    expect(listed.accounts).toEqual([
      expect.objectContaining({
        id: login.accountId,
        kind: 'cli_login',
        status: 'sign_in_needed',
        isDefault: false,
        hint: null,
      }),
    ]);
    expect(listed.logins.map(({ id }) => id)).toEqual([login.id]);

    expect(
      (await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null })).status,
    ).toBe(204);
    expect(await read(login.id)).toMatchObject({
      status: 'waiting',
      url: CLAUDE_URL,
      userCode: null,
    });
    expect(await (await runnerCall(test, login.id, 'code')).json()).toEqual({ state: 'waiting' });

    expect(
      await call<AgentLogin>(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, {
        code: ` ${CODE} `,
      }),
    ).toMatchObject({ status: 'verifying' });
    // Sealed while it waits for the runner.
    expect(await databaseHolds(test, CODE)).toBe(false);
    await refusal(
      await test.api.request('POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE }),
      409,
      'login_closed',
    );

    // Handed out once, then erased.
    const handed = await runnerCall(test, login.id, 'code');
    expect(handed.headers.get('cache-control')).toBe('no-store');
    expect(await handed.json()).toEqual({ state: 'code', code: CODE });
    const row = await test.db
      .selectFrom('agent_logins')
      .select(['code_sealed', 'code_sent'])
      .where('id', '=', login.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ code_sealed: null, code_sent: true });

    const email = 'alex@example.com';
    const result = { outcome: 'succeeded', email };
    expect((await runnerCall(test, login.id, 'result', { ...result, token: CODE })).status).toBe(
      400,
    );
    expect((await runnerCall(test, login.id, 'result', result)).status).toBe(204);
    expect(await read(login.id)).toMatchObject({ status: 'succeeded', failure: null });
    listed = await list(test);
    expect(listed.accounts[0]).toMatchObject({ status: 'ready', isDefault: true, email });
    expect(
      await test.db
        .selectFrom('agent_accounts')
        .select(['email', 'sealed', 'key_id'])
        .where('id', '=', login.accountId ?? '')
        .executeTakeFirstOrThrow(),
    ).toEqual({ email, sealed: null, key_id: null });
    expect(await databaseHolds(test, CODE)).toBe(false);
    expect(listed.accounts[0]?.lastSignInAt).not.toBeNull();
    expect(listed.agents[0]).toMatchObject({
      source: 'account',
      defaultAccountId: login.accountId,
    });
    expect(listed.logins).toEqual([]);

    // The sandbox goes; its runner is told the sign-in ended.
    await logins.tick();
    expect(test.provider.removed).toContainEqual({ sandboxId: login.id, removeVolume: true });
    expect((await runnerCall(test, login.id, 'result', { outcome: 'succeeded' })).status).toBe(410);
  });

  it('a session of the user mounts the signed-in volume, and its runner gets no variable', async () => {
    const before = await createSession(test.api, { driver: 'claude-code', name: 'before' });
    // Provisioned with the server's token, before any sign-in.
    await waitForSandboxStart(test.api, before.id);
    const login = await start();
    await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null });
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE });
    await runnerCall(test, login.id, 'code');
    expect((await runnerCall(test, login.id, 'result', { outcome: 'succeeded' })).status).toBe(204);
    expect((await list(test)).accounts.find(({ id }) => id === login.accountId)).not.toHaveProperty(
      'email',
    );

    const session = await createSession(test.api, { driver: 'claude-code' });
    await waitForSandboxStart(test.api, session.id);
    const spec = test.provider.specs.get(session.sandboxId ?? '');
    expect(spec?.agentHome).toEqual({ accountId: login.accountId });
    expect(spec?.env.ORCH_AGENT_HOME).toBe('/agent-home');
    expect(await credentialOf(test, session)).toEqual([]);
    const sandbox = await test.db
      .selectFrom('sandboxes')
      .select('agent_home_account_id')
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirstOrThrow();
    expect(sandbox.agent_home_account_id).toBe(login.accountId);
    expect(await credentialOf(test, before)).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: ENV_TOKEN },
    ]);
  });

  it('ends the sign-in when the runner asks again after the code went out: its delivery was lost', async () => {
    const login = await start();
    await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null });
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE });
    expect(await (await runnerCall(test, login.id, 'code')).json()).toEqual({
      state: 'code',
      code: CODE,
    });
    // The answer was lost; the runner's retry never gets the code again.
    expect(await (await runnerCall(test, login.id, 'code')).json()).toEqual({ state: 'closed' });
    const failed = await read(login.id);
    expect(failed).toMatchObject({ status: 'failed', failure: { code: 'code_lost' } });
    expect(failed.failure?.message).toContain('did not reach Claude Code');
    // The user starts again at once.
    expect((await start('claude-code', login.accountId)).status).toBe('starting');
  });

  it('fails on a code the CLI refuses; the account stays signed out', async () => {
    const login = await start();
    await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null });
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, {
      code: 'wrongCode0123#fakeState',
    });
    await runnerCall(test, login.id, 'code');
    expect(
      (await runnerCall(test, login.id, 'result', { outcome: 'failed', failure: 'code_rejected' }))
        .status,
    ).toBe(204);
    const failed = await read(login.id);
    expect(failed).toMatchObject({ status: 'failed', failure: { code: 'code_rejected' } });
    expect(failed.failure?.message).toContain('did not accept the code');
    expect((await list(test)).accounts[0]).toMatchObject({ status: 'sign_in_needed' });
    await refusal(
      await test.api.request('PUT', '/api/agent-accounts/default', {
        agent: 'claude-code',
        accountId: login.accountId,
      }),
      409,
      'not_ready',
    );
  });

  it('expires a sign-in nobody finishes and removes its sandbox', async () => {
    const login = await start();
    await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null });
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE });
    await test.db
      .updateTable('agent_logins')
      .set({ expires_at: sql<Date>`now() - interval '1 second'` })
      .where('id', '=', login.id)
      .execute();
    await logins.tick();
    expect(await read(login.id)).toMatchObject({ status: 'expired' });
    // The code it held is erased.
    const row = await test.db
      .selectFrom('agent_logins')
      .select(['code_sealed', 'cleaned_at'])
      .where('id', '=', login.id)
      .executeTakeFirstOrThrow();
    expect(row.code_sealed).toBeNull();
    expect(row.cleaned_at).not.toBeNull();
    expect(test.provider.removed).toContainEqual({ sandboxId: login.id, removeVolume: true });
  });

  it('cancels a sign-in: the runner is told and the sandbox removed', async () => {
    const login = await start();
    await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null });
    expect(
      await call<AgentLogin>(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/cancel`),
    ).toMatchObject({ status: 'cancelled' });
    expect(await (await runnerCall(test, login.id, 'code')).json()).toEqual({ state: 'closed' });
    expect(
      (await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null })).status,
    ).toBe(410);
    await waitFor(
      () =>
        test.provider.removed.some(({ sandboxId }) => sandboxId === login.id) ? true : undefined,
      'sandbox removed',
    );
  });

  it('starting again replaces the running sign-in, whose container goes before the new one mounts the volume', async () => {
    const first = await start();
    const removedBeforeCreate: boolean[] = [];
    const original = test.provider.create.bind(test.provider);
    test.provider.create = (spec: SandboxSpec) => {
      removedBeforeCreate.push(
        test.provider.removed.some(
          ({ sandboxId, removeVolume }) => sandboxId === first.id && removeVolume,
        ),
      );
      return original(spec);
    };
    let second: AgentLogin;
    try {
      second = await start('claude-code', first.accountId);
    } finally {
      test.provider.create = original;
    }
    // The superseded CLI (which may have its code) never shares the volume.
    expect(removedBeforeCreate).toEqual([true]);
    // Only its sandbox goes: the account's credential volume stays.
    expect(test.provider.removedHomes).toEqual([]);
    expect(second.accountId).toBe(first.accountId);
    expect(await read(first.id)).toMatchObject({ status: 'cancelled' });
    expect((await list(test)).logins.map(({ id }) => id)).toEqual([second.id]);
  });

  it('starts independent sign-in sandboxes for two accounts of the same agent', async () => {
    const first = await start('codex');
    const second = await start('codex');
    expect(first.accountId).not.toBe(second.accountId);
    expect((await list(test)).logins.map(({ id }) => id)).toEqual([first.id, second.id]);
    expect(test.provider.specs.get(first.id)?.agentHome).toEqual({ accountId: first.accountId });
    expect(test.provider.specs.get(second.id)?.agentHome).toEqual({ accountId: second.accountId });
  });

  it('bounds accounts and credential volumes after cancelled, failed, and expired sign-ins', async () => {
    const first = await start('codex');
    await call(test.api, 'POST', `/api/agent-accounts/logins/${first.id}/cancel`);
    const second = await start('codex');
    expect(
      (await runnerCall(test, second.id, 'result', { outcome: 'failed', failure: 'cli_failed' }))
        .status,
    ).toBe(204);
    await logins.tick();
    const expiring = await start('codex', first.accountId);
    await test.db
      .updateTable('agent_logins')
      .set({ expires_at: sql<Date>`now() - interval '1 second'` })
      .where('id', '=', expiring.id)
      .execute();
    await logins.tick();
    expect(await read(first.id)).toMatchObject({ status: 'cancelled' });
    expect(await read(second.id)).toMatchObject({ status: 'failed' });
    expect(await read(expiring.id)).toMatchObject({ status: 'expired' });
    expect((await list(test)).logins).toEqual([]);
    expect(
      [first, second, expiring].map(({ id }) => test.provider.specs.get(id)?.agentHome),
    ).toEqual([
      { accountId: first.accountId },
      { accountId: second.accountId },
      { accountId: first.accountId },
    ]);

    const provisioned = test.provider.specs.size;
    for (let attempt = 0; attempt < 3; attempt++) {
      await refusal(
        await test.api.request('POST', '/api/agent-accounts/logins', { agent: 'codex' }),
        409,
        'limit_reached',
      );
    }
    expect(test.provider.specs.size).toBe(provisioned);
    expect((await list(test)).accounts.map(({ id }) => id)).toEqual([
      first.accountId,
      second.accountId,
    ]);
    const otherOwner = await call<AgentLogin>(test.other, 'POST', '/api/agent-accounts/logins', {
      agent: 'codex',
    });
    expect(otherOwner.accountId).not.toBe(first.accountId);

    const retry = await start('codex', first.accountId);
    expect(test.provider.specs.get(retry.id)?.agentHome).toEqual({ accountId: first.accountId });
    expect((await runnerCall(test, retry.id, 'result', { outcome: 'succeeded' })).status).toBe(204);
    const next = await start('codex');
    expect(next.accountId).not.toBe(first.accountId);
    expect(next.accountId).not.toBe(second.accountId);
  });

  it('signs Codex in with the address and one-time code its CLI prints', async () => {
    const login = await start('codex');
    expect(login.needsCode).toBe(false);
    const prompt = { url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345' };
    expect((await runnerCall(test, login.id, 'prompt', prompt)).status).toBe(204);
    expect(await read(login.id)).toMatchObject({ status: 'waiting', ...prompt });
    // No code goes back for Codex: the user approves on OpenAI's page.
    await refusal(
      await test.api.request('POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE }),
      409,
      'login_closed',
    );
    await runnerCall(test, login.id, 'result', { outcome: 'succeeded' });
    expect((await list(test)).agents[1]).toMatchObject({ agent: 'codex', source: 'account' });
    const session = await createSession(test.api, { driver: 'codex' });
    await waitForSandboxStart(test.api, session.id);
    expect(test.provider.specs.get(session.sandboxId ?? '')?.agentHome).toEqual({
      accountId: login.accountId,
    });
  });

  it('refuses runner calls without its token, from another address, or for another sign-in', async () => {
    const login = await start();
    const other = await start('codex');
    const prompt = { url: CLAUDE_URL, userCode: null };
    expect((await runnerCall(test, login.id, 'prompt', prompt, null)).status).toBe(401);
    expect(
      (await runnerCall(test, login.id, 'prompt', prompt, test.provider.tokenOf(other.id))).status,
    ).toBe(401);
    test.provider.runnerAddress = '10.9.9.9';
    expect((await runnerCall(test, login.id, 'prompt', prompt)).status).toBe(401);
    test.provider.runnerAddress = '127.0.0.1';
    // An address on another site is never shown.
    expect(
      (
        await runnerCall(test, login.id, 'prompt', {
          url: 'https://evil.example.com/x',
          userCode: null,
        })
      ).status,
    ).toBe(400);
    expect(await read(login.id)).toMatchObject({ status: 'starting', url: null });
    // Another user cannot read it.
    await refusal(
      await test.other.request('GET', `/api/agent-accounts/logins/${login.id}`),
      404,
      'not_found',
    );
  });

  it('fails a sign-in whose sandbox stops, or cannot start', async () => {
    const login = await start();
    test.provider.states.set(login.id, {
      status: 'exited',
      exitCode: 1,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    await logins.tick();
    expect(await read(login.id)).toMatchObject({
      status: 'failed',
      failure: { code: 'sandbox_failed' },
    });

    test.provider.failCreateWith = new Error('No such image: agents-image:test');
    const missing = await start();
    expect(missing).toMatchObject({ status: 'failed', failure: { code: 'cli_unavailable' } });
    expect(missing.failure?.message).toContain('--profile agents');
  });

  it('commits the runner token before the sandbox starts, and fails if it cannot start', async () => {
    const seen: (string | null)[] = [];
    const original = test.provider.start.bind(test.provider);
    test.provider.start = async (sandboxId: string) => {
      // Another connection: what the runner's first request would read.
      const row = await test.db
        .selectFrom('agent_logins')
        .select('token_hash')
        .where('id', '=', sandboxId)
        .executeTakeFirst();
      seen.push(row?.token_hash ?? null);
      return original(sandboxId);
    };
    try {
      const login = await start();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatch(/^[0-9a-f]{64}$/);
      expect((await runnerCall(test, login.id, 'code')).status).toBe(200);
      test.provider.start = () => Promise.reject(new Error('cannot start'));
      expect(await start('codex')).toMatchObject({
        status: 'failed',
        failure: { code: 'sandbox_failed' },
      });
    } finally {
      test.provider.start = original;
    }
  });

  it('starts a sign-in container left created when the server stopped before starting it', async () => {
    const login = await start();
    // Committed, then the server stopped before Docker started it.
    test.provider.states.set(login.id, {
      status: 'created',
      exitCode: null,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    await logins.tick();
    expect(test.provider.states.get(login.id)?.status).toBe('running');
    expect(await read(login.id)).toMatchObject({ status: 'starting' });
    // Its runner can now report the address.
    expect(
      (await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null })).status,
    ).toBe(204);
  });

  it('removes the container of a sign-in that ended before it was marked provisioned', async () => {
    const login = await start();
    // A crash after Docker created the container, before the row said so.
    await test.db
      .updateTable('agent_logins')
      .set({ provisioned_at: null })
      .where('id', '=', login.id)
      .execute();
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/cancel`);
    await waitFor(
      () =>
        test.provider.removed.some(
          ({ sandboxId, removeVolume }) => sandboxId === login.id && removeVolume,
        )
          ? true
          : undefined,
      'sandbox removed',
    );
  });

  it('admits at most the instance-wide number of sign-ins, one admission at a time', async () => {
    const other = await test.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'other@example.com')
      .executeTakeFirstOrThrow();
    await test.db
      .insertInto('agent_logins')
      .values(
        Array.from({ length: 7 }, () => ({
          id: randomUUID(),
          user_id: other.id,
          account_id: null,
          agent: 'codex' as const,
          status: 'waiting' as const,
          provisioned_at: sql<Date>`now()`,
          expires_at: sql<Date>`now() + interval '10 minutes'`,
        })),
      )
      .execute();
    const claude = await start();
    expect(claude.status).toBe('starting');
    // Both agents of one user count.
    await refusal(
      await test.api.request('POST', '/api/agent-accounts/logins', { agent: 'codex' }),
      409,
      'limit_reached',
    );
    // A sign-in that replaces one does not.
    expect((await start('claude-code', claude.accountId)).status).toBe('starting');
    // Two users at once: one admission at a time, so only one gets the last place.
    // Without a cancellation: it would run the background pass, which fails
    // the fillers (they have no container).
    await resetLogins(test, claude.accountId);
    const answers = await Promise.all([
      test.api.request('POST', '/api/agent-accounts/logins', { agent: 'claude-code' }),
      test.other.request('POST', '/api/agent-accounts/logins', { agent: 'claude-code' }),
    ]);
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it("removes a signed-in account's volume once no container uses it", async () => {
    const login = await start();
    await runnerCall(test, login.id, 'prompt', { url: CLAUDE_URL, userCode: null });
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE });
    await runnerCall(test, login.id, 'code');
    await runnerCall(test, login.id, 'result', { outcome: 'succeeded' });
    const accountId = login.accountId ?? '';

    test.provider.failRemoveHomeWith = new Error('volume is in use');
    await call(test.api, 'DELETE', `/api/agent-accounts/${accountId}`);
    const listed = await list(test);
    expect(listed.accounts).toEqual([]);
    expect(listed.agents[0]?.defaultAccountId).toBeNull();
    await logins.tick();
    // Still in use: kept for the next pass.
    expect(
      await test.db
        .selectFrom('agent_accounts')
        .select('removing')
        .where('id', '=', accountId)
        .executeTakeFirst(),
    ).toEqual({ removing: true });
    test.provider.failRemoveHomeWith = null;
    await logins.tick();
    expect(test.provider.removedHomes).toContain(accountId);
    expect(
      await test.db
        .selectFrom('agent_accounts')
        .select('id')
        .where('id', '=', accountId)
        .executeTakeFirst(),
    ).toBeUndefined();
    // A new session mounts nothing.
    const session = await createSession(test.api, { driver: 'codex' });
    await waitForSandboxStart(test.api, session.id);
    expect(test.provider.specs.get(session.sandboxId ?? '')?.agentHome).toBeUndefined();
  });
});

/** Built runner bundle: `pnpm build` makes it. */
const RUNNER = fileURLToPath(new URL('../../runner/dist/runner.mjs', import.meta.url));
const FAKE_CLI = fileURLToPath(
  new URL('../../runner/test/fixtures/fake-agent-login-cli.mjs', import.meta.url),
);

/**
 * A provider that runs a sign-in sandbox's runner as a local process (the
 * built runner, in sign-in mode, with the fake CLI in place of the real
 * one), and a temporary directory as the account's credential volume.
 */
class LocalRunnerProvider extends StubSandboxProvider {
  serverUrl = '';
  mode = 'claude';
  readonly homes = new Map<string, string>();
  private readonly children = new Map<string, ChildProcess>();

  override async start(sandboxId: string): Promise<void> {
    await super.start(sandboxId);
    const spec = this.specs.get(sandboxId);
    if (spec?.env.ORCH_AGENT_LOGIN === undefined || spec.agentHome === undefined) return;
    const home =
      this.homes.get(spec.agentHome.accountId) ?? (await mkdtemp(join(tmpdir(), 'orch-home-')));
    this.homes.set(spec.agentHome.accountId, home);
    const child = spawn(process.execPath, [RUNNER], {
      env: {
        PATH: process.env.PATH,
        ...spec.env,
        ORCH_SERVER_URL: this.serverUrl,
        ORCH_AGENT_HOME: home,
        ORCH_LOG_LEVEL: 'debug',
        ORCH_AGENT_LOGIN_COMMAND: JSON.stringify([process.execPath, FAKE_CLI]),
        FAKE_LOGIN_MODE: this.mode,
        FAKE_LOGIN_CODE: CODE,
        FAKE_LOGIN_CREDENTIAL: CLI_CREDENTIAL,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    child.once('exit', (code) => {
      if (this.states.has(sandboxId)) {
        this.states.set(sandboxId, {
          status: 'exited',
          exitCode: code,
          oomKilled: false,
          error: null,
          startedAt: null,
          finishedAt: null,
        });
      }
    });
    this.children.set(sandboxId, child);
  }

  override async remove(sandboxId: string, options: { removeVolume: boolean }): Promise<void> {
    const child = this.children.get(sandboxId);
    this.children.delete(sandboxId);
    if (child !== undefined) await stopRunner(child);
    return super.remove(sandboxId, options);
  }

  running(sandboxId: string): boolean {
    const child = this.children.get(sandboxId);
    return child !== undefined && child.exitCode === null && child.signalCode === null;
  }

  async close(): Promise<void> {
    for (const child of this.children.values()) await stopRunner(child);
    for (const home of this.homes.values()) await rm(home, { recursive: true, force: true });
  }
}

/**
 * Stops a local runner as Docker stops a container: SIGTERM, so it stops
 * its CLI's process group (which a container's removal would kill), then
 * SIGKILL after a grace period.
 */
async function stopRunner(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      resolve();
    }),
  );
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(timer);
}

describe('CLI sign-in with the real runner and a fake CLI', () => {
  let test: SettingsTestServer;
  let provider: LocalRunnerProvider;

  beforeAll(async () => {
    if (!existsSync(RUNNER)) throw new Error(`${RUNNER} is missing: run pnpm build first`);
    provider = new LocalRunnerProvider();
    test = await startSettingsServer(
      { ORCH_ENVIRONMENT_KEY: KEY, ORCH_LOG_LEVEL: 'debug' },
      { provider },
    );
    provider.serverUrl = test.server.url;
  });

  afterEach(async () => {
    await resetAccounts(test);
  });

  afterAll(async () => {
    await provider.close();
    await stopSettingsServer(test);
  });

  const until = (id: string, statuses: AgentLogin['status'][]): Promise<AgentLogin> =>
    waitFor(
      async () => {
        const login = await call<AgentLogin>(test.api, 'GET', `/api/agent-accounts/logins/${id}`);
        return statuses.includes(login.status) ? login : undefined;
      },
      `sign-in ${statuses.join(' or ')}`,
      20_000,
    );

  it('signs in: the CLI writes its own credential, which never leaves its home', async () => {
    provider.mode = 'claude';
    const login = await call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
      agent: 'claude-code',
    });
    const waiting = await until(login.id, ['waiting']);
    expect(waiting.url).toBe(
      'https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=fakeState0123456789',
    );
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, { code: CODE });
    await until(login.id, ['succeeded']);
    const home = provider.homes.get(login.accountId ?? '') ?? '';
    expect(await readFile(join(home, '.credentials.json'), 'utf8')).toContain(CLI_CREDENTIAL);
    expect(await databaseHolds(test, CLI_CREDENTIAL)).toBe(false);
    expect((await list(test)).accounts[0]).toMatchObject({ status: 'ready', isDefault: true });
    await waitFor(() => (provider.running(login.id) ? undefined : true), 'runner exited');
  });

  it('a wrong code fails the sign-in', async () => {
    provider.mode = 'claude';
    const login = await call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
      agent: 'claude-code',
    });
    await until(login.id, ['waiting']);
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/code`, {
      code: 'wrongCode0123#fakeState',
    });
    expect(await until(login.id, ['failed'])).toMatchObject({
      failure: { code: 'code_rejected' },
    });
    const home = provider.homes.get(login.accountId ?? '') ?? '';
    expect(existsSync(join(home, '.credentials.json'))).toBe(false);
  });

  it('cancelling stops the runner and its CLI', async () => {
    provider.mode = 'claude';
    const login = await call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
      agent: 'claude-code',
    });
    await until(login.id, ['waiting']);
    await call(test.api, 'POST', `/api/agent-accounts/logins/${login.id}/cancel`);
    await waitFor(() => (provider.running(login.id) ? undefined : true), 'runner stopped', 20_000);
  });

  it('a sign-in that never shows an address expires, and its sandbox goes', async () => {
    provider.mode = 'silent';
    const login = await call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
      agent: 'claude-code',
    });
    await test.db
      .updateTable('agent_logins')
      .set({ expires_at: sql<Date>`now() - interval '1 second'` })
      .where('id', '=', login.id)
      .execute();
    await until(login.id, ['expired']);
    await waitFor(() => (provider.running(login.id) ? undefined : true), 'runner stopped', 20_000);
  });

  it('signs Codex in with its device code', async () => {
    provider.mode = 'codex';
    const login = await call<AgentLogin>(test.api, 'POST', '/api/agent-accounts/logins', {
      agent: 'codex',
    });
    const done = await until(login.id, ['succeeded', 'failed']);
    expect(done).toMatchObject({
      status: 'succeeded',
      url: 'https://auth.openai.com/codex/device',
      userCode: 'FAKE-C0DE1',
    });
    const home = provider.homes.get(login.accountId ?? '') ?? '';
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toContain(CLI_CREDENTIAL);
  });
});
