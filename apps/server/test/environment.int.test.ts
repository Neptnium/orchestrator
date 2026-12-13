// Project environment variables: the browser routes (write-only values),
// the runner route, encryption at rest with its keys, and proof that no
// value leaves through the browser API, a log line or an event.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  ArtifactSchema,
  type Automation,
  EnvironmentApiErrorSchema,
  type EventBody,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type EnvironmentVariable,
  EnvironmentVariableListSchema,
  EnvironmentVariableSchema,
  MAX_ENV_VALUE_LENGTH,
  type Project,
  RunnerEnvironmentErrorSchema,
  type RunnerEnvironmentResponse,
  RunnerEnvironmentResponseSchema,
  RunnerProjectEnvironmentResponseSchema,
  runnerArtifactUploadPath,
  runnerEnvironmentPath,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { secrets } from '../src/common/secrets.js';
import { parseEnvironmentKey } from '../src/environment/environment-cipher.js';
import type { ApiClient } from './harness.js';
import {
  attach,
  connectRunner,
  createProject,
  createSession,
  history,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
  waitForStatus,
} from './settings-harness.js';

const KEY1 = randomBytes(32).toString('base64');
const KEY2 = randomBytes(32).toString('base64');
const KEY3 = randomBytes(32).toString('base64');
/** A value long enough to be redacted. */
const LONG = `env-secret-${randomUUID()}`;
/** A value too short for the redactor: only never writing it keeps it out. */
const SHORT = 'ζ短值7';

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
  // The servers logged at debug level; no value was ever written.
  const text = output.join('');
  expect(text.length).toBeGreaterThan(0);
  expect(text).not.toContain(LONG);
  expect(text).not.toContain(`${LONG}2`);
  expect(text).not.toContain(SHORT);
});

const put = (client: ApiClient, projectId: string, name: string, value: unknown) =>
  client.request('PUT', `/api/projects/${projectId}/environment/${name}`, { value });

async function list(client: ApiClient, projectId: string): Promise<EnvironmentVariable[]> {
  return EnvironmentVariableListSchema.parse(
    await client.json('GET', `/api/projects/${projectId}/environment`),
  );
}

/**
 * Reads a response that never ends (a stream) for a while.
 *
 * @param response - The response.
 * @param ms - How long to read.
 * @returns The text received.
 */
async function readFor(response: Response, ms: number): Promise<string> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (reader === undefined) return '';
  let text = '';
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
    }, ms);
  });
  for (;;) {
    const chunk = await Promise.race([reader.read(), timeout]);
    if (chunk === null || chunk.done) break;
    text += chunk.value;
  }
  clearTimeout(timer);
  return text;
}

