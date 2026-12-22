// The model gateway (E3): a session whose agent account is an API key
// (AgentCredentialProvider.apiKeyFor; here the server's environment) gets a
// short-lived gateway token instead of a credential; the server relays its
// agent's model requests to the vendor (a fake here, never a real API) with
// the key, streaming the answer as it comes, and records the tokens used.
// The key never reaches a sandbox, an event, a log line or a row in clear.
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { TextDecoder } from 'node:util';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { STSClient } from '@aws-sdk/client-sts';
import {
  AGENT_CREDENTIAL_KEY_ENV,
  AGENTS_SETTINGS_PATH,
  type AgentAccount,
  agentCredentialAad,
  type AgentCredentialPayload,
  AgentCredentialPayloadSchema,
  AgentCredentialResponseSchema,
  BudgetUsageSchema,
  budgetUsagePath,
  type Me,
  ModelGatewayAnthropicErrorSchema,
  ModelGatewayOpenAiErrorSchema,
  type SessionDetail,
  MODEL_ROUTING_SETTINGS_PATH,
  type ModelRoutingSettings,
  type DriverInfo,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BudgetRollups } from '../src/budgets/budget-rollups.service.js';
import { EVENT_BUS, type EventBus } from '../src/bus/event-bus.js';
import { EXPIRED_SECRET_RETENTION_MS, secrets } from '../src/common/secrets.js';
import { ModelProviderTransport } from '../src/model-gateway/model-provider-transport.js';
import {
  readModelRouting,
  residencyAllows,
  writeModelRouting,
} from '../src/model-gateway/model-routing-settings.js';
import { FakeRegionalModelApi, roleCredentials } from './fake-regional-model-api.js';
import { ModelGatewayService } from '../src/model-gateway/model-gateway.service.js';
import { ModelGatewayTokensService } from '../src/model-gateway/model-gateway-tokens.service.js';
import { ENVIRONMENT_AGENT_ACCOUNT_IDS } from '../src/agent-accounts/environment-accounts.js';
import { STALE_RUNNER_FOR_GATEWAY } from '../src/agent-credentials/agent-credentials.service.js';
import { anthropicStream, FakeModelApi, openAiStream } from './fake-model-api.js';
import { ApiClient, waitFor, waitForSandboxStart } from './harness.js';
import { openAgentCredential } from './open-agent-credential.js';
import {
  attach,
  createProject,
  createSession,
  history,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

/** What a runner that applies gateway credentials announces. */
const CAPABILITIES = ['agent_credential.fetch', 'model_gateway'];

// Dummy values: real credentials are never used in tests.
const ANTHROPIC_KEY = `dummy-anthropic-key-${randomUUID()}`;
const ACCOUNT_KEY = ['sk', 'ant', `api03-Dummy${randomUUID().replaceAll('-', '')}Value`].join('-');
const OPENAI_KEY = `dummy-openai-key-${randomUUID()}`;
const ANTHROPIC_ALIAS_KEY = `dummy-anthropic-alias-${randomUUID()}`;
const AZURE_KEY = `dummy-azure-key-${randomUUID()}`;
const VERTEX_ACCOUNT = `dummy-vertex-account-${randomUUID()}`;
const VERTEX_TOKEN = `dummy-vertex-token-${randomUUID()}`;
const AWS_KEY = 'test-server-access-id';
const AWS_SECRET = `dummy-aws-signing-value-${randomUUID()}`;
const SUBSCRIPTION = `dummy-claude-token-${randomUUID()}`;

/** Everything the server writes to stdout and stderr. */
const output: string[] = [];
const capture = (chunk: string | Uint8Array): boolean => {
  output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
  return true;
};
const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(capture);

/** Every gateway token the tests were given, checked against the logs at the end. */
const issued: string[] = [];

let test: SettingsTestServer;
let fake: FakeModelApi;
let adminId: string;

beforeAll(async () => {
  fake = await FakeModelApi.start({ anthropic: ANTHROPIC_KEY, openai: OPENAI_KEY });
  test = await startSettingsServer({
    CLAUDE_CODE_OAUTH_TOKEN: SUBSCRIPTION,
    ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test',
    ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    OPENAI_API_KEY: OPENAI_KEY,
    ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY_EXAMPLE: ANTHROPIC_ALIAS_KEY,
    ORCH_MODEL_GATEWAY_AZURE_API_KEY_EXAMPLE: AZURE_KEY,
    ORCH_MODEL_GATEWAY_VERTEX_SERVICE_ACCOUNT: VERTEX_ACCOUNT,
    AWS_ACCESS_KEY_ID: AWS_KEY,
    AWS_SECRET_ACCESS_KEY: AWS_SECRET,
    ORCH_MODEL_GATEWAY_ANTHROPIC_URL: fake.url,
    ORCH_MODEL_GATEWAY_OPENAI_URL: `${fake.url}/`,
    ORCH_LOG_LEVEL: 'debug',
  });
  const admin = await test.db
    .selectFrom('users')
    .select('id')
    .where('email', '!=', 'other@example.com')
    .executeTakeFirstOrThrow();
  adminId = admin.id;
});

afterAll(async () => {
  await stopSettingsServer(test);
  await fake.close();
  stdout.mockRestore();
  stderr.mockRestore();
  const text = output.join('');
  expect(text).toContain('model request relayed');
  expect(text).toContain('agent credential served');
  // Never written, not even for the redactor to replace.
  for (const secret of [
    ANTHROPIC_KEY,
    ACCOUNT_KEY,
    ANTHROPIC_ALIAS_KEY,
    OPENAI_KEY,
    SUBSCRIPTION,
    AZURE_KEY,
    VERTEX_ACCOUNT,
    VERTEX_TOKEN,
    AWS_SECRET,
    ...issued,
  ]) {
    expect(text).not.toContain(secret);
  }
  const gatewayLines = text.split('\n').filter((line) => line.includes('"scope":"model-gateway"'));
  expect(gatewayLines.length).toBeGreaterThan(0);
  for (const line of gatewayLines) expect(line).not.toContain('[redacted]');
});

/**
 * Runs `body` with the server's API key of one vendor removed. The keys of
 * the environment were imported as organization accounts when the server
 * started: their rows are removed, as an administrator removes an account,
 * and put back afterwards. The provider reads the accounts at each call.
 */
async function withoutKey(
  vendor: 'anthropic' | 'openai',
  body: () => Promise<void>,
): Promise<void> {
  const ids = ENVIRONMENT_AGENT_ACCOUNT_IDS;
  const removed =
    vendor === 'anthropic'
      ? [ids.anthropicClaude, ids.anthropicOpencode, ids.anthropicAider]
      : [ids.openaiCodex, ids.openaiOpencode, ids.openaiAider];
  const saved = await test.db
    .deleteFrom('agent_accounts')
    .where('id', 'in', removed)
    .returningAll()
    .execute();
  expect(saved).toHaveLength(removed.length);
  try {
    await body();
  } finally {
    await test.db.insertInto('agent_accounts').values(saved).execute();
  }
}

/**
 * Asks for a session's agent credential as its runner does, and opens it
 * with the sandbox's private key.
 */
async function credentialOf(session: SessionDetail): Promise<AgentCredentialPayload | null> {
  const requestId = randomUUID();
  const response = await fetch(
    `${test.server.url}/api/runner/sessions/${session.id}/agent-credential`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
      },
      body: JSON.stringify({ requestId }),
    },
  );
  const text = await response.text();
  if (response.status !== 200) throw new Error(`credential ${response.status.toString()}: ${text}`);
  for (const key of [ANTHROPIC_KEY, OPENAI_KEY]) expect(text).not.toContain(key);
  const body = AgentCredentialResponseSchema.parse(JSON.parse(text));
  if (body.sealed === null) return null;
  const privateKey = test.provider.specs.get(session.sandboxId ?? '')?.env[
    AGENT_CREDENTIAL_KEY_ENV
  ];
  const payload = AgentCredentialPayloadSchema.parse(
    JSON.parse(
      openAgentCredential(privateKey ?? '', body.sealed, agentCredentialAad(session.id, requestId)),
    ),
  );
  for (const { value } of payload.variables) {
    if (value.startsWith('mgw_')) issued.push(value);
  }
  return payload;
}

