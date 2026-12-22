// Restricted network egress: what a restricted sandbox is created with, and
// the decisions the server gives the egress proxy, through the HTTP API
// against a real Postgres (the proxy itself is tested in apps/egress-proxy).
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADMIN_SANDBOXES_PATH,
  type AdminSandboxList,
  EGRESS_DECISION_PATH,
  type EgressDecision,
  egressAllowed,
  type Me,
  MAX_ALLOWED_HOST_RULES,
  NETWORK_SETTINGS_PATH,
  NetworkSettingsSchema,
  organizationNetworkPolicyPath,
  PolicySettingsSchema,
} from '@app/protocol';
import { type KyselyPlugin, TableNode } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { EgressService, type ResolveAddresses } from '../src/egress/egress.service.js';
import { readInstallationEgressRules } from '../src/egress/installation-egress-rules.js';
import {
  readStoredInstallationSettings,
  resetInstallationSetting,
  writeInstallationSetting,
} from '../src/settings/installation-settings-store.js';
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
/** The allowlist the server started with (`ORCH_EGRESS_ALLOWLIST`, parsed). */
let allowlist: AppConfig['egress']['allowlist'];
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
  allowlist = test.config.egress.allowlist;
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

/**
 * Writes JSON whose every string character is a `\\uXXXX` escape: the
 * largest encoding a client may send for a value.
 *
 * @param value - A JSON value.
 * @returns The JSON text.
 */
