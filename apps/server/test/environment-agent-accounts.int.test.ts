// The one-time import of the agent credentials of the server's environment
// (CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, OPENAI_API_KEY) into
// organization agent accounts, sealed with the encryption key. Sessions that
// used the environment's credential keep working, with the variables or
// without them; without an encryption key nothing is imported and the
// variables keep working. No value is ever logged or stored in clear.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AGENT_CREDENTIAL_KEY_ENV,
  agentCredentialAad,
  AgentCredentialPayloadSchema,
  AgentCredentialResponseSchema,
  type DriverInfo,
  type Me,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNTS_IMPORT_LOCK_TIMEOUT_MS,
  ENVIRONMENT_AGENT_ACCOUNT_IDS,
  importEnvironmentAgentAccounts,
  ENVIRONMENT_AGENT_ACCOUNTS_AREA,
} from '../src/agent-accounts/environment-accounts.js';
import { ApiClient, waitForSandboxStart } from './harness.js';
import { databaseHolds, RecordingLogger } from './import-fixtures.js';
import { openAgentCredential } from './open-agent-credential.js';
import {
  createSession,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

// Dummy values: real credentials are never used in tests.
const TOKEN = `dummy-claude-token-${randomUUID()}`;
const OPENAI = `sk-proj-dummy${randomUUID().replaceAll('-', '')}`;
const KEY = randomBytes(32).toString('base64');
const IMAGE = { ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test' };

const servers: SettingsTestServer[] = [];

/** Starts a server; the last one of a test drops the database. */
async function start(
  env: Record<string, string>,
  previous?: SettingsTestServer,
): Promise<SettingsTestServer & { logger: RecordingLogger }> {
  const logger = new RecordingLogger('error');
  if (previous !== undefined) {
    servers.splice(servers.indexOf(previous), 1);
    await stopSettingsServer(previous, true);
  }
  const test = await startSettingsServer(
    { ...IMAGE, ...env },
    { logger, ...(previous === undefined ? {} : { database: previous.database }) },
  );
  servers.push(test);
  return Object.assign(test, { logger });
}

afterEach(async () => {
  for (const test of servers.splice(0)) await stopSettingsServer(test);
});

/** The credential the runner of a session's sandbox gets, opened as a sandbox would. */
async function credentialOf(
  test: SettingsTestServer,
  session: SessionDetail,
  api: ApiClient = test.api,
) {
  await waitForSandboxStart(api, session.id);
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
  if (response.status !== 200) return { status: response.status, body: text };
  expect(text).not.toContain(TOKEN);
  const body = AgentCredentialResponseSchema.parse(JSON.parse(text));
  if (body.sealed === null) return { status: 200, variables: [] };
  const privateKey =
    test.provider.specs.get(session.sandboxId ?? '')?.env[AGENT_CREDENTIAL_KEY_ENV] ?? '';
  const opened = openAgentCredential(
    privateKey,
    body.sealed,
    agentCredentialAad(session.id, requestId),
  );
  return {
    status: 200,
    variables: AgentCredentialPayloadSchema.parse(JSON.parse(opened)).variables,
  };
}

const accounts = (test: SettingsTestServer) =>
  test.db
    .selectFrom('agent_accounts')
    .select(['id', 'agent', 'kind', 'provider', 'user_id', 'organization_id', 'available_to_all'])
    .orderBy('id')
    .execute();

const imported = async (test: SettingsTestServer) =>
  (
    await sql<{ area: string }>`
      select area from installation_settings_imports where area = ${ENVIRONMENT_AGENT_ACCOUNTS_AREA}
    `.execute(test.db)
  ).rows.length === 1;

const claude = async (test: SettingsTestServer, api: ApiClient = test.api) =>
  (await api.json<DriverInfo[]>('GET', '/api/drivers')).find(({ id }) => id === 'claude-code');

describe('with an encryption key', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, OPENAI_API_KEY: OPENAI, ORCH_ENVIRONMENT_KEY: KEY };

  it('imports the credentials once as sealed organization accounts', async () => {
    const test = await start(env);
    const organization = (await test.api.json<Me>('GET', '/api/auth/me')).currentOrganization?.id;
    expect(await accounts(test)).toEqual(
      [
        {
          id: ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken,
          agent: 'claude-code',
          kind: 'oauth_token',
          provider: null,
        },
        {
          id: ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiCodex,
          agent: 'codex',
          kind: 'api_key',
          provider: null,
        },
        {
          id: ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiOpencode,
          agent: 'opencode',
          kind: 'api_key',
          provider: 'openai',
        },
        {
          id: ENVIRONMENT_AGENT_ACCOUNT_IDS.openaiAider,
          agent: 'aider',
          kind: 'api_key',
          provider: 'openai',
        },
      ]
        .map((account) => ({
          ...account,
          user_id: null,
          organization_id: organization,
          available_to_all: true,
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect(await imported(test)).toBe(true);
    // Sealed: neither value is anywhere in the database in clear.
    expect(await databaseHolds(test.db, TOKEN)).toBe(false);
    expect(await databaseHolds(test.db, OPENAI)).toBe(false);
    // Said once, with the variables' names and never their values.
    const told = test.logger.lines.filter(({ message }) =>
      message.startsWith('agent credentials imported from the environment'),
    );
    expect(told).toHaveLength(1);
    expect(told[0]?.level).toBe('warn');
    expect(told[0]?.fields).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(told[0]?.fields).toContain('OPENAI_API_KEY');
    const everything = JSON.stringify(test.logger.lines);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(OPENAI);
    // The audit log names each account, without a value.
    const audits = await test.db
      .selectFrom('audit_events')
      .select(['actor_kind', 'target_id', 'metadata'])
      .where('action', '=', 'agent_account.create')
      .execute();
    expect(audits.map(({ target_id }) => target_id).sort()).toEqual(
      (await accounts(test)).map(({ id }) => id),
    );
    expect(new Set(audits.map(({ actor_kind }) => actor_kind))).toEqual(new Set(['system']));
    expect(JSON.stringify(audits)).not.toContain(TOKEN);
  });

  it('serves a session without an account from the imported account, as the variable did', async () => {
    const test = await start(env);
    expect((await claude(test))?.available).toBe(true);
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect(await credentialOf(test, session)).toEqual({
      status: 200,
      variables: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN }],
    });
    // The use is the account's: it is no longer an anonymous server credential.
    const deliveries = await test.db
      .selectFrom('agent_account_deliveries')
      .select('account_id')
      .where('session_id', '=', session.id)
      .execute();
    expect(deliveries).toEqual([{ account_id: ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken }]);
  });

  it('keeps working once the variables are removed, and ignores a variable that changes', async () => {
    let test = await start(env);
    // The operator removed the variables, as the message at start-up allows.
    test = await start({ ORCH_ENVIRONMENT_KEY: KEY }, test);
    expect((await claude(test))?.available).toBe(true);
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect((await credentialOf(test, session)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    expect(
      test.logger.lines.filter(({ message }) => message.includes('agent credentials')),
    ).toEqual([]);

    // A variable still set to something else is ignored, and the start says so.
    const other = `dummy-other-token-${randomUUID()}`;
    test = await start({ CLAUDE_CODE_OAUTH_TOKEN: other, ORCH_ENVIRONMENT_KEY: KEY }, test);
    const next = await createSession(test.api, { driver: 'claude-code' });
    expect((await credentialOf(test, next)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    const ignored = test.logger.lines.filter(({ message }) =>
      message.startsWith('agent credentials of the environment are ignored'),
    );
    expect(ignored).toHaveLength(1);
    expect(ignored[0]?.fields).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(JSON.stringify(test.logger.lines)).not.toContain(other);
    expect(await databaseHolds(test.db, other)).toBe(false);
  });

  it('does not bring a credential back after an administrator removed its account', async () => {
    let test = await start(env);
    const organization = (await test.api.json<Me>('GET', '/api/auth/me')).currentOrganization?.id;
    const removed = await test.api.request(
      'DELETE',
      `/api/organizations/${organization ?? ''}/agent-accounts/${ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken}?owner=organization`,
    );
    expect(removed.status).toBeLessThan(300);
    // The variable is still in the secrets file: it must not count any more.
    test = await start(env, test);
    expect((await accounts(test)).map(({ id }) => id)).not.toContain(
      ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken,
    );
    expect((await claude(test))?.available).toBe(false);
  });

  it('serves nothing from the variable on a server that did not run the import itself', async () => {
    const test = await start(env);
    const organization = (await test.api.json<Me>('GET', '/api/auth/me')).currentOrganization?.id;
    // As on any server of the installation, this one or one started before
    // the import: the variable is still in its configuration, and the marker
    // in Postgres is what says that it no longer counts.
    expect(test.config.agentCredentials.claudeCodeOauthToken).toBe(TOKEN);
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect((await credentialOf(test, session)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    const deliveries = await test.db
      .selectFrom('agent_account_deliveries')
      .select('account_id')
      .where('session_id', '=', session.id)
      .execute();
    expect(deliveries).toEqual([{ account_id: ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken }]);

    // The administrator removes the account: the variable does not stand in for it.
    const removed = await test.api.request(
      'DELETE',
      `/api/organizations/${organization ?? ''}/agent-accounts/${ENVIRONMENT_AGENT_ACCOUNT_IDS.claudeToken}?owner=organization`,
    );
    expect(removed.status).toBeLessThan(300);
    // Claude Code is no longer offered, and a session is refused before any
    // sandbox is provisioned for it.
    expect((await claude(test))?.available).toBe(false);
    const sandboxes = test.provider.specs.size;
    const refused = await test.api.request('POST', '/api/sessions', {
      name: 'after the removal',
      driver: 'claude-code',
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).not.toContain(TOKEN);
    expect(test.provider.specs.size).toBe(sandboxes);
    // The session started before the removal gets nothing from the variable either.
    const late = await credentialOf(test, session);
    expect(late.status).not.toBe(200);
    expect(JSON.stringify(late)).not.toContain(TOKEN);
  });

  it('starts on the variables when the import cannot take its lock, and imports at the next start', async () => {
    let test = await start(env);
    // Start again as before the import, while another session keeps its lock.
    await sql`delete from agent_accounts`.execute(test.db);
    await sql`delete from installation_settings_imports where area = ${ENVIRONMENT_AGENT_ACCOUNTS_AREA}`.execute(
      test.db,
    );
    const holder = new pg.Client({ connectionString: test.database.url });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        ENVIRONMENT_AGENT_ACCOUNTS_AREA,
      ]);
      const before = Date.now();
      test = await start(env, test);
      // The start did not wait for the lock beyond the import's own timeout.
      expect(Date.now() - before).toBeLessThan(AGENT_ACCOUNTS_IMPORT_LOCK_TIMEOUT_MS + 20_000);
      expect(await imported(test)).toBe(false);
      expect(
        test.logger.lines.filter(({ message }) =>
          message.startsWith('agent credentials of the environment could not be imported'),
        ),
      ).toHaveLength(1);
      // The variable keeps serving sessions.
      const session = await createSession(test.api, { driver: 'claude-code' });
      expect((await credentialOf(test, session)).variables).toEqual([
        { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
      ]);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
    }
    test = await start(env, test);
    expect(await imported(test)).toBe(true);
  }, 60_000);

  it('gives up in time when the table of import markers is locked, and imports once it is free', async () => {
    // Before the upgrade: the variable alone, nothing imported.
    let test = await start({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    const holder = new pg.Client({ connectionString: test.database.url });
    await holder.connect();
    try {
      // As a maintenance transaction would: no read of the markers gets through.
      await holder.query('begin');
      await holder.query('lock table installation_settings_imports in access exclusive mode');
      const before = Date.now();
      // Every statement of the import, its first read of the marker included,
      // runs under its own timeouts: it fails instead of waiting.
      await expect(
        importEnvironmentAgentAccounts({
          db: test.db,
          config: test.config,
          logger: test.logger,
          seal: () => {
            throw new Error('nothing is sealed while the marker cannot be read');
          },
          lockTimeoutMs: 300,
          statementTimeoutMs: 2000,
        }),
      ).rejects.toThrow(/lock timeout|statement timeout/);
      expect(Date.now() - before).toBeLessThan(5000);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
    }
    // Nothing was written, and the variable keeps serving sessions.
    expect(await imported(test)).toBe(false);
    expect(await accounts(test)).toEqual([]);
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect((await credentialOf(test, session)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    test = await start(env, test);
    expect(await imported(test)).toBe(true);
  }, 60_000);

  it('is used by every member whatever the sandbox sharing switch says, after their own default', async () => {
    const test = await start(env);
    // `other` is a member; the organization does not allow sandbox credential sharing.
    expect((await claude(test, test.other))?.available).toBe(true);
    const session = await createSession(test.other, { driver: 'claude-code' });
    expect((await credentialOf(test, session, test.other)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    // A member's own default account comes first, as it did before the import.
    const own = `sk-ant-oat01-${'a'.repeat(80)}`;
    const added = await test.other.request('POST', '/api/agent-accounts', {
      agent: 'claude-code',
      secret: own,
    });
    expect(added.status).toBeLessThan(300);
    const mine = await createSession(test.other, { driver: 'claude-code' });
    expect((await credentialOf(test, mine, test.other)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: own },
    ]);
  });
});

describe('without an encryption key', () => {
  it('imports nothing, keeps the variable working and says why', async () => {
    const test = await start({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(await accounts(test)).toEqual([]);
    expect(await imported(test)).toBe(false);
    const session = await createSession(test.api, { driver: 'claude-code' });
    expect((await credentialOf(test, session)).variables).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: TOKEN },
    ]);
    const told = test.logger.lines.filter(({ message }) =>
      message.startsWith('agent credentials of the environment were not imported'),
    );
    expect(told).toHaveLength(1);
    expect(told[0]?.fields).toContain('ORCH_ENVIRONMENT_KEY');
    expect(JSON.stringify(test.logger.lines)).not.toContain(TOKEN);
  });
});

describe('without any agent credential in the environment', () => {
  it('does nothing and says nothing', async () => {
    const test = await start({ ORCH_ENVIRONMENT_KEY: KEY });
    expect(await accounts(test)).toEqual([]);
    expect(await imported(test)).toBe(false);
    expect(
      test.logger.lines.filter(({ message }) => message.includes('agent credentials')),
    ).toEqual([]);
  });
});