/** A session of the admin whose runner announced `capabilities`, and its gateway token. */
async function gatewaySession(
  driver: 'claude-code' | 'codex',
  capabilities = CAPABILITIES,
  projectId?: string,
) {
  const session = await createSession(test.api, { driver, projectId });
  const { runner } = await attach(test, session, capabilities);
  await runner.emit(session.id, 2, READY);
  const payload = await credentialOf(session);
  const api = driver === 'claude-code' ? 'anthropic' : 'openai';
  expect(payload?.modelGateway).toEqual({ api });
  const variable = payload?.variables[0];
  expect(payload?.variables).toHaveLength(1);
  expect(variable?.name).toBe(driver === 'claude-code' ? 'ANTHROPIC_AUTH_TOKEN' : 'OPENAI_API_KEY');
  expect(variable?.value).toMatch(/^mgw_[A-Za-z0-9_-]{43}$/);
  return { runner, session, token: variable?.value ?? '' };
}

/** Sends a request to the gateway as an agent CLI does. */
function gateway(
  path: string,
  token: string | null,
  body: object,
  init: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<Response> {
  return fetch(`${test.server.url}/api/model-gateway${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'test-beta-2026-12-13',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...init.headers,
    },
    body: JSON.stringify(body),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
}

/** Reads a response body until its text contains `marker`. */
async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
  decoder: TextDecoder,
  sofar = '',
): Promise<string> {
  let text = sofar;
  while (!text.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended before ${marker}`);
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

/** Waits for the usage rows of a session. */
function usageOf(sessionId: string, count: number) {
  return waitFor(async () => {
    const rows = await test.db
      .selectFrom('usage_model_requests')
      .selectAll()
      .where('session_id', '=', sessionId)
      .orderBy('id')
      .execute();
    return rows.length >= count ? rows : undefined;
  }, `${count.toString()} usage rows`);
}

/** Checks a refusal of the gateway in the Anthropic shape. */
async function anthropicRefusal(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = ModelGatewayAnthropicErrorSchema.parse(await response.json());
  expect(body.code).toBe(code);
}

/** Tells whether any row of the database holds the value, in any text column. */
async function databaseHolds(value: string): Promise<boolean> {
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

describe('which sessions use the gateway', () => {
  it('gives a gateway token to a session with an API key, and keeps subscriptions out of it', async () => {
    const { session } = await gatewaySession('claude-code');
    // The container and the attach command never held a key or the subscription.
    const spec = JSON.stringify(test.provider.specs.get(session.sandboxId ?? ''));
    for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, SUBSCRIPTION])
      expect(spec).not.toContain(secret);

    // Without an API key: the subscription token as before, for Claude
    // Code; nothing for Codex (it logs in inside its sandbox).
    await withoutKey('anthropic', async () => {
      const claude = await createSession(test.api, { driver: 'claude-code' });
      await attach(test, claude, CAPABILITIES);
      expect(await credentialOf(claude)).toEqual({
        variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SUBSCRIPTION }],
      });
    });
    await withoutKey('openai', async () => {
      const codex = await createSession(test.api, { driver: 'codex' });
      await attach(test, codex, CAPABILITIES);
      expect(await credentialOf(codex)).toBeNull();
    });
  });

  it('fails rather than hand a gateway token to a runner that would send it to the vendor', async () => {
    const session = await createSession(test.api, { driver: 'claude-code' });
    await attach(test, session, ['agent_credential.fetch']);
    const response = await fetch(
      `${test.server.url}/api/runner/sessions/${session.id}/agent-credential`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
        },
        body: JSON.stringify({ requestId: randomUUID() }),
      },
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { code: string; message: string };
    expect(body).toMatchObject({ code: 'not_configured', message: STALE_RUNNER_FOR_GATEWAY });
    expect(
      await test.db
        .selectFrom('model_gateway_tokens')
        .select('token_hash')
        .where('session_id', '=', session.id)
        .execute(),
    ).toEqual([]);
  });
});

