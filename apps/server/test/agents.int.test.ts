import { randomBytes } from 'node:crypto';
import type { DriverInfo, SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';
import { createProject, startSettingsServer, stopSettingsServer } from './settings-harness.js';

// A fake value: real credentials are never used in tests.
const FAKE_TOKEN = 'fake-claude-token-for-tests';

describe('agent drivers and credentials', () => {
  let database: { url: string; drop: () => Promise<void> };
  let provider: StubSandboxProvider;
  let server: RunningServer;
  let api: ApiClient;

  beforeAll(async () => {
    database = await createTestDatabase();
    provider = new StubSandboxProvider();
    server = await startTestServer(
      testConfig(database.url, {
        CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN,
        ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test',
      }),
      provider,
    );
    api = new ApiClient(server.url);
    await api.login();
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
  });

  it('lists each driver with availability matching its credentials', async () => {
    const drivers = await api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.map((d) => [d.id, d.available])).toEqual([
      ['fake', true],
      ['claude-code', true],
      ['codex', false],
      ['gemini-cli', false],
      ['opencode', false],
      ['aider', false],
    ]);
  });

  it('never puts the Claude token in a sandbox environment; agent drivers get the agents image', async () => {
    const claude = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'claude',
      driver: 'claude-code',
    });
    const fake = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'fake' });
    const codex = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'codex',
      driver: 'codex',
    });
    const spec = (id: string | null) =>
      waitFor(() => provider.specs.get(id ?? ''), `provisioning of ${id ?? ''}`);
    const claudeSpec = await spec(claude.sandboxId);
    const fakeSpec = await spec(fake.sandboxId);
    const codexSpec = await spec(codex.sandboxId);
    expect(claudeSpec.image).toBe('agents-image:test');
    expect(codexSpec.image).toBe('agents-image:test');
    expect(fakeSpec.image).not.toBe('agents-image:test');
    // The runner fetches it when it starts the agent (agent-credential.int.test.ts).
    for (const spec of [claudeSpec, fakeSpec, codexSpec]) {
      expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(JSON.stringify(spec)).not.toContain(FAKE_TOKEN);
    }
    // The token never appears in API responses.
    const body = await (await api.request('GET', `/api/sessions/${claude.id}`)).text();
    expect(body).not.toContain(FAKE_TOKEN);
  });

  it('F07: redacts the token from events sent by a runner', async () => {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'echo',
      driver: 'claude-code',
    });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    await runner.connect([], ['agent_credential.fetch']);
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      {
        type: 'agent.error',
        payload: { turnId: null, message: `leaked ${FAKE_TOKEN}`, code: null, fatal: false },
      },
    ]);
    const history = await (await api.request('GET', `/api/sessions/${session.id}/events`)).text();
    expect(history).not.toContain(FAKE_TOKEN);
    expect(history).toContain('[redacted]');
    await runner.close();
  });
});

it('offers only connected providers in the standalone and project chat catalogs', async () => {
  const test = await startSettingsServer({
    ORCH_FAKE_AGENT_ENABLED: 'true',
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  });
  try {
    const project = await createProject(test.api);
    const offeredBy = async (path: string) =>
      (await test.api.json<DriverInfo[]>('GET', path))
        .filter(({ available }) => available)
        .map(({ id }) => id);
    const standalone = '/api/drivers';
    const scoped = `/api/projects/${project.id}/drivers`;

    expect(await offeredBy(standalone)).toEqual(['fake']);
    expect(await offeredBy(scoped)).toEqual(['fake']);

    await test.api.json('POST', '/api/agent-accounts', {
      agent: 'codex',
      secret: ['sk', 'proj', randomBytes(24).toString('hex')].join('-'),
    });

    expect(await offeredBy(standalone)).toEqual(['fake', 'codex']);
    expect(await offeredBy(scoped)).toEqual(['fake', 'codex']);
  } finally {
    await stopSettingsServer(test);
  }
});

describe('restricted driver choices', () => {
  let database: { url: string; drop: () => Promise<void> };
  let server: RunningServer;
  let api: ApiClient;

  beforeAll(async () => {
    database = await createTestDatabase();
    server = await startTestServer(
      testConfig(database.url, { ORCH_FAKE_AGENT_ENABLED: 'false' }),
      new StubSandboxProvider(),
    );
    api = new ApiClient(server.url);
    await api.login();
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
  });

  it('reports Claude Code without a token as unavailable and refuses the session', async () => {
    const drivers = await api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.find((d) => d.id === 'claude-code')?.available).toBe(false);
    const response = await api.request('POST', '/api/sessions', {
      name: 'x',
      driver: 'claude-code',
    });
    expect(response.status).toBe(409);
  });

  it('omits Fake from the catalog and rejects both explicit and defaulted Fake sessions', async () => {
    const drivers = await api.json<DriverInfo[]>('GET', '/api/drivers');
    expect(drivers.map(({ id }) => id)).not.toContain('fake');
    expect(drivers.find(({ id }) => id === 'codex')?.available).toBe(false);
    for (const choice of [{ driver: 'fake' }, {}]) {
      const response = await api.request('POST', '/api/sessions', { name: 'fake', ...choice });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain('The fake agent is disabled on this server.');
    }
  });
});
