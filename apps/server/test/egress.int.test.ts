// Restricted network egress: what a restricted sandbox is created with, and
// the decisions the server gives the egress proxy, through the HTTP API
// against a real Postgres (the proxy itself is tested in apps/egress-proxy).
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EGRESS_DECISION_PATH, type EgressDecision, type Me } from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { EgressService, type ResolveAddresses } from '../src/egress/egress.service.js';
import { ApiClient, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  READY,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: SettingsTestServer;
let proxy: ApiClient;
let egress: EgressService;
let resolve: ResolveAddresses;
/** Address the stub provider gives the next restricted sandbox. */
let nextAddress = 10;
/** Directory of the proxy credential the server writes. */
const credentialDir = mkdtempSync(join(tmpdir(), 'orch-egress-'));
const tokenFile = join(credentialDir, 'proxy-token');

/**
 * Reads a sandbox's generation.
 *
 * @param sandboxId - The sandbox.
 * @returns Its generation.
 */
async function sandboxGeneration(sandboxId: string): Promise<number> {
  const row = await test.server.app
    .get<Db>(DATABASE)
    .selectFrom('sandboxes')
    .select('generation')
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();
  return row.generation;
}

/** The proxy credential, as the proxy reads it. */
function proxyToken(): string {
  return readFileSync(tokenFile, 'utf8').trim();
}

beforeAll(async () => {
  test = await startSettingsServer({
    ORCH_EGRESS_MODE: 'restricted',
    ORCH_EGRESS_ALLOWLIST: 'allowed.example,*.cdn.example:8443',
    // The test client connects from loopback: it plays the proxy.
    ORCH_EGRESS_PROXY_URL: 'http://localhost:3128',
    ORCH_RUNNER_SERVER_URL: 'ws://orch-server:3000',
    ORCH_EGRESS_TOKEN_FILE: tokenFile,
  });
  proxy = new ApiClient(test.server.url);
  egress = test.server.app.get(EgressService);
  resolve = egress.resolveAddresses;
});

afterEach(async () => {
  for (const cleanup of test.cleanups.splice(0).reverse()) await cleanup();
  egress.now = () => Date.now();
  egress.resolveAddresses = resolve;
  test.config.egress.mode = 'restricted';
});

afterAll(async () => {
  await stopSettingsServer(test);
  rmSync(credentialDir, { recursive: true, force: true });
});

/**
 * Starts a session whose sandbox is running at a new restricted address.
 *
 * @param body - Session fields.
 * @returns The session and the address.
 */
async function restrictedSession(body: Record<string, unknown> = {}) {
  const session = await createSession(test.api, body);
  const address = `10.89.0.${String(nextAddress++)}`;
  test.provider.restrictedAddresses.set(address, session.sandboxId ?? '');
  return { session, address };
}

/**
 * Asks the decision route as the proxy.
 *
 * @param address - The client's address.
 * @param host - Destination host.
 * @param port - Destination port.
 * @returns The decision.
 */
async function decide(address: string, host: string, port = 443): Promise<EgressDecision> {
  const response = await proxy.request(
    'POST',
    EGRESS_DECISION_PATH,
    { address, host, port },
    { authorization: `Bearer ${proxyToken()}` },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as EgressDecision;
}

describe('a sandbox in restricted mode', () => {
  it('is created without a route out and with the proxy in its environment', async () => {
    const { session } = await restrictedSession();
    const spec = await waitFor(() => test.provider.specs.get(session.sandboxId ?? ''), 'spec');
    expect(spec.restrictedEgress).toBe(true);
    expect(spec.env).toMatchObject({
      HTTP_PROXY: 'http://localhost:3128',
      HTTPS_PROXY: 'http://localhost:3128',
      http_proxy: 'http://localhost:3128',
      https_proxy: 'http://localhost:3128',
      NO_PROXY: 'localhost,127.0.0.1,::1,orch-server',
      no_proxy: 'localhost,127.0.0.1,::1,orch-server',
      NODE_USE_ENV_PROXY: '1',
    });
  });
});

describe('the decision route', () => {
  it('allows the installation, git host and repository hosts, and the project additions', async () => {
    const project = await createProject(test.api);
    const { session, address } = await restrictedSession({ projectId: project.id });
    await attach(test, session);
    const generation = await sandboxGeneration(session.sandboxId ?? '');
    expect(await decide(address, 'allowed.example')).toEqual({
      allow: true,
      reason: 'allowed',
      ttlSeconds: 0,
      sandbox: `${session.sandboxId ?? ''}:${String(generation)}`,
    });
    expect((await decide(address, 'Allowed.Example.', 80)).allow).toBe(true);
    expect((await decide(address, 'a.cdn.example', 8443)).allow).toBe(true);
    // The project's repository host (https://example.com/acme/app.git).
    expect((await decide(address, 'example.com')).allow).toBe(true);
    // A rule without a port allows 80 and 443 only.
    expect((await decide(address, 'allowed.example', 22)).reason).toBe('not_allowed');
    expect((await decide(address, 'extra.example')).reason).toBe('not_allowed');

    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { egress: { allowedHosts: ['extra.example', '*.pkgs.example:8080'] } },
    });
    expect((await decide(address, 'extra.example')).allow).toBe(true);
    expect((await decide(address, 'npm.pkgs.example', 8080)).allow).toBe(true);
    expect((await decide(address, 'npm.pkgs.example', 443)).allow).toBe(false);
  });

  it('keeps a declared MCP endpoint subject to the live host and port allowlist', async () => {
    const project = await createProject(test.api);
    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: {
        mcpServers: [{ name: 'tools', type: 'http', url: 'https://tools.example.test:8443/mcp' }],
      },
    });
    const { session, address } = await restrictedSession({ projectId: project.id });
    await attach(test, session, ['project.mcp']);
    expect((await decide(address, 'tools.example.test', 8443)).reason).toBe('not_allowed');

    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { egress: { allowedHosts: ['tools.example.test:8443'] } },
    });
    expect((await decide(address, 'tools.example.test', 8443)).allow).toBe(true);
    expect((await decide(address, 'tools.example.test', 443)).allow).toBe(false);
  });

  it('removes project additions from existing sandboxes when policy narrows', async () => {
    const project = await createProject(test.api);
    const account = await test.api.json<Me>('GET', '/api/auth/me');
    const policyPath = `/api/organizations/${account.currentOrganization?.id ?? ''}/policies`;
    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { egress: { allowedHosts: ['extra.example'] } },
    });
    const { session, address } = await restrictedSession({ projectId: project.id });
    await attach(test, session);
    expect((await decide(address, 'extra.example')).allow).toBe(true);
    try {
      await test.api.json('PUT', policyPath, {
        requireRestrictedEgress: true,
        allowedExtraHosts: [],
      });
      expect((await decide(address, 'extra.example')).allow).toBe(false);
      expect((await decide(address, 'allowed.example')).allow).toBe(true);
    } finally {
      await test.api.json('PUT', policyPath, {});
    }
  });

  it('refuses an address that is no running restricted sandbox, and an invalid host', async () => {
    expect(await decide('10.89.255.1', 'allowed.example')).toEqual({
      allow: false,
      reason: 'unknown_sandbox',
      ttlSeconds: 0,
      sandbox: null,
    });
    const { address } = await restrictedSession();
    expect((await decide(address, 'not a host')).reason).toBe('invalid_host');
  });

  it('tells the session through its runner, once a minute per host and port', async () => {
    const { session, address } = await restrictedSession();
    const { runner } = await attach(test, session, ['network.denied']);
    await runner.emit(session.id, 2, READY);
    expect((await decide(address, 'denied.example')).reason).toBe('not_allowed');
    expect(await runner.nextCommand('session.network_denied')).toMatchObject({
      sessionId: session.id,
      host: 'denied.example',
      port: 443,
    });
    // Within the minute: refused again, told once.
    expect((await decide(address, 'denied.example')).allow).toBe(false);
    expect((await decide(address, 'denied.example', 80)).allow).toBe(false);
    expect((await runner.nextCommand('session.network_denied')).port).toBe(80);
    const db = test.server.app.get<Db>(DATABASE);
    await db
      .updateTable('egress_denial_notices')
      .set({ expires_at: new Date(0) })
      .where('sandbox_id', '=', session.sandboxId ?? '')
      .where('host', '=', 'denied.example')
      .where('port', '=', 443)
      .execute();
    expect((await decide(address, 'denied.example')).allow).toBe(false);
    expect((await runner.nextCommand('session.network_denied')).port).toBe(443);
    const told = await db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.network_denied')
      .execute();
    expect(told).toHaveLength(3);
  });

  it('settles the notice for a runner that does not report denials', async () => {
    const { session, address } = await restrictedSession();
    const { runner } = await attach(test, session, []);
    await runner.emit(session.id, 2, READY);
    await decide(address, 'old-runner.example');
    const db = test.server.app.get<Db>(DATABASE);
    const settled = await waitFor(async () => {
      const row = await db
        .selectFrom('runner_commands')
        .select(['status', 'error'])
        .where('session_id', '=', session.id)
        .where('kind', '=', 'session.network_denied')
        .executeTakeFirst();
      return row?.status === 'rejected' ? row : undefined;
    }, 'settled notice');
    expect(settled.error).toBe('Runner does not report network denials');
    expect(
      runner.received.some((m) => m.type === 'command' && m.command.kind !== 'session.attach'),
    ).toBe(false);
  });

  it('allows everything in open mode', async () => {
    test.config.egress.mode = 'open';
    expect(await decide('10.89.255.2', 'anything.example', 25)).toEqual({
      allow: true,
      reason: 'open_mode',
      ttlSeconds: 0,
      sandbox: null,
    });
  });

  it('answers for the sandbox at the address now, never for the one that had it before', async () => {
    const project = await createProject(test.api);
    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { egress: { allowedHosts: ['only-first.example'] } },
    });
    const first = await restrictedSession({ projectId: project.id });
    await attach(test, first.session);
    const allowed = await decide(first.address, 'only-first.example');
    expect(allowed.allow).toBe(true);
    // Docker hands the address to a sandbox of another project at once.
    const second = await createSession(test.api);
    await attach(test, second);
    test.provider.restrictedAddresses.set(first.address, second.sandboxId ?? '');
    const after = await decide(first.address, 'only-first.example');
    expect(after).toMatchObject({ allow: false, reason: 'not_allowed', ttlSeconds: 0 });
    expect(after.sandbox).not.toBe(allowed.sandbox);
    expect(after.sandbox?.startsWith(`${second.sandboxId ?? ''}:`)).toBe(true);
  });

  it('refuses a caller at the proxy address without the proxy credential', async () => {
    const body = { address: '10.89.0.1', host: 'allowed.example', port: 443 };
    expect((await proxy.request('POST', EGRESS_DECISION_PATH, body)).status).toBe(403);
    const wrong = await proxy.request('POST', EGRESS_DECISION_PATH, body, {
      authorization: `Bearer ${proxyToken()}x`,
    });
    expect(wrong.status).toBe(403);
    // Written at start, readable by the proxy's user only (owner and group).
    expect(proxyToken()).toMatch(/^egress_[A-Za-z0-9_-]{40,}$/);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o640);
  });

  it('answers only the proxy, and refuses a body that is not a request', async () => {
    egress.resolveAddresses = () => Promise.resolve(['192.0.2.200']);
    const later = Date.now() + 120_000;
    egress.now = () => later;
    const refused = await proxy.request(
      'POST',
      EGRESS_DECISION_PATH,
      { address: '10.89.0.1', host: 'allowed.example', port: 443 },
      { authorization: `Bearer ${proxyToken()}` },
    );
    expect(refused.status).toBe(403);
    egress.resolveAddresses = resolve;
    egress.now = () => later + 60_000;
    const invalid = await proxy.request('POST', EGRESS_DECISION_PATH, { host: 'x' });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('cache-control')).toBe('no-store');
  });
});