describe('relaying', () => {
  it('records gateway tokens once and refuses an exhausted project before contacting the vendor', async () => {
    const project = await createProject(test.api);
    const me = await test.api.json<Me>('GET', '/api/auth/me');
    const usagePath = budgetUsagePath(me.currentOrganization?.id ?? '');
    const configured = await test.api.request('PUT', `${usagePath}/limits/project/${project.id}`, {
      monthlyTokens: 592,
      monthlyUsd: null,
      softPercent: 80,
      concurrentSessions: null,
      concurrentSandboxes: null,
    });
    expect(configured.status).toBe(204);
    const { runner, session, token } = await gatewaySession(
      'claude-code',
      CAPABILITIES,
      project.id,
    );
    const body = { model: 'budgets', stream: true, max_tokens: 64, messages: [] };
    const accepted = await gateway('/anthropic/v1/messages', token, body);
    expect(accepted.status).toBe(200);
    await accepted.text();
    await runner.emit(session.id, 4, [
      { type: 'turn.started', payload: { turnId: 'gateway-turn' } },
      {
        type: 'turn.completed',
        payload: {
          turnId: 'gateway-turn',
          stopReason: 'end_turn',
          usageSource: 'gateway',
          usage: { inputTokens: 550, outputTokens: 42 },
        },
      },
    ]);
    const before = fake.requests.length;
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, body),
      429,
      'budget_exhausted',
    );
    expect(fake.requests.length).toBe(before);
    await test.server.app.get(BudgetRollups).refresh();
    const month = new Date().toISOString().slice(0, 7);
    const report = BudgetUsageSchema.parse(
      await test.api.json('GET', `${usagePath}?month=${month}`),
    );
    expect(
      report.rows.find(({ scope, id }) => scope === 'project' && id === project.id),
    ).toMatchObject({
      inputTokens: '550',
      outputTokens: '42',
      turns: '1',
      requests: '1',
    });
  });

  it('checks a project-less session against the organization whose key it bills, and no other', async () => {
    const me = await test.api.json<Me>('GET', '/api/auth/me');
    const usagePath = budgetUsagePath(me.currentOrganization?.id ?? '');
    const configured = await test.api.request('PUT', `${usagePath}/limits/member/${me.id}`, {
      monthlyTokens: 1,
      monthlyUsd: null,
      softPercent: 80,
      concurrentSessions: null,
      concurrentSandboxes: null,
    });
    expect(configured.status).toBe(204);
    // The member is over that budget in the organization's projects.
    await sql`
      insert into budget_usage_daily
        (day, organization_id, project_id, user_id, input_tokens, output_tokens, turns, requests)
      values ((now() at time zone 'UTC')::date, ${me.currentOrganization?.id ?? null}, null,
        ${me.id}, 10, 0, 1, 0)
    `.execute(test.db);
    const body = { model: 'solo', stream: true, max_tokens: 64, messages: [] };
    let own: AgentAccount | undefined;
    try {
      // No project and the server's key. It was imported as a key of the
      // organization: its limits apply, as they do for any other key of it.
      const imported = await gatewaySession('claude-code');
      await anthropicRefusal(
        await gateway('/anthropic/v1/messages', imported.token, body),
        429,
        'budget_exhausted',
      );
      // No project and the member's own key: no organization's limits apply.
      own = await test.api.json<AgentAccount>('POST', '/api/agent-accounts', {
        agent: 'claude-code',
        secret: ACCOUNT_KEY,
      });
      const { session, token } = await gatewaySession('claude-code');
      expect(session.accountId).toBe(own.id);
      // Not refused for a budget: the request reaches the vendor, whose
      // fake knows the server's key only and answers 401 to this one.
      const before = fake.requests.length;
      const relayed = await gateway('/anthropic/v1/messages', token, body);
      expect(relayed.status).toBe(401);
      await relayed.text();
      expect(fake.requests.length).toBeGreaterThan(before);
      expect(fake.requests.at(-1)?.headers['x-api-key']).toBe(ACCOUNT_KEY);
    } finally {
      if (own !== undefined)
        await test.api.json('DELETE', `/api/agent-accounts/${own.id}`, undefined, [204]);
      // The server is shared by the file: remove the budget and the seeded usage.
      await test.api.request('PUT', `${usagePath}/limits/member/${me.id}`, {
        monthlyTokens: null,
        monthlyUsd: null,
        softPercent: 80,
        concurrentSessions: null,
        concurrentSandboxes: null,
      });
      await sql`delete from budget_usage_daily where user_id = ${me.id} and project_id is null
        and input_tokens = 10 and turns = 1`.execute(test.db);
    }
  });

  it('streams an Anthropic answer as it comes, with the key in place of the token', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const requestBody = { model: 'hold', stream: true, max_tokens: 64, messages: [] };
    const before = fake.requests.length;
    const response = await gateway('/anthropic/v1/messages?beta=true', token, requestBody, {
      headers: { cookie: test.api.cookieHeader, 'x-claude-code-session-id': 'cc-1' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('request-id')).toBe('req_stream');
    expect(response.headers.get('anthropic-ratelimit-unified-status')).toBe('allowed');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');

    // The first events arrive while the vendor still holds the rest: nothing is buffered.
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const expected = anthropicStream('hold');
    let text = await readUntil(reader, 'event: ping', decoder);
    expect(text).toBe(expected.head);
    fake.release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    expect(text).toBe(expected.head + expected.tail);

    // What the vendor got: the key in its own header, the body and the
    // Anthropic headers unchanged, no token, cookie or identity encoding.
    const upstream = fake.requests[before];
    expect(fake.requests).toHaveLength(before + 1);
    expect(upstream?.url).toBe('/v1/messages?beta=true');
    expect(upstream?.headers['x-api-key']).toBe(ANTHROPIC_KEY);
    expect(upstream?.headers.authorization).toBeUndefined();
    expect(upstream?.headers.cookie).toBeUndefined();
    expect(upstream?.headers['anthropic-version']).toBe('2023-06-01');
    expect(upstream?.headers['anthropic-beta']).toBe('test-beta-2026-12-13');
    expect(upstream?.headers['x-claude-code-session-id']).toBe('cc-1');
    expect(upstream?.headers['accept-encoding']).toBe('identity');
    expect(upstream?.body.toString('utf8')).toBe(JSON.stringify(requestBody));
    expect(JSON.stringify(upstream?.headers)).not.toContain(token);

    const [row] = await usageOf(session.id, 1);
    expect(row).toMatchObject({
      user_id: adminId,
      // The server's key, imported as an account of the organization.
      account_id: ENVIRONMENT_AGENT_ACCOUNT_IDS.anthropicClaude,
      api: 'anthropic',
      operation: 'messages',
      model: 'claude-test-hold',
      status: 200,
      outcome: 'completed',
      input_tokens: '120',
      output_tokens: '42',
      cache_read_input_tokens: '400',
      cache_creation_input_tokens: '30',
    });
  });

  it('relays token counting, answers that do not stream and vendor errors as they are', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const counted = await gateway('/anthropic/v1/messages/count_tokens', token, { model: 'm' });
    expect(counted.status).toBe(200);
    expect(await counted.json()).toEqual({ input_tokens: 77 });

    const whole = await gateway('/anthropic/v1/messages', token, { model: 'json' });
    expect(whole.status).toBe(200);
    expect(((await whole.json()) as { id: string }).id).toBe('msg_json');

    const overloaded = await gateway('/anthropic/v1/messages', token, { model: 'overloaded' });
    expect(overloaded.status).toBe(529);
    expect(overloaded.headers.get('retry-after')).toBe('3');
    expect(overloaded.headers.get('x-should-retry')).toBe('true');
    expect(await overloaded.text()).toBe(
      JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    );

    // A vendor that hangs up before answering.
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, { model: 'drop' }),
      502,
      'upstream_unavailable',
    );

    const rows = await usageOf(session.id, 4);
    expect(
      rows.map((row) => [
        row.operation,
        row.status,
        row.outcome,
        row.input_tokens,
        row.output_tokens,
      ]),
    ).toEqual([
      // Counting uses no tokens.
      ['count_tokens', 200, 'completed', null, null],
      ['messages', 200, 'completed', '11', '22'],
      ['messages', 529, 'completed', null, null],
      ['messages', null, 'failed', null, null],
    ]);
  });

  it('relays Aider Chat Completions with a provider-bound key and records usage', async () => {
    const blocked = await test.api.request('POST', '/api/sessions', {
      name: 'unsupported mode',
      driver: 'aider',
      approvalMode: 'auto',
    });
    expect(blocked.status).toBe(409);
    const session = await createSession(test.api, { driver: 'aider', model: 'openai/gpt-5.2' });
    expect(session.approvalMode).toBe('auto_approve');
    const { runner } = await attach(test, session, CAPABILITIES);
    await runner.emit(session.id, 2, READY);
    const payload = await credentialOf(session);
    expect(payload?.modelGateway).toEqual({ api: 'openai' });
    const token = payload?.variables[0]?.value ?? '';
    const response = await gateway('/openai/v1/chat/completions', token, { model: 'gpt-test' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'chat_test' });
    expect(await usageOf(session.id, 1)).toMatchObject([
      {
        operation: 'chat_completions',
        api: 'openai',
        input_tokens: '9',
        output_tokens: '2',
      },
    ]);
  });

  it('streams an OpenAI Responses answer for Codex with the OpenAI key', async () => {
    const { session, token } = await gatewaySession('codex');
    const before = fake.requests.length;
    const response = await gateway('/openai/v1/responses', token, { model: 'gpt', stream: true });
    expect(response.status).toBe(200);
    const expected = openAiStream('gpt');
    expect(await response.text()).toBe(expected.head + expected.tail);
    expect(fake.requests[before]?.url).toBe('/v1/responses');
    expect(fake.requests[before]?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(fake.requests[before]?.headers['x-api-key']).toBeUndefined();
    const [row] = await usageOf(session.id, 1);
    expect(row).toMatchObject({
      api: 'openai',
      operation: 'responses',
      model: 'gpt-test-gpt',
      outcome: 'completed',
      input_tokens: '900',
      output_tokens: '70',
      cache_read_input_tokens: '800',
      cache_creation_input_tokens: null,
    });
  });

  it('refuses unknown routes, browsers and oversized bodies before calling the vendor', async () => {
    const { token } = await gatewaySession('claude-code');
    const before = fake.requests.length;
    await anthropicRefusal(await gateway('/anthropic/v1/models', token, {}), 404, 'not_found');
    const hello = await fetch(`${test.server.url}/api/model-gateway/anthropic/api/hello`, {
      method: 'HEAD',
    });
    expect(hello.status).toBe(404);
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, {}, { headers: { origin: test.server.url } }),
      401,
      'unauthorized',
    );
    // A declared body over the limit is refused without waiting for it.
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${test.server.url}/api/model-gateway/anthropic/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': String(40 * 1024 * 1024),
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', reject);
      req.flushHeaders();
    });
    expect(status).toBe(413);
    expect(fake.requests).toHaveLength(before);
  });
});

