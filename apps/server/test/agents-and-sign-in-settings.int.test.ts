import { randomUUID } from 'node:crypto';
import {
  AGENTS_SETTINGS_PATH,
  type AgentsSettings,
  type CreatedInvitation,
  type DriverInfo,
  type Me,
  SIGN_IN_SETTINGS_PATH,
  type SignInSettings,
} from '@app/protocol';
import { type KyselyPlugin, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readInstallationSettingFields } from '../src/auth/installation-setting-page.js';
import { readModelAccessRouting } from '../src/model-gateway/model-routing-settings.js';
import { type Db, createDatabase, migrateToLatest } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  StubSandboxProvider,
  createTestDatabase,
  startTestServer,
  testConfig,
} from './harness.js';

/*
 * Settings, Agents and models and Settings, Sign-in: the areas `agents` and
 * `signIn` are read from the installation settings store. An installation
 * that set the old variables keeps their values (imported at the first
 * start), and an admin changes them in the app from then on.
 */

/** The variables of an installation that changed every setting of both areas. */
const OPERATOR = {
  ORCH_SESSION_TTL_HOURS: '12',
  ORCH_MODEL_GATEWAY_ONLY: 'true',
  ORCH_MODEL_GATEWAY_ANTHROPIC_URL: 'https://gateway.example.com/anthropic/',
  ORCH_MODEL_GATEWAY_OPENAI_URL: 'https://gateway.example.com/openai',
};

const HOUR_MS = 3_600_000;

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let server: RunningServer;
let admin: ApiClient;

async function start(env: Record<string, string>): Promise<RunningServer> {
  return startTestServer(testConfig(database.url, env), new StubSandboxProvider());
}

/** Why Gemini CLI cannot run for the admin: it tells whether gateway-only is on. */
async function geminiReason(): Promise<string | null | undefined> {
  const drivers = await admin.json<DriverInfo[]>('GET', '/api/drivers');
  return drivers.find(({ id }) => id === 'gemini-cli')?.reason;
}

const GATEWAY_ONLY_REASON = 'Gemini CLI needs direct Google API access';

/** Hours between now and the expiry of the newest login of the admin. */
async function lastLoginHours(): Promise<number> {
  const row = await db
    .selectFrom('auth_sessions')
    .select('expires_at')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirstOrThrow();
  return (row.expires_at.getTime() - Date.now()) / HOUR_MS;
}

beforeAll(async () => {
  database = await createTestDatabase();
  db = createDatabase(database.url);
  server = await start(OPERATOR);
  admin = new ApiClient(server.url);
  expect((await admin.login()).status).toBe(200);
});

afterAll(async () => {
  await server.close();
  await db.destroy();
  await database.drop();
});

describe('an installation that set the variables', () => {
  it('keeps their values, imported once, with one audit event', async () => {
    expect(await admin.json<SignInSettings>('GET', SIGN_IN_SETTINGS_PATH)).toEqual({
      sessionHours: { value: 12, defaultValue: 720, source: 'imported' },
    });
    expect(await admin.json<AgentsSettings>('GET', AGENTS_SETTINGS_PATH)).toEqual({
      gatewayOnly: { value: true, defaultValue: false, source: 'imported' },
      anthropicBaseUrl: {
        value: 'https://gateway.example.com/anthropic',
        defaultValue: 'https://api.anthropic.com',
        source: 'imported',
      },
      openaiBaseUrl: {
        value: 'https://gateway.example.com/openai',
        defaultValue: 'https://api.openai.com',
        source: 'imported',
      },
    });
    const imports = await db
      .selectFrom('installation_settings_imports')
      .select('area')
      .orderBy('area')
      .execute();
    // Other areas may be imported too: this file checks its own.
    expect(imports.map(({ area }) => area)).toEqual(expect.arrayContaining(['agents', 'signIn']));
    const events = await db
      .selectFrom('audit_events')
      .select('metadata')
      .where('action', '=', 'settings.environment_import')
      .execute();
    expect(events).toHaveLength(1);
    expect((events[0]?.metadata as { settings: string[] }).settings).toEqual(
      expect.arrayContaining([
        'agents.anthropicBaseUrl',
        'agents.gatewayOnly',
        'agents.openaiBaseUrl',
        'signIn.sessionHours',
      ]),
    );
  });

  it('runs with them: logins last 12 hours and routes see the gateway settings', async () => {
    expect(await lastLoginHours()).toBeGreaterThan(11.9);
    expect(await lastLoginHours()).toBeLessThanOrEqual(12);
    const routing = await readModelAccessRouting(db, testConfig(database.url, OPERATOR), null);
    expect(routing.gatewayOnly).toBe(true);
    expect(routing.select('anthropic').directBaseUrl).toBe('https://gateway.example.com/anthropic');
    expect(routing.select('openai').directBaseUrl).toBe('https://gateway.example.com/openai');
    // Gateway-only behaves as before the move: Gemini CLI, which needs direct
    // access, is refused.
    expect(await geminiReason()).toBe(GATEWAY_ONLY_REASON);
  });
});