function escapedJson(value: unknown): string {
  if (typeof value === 'string') {
    let text = '"';
    for (let index = 0; index < value.length; index += 1) {
      text += `\\u${value.charCodeAt(index).toString(16).padStart(4, '0')}`;
    }
    return `${text}"`;
  }
  if (Array.isArray(value)) return `[${value.map(escapedJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .map(([key, entry]) => `${escapedJson(key)}:${escapedJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Sends a JSON body as written, with the admin's cookie.
 *
 * @param method - HTTP method.
 * @param path - Route.
 * @param body - The JSON text.
 * @returns The response.
 */
function sendJson(method: string, path: string, body: string): Promise<Response> {
  return fetch(`${test.server.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: test.api.cookieHeader },
    body,
  });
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

describe("the installation's allowed hosts (Settings › Network)", () => {
  /** The database the server runs on. */
  const db = () => test.server.app.get<Db>(DATABASE);

  it('are imported from ORCH_EGRESS_ALLOWLIST and decide as the variable did', async () => {
    const stored = (await readStoredInstallationSettings(db())).get('network.allowedHosts');
    expect(stored).toMatchObject({
      source: 'imported',
      value: {
        builtIn: false,
        rules: [
          { host: 'allowed.example', wildcard: false, port: null },
          { host: 'cdn.example', wildcard: true, port: 8443 },
        ],
      },
    });
    const marks = await db().selectFrom('installation_settings_imports').select('area').execute();
    expect(marks.map(({ area }) => area)).toContain('network');

    const { session, address } = await restrictedSession();
    await attach(test, session);
    for (const [host, port] of [
      ['allowed.example', 443],
      ['allowed.example', 80],
      ['allowed.example', 22],
      ['a.cdn.example', 8443],
      ['a.cdn.example', 443],
      ['cdn.example', 8443],
      ['registry.npmjs.org', 443],
      ['other.example', 443],
    ] as const) {
      const expected = egressAllowed(test.config.egress.allowlist, host, port);
      expect({ host, port, allow: (await decide(address, host, port)).allow }).toEqual({
        host,
        port,
        allow: expected,
      });
    }
  });

  it('apply a saved value at the next decision, with or without the built-in list', async () => {
    const project = await createProject(test.api);
    const { session, address } = await restrictedSession({ projectId: project.id });
    await attach(test, session);
    const user = await test.api.json<Me>('GET', '/api/auth/me');
    try {
      await writeInstallationSetting(
        db(),
        'network.allowedHosts',
        { builtIn: true, rules: [{ host: 'saved.example', wildcard: false, port: null }] },
        user.id,
      );
      expect((await decide(address, 'saved.example')).allow).toBe(true);
      expect((await decide(address, 'registry.npmjs.org')).allow).toBe(true);
      // The variable no longer decides.
      expect((await decide(address, 'allowed.example')).allow).toBe(false);

      await writeInstallationSetting(
        db(),
        'network.allowedHosts',
        { builtIn: false, rules: [] },
        user.id,
      );
      expect((await decide(address, 'saved.example')).allow).toBe(false);
      expect((await decide(address, 'registry.npmjs.org')).allow).toBe(false);
      // The repository host is still allowed: it is not part of the setting.
      expect((await decide(address, 'example.com')).allow).toBe(true);

      // Reset: the default, the built-in list alone.
      await resetInstallationSetting(db(), 'network.allowedHosts');
      expect((await decide(address, 'registry.npmjs.org')).allow).toBe(true);
      expect((await decide(address, 'allowed.example')).allow).toBe(false);
    } finally {
      await writeInstallationSetting(
        db(),
        'network.allowedHosts',
        {
          builtIn: false,
          rules: [
            { host: 'allowed.example', wildcard: false, port: null },
            { host: 'cdn.example', wildcard: true, port: 8443 },
          ],
        },
        user.id,
      );
    }
  });

  it('read the setting and the import mark in one snapshot', async () => {
    // A server reads while another completes the first import between the
    // two reads: the reader must not see the mark without the value.
    const rows = await db()
      .selectFrom('installation_settings')
      .selectAll()
      .where('key', '=', 'network.allowedHosts')
      .execute();
    const marks = await db()
      .selectFrom('installation_settings_imports')
      .selectAll()
      .where('area', '=', 'network')
      .execute();
    const settingsReads = new WeakSet<object>();
    let imported = false;
    const importBetween: KyselyPlugin = {
      transformQuery: ({ node, queryId }) => {
        const from = node.kind === 'SelectQueryNode' ? node.from?.froms[0] : undefined;
        if (
          from !== undefined &&
          TableNode.is(from) &&
          from.table.identifier.name === 'installation_settings'
        ) {
          settingsReads.add(queryId);
        }
        return node;
      },
      transformResult: async ({ queryId, result }) => {
        if (settingsReads.has(queryId) && !imported) {
          imported = true;
          // Another server, on another connection: its import commits now.
          await db()
            .insertInto('installation_settings')
            .values({
              key: 'network.allowedHosts',
              value: JSON.stringify({ builtIn: false, rules: [] }),
              source: 'imported',
              updated_by: null,
            })
            .execute();
          await db()
            .insertInto('installation_settings_imports')
            .values({ area: 'network' })
            .execute();
        }
        return result;
      },
    };
    try {
      await db()
        .deleteFrom('installation_settings_imports')
        .where('area', '=', 'network')
        .execute();
      await db()
        .deleteFrom('installation_settings')
        .where('key', '=', 'network.allowedHosts')
        .execute();
      test.config.egress.allowlist = [{ host: 'env-only.example', wildcard: false, port: null }];
      const rules = await readInstallationEgressRules(db().withPlugin(importBetween), test.config);
      expect(imported).toBe(true);
      // The state before the import (the environment), or after it (no
      // rule): never the built-in list.
      expect(egressAllowed(rules, 'registry.npmjs.org', 443)).toBe(false);
    } finally {
      test.config.egress.allowlist = allowlist;
      await db()
        .deleteFrom('installation_settings_imports')
        .where('area', '=', 'network')
        .execute();
      await db()
        .deleteFrom('installation_settings')
        .where('key', '=', 'network.allowedHosts')
        .execute();
      if (rows.length > 0) {
        await db()
          .insertInto('installation_settings')
          .values(rows.map((row) => ({ ...row, value: JSON.stringify(row.value) })))
          .execute();
      }
      if (marks.length > 0) {
        await db().insertInto('installation_settings_imports').values(marks).execute();
      }
    }
  });

  it('leave the environment in effect while the import has not run', async () => {
    const { session, address } = await restrictedSession();
    await attach(test, session);
    const rows = await db()
      .selectFrom('installation_settings')
      .selectAll()
      .where('key', '=', 'network.allowedHosts')
      .execute();
    const marks = await db()
      .selectFrom('installation_settings_imports')
      .selectAll()
      .where('area', '=', 'network')
      .execute();
    try {
      // As after a failed first import: no mark, at most the copy an
      // older start made.
      await db()
        .deleteFrom('installation_settings_imports')
        .where('area', '=', 'network')
        .execute();
      await db()
        .updateTable('installation_settings')
        .set({ source: 'environment' })
        .where('key', '=', 'network.allowedHosts')
        .execute();
      test.config.egress.allowlist = [{ host: 'env-only.example', wildcard: false, port: null }];
      expect((await decide(address, 'env-only.example')).allow).toBe(true);
      expect((await decide(address, 'allowed.example')).allow).toBe(false);
      // Not the default list in its place.
      expect((await decide(address, 'registry.npmjs.org')).allow).toBe(false);
    } finally {
      test.config.egress.allowlist = allowlist;
      await db()
        .deleteFrom('installation_settings')
        .where('key', '=', 'network.allowedHosts')
        .execute();
      if (rows.length > 0) {
        await db()
          .insertInto('installation_settings')
          .values(rows.map((row) => ({ ...row, value: JSON.stringify(row.value) })))
          .execute();
      }
      if (marks.length > 0) {
        await db().insertInto('installation_settings_imports').values(marks).execute();
      }
    }
  });
  it('are read and saved by instance administrators on Settings › Network', async () => {
    const before = NetworkSettingsSchema.parse(await test.api.json('GET', NETWORK_SETTINGS_PATH));
    expect(before).toMatchObject({
      egressMode: 'restricted',
      allowedHosts: { builtIn: false, rules: ['allowed.example', '*.cdn.example:8443'] },
      legacyVariable: 'ORCH_EGRESS_ALLOWLIST',
    });
    expect(['imported', 'user']).toContain(before.source);
    expect(before.builtInHosts).toContain('registry.npmjs.org');
    expect((await test.other.request('GET', NETWORK_SETTINGS_PATH)).status).toBe(403);
    expect(
      (
        await test.other.request('PUT', NETWORK_SETTINGS_PATH, {
          allowedHosts: { builtIn: true, rules: [] },
        })
      ).status,
    ).toBe(403);
    // Refused: a rule that is no rule, and an unknown field.
    for (const body of [
      { allowedHosts: { builtIn: true, rules: ['https://x.example'] } },
      { allowedHosts: { builtIn: true, rules: [] }, egressMode: 'open' },
    ]) {
      expect((await test.api.request('PUT', NETWORK_SETTINGS_PATH, body)).status).toBe(400);
    }

    const project = await createProject(test.api);
    const { session, address } = await restrictedSession({ projectId: project.id });
    await attach(test, session);
    try {
      const saved = NetworkSettingsSchema.parse(
        await test.api.json('PUT', NETWORK_SETTINGS_PATH, {
          allowedHosts: {
            builtIn: true,
            rules: ['Route.Example.', 'route.example', '[2001:db8::1]:8443', '*.svc.example'],
          },
        }),
      );
      expect(saved).toMatchObject({
        source: 'user',
        allowedHosts: {
          builtIn: true,
          rules: ['route.example', '[2001:db8::1]:8443', '*.svc.example'],
        },
      });
      expect(saved.updatedAt).not.toBeNull();
      expect((await decide(address, 'route.example')).allow).toBe(true);
      expect((await decide(address, 'a.svc.example')).allow).toBe(true);
      expect((await decide(address, 'registry.npmjs.org')).allow).toBe(true);
      expect((await decide(address, 'allowed.example')).allow).toBe(false);
      // The live sandbox list counts the same rules: the built-in list, the
      // three saved, and the repository host.
      const listed = await test.api.json<AdminSandboxList>(
        'GET',
        `${ADMIN_SANDBOXES_PATH}?state=all`,
      );
      expect(listed.rows.find((row) => row.sandboxId === session.sandboxId)?.egress).toEqual({
        mode: 'restricted',
        allowlistSize: saved.builtInHosts.length + 3 + 1,
      });

      const event = await db()
        .selectFrom('audit_events')
        .select(['outcome', 'metadata', 'target_kind'])
        .where('action', '=', 'settings.update')
        .orderBy('occurred_at', 'desc')
        .executeTakeFirstOrThrow();
      // The setting's name, never its value.
      expect(event).toEqual({
        outcome: 'success',
        metadata: { settings: ['network.allowedHosts'] },
        target_kind: 'instance',
      });
    } finally {
      await test.api.json('PUT', NETWORK_SETTINGS_PATH, {
        allowedHosts: { builtIn: false, rules: ['allowed.example', '*.cdn.example:8443'] },
      });
    }
    expect((await decide(address, 'allowed.example')).allow).toBe(true);
  });

  it('take the supported number of rules in one save', async () => {
    // 1,000 rules of about 200 bytes: more than the default 100 KiB body.
    const rules = Array.from(
      { length: MAX_ALLOWED_HOST_RULES },
      (_, index) =>
        `${`h${String(index)}-`.padEnd(60, 'a')}.${'b'.repeat(63)}.${'c'.repeat(63)}.example:8443`,
    );
    try {
      const saved = NetworkSettingsSchema.parse(
        await test.api.json('PUT', NETWORK_SETTINGS_PATH, {
          allowedHosts: { builtIn: true, rules },
        }),
      );
      expect(saved.allowedHosts.rules).toHaveLength(MAX_ALLOWED_HOST_RULES);
    } finally {
      await test.api.json('PUT', NETWORK_SETTINGS_PATH, {
        allowedHosts: { builtIn: false, rules: ['allowed.example', '*.cdn.example:8443'] },
      });
    }
  });

  it('take the largest bodies their limits allow, however the JSON is encoded', async () => {
    const account = await test.api.json<Me>('GET', '/api/auth/me');
    const organizationId = account.currentOrganization?.id ?? '';
    const policyPath = `/api/organizations/${organizationId}/policies`;
    // 1,000 rules of 225 characters, each sent as six bytes.
    const rules = Array.from(
      { length: MAX_ALLOWED_HOST_RULES },
      (_, index) =>
        `${`h${String(index)}-`.padEnd(60, 'a')}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(28)}.example`,
    );
    // MCP declarations near their 32 KiB of JSON, in three-byte characters.
    const mcp = [
      {
        name: 'tools',
        type: 'stdio',
        command: 'tools',
        args: Array.from({ length: 15 }, () => '€'.repeat(2000)),
        env: [],
      },
    ];
    const policy = {
      requireRestrictedEgress: true,
      allowedExtraHosts: [],
      allowedMcpServers: mcp,
    };
    try {
      const installation = escapedJson({ allowedHosts: { builtIn: true, rules } });
      expect(installation.length).toBeGreaterThan(1024 * 1024);
      expect((await sendJson('PUT', NETWORK_SETTINGS_PATH, installation)).status).toBe(200);
      expect(
        (
          await sendJson(
            'PUT',
            organizationNetworkPolicyPath(organizationId),
            JSON.stringify(policy),
          )
        ).status,
      ).toBe(200);
      // Escaped, the same declarations exceed the default 100 KiB.
      expect(escapedJson(policy).length).toBeGreaterThan(100 * 1024);
      expect(
        (await sendJson('PUT', organizationNetworkPolicyPath(organizationId), escapedJson(policy)))
          .status,
      ).toBe(200);
    } finally {
      await test.api.json('PUT', policyPath, {});
      await test.api.json('PUT', NETWORK_SETTINGS_PATH, {
        allowedHosts: { builtIn: false, rules: ['allowed.example', '*.cdn.example:8443'] },
      });
    }
  });

  it('save the network rules of a policy whose tier the ceiling no longer allows', async () => {
    const account = await test.api.json<Me>('GET', '/api/auth/me');
    const organizationId = account.currentOrganization?.id ?? '';
    const policyPath = `/api/organizations/${organizationId}/policies`;
    // Saved under a higher ceiling (ORCH_SANDBOX_RESOURCE_MAX was lowered since).
    const stored = { sandboxResources: { default: { cpus: 64 } } };
    try {
      await db()
        .updateTable('organizations')
        .set({ policy: JSON.stringify(stored) })
        .where('id', '=', organizationId)
        .execute();
      // A full replacement is still checked against the ceiling.
      expect((await test.api.request('PUT', policyPath, stored)).status).toBe(400);
      const saved = PolicySettingsSchema.parse(
        await test.api.json('PUT', organizationNetworkPolicyPath(organizationId), {
          requireRestrictedEgress: true,
          allowedExtraHosts: null,
          allowedMcpServers: null,
        }),
      );
      expect(saved.policy).toEqual({
        sandboxResources: { default: { cpus: 64 } },
        requireRestrictedEgress: true,
      });
    } finally {
      await test.api.json('PUT', policyPath, {});
    }
  });

  it("change only the policy's network rules, whatever else it holds", async () => {
    const account = await test.api.json<Me>('GET', '/api/auth/me');
    const organizationId = account.currentOrganization?.id ?? '';
    const policyPath = `/api/organizations/${organizationId}/policies`;
    const networkPath = organizationNetworkPolicyPath(organizationId);
    try {
      await test.api.json('PUT', policyPath, { approvalsToMerge: 1, allowDockerfileBuilds: false });
      const first = PolicySettingsSchema.parse(
        await test.api.json('PUT', networkPath, {
          requireRestrictedEgress: true,
          allowedExtraHosts: [],
          allowedMcpServers: null,
        }),
      );
      // "Projects cannot add their own hosts" is stored as the empty list.
      expect(first.policy).toEqual({
        approvalsToMerge: 1,
        allowDockerfileBuilds: false,
        requireRestrictedEgress: true,
        allowedExtraHosts: [],
      });
      // Another administrator changes a field the network page does not show.
      await test.api.json('PUT', policyPath, { ...first.policy, approvalsToMerge: 2 });
      const second = PolicySettingsSchema.parse(
        await test.api.json('PUT', networkPath, {
          requireRestrictedEgress: false,
          allowedExtraHosts: null,
          allowedMcpServers: [],
        }),
      );
      expect(second.policy).toEqual({
        approvalsToMerge: 2,
        allowDockerfileBuilds: false,
        allowedMcpServers: [],
      });
      // A page of the previous version sends its pattern list: read as "can add".
      const legacy = PolicySettingsSchema.parse(
        await test.api.json('PUT', networkPath, {
          requireRestrictedEgress: false,
          allowedExtraHosts: ['*.example.com'],
          allowedMcpServers: [],
        }),
      );
      expect(legacy.policy).toEqual(second.policy);
      // Refused: a field the route does not change, a member, a missing field.
      expect(
        (
          await test.api.request('PUT', networkPath, {
            requireRestrictedEgress: false,
            allowedExtraHosts: null,
            allowedMcpServers: null,
            approvalsToMerge: 0,
          })
        ).status,
      ).toBe(400);
      expect(
        (await test.api.request('PUT', networkPath, { requireRestrictedEgress: true })).status,
      ).toBe(400);
      expect(
        (
          await test.other.request('PUT', networkPath, {
            requireRestrictedEgress: false,
            allowedExtraHosts: null,
            allowedMcpServers: null,
          })
        ).status,
      ).toBe(403);
      const event = await db()
        .selectFrom('audit_events')
        .select(['outcome', 'metadata'])
        .where('action', '=', 'organization.policy_update')
        .orderBy('occurred_at', 'desc')
        .executeTakeFirstOrThrow();
      expect(event).toEqual({
        outcome: 'success',
        metadata: {
          policyFields: ['requireRestrictedEgress', 'allowedExtraHosts', 'allowedMcpServers'],
        },
      });
    } finally {
      await test.api.json('PUT', policyPath, {});
    }
  });

  it('show the environment as the source while it still decides', async () => {
    const rows = await db()
      .selectFrom('installation_settings')
      .selectAll()
      .where('key', '=', 'network.allowedHosts')
      .execute();
    const marks = await db()
      .selectFrom('installation_settings_imports')
      .selectAll()
      .where('area', '=', 'network')
      .execute();
    try {
      await db()
        .deleteFrom('installation_settings_imports')
        .where('area', '=', 'network')
        .execute();
      await db()
        .deleteFrom('installation_settings')
        .where('key', '=', 'network.allowedHosts')
        .execute();
      expect(
        NetworkSettingsSchema.parse(await test.api.json('GET', NETWORK_SETTINGS_PATH)),
      ).toMatchObject({
        source: 'environment',
        updatedAt: null,
        allowedHosts: { builtIn: false, rules: ['allowed.example', '*.cdn.example:8443'] },
      });
    } finally {
      await db()
        .deleteFrom('installation_settings')
        .where('key', '=', 'network.allowedHosts')
        .execute();
      if (rows.length > 0) {
        await db()
          .insertInto('installation_settings')
          .values(rows.map((row) => ({ ...row, value: JSON.stringify(row.value) })))
          .execute();
      }
      if (marks.length > 0) {
        await db().insertInto('installation_settings_imports').values(marks).execute();
      }
    }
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