/** Calls the runner route with a sandbox's token. */
function runnerRequest(
  test: SettingsTestServer,
  sessionId: string,
  token: string | null,
  body: unknown = { requestId: randomUUID() },
): Promise<Response> {
  return fetch(`${test.server.url}/api/runner/sessions/${sessionId}/environment`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

async function runnerVariables(
  test: SettingsTestServer,
  session: SessionDetail,
): Promise<RunnerEnvironmentResponse['variables']> {
  const requestId = randomUUID();
  const response = await runnerRequest(
    test,
    session.id,
    test.provider.tokenOf(session.sandboxId ?? ''),
    { requestId },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = RunnerEnvironmentResponseSchema.parse(await response.json());
  expect(body.requestId).toBe(requestId);
  return body.variables;
}

describe('with a key', () => {
  let test: SettingsTestServer;

  beforeAll(async () => {
    test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY1, ORCH_LOG_LEVEL: 'debug' });
  });

  afterEach(async () => {
    for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  it('stores MCP references, and delivers only the current project configuration to its runner', async () => {
    const project = await createProject(test.api);
    const path = `/api/projects/${project.id}`;
    const config = [
      {
        name: 'docs',
        type: 'http',
        url: 'https://tools.example.test/mcp',
        headers: [{ name: 'Authorization', from: 'MCP_AUTH' }],
      },
    ];
    expect((await put(test.api, project.id, 'MCP_AUTH', LONG)).status).toBe(201);
    const invalid = [{ ...config[0], headers: [{ name: 'Authorization', value: LONG }] }];
    expect(
      (await test.api.request('PATCH', path, { settings: { mcpServers: invalid } })).status,
    ).toBe(400);
    expect(
      (await test.other.request('PATCH', path, { settings: { mcpServers: config } })).status,
    ).toBe(404);
    const saved = await test.api.json<Project>('PATCH', path, { settings: { mcpServers: config } });
    expect(saved.settings.mcpServers).toEqual(config);
    expect(JSON.stringify(await test.api.json('GET', path))).not.toContain(LONG);
    const row = await test.db
      .selectFrom('projects')
      .select('settings')
      .where('id', '=', project.id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(row.settings)).not.toContain(LONG);

    const legacy = await createSession(test.api, { projectId: project.id });
    await connectRunner(test, legacy, ['environment']);
    await waitForStatus(test.api, legacy.id, 'failed');
    expect(JSON.stringify(await history(test.api, legacy.id))).toContain('cannot configure them');

    const session = await createSession(test.api, { projectId: project.id });
    const { command } = await attach(test, session, ['environment', 'project.mcp']);
    const token = test.provider.tokenOf(session.sandboxId ?? '');
    const requestId = randomUUID();
    const request = { requestId, includeMcp: true };
    const response = await runnerRequest(test, session.id, token, request);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(RunnerProjectEnvironmentResponseSchema.parse(await response.json())).toEqual({
      requestId,
      variables: [{ name: 'MCP_AUTH', value: LONG }],
      mcpServers: config,
    });
    expect(
      await (await runnerRequest(test, session.id, token, { requestId })).json(),
    ).not.toHaveProperty('mcpServers');
    expect((await runnerRequest(test, session.id, null, request)).status).toBe(401);
    expect(JSON.stringify(command)).not.toContain('MCP_AUTH');

    await test.api.json('PATCH', path, { settings: { mcpServers: [] } });
    expect(await (await runnerRequest(test, session.id, token, request)).json()).toMatchObject({
      mcpServers: [],
    });
  });

  it('creates (201), replaces (200), lists by name without values, and deletes', async () => {
    const project = await createProject(test.api);
    const created = await put(test.api, project.id, 'B_TOKEN', LONG);
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const variable = EnvironmentVariableSchema.parse(await created.json());
    expect(variable).toEqual({ name: 'B_TOKEN', set: true, updatedAt: variable.updatedAt });
    expect((await put(test.api, project.id, 'A_FLAG', '')).status).toBe(201);
    const replaced = await put(test.api, project.id, 'B_TOKEN', `${LONG}2`);
    expect(replaced.status).toBe(200);
    expect((await put(test.api, project.id, 'b_token', SHORT)).status).toBe(201);

    const response = await test.api.request('GET', `/api/projects/${project.id}/environment`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const listed = EnvironmentVariableListSchema.parse(await response.json());
    // By name, case kept (names are case-sensitive): uppercase sorts first.
    expect(listed.map(({ name, set }) => [name, set])).toEqual([
      ['A_FLAG', false],
      ['B_TOKEN', true],
      ['b_token', true],
    ]);

    const removed = await test.api.request(
      'DELETE',
      `/api/projects/${project.id}/environment/A_FLAG`,
    );
    expect(removed.status).toBe(204);
    expect(removed.headers.get('cache-control')).toBe('no-store');
    expect(
      (await test.api.request('DELETE', `/api/projects/${project.id}/environment/A_FLAG`)).status,
    ).toBe(404);
    expect((await list(test.api, project.id)).map((entry) => entry.name)).toEqual([
      'B_TOKEN',
      'b_token',
    ]);
  });

  it('refuses invalid or reserved names and invalid values with 400', async () => {
    const project = await createProject(test.api);
    for (const name of [
      '1ABC',
      'A-B',
      'A%20B',
      'X'.repeat(129),
      'ORCH_ANYTHING',
      'orch_x',
      'PATH',
      'path',
      'HOME',
      'GITHUB_TOKEN',
      'claude_code_oauth_token',
    ]) {
      expect((await put(test.api, project.id, name, 'value')).status, name).toBe(400);
    }
    for (const value of [`a\u0000${LONG}`, 'x'.repeat(MAX_ENV_VALUE_LENGTH + 1), 5, null]) {
      const response = await put(test.api, project.id, 'NAME', value);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(LONG);
    }
    const missing = await test.api.request(
      'PUT',
      `/api/projects/${project.id}/environment/NAME`,
      {},
    );
    expect(missing.status).toBe(400);
    // The longest value, escaped to six bytes a character in JSON, fits.
    expect(
      (await put(test.api, project.id, 'PEM', '\u0001'.repeat(MAX_ENV_VALUE_LENGTH))).status,
    ).toBe(201);
    expect(await list(test.api, project.id)).toHaveLength(1);
  });

  it('refuses a change past the limits as a whole (409 limit_reached)', async () => {
    const project = await createProject(test.api);
    const many = Array.from({ length: 100 }, (_, index) => ({
      name: `V${String(index)}`,
      value: 'v',
    }));
    const imported = await test.api.json<EnvironmentVariable[]>(
      'POST',
      `/api/projects/${project.id}/environment/import`,
      { variables: many },
    );
    expect(imported).toHaveLength(100);
    const refused = await put(test.api, project.id, 'V100', 'v');
    expect(refused.status).toBe(409);
    expect(EnvironmentApiErrorSchema.parse(await refused.json()).code).toBe('limit_reached');
    // Replacing does not add a variable.
    expect((await put(test.api, project.id, 'V0', 'w')).status).toBe(200);

    const big = await createProject(test.api);
    const block = 'b'.repeat(MAX_ENV_VALUE_LENGTH);
    await test.api.json('POST', `/api/projects/${big.id}/environment/import`, {
      variables: Array.from({ length: 7 }, (_, index) => ({
        name: `B${String(index)}`,
        value: block,
      })),
    });
    const before = await list(test.api, big.id);
    // The eighth would pass 256 Ki characters: the whole import is refused.
    const over = await test.api.request('POST', `/api/projects/${big.id}/environment/import`, {
      variables: [
        { name: 'B0', value: 'c'.repeat(MAX_ENV_VALUE_LENGTH) },
        { name: 'B7', value: block },
      ],
    });
    expect(over.status).toBe(409);
    const body = EnvironmentApiErrorSchema.parse(await over.json());
    expect(body.code).toBe('limit_reached');
    expect(body.message).not.toContain(block);
    expect(await list(test.api, big.id)).toEqual(before);
    expect((await put(test.api, big.id, 'B7', block)).status).toBe(409);

    // Invalid imports change nothing either.
    for (const variables of [
      [
        { name: 'B0', value: 'x' },
        { name: 'ORCH_X', value: 'x' },
      ],
      [
        { name: 'B0', value: 'x' },
        { name: 'B0', value: 'y' },
      ],
      [],
    ]) {
      const response = await test.api.request(
        'POST',
        `/api/projects/${big.id}/environment/import`,
        {
          variables,
        },
      );
      expect(response.status).toBe(400);
    }
    expect(await list(test.api, big.id)).toEqual(before);

    // An import creates and replaces, and answers the whole list.
    const merged = await test.api.json<EnvironmentVariable[]>(
      'POST',
      `/api/projects/${big.id}/environment/import`,
      {
        variables: [
          { name: 'B0', value: 'small' },
          { name: 'NEW', value: '' },
        ],
      },
    );
    expect(merged.map((entry) => entry.name)).toEqual([
      'B0',
      'B1',
      'B2',
      'B3',
      'B4',
      'B5',
      'B6',
      'NEW',
    ]);
  });

  it("answers 404 for another user's project", async () => {
    const project = await createProject(test.api);
    await put(test.api, project.id, 'TOKEN', LONG);
    const base = `/api/projects/${project.id}/environment`;
    expect((await test.other.request('GET', base)).status).toBe(404);
    expect((await put(test.other, project.id, 'TOKEN', 'x')).status).toBe(404);
    expect(
      (
        await test.other.request('POST', `${base}/import`, {
          variables: [{ name: 'A', value: 'b' }],
        })
      ).status,
    ).toBe(404);
    expect((await test.other.request('DELETE', `${base}/TOKEN`)).status).toBe(404);
    expect((await list(test.api, project.id)).map((entry) => entry.name)).toEqual(['TOKEN']);
  });

  it('never stores a value in clear', async () => {
    const project = await createProject(test.api);
    await put(test.api, project.id, 'TOKEN', LONG);
    await put(test.api, project.id, 'EMPTY', '');
    const rows = await test.db
      .selectFrom('project_environment')
      .selectAll()
      .where('project_id', '=', project.id)
      .orderBy('name')
      .execute();
    expect(rows.map((row) => [row.name, row.value_length, row.key_id])).toEqual([
      ['EMPTY', 0, null],
      ['TOKEN', LONG.length, parseEnvironmentKey(KEY1).id],
    ]);
    expect(rows[1]?.value_encrypted?.includes(Buffer.from(LONG))).toBe(false);
    expect(rows[0]?.value_encrypted).toBeNull();
  });

  it("serves the set variables to its session's runner, and only to it", async () => {
    const project = await createProject(test.api);
    await put(test.api, project.id, 'TOKEN', LONG);
    await put(test.api, project.id, 'SHORT', SHORT);
    await put(test.api, project.id, 'UNSET', '');
    const session = await createSession(test.api, { projectId: project.id });
    await attach(test, session, ['scripts', 'environment']);
    expect(await runnerVariables(test, session)).toEqual([
      { name: 'SHORT', value: SHORT },
      { name: 'TOKEN', value: LONG },
    ]);

    const refusal = async (response: Response, status: number, code: string) => {
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const text = await response.text();
      expect(text).not.toContain(LONG);
      const body = RunnerEnvironmentErrorSchema.parse(JSON.parse(text));
      expect(body.code).toBe(code);
      return body;
    };
    const requestId = randomUUID();
    const anonymous = await refusal(
      await runnerRequest(test, session.id, null, { requestId }),
      401,
      'unauthorized',
    );
    expect(anonymous.requestId).toBe(requestId);
    await refusal(await runnerRequest(test, session.id, 'not-a-token'), 401, 'unauthorized');
    // A login cookie does not open the route.
    await refusal(
      await test.api.request('POST', `/api/runner/sessions/${session.id}/environment`, {
        requestId,
      }),
      401,
      'unauthorized',
    );
    // Another sandbox's token: the session is not its own.
    const other = await createSession(test.api, {});
    const { command } = await attach(test, other, ['environment']);
    expect(command.sessionId).toBe(other.id);
    const otherToken = test.provider.tokenOf(other.sandboxId ?? '');
    await refusal(await runnerRequest(test, session.id, otherToken), 404, 'not_found');
    await refusal(await runnerRequest(test, 'not-a-uuid', otherToken), 404, 'not_found');
    // A session without project gets nothing.
    expect(await runnerVariables(test, other)).toEqual([]);
    const malformed = await runnerRequest(test, other.id, otherToken, { requestId: 'x' });
    expect(malformed.status).toBe(400);
    expect(runnerEnvironmentPath(session.id)).toBe(
      `/api/runner/sessions/${session.id}/environment`,
    );

    // A session that ended while its sandbox lives on.
    await test.db
      .updateTable('sessions')
      .set({ status: 'stopped' })
      .where('id', '=', session.id)
      .execute();
    await refusal(
      await runnerRequest(test, session.id, test.provider.tokenOf(session.sandboxId ?? '')),
      410,
      'session_closed',
    );
  });

  it('registers every value it stores or serves before anything can quote it', async () => {
    const project = await createProject(test.api);
    const value = `another-secret-${randomUUID()}`;
    const add = vi.spyOn(secrets, 'add');
    try {
      await put(test.api, project.id, 'TOKEN', value);
      expect(add).toHaveBeenCalledWith(value);
      add.mockClear();
      const session = await createSession(test.api, { projectId: project.id });
      const { runner } = await attach(test, session, ['scripts', 'environment']);
      await runnerVariables(test, session);
      expect(add).toHaveBeenCalledWith(value);
      // A runner event quoting it is stored redacted.
      await runner.emit(session.id, 2, [
        ...READY,
        {
          type: 'agent.error',
          payload: { turnId: null, message: `printed ${value}`, code: null, fatal: false },
        },
      ]);
      const text = JSON.stringify(await history(test.api, session.id));
      expect(text).not.toContain(value);
      expect(text).toContain('printed [redacted]');
    } finally {
      add.mockRestore();
    }
  });

  it('never returns a value from any route of the browser API', async () => {
    const project = await createProject(test.api);
    await put(test.api, project.id, 'TOKEN', LONG);
    await put(test.api, project.id, 'SHORT', SHORT);
    const cue = await test.api.json<{ id: string }>('POST', `/api/projects/${project.id}/cues`, {
      name: 'Check',
      kind: 'command',
      body: 'make check',
    });
    const session = await createSession(test.api, { projectId: project.id });
    const { runner } = await attach(test, session, ['scripts', 'environment']);
    await runnerVariables(test, session);
    // The runner quotes the long value (stored redacted) in an event.
    await runner.emit(session.id, 2, [
      ...READY,
      {
        type: 'agent.error',
        payload: { turnId: null, message: `leaked ${LONG}`, code: null, fatal: false },
      },
    ]);
    const seq = (await history(test.api, session.id)).at(-1)?.seq ?? 1;

    const automation = await test.api.json<Automation>(
      'POST',
      `/api/projects/${project.id}/automations`,
      {
        name: 'Check project',
        prompt: 'Check the project status.',
        schedule: { cron: '0 5 * * *', timeZone: 'UTC' },
        enabled: false,
        agent: { driver: 'fake' },
      },
      [201],
    );
    const webhookPath = `/api/projects/${project.id}/webhooks`;
    const hook = await test.api.json<{ id: string }>('POST', webhookPath, {
      url: 'https://receiver.example.test/events',
      secret: LONG,
      events: ['ci.passed'],
    });
    const content = 'Test artifact';
    const uploadPath = runnerArtifactUploadPath(session.id, {
      requestId: randomUUID(),
      name: 'report.txt',
      mediaType: 'text/plain',
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    const upload = await fetch(`${test.server.url}${uploadPath}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${test.provider.tokenOf(session.sandboxId ?? '')}`,
        'content-type': 'application/octet-stream',
      },
      body: content,
    });
    expect(upload.status).toBe(201);
    const artifact = ArtifactSchema.parse(await upload.json());

    const express = test.server.app.getHttpAdapter().getInstance() as {
      router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] };
    };
    const routes = express.router.stack.flatMap((layer) =>
      layer.route === undefined
        ? []
        : Object.entries(layer.route.methods)
            .filter(([, on]) => on)
            .map(([method]) => ({ method: method.toUpperCase(), path: layer.route?.path ?? '' })),
    );
    const gets = routes.filter((route) => route.method === 'GET' && route.path.startsWith('/api'));
    expect(gets.map((route) => route.path)).toContain('/api/projects/:id/environment');
    expect(gets.length).toBeGreaterThan(15);

    const idFor = (path: string): string => {
      if (path.startsWith('/api/projects')) return project.id;
      if (
        (path.startsWith('/api/organizations') || path.startsWith('/api/scim/v2/')) &&
        project.organizationId !== undefined
      ) {
        return project.organizationId;
      }
      if (path.startsWith('/api/sessions')) return session.id;
      if (path.startsWith('/api/sandboxes')) return session.sandboxId ?? '';
      if (path.startsWith('/api/cues')) return cue.id;
      if (path.startsWith('/api/automations')) return automation.id;
      if (path.startsWith('/api/artifacts')) return artifact.id;
      if (path.startsWith('/api/source-control')) return ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID;
      // A sign-in of nobody: the answer (404) is read like any other.
      if (path.startsWith('/api/agent-accounts')) return randomUUID();
      throw new Error(`No id for ${path}`);
    };
    const params: Record<string, (path: string) => string> = {
      id: idFor,
      scope: idFor,
      hookId: () => hook.id,
      kind: () => 'Users',
      resourceId: () => randomUUID(),
      sessionId: () => session.id,
      attachmentId: () => randomUUID(),
      exportId: () => randomUUID(),
      seq: () => String(seq),
      name: () => 'TOKEN',
      registry: () => 'registry.example.test',
      // An identity provider's slug: none is configured, so the callback answers a redirect.
      slug: () => 'nobody',
    };
    for (const route of gets) {
      const url = route.path.replace(/:(\w+)/g, (_, name: string) => {
        const fill = params[name];
        if (fill === undefined) throw new Error(`No value for :${name} in ${route.path}`);
        return fill(route.path);
      });
      const controller = new AbortController();
      const response = await fetch(`${test.server.url}${url}`, {
        headers: { cookie: test.api.cookieHeader },
        signal: controller.signal,
      });
      if (
        url.startsWith('/api/automations') ||
        url.startsWith('/api/artifacts') ||
        url.startsWith(webhookPath)
      ) {
        expect(response.ok, route.path).toBe(true);
      }
      if (url.startsWith('/api/scim/v2/')) expect(response.status, route.path).toBe(401);
      // Streams never end: read what they send in a moment.
      const stream = route.path.endsWith('/stream');
      const text = stream ? await readFor(response, 1_500) : await response.text();
      controller.abort();
      if (stream) expect(text.length, route.path).toBeGreaterThan(0);
      expect(text, route.path).not.toContain(LONG);
      expect(text, route.path).not.toContain(SHORT);
    }
    // The answers of the mutations hold no value either.
    const answers = [
      await put(test.api, project.id, 'TOKEN', LONG),
      await test.api.request('POST', `/api/projects/${project.id}/environment/import`, {
        variables: [{ name: 'SHORT', value: SHORT }],
      }),
    ];
    for (const answer of answers) {
      const text = await answer.text();
      expect(text).not.toContain(LONG);
      expect(text).not.toContain(SHORT);
    }
  });

  it('answers a malformed body without quoting it', async () => {
    const project = await createProject(test.api);
    for (const [path, method, body] of [
      [`/api/projects/${project.id}/environment/TOKEN`, 'PUT', `{"value": "${SHORT}`],
      [`/api/projects/${project.id}/environment/import`, 'POST', `{"variables": [${SHORT}]}`],
      ['/api/auth/login', 'POST', `{"email": "a@b.c", "password": ${SHORT}}`],
    ] as const) {
      const response = await fetch(`${test.server.url}${path}`, {
        method,
        headers: { 'content-type': 'application/json', cookie: test.api.cookieHeader },
        body,
      });
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).not.toContain(SHORT);
      expect(JSON.parse(text)).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Malformed JSON body',
      });
    }
  });
});