describe('tokens', () => {
  it('opens one API, from its sandbox address, until it expires; each use pushes it back', async () => {
    const { token } = await gatewaySession('claude-code');
    const body = { model: 'json' };
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', null, body),
      401,
      'unauthorized',
    );
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', `mgw_${randomBytes(32).toString('base64url')}`, body),
      401,
      'unauthorized',
    );
    // The Anthropic token does not open the OpenAI route (refused in its shape).
    const other = await gateway('/openai/v1/responses', token, body);
    expect(other.status).toBe(401);
    expect(ModelGatewayOpenAiErrorSchema.parse(await other.json()).error.code).toBe('unauthorized');
    // Accepted in `x-api-key` too.
    expect(
      (await gateway('/anthropic/v1/messages', null, body, { headers: { 'x-api-key': token } }))
        .status,
    ).toBe(200);

    const row = () =>
      test.db
        .selectFrom('model_gateway_tokens')
        .selectAll()
        .where('peer_address', '!=', '')
        .orderBy('created_at', 'desc')
        .executeTakeFirstOrThrow();
    const stored = await row();
    // Only its hash is stored.
    expect(await databaseHolds(token)).toBe(false);
    expect(stored.token_hash).toMatch(/^[0-9a-f]{64}$/);

    // From another address (another container of the sandbox network).
    await test.db
      .updateTable('model_gateway_tokens')
      .set({ peer_address: '10.9.9.9' })
      .where('token_hash', '=', stored.token_hash)
      .execute();
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, body),
      401,
      'unauthorized',
    );
    await test.db
      .updateTable('model_gateway_tokens')
      .set({
        peer_address: stored.peer_address,
        expires_at: sql<Date>`now() + interval '2 minutes'`,
      })
      .where('token_hash', '=', stored.token_hash)
      .execute();
    expect((await gateway('/anthropic/v1/messages', token, body)).status).toBe(200);
    const pushed = await row();
    expect(pushed.expires_at.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
    expect(pushed.last_used_at).not.toBeNull();

    await test.db
      .updateTable('model_gateway_tokens')
      .set({ expires_at: sql<Date>`now() - interval '1 second'` })
      .where('token_hash', '=', stored.token_hash)
      .execute();
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, body),
      401,
      'unauthorized',
    );
  });

  it('is revoked by a newer token of its session, its sandbox generation and its session end', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const body = { model: 'json' };
    // The runner restarted the agent: a new token, the old one revoked.
    const renewed = (await credentialOf(session))?.variables[0]?.value ?? '';
    expect(renewed).not.toBe(token);
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, body),
      401,
      'unauthorized',
    );
    expect((await gateway('/anthropic/v1/messages', renewed, body)).status).toBe(200);

    // The sandbox moved to another generation (stopped, crashed, provisioned again).
    await test.db
      .updateTable('sandboxes')
      .set({ generation: sql<number>`generation + 1` })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', renewed, body),
      401,
      'unauthorized',
    );
    await test.db
      .updateTable('sandboxes')
      .set({ generation: sql<number>`generation - 1` })
      .where('id', '=', session.sandboxId ?? '')
      .execute();
    expect((await gateway('/anthropic/v1/messages', renewed, body)).status).toBe(200);

    // The session is stopped.
    expect((await test.api.request('POST', `/api/sessions/${session.id}/stop`)).status).toBe(202);
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', renewed, body),
      401,
      'unauthorized',
    );
  });

  it('pushes the expiry back at every request, even with the shortest idle timeout', async () => {
    const gatewayConfig = test.config.modelGateway;
    const saved = gatewayConfig.tokenIdleSeconds;
    // The service reads the configuration it was given at each call.
    gatewayConfig.tokenIdleSeconds = 60;
    try {
      const { session, token } = await gatewaySession('claude-code');
      // Issued 30 s ago: 30 s left.
      await test.db
        .updateTable('model_gateway_tokens')
        .set({ expires_at: sql<Date>`now() + interval '30 seconds'` })
        .where('session_id', '=', session.id)
        .where('revoked_at', 'is', null)
        .execute();
      expect((await gateway('/anthropic/v1/messages', token, { model: 'json' })).status).toBe(200);
      const row = await test.db
        .selectFrom('model_gateway_tokens')
        .select(sql<string>`extract(epoch from expires_at - now())`.as('left'))
        .where('session_id', '=', session.id)
        .where('revoked_at', 'is', null)
        .executeTakeFirstOrThrow();
      // A full idle window again from this request.
      expect(Number(row.left)).toBeGreaterThan(50);
    } finally {
      gatewayConfig.tokenIdleSeconds = saved;
    }
  });

  it('registers tokens for redaction for a bounded time, and by their format after', async () => {
    const { token } = await gatewaySession('claude-code');
    // Not kept for the life of the process: a long-running server issues many.
    const registry = secrets as unknown as {
      permanent: Set<string>;
      expiring: Map<string, number>;
    };
    expect(registry.permanent.has(token)).toBe(false);
    const dropAt = registry.expiring.get(token) ?? 0;
    expect(dropAt).toBeGreaterThan(Date.now());
    expect(dropAt).toBeLessThanOrEqual(
      Date.now() + test.config.modelGateway.tokenIdleSeconds * 1000 + EXPIRED_SECRET_RETENTION_MS,
    );
    expect(secrets.redact(`t ${token}`)).toBe('t [redacted]');
    // A token this process never registered (or has dropped) is caught by its shape.
    expect(secrets.redact(`t mgw_${randomBytes(32).toString('base64url')}`)).toBe('t [redacted]');
  });

  it('keeps one live token per session when issuances overlap', async () => {
    const { session } = await gatewaySession('claude-code');
    const sandbox = await test.db
      .selectFrom('sandboxes')
      .select(['id', 'generation'])
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirstOrThrow();
    const tokens = test.server.app.get(ModelGatewayTokensService);
    // Several agent starts at once (a runner restart racing its retry).
    const issuedTogether = await Promise.all(
      Array.from({ length: 8 }, () =>
        tokens.issue({
          sessionId: session.id,
          api: 'anthropic',
          sandboxId: sandbox.id,
          generation: sandbox.generation,
          peerAddress: '127.0.0.1',
        }),
      ),
    );
    // The session is live: every issuance succeeds, each revoking the one before.
    expect(issuedTogether.every((token) => token !== null)).toBe(true);
    const together = issuedTogether.filter((token): token is string => token !== null);
    issued.push(...together);
    const live = await test.db
      .selectFrom('model_gateway_tokens')
      .select('token_hash')
      .where('session_id', '=', session.id)
      .where('revoked_at', 'is', null)
      .execute();
    expect(live).toHaveLength(1);
    const accepted = await Promise.all(
      together.map(
        async (token) => (await gateway('/anthropic/v1/messages', token, { model: 'json' })).status,
      ),
    );
    expect(accepted.filter((status) => status === 200)).toHaveLength(1);
  });

  it('issues in the lifecycle lock order, and not for a session that ended meanwhile', async () => {
    const { session } = await gatewaySession('claude-code');
    const sandbox = await test.db
      .selectFrom('sandboxes')
      .select(['id', 'generation'])
      .where('id', '=', session.sandboxId ?? '')
      .executeTakeFirstOrThrow();
    const tokens = test.server.app.get(ModelGatewayTokensService);
    let locked!: () => void;
    const sandboxLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Like deleting the last session: the sandbox FOR UPDATE, then the session.
    const ending = test.db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('sandboxes')
        .select('id')
        .where('id', '=', sandbox.id)
        .forUpdate()
        .execute();
      locked();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx
        .updateTable('sessions')
        .set({ status: 'stopped' })
        .where('id', '=', session.id)
        .execute();
    });
    await sandboxLocked;
    const issuing = tokens
      .issue({
        sessionId: session.id,
        api: 'anthropic',
        sandboxId: sandbox.id,
        generation: sandbox.generation,
        peerAddress: '127.0.0.1',
      })
      .then(
        (token) => ({ token }),
        (error: unknown) => ({ error: String(error) }),
      );
    // No deadlock: the lifecycle transaction commits, and no token is issued
    // for the session it ended.
    await ending;
    expect(await issuing).toEqual({ token: null });
  });

  it('refuses a token revoked while its renewal waited', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const tokens = test.server.app.get(ModelGatewayTokensService);
    const { token_hash: hash } = await test.db
      .selectFrom('model_gateway_tokens')
      .select('token_hash')
      .where('session_id', '=', session.id)
      .where('revoked_at', 'is', null)
      .executeTakeFirstOrThrow();
    let revoked!: () => void;
    let release!: () => void;
    const revokedNotCommitted = new Promise<void>((resolve) => {
      revoked = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A rotation that has revoked the token and not committed yet.
    const rotation = test.db.transaction().execute(async (tx) => {
      await tx
        .updateTable('model_gateway_tokens')
        .set({ revoked_at: sql<Date>`now()` })
        .where('token_hash', '=', hash)
        .execute();
      revoked();
      await held;
    });
    await revokedNotCommitted;
    // Its check still sees the token unrevoked; its renewal waits for the rotation.
    const authorizing = tokens.authorize(token, 'anthropic', '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await rotation;
    expect(await authorizing).toBeNull();
  });

  it('stops answering once the key is removed', async () => {
    const { token } = await gatewaySession('claude-code');
    // The key is read at each request: the account changed, the next one is refused.
    await withoutKey('anthropic', async () => {
      await anthropicRefusal(
        await gateway('/anthropic/v1/messages', token, { model: 'json' }),
        409,
        'key_not_configured',
      );
    });
    expect((await gateway('/anthropic/v1/messages', token, { model: 'json' })).status).toBe(200);
  });
});