describe('an admin in the app', () => {
  it('changes the login lifetime for the next login without a restart, with an audit event', async () => {
    const saved = await admin.json<SignInSettings>('PATCH', SIGN_IN_SETTINGS_PATH, {
      sessionHours: 2,
    });
    expect(saved.sessionHours).toEqual({ value: 2, defaultValue: 720, source: 'user' });
    const next = new ApiClient(server.url);
    expect((await next.login()).status).toBe(200);
    expect(await lastLoginHours()).toBeGreaterThan(1.9);
    expect(await lastLoginHours()).toBeLessThanOrEqual(2);
    const event = await db
      .selectFrom('audit_events')
      .select('metadata')
      .where('action', '=', 'settings.update')
      .orderBy('occurred_at', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(event.metadata).toEqual({ settings: ['signIn.sessionHours'], reset: [] });
  });

  it('changes the model access settings, applied without a restart, and resets one', async () => {
    const saved = await admin.json<AgentsSettings>('PATCH', AGENTS_SETTINGS_PATH, {
      gatewayOnly: false,
      openaiBaseUrl: ' https://proxy.example.com/v1/ ',
      anthropicBaseUrl: null,
    });
    expect(saved.gatewayOnly).toEqual({ value: false, defaultValue: false, source: 'user' });
    expect(saved.openaiBaseUrl.value).toBe('https://proxy.example.com/v1');
    expect(saved.anthropicBaseUrl).toEqual({
      value: 'https://api.anthropic.com',
      defaultValue: 'https://api.anthropic.com',
      source: 'default',
    });
    const routing = await readModelAccessRouting(db, testConfig(database.url, OPERATOR), null);
    expect(routing.gatewayOnly).toBe(false);
    // Applied without a restart.
    expect(await geminiReason()).not.toBe(GATEWAY_ONLY_REASON);
    expect(routing.select('anthropic').directBaseUrl).toBe('https://api.anthropic.com');
    expect(routing.select('openai').directBaseUrl).toBe('https://proxy.example.com/v1');
  });

  it('is not overridden by the variables at the next start', async () => {
    await server.close();
    server = await start(OPERATOR);
    admin = new ApiClient(server.url);
    expect((await admin.login()).status).toBe(200);
    const agents = await admin.json<AgentsSettings>('GET', AGENTS_SETTINGS_PATH);
    expect(agents.gatewayOnly.value).toBe(false);
    expect(agents.anthropicBaseUrl.value).toBe('https://api.anthropic.com');
    expect(
      (await admin.json<SignInSettings>('GET', SIGN_IN_SETTINGS_PATH)).sessionHours.value,
    ).toBe(2);
  });

  it.each([
    [SIGN_IN_SETTINGS_PATH, { sessionHours: 0 }],
    [SIGN_IN_SETTINGS_PATH, { sessionHours: 24 * 365 + 1 }],
    [SIGN_IN_SETTINGS_PATH, {}],
    [AGENTS_SETTINGS_PATH, {}],
    [AGENTS_SETTINGS_PATH, { anthropicBaseUrl: 'ftp://proxy.example.com' }],
    [AGENTS_SETTINGS_PATH, { openaiBaseUrl: 'https://user:secret@proxy.example.com' }],
    [AGENTS_SETTINGS_PATH, { gatewayOnly: 'yes' }],
    [AGENTS_SETTINGS_PATH, { unknown: true }],
  ])('refuses %s %j', async (path, body) => {
    expect((await admin.request('PATCH', path, body)).status).toBe(400);
  });
});

describe('a member who is not an admin', () => {
  it('can neither read nor change the settings', async () => {
    const me = await admin.json<Me>('GET', '/api/auth/me');
    const organizationId = me.currentOrganization?.id ?? '';
    const invitation = await admin.json<CreatedInvitation>(
      'POST',
      `/api/organizations/${organizationId}/invitations`,
      { email: `${randomUUID()}@example.test`, role: 'member' },
    );
    const member = new ApiClient(server.url);
    await member.json<Me>('POST', '/api/invitations/register', {
      token: invitation.token,
      password: 'member-password-1234',
    });
    expect((await member.login(invitation.email, 'member-password-1234')).status).toBe(200);
    for (const path of [SIGN_IN_SETTINGS_PATH, AGENTS_SETTINGS_PATH]) {
      expect((await member.request('GET', path)).status).toBe(403);
      expect((await member.request('PATCH', path, { gatewayOnly: true })).status).toBe(403);
    }
  });
});

describe('a first start whose import fails', () => {
  // The import waits at most 5 s for the settings lock, then the server
  // starts without it: nothing was copied and no area is marked. The
  // variables must still decide, as before the move.
  it('keeps the environment values until the areas are imported', async () => {
    const isolated = await createTestDatabase();
    const other = createDatabase(isolated.url);
    let started: RunningServer | undefined;
    try {
      await other.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(hashtextextended('installation_settings', 0))`.execute(
          connection,
        );
        try {
          started = await startTestServer(
            testConfig(isolated.url, OPERATOR),
            new StubSandboxProvider(),
          );
        } finally {
          await sql`select pg_advisory_unlock(hashtextextended('installation_settings', 0))`.execute(
            connection,
          );
        }
      });
      const imports = await other.selectFrom('installation_settings_imports').selectAll().execute();
      expect(imports).toEqual([]);
      const client = new ApiClient(started!.url);
      expect((await client.login()).status).toBe(200);
      const login = await other
        .selectFrom('auth_sessions')
        .select('expires_at')
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      expect((login.expires_at.getTime() - Date.now()) / HOUR_MS).toBeLessThanOrEqual(12);
      const drivers = await client.json<DriverInfo[]>('GET', '/api/drivers');
      expect(drivers.find(({ id }) => id === 'gemini-cli')?.reason).toBe(GATEWAY_ONLY_REASON);
      const agents = await client.json<AgentsSettings>('GET', AGENTS_SETTINGS_PATH);
      expect(agents.gatewayOnly).toEqual({
        value: true,
        defaultValue: false,
        source: 'environment',
      });
      expect(agents.anthropicBaseUrl.value).toBe('https://gateway.example.com/anthropic');
      expect(
        (await client.json<SignInSettings>('GET', SIGN_IN_SETTINGS_PATH)).sessionHours,
      ).toEqual({ value: 12, defaultValue: 720, source: 'environment' });
      // A reset before the import must still give the default, not the
      // environment's value.
      const reset = await client.json<SignInSettings>('PATCH', SIGN_IN_SETTINGS_PATH, {
        sessionHours: null,
      });
      expect(reset.sessionHours.value).toBe(720);
      const afterReset = new ApiClient(started!.url);
      expect((await afterReset.login()).status).toBe(200);
      const longer = await other
        .selectFrom('auth_sessions')
        .select('expires_at')
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      expect((longer.expires_at.getTime() - Date.now()) / HOUR_MS).toBeGreaterThan(719);
      const agentsReset = await client.json<AgentsSettings>('PATCH', AGENTS_SETTINGS_PATH, {
        gatewayOnly: null,
      });
      expect(agentsReset.gatewayOnly.value).toBe(false);
    } finally {
      await started?.close();
      await other.destroy();
      await isolated.drop();
    }
  }, 30_000);
});

describe('an import committed by another server during a read', () => {
  // A server whose own import timed out reads the settings while another
  // server commits the import (the imported row and the area's mark in one
  // transaction). Each read must see one side of that commit: before it,
  // the environment's 12 hours; after it, the imported 12 hours. Never the
  // old rows with the new mark, which gives the default 720.
  it('sees the rows and the mark of one moment', async () => {
    const isolated = await createTestDatabase();
    const setup = createDatabase(isolated.url);
    let committed = false;
    const importBetweenQueries: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (!committed) {
          committed = true;
          await setup.transaction().execute(async (tx) => {
            await tx
              .insertInto('installation_settings')
              .values({
                key: 'signIn.sessionHours',
                value: JSON.stringify(12),
                source: 'imported',
                updated_by: null,
              })
              .execute();
            await tx
              .insertInto('installation_settings_imports')
              .values({ area: 'signIn' })
              .execute();
          });
        }
        return result;
      },
    };
    const reader = setup.withPlugin(importBetweenQueries);
    try {
      await migrateToLatest(setup);
      const fields = await readInstallationSettingFields(reader, { 'signIn.sessionHours': 12 });
      expect(committed).toBe(true);
      expect(fields['signIn.sessionHours'].value).toBe(12);
    } finally {
      await setup.destroy();
      await isolated.drop();
    }
  });
});