describe('keys: none, wrong, former', () => {
  // One database, several servers in turn, with the provider that knows the sandbox.
  let first: SettingsTestServer;
  let project: Project;
  let session: SessionDetail;
  let unused: Project;

  beforeAll(async () => {
    first = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY1, ORCH_LOG_LEVEL: 'debug' });
    project = await createProject(first.api);
    expect((await put(first.api, project.id, 'TOKEN', LONG)).status).toBe(201);
    unused = await createProject(first.api);
    expect((await put(first.api, unused.id, 'IDLE', `idle-${LONG}`)).status).toBe(201);
    session = await createSession(first.api, { projectId: project.id });
    await attach(first, session, ['scripts', 'environment']);
    expect(await runnerVariables(first, session)).toEqual([{ name: 'TOKEN', value: LONG }]);
    await stopSettingsServer(first, true);
  });

  afterAll(async () => {
    await first.database.drop();
  });

  async function restart(keys: Record<string, string>): Promise<SettingsTestServer> {
    return startSettingsServer(
      { ...keys, ORCH_LOG_LEVEL: 'debug' },
      { database: first.database, provider: first.provider },
    );
  }

  it('with a wrong key, cannot serve a value (500 internal) until it is entered again', async () => {
    const test = await restart({ ORCH_ENVIRONMENT_KEY: KEY2 });
    try {
      // Names are still listed.
      expect(await list(test.api, project.id)).toMatchObject([{ name: 'TOKEN', set: true }]);
      const response = await runnerRequest(
        test,
        session.id,
        test.provider.tokenOf(session.sandboxId ?? ''),
      );
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(RunnerEnvironmentErrorSchema.parse(JSON.parse(text)).code).toBe('internal');
      expect(text).not.toContain(LONG);
      // Entering the value again seals it with this key.
      expect((await put(test.api, project.id, 'TOKEN', `${LONG}2`)).status).toBe(200);
      expect(await runnerVariables(test, session)).toEqual([{ name: 'TOKEN', value: `${LONG}2` }]);
    } finally {
      await stopSettingsServer(test, true);
    }
  });

  it('with the former key in ORCH_ENVIRONMENT_PREVIOUS_KEYS, seals every value again at start', async () => {
    const add = vi.spyOn(secrets, 'add');
    const rotated = await restart({
      ORCH_ENVIRONMENT_KEY: KEY3,
      ORCH_ENVIRONMENT_PREVIOUS_KEYS: `${KEY2},${KEY1}`,
    });
    try {
      // The values of projects with a live session were registered at start.
      expect(add).toHaveBeenCalledWith(`${LONG}2`);
      expect(add).not.toHaveBeenCalledWith(`idle-${LONG}`);
      const rows = await rotated.db.selectFrom('project_environment').select('key_id').execute();
      expect(new Set(rows.map((row) => row.key_id))).toEqual(
        new Set([parseEnvironmentKey(KEY3).id]),
      );
      expect(await runnerVariables(rotated, session)).toEqual([
        { name: 'TOKEN', value: `${LONG}2` },
      ]);
    } finally {
      add.mockRestore();
      await stopSettingsServer(rotated, true);
    }
    // The former keys can go.
    const after = await restart({ ORCH_ENVIRONMENT_KEY: KEY3 });
    try {
      expect(await runnerVariables(after, session)).toEqual([{ name: 'TOKEN', value: `${LONG}2` }]);
    } finally {
      await stopSettingsServer(after, true);
    }
  });

  it('without a key, refuses to store a value but lists, deletes and stores unset variables', async () => {
    const logged = output.length;
    const test = await restart({});
    try {
      // The start said what is off and where the key goes.
      expect(output.slice(logged).join('')).toContain(
        'no ORCH_ENVIRONMENT_KEY: project environment values and source control connections',
      );
      const putValue = randomUUID();
      const importValue = randomUUID();
      const refused = await put(test.api, project.id, 'OTHER', putValue);
      expect(refused.status).toBe(409);
      const refusal = EnvironmentApiErrorSchema.parse(await refused.json());
      expect(refusal.code).toBe('encryption_key_missing');
      expect(refusal.message).toContain('ORCH_ENVIRONMENT_KEY');
      expect
        .soft(secrets.redact(putValue) === putValue, 'refused PUT stays unregistered')
        .toBe(true);
      const imported = await test.api.request(
        'POST',
        `/api/projects/${project.id}/environment/import`,
        {
          variables: [
            { name: 'EMPTY', value: '' },
            { name: 'OTHER', value: importValue },
          ],
        },
      );
      expect(imported.status).toBe(409);
      expect(EnvironmentApiErrorSchema.parse(await imported.json()).code).toBe(
        'encryption_key_missing',
      );
      expect
        .soft(secrets.redact(importValue) === importValue, 'refused import stays unregistered')
        .toBe(true);
      expect((await list(test.api, project.id)).map((entry) => entry.name)).toEqual(['TOKEN']);
      expect((await put(test.api, project.id, 'EMPTY', '')).status).toBe(201);
      // The stored value cannot be opened without the key.
      const response = await runnerRequest(
        test,
        session.id,
        test.provider.tokenOf(session.sandboxId ?? ''),
      );
      expect(response.status).toBe(500);
      expect(
        (await test.api.request('DELETE', `/api/projects/${project.id}/environment/TOKEN`)).status,
      ).toBe(204);
      expect(await runnerVariables(test, session)).toEqual([]);
    } finally {
      await stopSettingsServer(test, true);
    }
  });
});

describe('the session events', () => {
  it('never carry a value: the server writes none, and redacts what runners quote', async () => {
    const test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY1 });
    try {
      const project = await createProject(test.api);
      await put(test.api, project.id, 'TOKEN', LONG);
      const session = await createSession(test.api, { projectId: project.id });
      const { runner } = await attach(test, session, ['scripts', 'environment']);
      await runnerVariables(test, session);
      await runner.emit(session.id, 2, [
        READY[0] as EventBody,
        {
          type: 'script.started',
          payload: {
            runId: 'r1',
            origin: { kind: 'setup', stepIndex: 0, stepCount: 1 },
            title: 'Step 1',
            command: `echo ${LONG}`,
            timeLimitMinutes: 30,
          },
        },
        {
          type: 'script.finished',
          payload: {
            runId: 'r1',
            outcome: 'succeeded',
            exitCode: 0,
            durationMs: 5,
            output: `${LONG}\n`,
            truncated: false,
            blobKey: null,
          },
        },
      ]);
      const events = JSON.stringify(await history(test.api, session.id));
      expect(events).not.toContain(LONG);
      expect(events).toContain('[redacted]');
    } finally {
      await stopSettingsServer(test);
    }
  });
});