describe('cancellation', () => {
  it('aborts the vendor request when the agent disconnects', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const controller = new AbortController();
    const before = fake.requests.length;
    const response = await gateway(
      '/anthropic/v1/messages',
      token,
      { model: 'hang', stream: true },
      { signal: controller.signal },
    );
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await readUntil(reader, 'event: ping', new TextDecoder());
    controller.abort();
    await waitFor(
      () => (fake.requests[before]?.closedEarly === true ? true : undefined),
      'vendor request closed',
    );
    const [row] = await usageOf(session.id, 1);
    expect(row).toMatchObject({ outcome: 'cancelled', status: 200, input_tokens: '120' });
  });

  it('counts a request in flight as activity: a long stream outlives the idle timeout', async () => {
    const gatewayConfig = test.config.modelGateway;
    const saved = gatewayConfig.tokenIdleSeconds;
    gatewayConfig.tokenIdleSeconds = 60;
    try {
      const { session, token } = await gatewaySession('claude-code');
      const response = await gateway('/anthropic/v1/messages', token, {
        model: 'hold',
        stream: true,
      });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = await readUntil(reader, 'event: ping', decoder);
      // The stream has run past the idle timeout since the request was admitted.
      await test.db
        .updateTable('model_gateway_tokens')
        .set({ expires_at: sql<Date>`now() - interval '1 second'` })
        .where('session_id', '=', session.id)
        .where('revoked_at', 'is', null)
        .execute();
      // The in-flight check runs (here on a signal, as on its 15 s timer).
      test.server.app
        .get<EventBus>(EVENT_BUS)
        .publish('sandbox.commands', { sandboxId: session.sandboxId ?? '' });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      fake.release();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      const expected = anthropicStream('hold');
      expect(text).toBe(expected.head + expected.tail);
      const [row] = await usageOf(session.id, 1);
      expect(row?.outcome).toBe('completed');
      // The idle window starts again from the end of the request.
      const lease = await test.db
        .selectFrom('model_gateway_tokens')
        .select(sql<string>`extract(epoch from expires_at - now())`.as('left'))
        .where('session_id', '=', session.id)
        .where('revoked_at', 'is', null)
        .executeTakeFirstOrThrow();
      expect(Number(lease.left)).toBeGreaterThan(50);
    } finally {
      gatewayConfig.tokenIdleSeconds = saved;
    }
  });

  it('stops a request in flight when its session stops', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const before = fake.requests.length;
    const response = await gateway('/anthropic/v1/messages', token, {
      model: 'hang',
      stream: true,
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    await readUntil(reader, 'event: ping', decoder);
    expect((await test.api.request('POST', `/api/sessions/${session.id}/stop`)).status).toBe(202);
    // The stream ends early (an error, never a clean end the CLI could trust).
    await expect(readUntil(reader, 'message_stop', decoder)).rejects.toThrow();
    await waitFor(
      () => (fake.requests[before]?.closedEarly === true ? true : undefined),
      'vendor request closed',
    );
    const [row] = await usageOf(session.id, 1);
    expect(row?.outcome).toBe('cancelled');
  });
});

describe('stalled uploads', () => {
  it('stops waiting for a body that stalls once its session stops', async () => {
    const { session, token } = await gatewaySession('claude-code');
    const before = fake.requests.length;
    // Headers and a first part of the body, then nothing more.
    const answered = new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${test.server.url}/api/model-gateway/anthropic/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': '1000',
        },
      });
      req.on('response', (res) => {
        res.on('error', () => undefined);
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.flushHeaders();
      req.write('{"model":"json",');
      test.cleanups.push(() => {
        req.destroy();
        return Promise.resolve();
      });
    });
    // The gateway accepted it and opened the vendor request with the first part.
    await waitFor(
      () => (fake.requests.length > before ? true : undefined),
      'the vendor request opened',
    );
    expect((await test.api.request('POST', `/api/sessions/${session.id}/stop`)).status).toBe(202);
    // Answered at once (the token no longer holds), not after the upload deadline.
    expect(await answered).toBe(401);
    const [row] = await usageOf(session.id, 1);
    expect(row).toMatchObject({ outcome: 'cancelled', status: null });
  });
});

describe('retention and secrecy', () => {
  it('deletes tokens that no longer hold and old usage, keeps the rest', async () => {
    const { session, token } = await gatewaySession('claude-code');
    await test.db
      .insertInto('usage_model_requests')
      .values({
        user_id: adminId,
        session_id: session.id,
        account_id: null,
        api: 'anthropic',
        operation: 'messages',
        model: null,
        status: 200,
        outcome: 'completed',
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        started_at: new Date(Date.now() - 500 * 24 * 3_600_000),
        finished_at: new Date(Date.now() - 500 * 24 * 3_600_000),
      })
      .execute();
    await test.server.app.get(ModelGatewayService).retain();
    const left = await test.db
      .selectFrom('usage_model_requests')
      .select('started_at')
      .where('started_at', '<', new Date(Date.now() - 400 * 24 * 3_600_000))
      .execute();
    expect(left).toEqual([]);
    // Revoked, expired or ended tokens are gone; the live one stays.
    const live = await test.db.selectFrom('model_gateway_tokens').select('session_id').execute();
    expect(live.map(({ session_id }) => session_id)).toContain(session.id);
    const ended = await test.db
      .selectFrom('model_gateway_tokens as t')
      .innerJoin('sessions as s', 's.id', 't.session_id')
      .select('t.token_hash')
      .where((eb) =>
        eb.or([
          eb('s.status', 'in', ['stopped', 'failed', 'crashed']),
          eb('t.revoked_at', 'is not', null),
          eb('t.expires_at', '<=', new Date()),
        ]),
      )
      .execute();
    expect(ended).toEqual([]);
    expect((await gateway('/anthropic/v1/messages', token, { model: 'json' })).status).toBe(200);
  });

  it('never puts a key or a token in an event, a runner message or a row in clear', async () => {
    const { session, token } = await gatewaySession('claude-code');
    expect((await gateway('/anthropic/v1/messages', token, { model: 'json' })).status).toBe(200);
    await waitForSandboxStart(test.api, session.id);
    const events = JSON.stringify(await history(test.api, session.id));
    for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, token, ...issued]) {
      expect(events).not.toContain(secret);
      expect(await databaseHolds(secret)).toBe(false);
    }
    for (const spec of test.provider.specs.values()) {
      const text = JSON.stringify(spec);
      for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, ...issued])
        expect(text).not.toContain(secret);
    }
  });
});

describe('regional model routing', () => {
  const defaults: ModelRoutingSettings = { anthropic: null, openai: null, allowedRegions: null };
  let regional: FakeRegionalModelApi | undefined;
  let modelAccountId: string | undefined;
  const restore: (() => void | Promise<void>)[] = [];

  async function configure(settings: ModelRoutingSettings): Promise<ModelRoutingSettings> {
    return test.api.json<ModelRoutingSettings>('PUT', MODEL_ROUTING_SETTINGS_PATH, settings);
  }

  /**
   * Sets the direct Anthropic address (Settings, Agents and models,
   * Providers) for one test, then puts it back to its default.
   * @param baseUrl - The address.
   */
  async function directAnthropicAt(baseUrl: string): Promise<void> {
    await test.api.json('PATCH', AGENTS_SETTINGS_PATH, { anthropicBaseUrl: baseUrl });
    restore.push(async () => {
      await test.api.json('PATCH', AGENTS_SETTINGS_PATH, { anthropicBaseUrl: null });
    });
  }

  async function providerFakes() {
    const fake = await FakeRegionalModelApi.start();
    regional = fake;
    const transport = test.server.app.get(ModelProviderTransport);
    const targets: string[] = [];
    const vertexToken = vi.spyOn(transport, 'vertexToken').mockResolvedValue(VERTEX_TOKEN);
    const http = vi.spyOn(transport, 'http').mockImplementation((target, options) => {
      targets.push(target.href);
      return httpRequest(new URL(target.pathname + target.search, fake.url), options);
    });
    const aws = vi
      .spyOn(transport, 'bedrockClient')
      .mockImplementation(
        (options) => new BedrockRuntimeClient({ ...options, endpoint: fake.bedrockUrl }),
      );
    const sts = vi
      .spyOn(transport, 'stsClient')
      .mockImplementation((options) => new STSClient({ ...options, endpoint: fake.url }));
    restore.push(() => {
      http.mockRestore();
      aws.mockRestore();
      sts.mockRestore();
      vertexToken.mockRestore();
    });
    return { fake, targets, vertexToken };
  }

  afterEach(async () => {
    for (const reset of restore.splice(0)) await reset();
    await regional?.close();
    regional = undefined;
    if (modelAccountId !== undefined) {
      await test.api.json('DELETE', `/api/agent-accounts/${modelAccountId}`, undefined, [204]);
      modelAccountId = undefined;
    }
    await configure(defaults);
  });

  it('authorizes and persists instance settings and intersects organization residency', async () => {
    expect(
      (await new ApiClient(test.server.url).request('GET', MODEL_ROUTING_SETTINGS_PATH)).status,
    ).toBe(401);
    expect((await test.other.request('GET', MODEL_ROUTING_SETTINGS_PATH)).status).toBe(403);
    expect((await test.other.request('PUT', MODEL_ROUTING_SETTINGS_PATH, defaults)).status).toBe(
      403,
    );
    expect(
      (
        await test.api.request('PUT', MODEL_ROUTING_SETTINGS_PATH, defaults, {
          'sec-fetch-site': 'cross-site',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await test.api.request('PUT', MODEL_ROUTING_SETTINGS_PATH, {
          ...defaults,
          anthropic: {
            provider: 'anthropic',
            baseUrl: 'https://user@example.com',
            regions: [],
            modelMap: {},
          },
        })
      ).status,
    ).toBe(400);
    const settings: ModelRoutingSettings = {
      ...defaults,
      allowedRegions: ['eu-west-1'],
      anthropic: { provider: 'bedrock', region: 'eu-west-1', modelMap: {} },
    };
    expect(await configure(settings)).toEqual(settings);
    expect(await test.api.json('GET', MODEL_ROUTING_SETTINGS_PATH)).toEqual(settings);
    // Concurrent replacements use one row per scope, including the null instance key.
    await Promise.all([configure(settings), configure(settings)]);
    const organizationId = randomUUID();
    await writeModelRouting(test.db, organizationId, {
      ...defaults,
      allowedRegions: ['us-east-1', 'eu-west-1'],
      anthropic: { provider: 'bedrock', region: 'us-east-1', modelMap: {} },
    });
    const org = (await readModelRouting(test.db, organizationId)).select('anthropic');
    expect(org.upstream).toMatchObject({ provider: 'bedrock', region: 'us-east-1' });
    expect(residencyAllows(org)).toBe(false);
    const isolated = await readModelRouting(test.db, randomUUID());
    expect(isolated.select('anthropic').upstream).toEqual(settings.anthropic);
    expect(residencyAllows(isolated.select('anthropic'))).toBe(true);
    await writeModelRouting(test.db, organizationId, { ...defaults, allowedRegions: [] });
    expect(
      residencyAllows((await readModelRouting(test.db, organizationId)).select('anthropic')),
    ).toBe(false);
  });

  it('applies the residency rules of the session project’s organization', async () => {
    const { targets } = await providerFakes();
    const project = await createProject(test.api);
    const organizationId = project.organizationId;
    if (organizationId === undefined) throw new Error('Project has no organization');
    const { token } = await gatewaySession('claude-code', CAPABILITIES, project.id);
    await writeModelRouting(test.db, organizationId, { ...defaults, allowedRegions: [] });
    try {
      await anthropicRefusal(
        await gateway('/anthropic/v1/messages', token, { model: 'requested' }),
        403,
        'residency_denied',
      );
      expect(targets).toEqual([]);
    } finally {
      await test.db
        .deleteFrom('model_routing_settings')
        .where('organization_id', '=', organizationId)
        .execute();
    }
  });

  it('relays a mapped Anthropic request and refuses a changed policy or redirect before egress', async () => {
    const { fake, targets } = await providerFakes();
    const settings: ModelRoutingSettings = {
      ...defaults,
      allowedRegions: ['eu'],
      anthropic: {
        provider: 'anthropic',
        baseUrl: 'https://anthropic.example.com/relay',
        regions: ['eu'],
        modelMap: { requested: 'mapped' },
      },
    };
    const account = await test.api.json<AgentAccount>('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: ACCOUNT_KEY,
    });
    modelAccountId = account.id;
    await directAnthropicAt('https://anthropic.example.com/relay');
    await configure(settings);
    const { session, token } = await gatewaySession('claude-code');
    const answer = await gateway('/anthropic/v1/messages?beta=true', token, {
      model: 'requested',
      stream: true,
    });
    const expected = anthropicStream('mapped');
    expect(await answer.text()).toBe(expected.head + expected.tail);
    expect(targets).toEqual(['https://anthropic.example.com/relay/v1/messages?beta=true']);
    expect(fake.requests[0]?.headers['x-api-key']).toBe(ACCOUNT_KEY);
    expect(fake.requests[0]?.headers.authorization).toBeUndefined();
    expect(JSON.parse(fake.requests[0]?.body.toString() ?? 'null')).toEqual({
      model: 'mapped',
      stream: true,
    });
    const [row] = await usageOf(session.id, 1);
    expect(row).toMatchObject({
      account_id: account.id,
      model: 'claude-test-mapped',
      input_tokens: '120',
      output_tokens: '42',
    });

    await configure({ ...settings, allowedRegions: ['us'] });
    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, { model: 'requested' }),
      403,
      'residency_denied',
    );
    expect(targets).toHaveLength(1);
    const drivers = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.find(({ id }) => id === 'claude-code')?.available).toBe(false);
    expect(drivers.find(({ id }) => id === 'codex')?.available).toBe(false);
    expect(
      (await test.api.request('POST', '/api/sessions', { name: 'blocked', driver: 'codex' }))
        .status,
    ).toBe(409);

    await configure({
      ...settings,
      anthropic: {
        provider: 'anthropic',
        baseUrl: 'https://anthropic.example.com/redirect',
        credentialAlias: 'EXAMPLE',
        regions: ['eu'],
        modelMap: {},
      },
    });
    const redirect = await gateway('/anthropic/v1/messages', token, { model: 'requested' });
    await anthropicRefusal(redirect, 403, 'residency_denied');
    expect(redirect.headers.get('location')).toBeNull();
    expect(targets).toHaveLength(2);
    expect(fake.requests[1]?.headers['x-api-key']).toBe(ANTHROPIC_ALIAS_KEY);
  });

  it('checks the limits of the credential a request bills, after a route switch', async () => {
    await providerFakes();
    const account = await test.api.json<AgentAccount>('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: ACCOUNT_KEY,
    });
    modelAccountId = account.id;
    await directAnthropicAt('https://anthropic.example.com/relay');
    const route = {
      provider: 'anthropic' as const,
      baseUrl: 'https://anthropic.example.com/relay',
      regions: [],
      modelMap: {},
    };
    await configure({ ...defaults, anthropic: route });
    const project = await createProject(test.api);
    const organizationId = project.organizationId ?? '';
    const { session, token } = await gatewaySession('claude-code', CAPABILITIES, project.id);
    const prompt = () =>
      test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Continue' });
    // The session's saved key is over its daily limit.
    const limited = await test.api.request(
      'PUT',
      `${budgetUsagePath(organizationId)}/limits/agent_account/${account.id}`,
      {
        monthlyTokens: null,
        monthlyUsd: null,
        dailyTokens: 1,
        dailyUsd: null,
        softPercent: 80,
        concurrentSessions: null,
        concurrentSandboxes: null,
      },
    );
    expect(limited.status).toBe(204);
    await sql`
      insert into usage_facts (bucket, source, organization_id, user_id, account_id,
        input_tokens, requests, last_at)
      values (now(), 'request', ${organizationId}, ${adminId}, ${account.id}, 10, 1, now())
    `.execute(test.db);
    const body = { model: 'requested', stream: true };
    const refused = await gateway('/anthropic/v1/messages', token, body);
    expect(refused.status).toBe(429);
    const error = ModelGatewayAnthropicErrorSchema.parse(await refused.json());
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    // The limit, its window and its reset, never the billed key's name.
    expect(error).toMatchObject({
      code: 'budget_exhausted',
      error: {
        message: `The agent account daily token limit (1) has been reached. It resets at ${tomorrow} 00:00 UTC.`,
      },
    });
    expect(JSON.stringify(error)).not.toContain(account.label);
    expect((await prompt()).status).toBe(429);

    // The route now bills an operator credential: the saved key's limit no longer applies.
    await configure({ ...defaults, anthropic: { ...route, credentialAlias: 'EXAMPLE' } });
    // Prompt admission (and the runner's, which shares it) follows the route too.
    expect((await prompt()).status).toBe(202);
    const accepted = await gateway('/anthropic/v1/messages', token, body);
    expect(accepted.status).toBe(200);
    await accepted.text();
    await sql`delete from usage_facts where account_id = ${account.id}`.execute(test.db);
  });

  it('spends the organization budgets of a standalone chat billing its key, by the route', async () => {
    await providerFakes();
    const organizationId = (await createProject(test.api)).organizationId ?? '';
    const key = await test.api.json<AgentAccount>(
      'POST',
      `/api/organizations/${organizationId}/agent-accounts`,
      { agent: 'claude-code', secret: ACCOUNT_KEY },
    );
    restore.push(() => {
      void test.api.request(
        'DELETE',
        `/api/organizations/${organizationId}/agent-accounts/${key.id}`,
      );
    });
    await test.db
      .updateTable('agent_accounts')
      .set({ available_to_all: true })
      .where('id', '=', key.id)
      .execute();
    await directAnthropicAt('https://anthropic.example.com/relay');
    const route = {
      provider: 'anthropic' as const,
      baseUrl: 'https://anthropic.example.com/relay',
      regions: [],
      modelMap: {},
    };
    await configure({ ...defaults, anthropic: route });
    // A standalone chat started in the organization, billing the organization's key.
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect(session.projectId).toBeNull();
    await test.db
      .updateTable('sessions')
      .set({ agent_account_id: key.id, agent_account_selected_by: adminId })
      .where('id', '=', session.id)
      .execute();
    const { runner } = await attach(test, session, CAPABILITIES);
    await runner.emit(session.id, 2, READY);
    const token = (await credentialOf(session))?.variables[0]?.value ?? '';
    const body = { model: 'requested', stream: true };

    // Its gateway usage reaches the organization's member ledger.
    const accepted = await gateway('/anthropic/v1/messages', token, body);
    expect(accepted.status).toBe(200);
    await accepted.text();
    const ledger = await waitFor(async () => {
      const { rows } = await sql<{ requests: string }>`
        select requests from budget_usage_daily
        where organization_id = ${organizationId} and user_id = ${adminId}
          and project_id is null
      `.execute(test.db);
      return rows[0];
    }, 'gateway usage in the organization ledger');
    expect(Number(ledger.requests)).toBeGreaterThan(0);

    // The member budget applies at the gateway and to prompts.
    const memberLimit = (monthlyTokens: number | null) =>
      test.api.request('PUT', `${budgetUsagePath(organizationId)}/limits/member/${adminId}`, {
        monthlyTokens,
        monthlyUsd: null,
        dailyTokens: null,
        dailyUsd: null,
        softPercent: 80,
        concurrentSessions: null,
        concurrentSandboxes: null,
      });
    restore.push(() => {
      void memberLimit(null);
    });
    await sql`
      insert into usage_facts (bucket, source, organization_id, user_id, account_id,
        input_tokens, requests, last_at)
      values (now(), 'request', ${organizationId}, ${adminId}, ${key.id}, 10, 1, now())
    `.execute(test.db);
    expect((await memberLimit(1)).status).toBe(204);
    const refused = await gateway('/anthropic/v1/messages', token, body);
    expect(refused.status).toBe(429);
    expect(ModelGatewayAnthropicErrorSchema.parse(await refused.json())).toMatchObject({
      code: 'budget_exhausted',
    });
    const prompt = () =>
      test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Continue' });
    expect((await prompt()).status).toBe(429);

    // The route now bills an operator credential: the chat no longer spends
    // the organization's budgets.
    await configure({ ...defaults, anthropic: { ...route, credentialAlias: 'EXAMPLE' } });
    expect((await prompt()).status).toBe(202);
    await sql`delete from usage_facts where account_id = ${key.id}`.execute(test.db);
    await sql`delete from budget_usage_daily where organization_id = ${organizationId}
      and user_id = ${adminId} and project_id is null`.execute(test.db);
  });

  it('lets the operator pay for a standalone subscription chat on an operator route', async () => {
    const organizationId = (await createProject(test.api)).organizationId ?? '';
    // An organization-owned sign-in, saved on a standalone chat.
    const subscription = randomUUID();
    await test.db
      .insertInto('agent_accounts')
      .values({
        id: subscription,
        organization_id: organizationId,
        agent: 'claude-code',
        kind: 'cli_login',
        label: 'Team sign-in',
        signed_in: true,
        available_to_all: true,
      })
      .execute();
    restore.push(() => {
      void test.db.deleteFrom('agent_accounts').where('id', '=', subscription).execute();
    });
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect(session.projectId).toBeNull();
    await test.db
      .updateTable('sessions')
      .set({ agent_account_id: subscription, agent_account_selected_by: adminId })
      .where('id', '=', session.id)
      .execute();
    const memberLimit = (monthlyTokens: number | null) =>
      test.api.request('PUT', `${budgetUsagePath(organizationId)}/limits/member/${adminId}`, {
        monthlyTokens,
        monthlyUsd: null,
        dailyTokens: null,
        dailyUsd: null,
        softPercent: 80,
        concurrentSessions: null,
        concurrentSandboxes: null,
      });
    restore.push(() => {
      void memberLimit(null);
    });
    await sql`
      insert into budget_usage_daily
        (day, organization_id, project_id, user_id, input_tokens, output_tokens, turns, requests)
      values ((now() at time zone 'UTC')::date, ${organizationId}, null, ${adminId}, 10, 0, 1, 0)
    `.execute(test.db);
    expect((await memberLimit(1)).status).toBe(204);
    const prompt = () =>
      test.api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'Continue' });
    // The organization's sign-in pays: its organization's member budget applies.
    expect((await prompt()).status).toBe(429);

    // The admin routes Claude to an operator credential: the woken sandbox gets
    // a gateway grant on it, the operator pays, the organization budgets do not apply.
    await directAnthropicAt('https://anthropic.example.com/relay');
    await configure({
      ...defaults,
      anthropic: {
        provider: 'anthropic',
        baseUrl: 'https://anthropic.example.com/relay',
        regions: [],
        modelMap: {},
        credentialAlias: 'EXAMPLE',
      },
    });
    expect((await prompt()).status).toBe(202);
    await sql`delete from budget_usage_daily where organization_id = ${organizationId}
      and user_id = ${adminId} and project_id is null`.execute(test.db);
  });

  it('refuses to send a personal API key to an admin-configured base URL', async () => {
    const { targets } = await providerFakes();
    const account = await test.api.json<AgentAccount>('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: ACCOUNT_KEY,
    });
    modelAccountId = account.id;
    const { session, token } = await gatewaySession('claude-code');
    await configure({
      ...defaults,
      anthropic: {
        provider: 'anthropic',
        baseUrl: 'https://custom.example.com',
        regions: [],
        modelMap: {},
      },
    });

    await anthropicRefusal(
      await gateway('/anthropic/v1/messages', token, { model: 'requested' }),
      409,
      'key_not_configured',
    );
    expect(targets).toEqual([]);
    await expect(credentialOf(session)).rejects.toThrow(/^credential 409:/);
    const drivers = await test.api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.find(({ id }) => id === 'claude-code')?.available).toBe(false);
  });

  it('authenticates with Vertex and uses the regional inference and count endpoints', async () => {
    const { fake, targets, vertexToken } = await providerFakes();
    await configure({
      ...defaults,
      allowedRegions: ['europe-west4'],
      anthropic: {
        provider: 'vertex',
        project: 'project-test',
        region: 'europe-west4',
        modelMap: { requested: 'claude-model@20261001' },
      },
    });
    await withoutKey('anthropic', async () => {
      const { session, token } = await gatewaySession('claude-code');
      const answer = await gateway('/anthropic/v1/messages?beta=true', token, {
        model: 'requested',
        stream: true,
        messages: [],
      });
      const expected = anthropicStream('vertex');
      expect(await answer.text()).toBe(expected.head + expected.tail);
      const count = await gateway('/anthropic/v1/messages/count_tokens?beta=true', token, {
        model: 'requested',
        messages: [],
      });
      expect(await count.json()).toEqual({ input_tokens: 77 });
      const prefix =
        'https://europe-west4-aiplatform.googleapis.com/v1/projects/project-test/locations/europe-west4/publishers/anthropic/models';
      expect(targets).toEqual([
        `${prefix}/claude-model%4020261001:streamRawPredict`,
        `${prefix}/count-tokens:rawPredict`,
      ]);
      expect(vertexToken).toHaveBeenCalledWith(VERTEX_ACCOUNT);
      expect(fake.requests[0]?.headers.authorization).toBe(`Bearer ${VERTEX_TOKEN}`);
      expect(JSON.parse(fake.requests[0]?.body.toString() ?? 'null')).toEqual({
        stream: true,
        messages: [],
        anthropic_version: 'vertex-2023-10-16',
      });
      expect(JSON.parse(fake.requests[1]?.body.toString() ?? 'null')).toMatchObject({
        model: 'claude-model@20261001',
      });
      const [inference, counted] = await usageOf(session.id, 2);
      expect(inference).toMatchObject({ input_tokens: '120', output_tokens: '42' });
      expect(counted).toMatchObject({
        operation: 'count_tokens',
        input_tokens: null,
        output_tokens: null,
      });
    });
  });

  it('uses the Azure Responses API and maps model IDs to deployments', async () => {
    const { fake, targets } = await providerFakes();
    await configure({
      ...defaults,
      allowedRegions: ['azure-europe'],
      openai: {
        provider: 'azure',
        endpoint: 'https://resource.openai.azure.com',
        regions: ['azure-europe'],
        deployment: 'primary-deployment',
        credentialAlias: 'EXAMPLE',
        modelMap: { special: 'other-deployment' },
      },
    });
    await withoutKey('openai', async () => {
      const { session, token } = await gatewaySession('codex');
      for (const [client, model] of [
        ['regular', 'primary-deployment'],
        ['special', 'other-deployment'],
      ]) {
        const answer = await gateway('/openai/v1/responses', token, {
          model: client,
          stream: true,
        });
        const expected = openAiStream(model ?? '');
        expect(await answer.text()).toBe(expected.head + expected.tail);
      }
      expect(targets).toEqual(
        Array<string>(2).fill('https://resource.openai.azure.com/openai/v1/responses'),
      );
      expect(fake.requests[0]?.headers['api-key']).toBe(AZURE_KEY);
      expect(fake.requests[0]?.headers.authorization).toBeUndefined();
      expect(fake.requests.map(({ body }): unknown => JSON.parse(body.toString()))).toEqual([
        { model: 'primary-deployment', stream: true },
        { model: 'other-deployment', stream: true },
      ]);
      const [inference] = await usageOf(session.id, 2);
      expect(inference).toMatchObject({ input_tokens: '900', output_tokens: '70' });
      expect(JSON.stringify(await test.api.json('GET', MODEL_ROUTING_SETTINGS_PATH))).not.toContain(
        AZURE_KEY,
      );
      expect(await databaseHolds(AZURE_KEY)).toBe(false);
    });
  });

  it('signs Bedrock requests with environment or assumed role credentials and streams native events', async () => {
    const { fake } = await providerFakes();
    const model = 'anthropic.claude-example-20261201-v1:0';
    const upstream = {
      provider: 'bedrock' as const,
      region: 'eu-west-1',
      modelMap: {
        requested: model,
        cross: `global.${model}`,
        remote: `arn:aws:bedrock:us-east-1::foundation-model/${model}`,
      },
    };
    await configure({ ...defaults, allowedRegions: ['eu-west-1'], anthropic: upstream });
    await withoutKey('anthropic', async () => {
      const { session, token } = await gatewaySession('claude-code');
      const answer = await gateway('/anthropic/v1/messages', token, {
        model: 'requested',
        max_tokens: 64,
        messages: [],
      });
      expect(await answer.json()).toMatchObject({ model: 'bedrock' });
      expect(fake.requests[0]?.headers.authorization).toContain(`Credential=${AWS_KEY}/`);
      expect(fake.requests[0]?.headers.authorization).toContain('/eu-west-1/bedrock/aws4_request');
      expect(decodeURIComponent(fake.requests[0]?.url ?? '')).toEqual(`/model/${model}/invoke`);
      expect(JSON.parse(fake.requests[0]?.body.toString() ?? 'null')).toEqual({
        max_tokens: 64,
        messages: [],
        anthropic_version: 'bedrock-2023-05-31',
        anthropic_beta: ['test-beta-2026-12-13'],
      });

      for (const blocked of ['cross', 'remote']) {
        await anthropicRefusal(
          await gateway('/anthropic/v1/messages', token, { model: blocked }),
          403,
          'residency_denied',
        );
      }
      expect(fake.requests).toHaveLength(1);
      const roleArn = 'arn:aws:iam::123456789012:role/model-gateway';
      await configure({
        ...defaults,
        allowedRegions: ['eu-west-1'],
        anthropic: { ...upstream, roleArn },
      });
      const stream = await gateway('/anthropic/v1/messages', token, {
        model: 'requested',
        stream: true,
      });
      expect(stream.headers.get('content-type')).toBe('text/event-stream');
      const reader = stream.body?.getReader();
      if (reader === undefined) throw new Error('Missing stream');
      const decoder = new TextDecoder();
      const head = await readUntil(reader, 'event: ping', decoder);
      expect(head).toBe(anthropicStream('bedrock').head);
      fake.release();
      expect(await readUntil(reader, 'event: message_stop', decoder)).toContain('Héllo, wörld');
      while (!(await reader.read()).done) {
        /* finish the response */
      }
      expect(fake.requests[1]?.headers.authorization).toContain('/eu-west-1/sts/aws4_request');
      expect(new URLSearchParams(fake.requests[1]?.body.toString()).get('RoleArn')).toBe(roleArn);
      expect(fake.requests[2]?.headers.authorization).toContain(
        `Credential=${roleCredentials.accessKeyId}/`,
      );
      expect(fake.requests[2]?.headers['x-amz-security-token']).toBe(roleCredentials.sessionToken);
      const counted = await gateway('/anthropic/v1/messages/count_tokens', token, {
        model: 'requested',
      });
      expect(await counted.json()).toEqual({ input_tokens: 77 });
      expect(decodeURIComponent(fake.requests[4]?.url ?? '')).toBe(`/model/${model}/count-tokens`);
      const usage = await usageOf(session.id, 5);
      expect(usage.find((row) => row.model === 'claude-test-bedrock')).toMatchObject({
        input_tokens: '120',
        output_tokens: '42',
        cache_read_input_tokens: '400',
      });
    });
  });
});
