import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { NETWORK_SETTINGS_PATH, defaultInstallationSettings, egressAllowed } from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonLogger } from '../src/common/logger.js';
import { loadConfig, retiredAgentHostVariables } from '../src/config/config.js';
import {
  DEPRECATED_MESSAGE,
  LEGACY_VARIABLE_NAMES,
  NOT_VALID_MESSAGE,
  REFUSED_MESSAGE,
  startUpRefusals,
} from '../src/config/legacy-environment.js';
import {
  HARDENED_UNGUARDED_MESSAGE,
  readImportMarks,
  startUpNotices,
} from '../src/config/start-up-notices.js';
import { type Db, DATABASE, createDatabase } from '../src/db/database.js';
import { parseEgressAllowlist } from '../src/egress/egress-allowlist.js';
import { readInstallationEgressRules } from '../src/egress/installation-egress-rules.js';
import { startServer } from '../src/server.js';
import { readInstallationSettings } from '../src/settings/installation-settings-store.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  StubSandboxProvider,
  createTestDatabase,
} from './harness.js';

/*
 * The upgrade path of the environment cleanup: an installation keeps the
 * env file it has, and must start with it unchanged. The fixture is what the
 * previous release's compose file gave the server (see its header); the
 * compose file of this release passes the same variables when the .env
 * still sets them.
 */

const FIXTURE = parseEnv(
  readFileSync(new URL('./fixtures/legacy-compose-server.env', import.meta.url), 'utf8'),
) as Record<string, string>;

const GIB = 1024 ** 3;

/** A logger that keeps its lines, for the messages an operator reads. */
class RecordingLogger extends JsonLogger {
  readonly lines: { level: string; message: string; fields: unknown }[] = [];
  override child(): this {
    return this;
  }
  override info(message: unknown, fields?: unknown): void {
    this.lines.push({ level: 'info', message: String(message), fields });
  }
  override warn(message: unknown, fields?: unknown): void {
    this.lines.push({ level: 'warn', message: String(message), fields });
  }
}

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeEach(async () => {
  database = await createTestDatabase();
});

afterEach(async () => {
  await database.drop();
});

/**
 * The environment of the previous release on this test's database: only
 * what hosts a test server differs (a free port, no TLS listener, its own
 * folders and instance).
 */
function previousRelease(changes: Record<string, string> = {}): Record<string, string> {
  return {
    ...FIXTURE,
    ORCH_DATABASE_URL: database.url,
    ORCH_LISTEN_HOST: '127.0.0.1',
    ORCH_LISTEN_PORT: '0',
    ORCH_PREVIEW_PORT: '',
    ORCH_RUNNER_TLS_MODE: 'off',
    ORCH_INSTANCE_ID: 'legacy-test',
    ORCH_LOG_LEVEL: 'error',
    ORCH_ADMIN_EMAIL: ADMIN_EMAIL,
    ORCH_ADMIN_PASSWORD: ADMIN_PASSWORD,
    ORCH_BLOB_DIR: mkdtempSync(join(tmpdir(), 'orch-blobs-')),
    ORCH_WEB_DIST: join(tmpdir(), 'orch-no-web-dist'),
    ...changes,
  };
}

/** The same environment once the operator removed every variable that left it. */
function cleaned(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !(LEGACY_VARIABLE_NAMES as string[]).includes(name)),
  );
}

/**
 * Starts a server from an environment as `main.ts` does, reads what an
 * operator would check, then stops it.
 * @param env - The server's environment.
 * @param during - Something to do while the server runs.
 */
async function start(
  env: Record<string, string>,
  during: (url: string) => Promise<void> = () => Promise.resolve(),
) {
  const config = loadConfig(env);
  // Read before the start, which runs the imports: what main.ts logs once.
  const marks = await readImportMarks(database.url);
  const notices = startUpNotices(env, config, marks);
  // What makes main.ts stop before it starts the server; empty otherwise.
  const refusals = startUpRefusals(env, marks);
  const logger = new RecordingLogger('error');
  const server = await startServer(config, new StubSandboxProvider(), logger);
  try {
    const db = server.app.get<Db>(DATABASE);
    await during(server.url);
    return {
      config,
      marks,
      notices,
      refusals,
      egressRules: await readInstallationEgressRules(db, config),
      live: (await fetch(`${server.url}/api/health/live`)).status,
      ready: (await fetch(`${server.url}/api/health/ready`)).status,
      settings: (await readInstallationSettings(db)).values,
      stored: Object.fromEntries(
        (
          await db
            .selectFrom('installation_settings')
            .select(['key', 'value', 'source'])
            .orderBy('key')
            .execute()
        ).map(({ key, ...row }) => [key, row]),
      ),
      told: (start: string) => logger.lines.filter(({ message }) => message.startsWith(start)),
    };
  } finally {
    await server.close();
  }
}

describe('an installation upgraded with its env file unchanged', () => {
  it('starts from the full environment of the previous release, with nothing to report', async () => {
    const env = previousRelease();
    // The fixture really is a full legacy environment.
    expect(LEGACY_VARIABLE_NAMES.filter((name) => name in env).length).toBeGreaterThan(30);

    const started = await start(env);
    expect(started.live).toBe(200);
    expect(started.ready).toBe(200);
    // Every variable was passed with its default: nothing is imported, and
    // the settings are the defaults those variables had.
    expect(started.stored).toEqual({});
    expect(started.settings).toEqual(defaultInstallationSettings());
    expect(started.told('settings imported')).toEqual([]);
    expect(started.told('environment variables ignored')).toEqual([]);
    expect(started.notices).toEqual([]);
    // The same server as one started without any of these variables.
    const fresh = loadConfig(cleaned(env));
    expect(started.config.streamLimits).toEqual(fresh.streamLimits);
    expect(started.config.runnerInbound).toEqual(fresh.runnerInbound);
    expect(started.config.attachments).toEqual(fresh.attachments);
    expect(started.config.sandbox.monitorIntervalMs).toBe(fresh.sandbox.monitorIntervalMs);
  });

  it('keeps what the operator had changed, then starts without the variables', async () => {
    const env = previousRelease({
      // Became settings.
      ORCH_SESSION_TTL_HOURS: '12',
      ORCH_AUDIT_RETENTION_DAYS: '90',
      ORCH_BLOB_MAX_STORE_BYTES: String(4 * GIB),
      ORCH_MODEL_GATEWAY_ONLY: 'true',
      ORCH_SANDBOX_CPUS: '4',
      ORCH_SANDBOX_MEMORY_MB: '4096',
      ORCH_MAX_SANDBOXES: '9',
      // Became constants.
      ORCH_MAX_USER_STREAMS: '250',
      ORCH_RUNNER_CLOCK_SKEW_SECONDS: '600',
      // Values the previous release would have refused at start-up.
      ORCH_MONITOR_INTERVAL_MS: '5',
      ORCH_ATTACHMENT_REFERENCED_TTL_HOURS: 'never',
      // Removed or deprecated earlier, still in many env files.
      ORCH_AGENT_EXECUTION_MODE: 'agent_host',
      ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES: 'orch-sandbox:local',
      ORCH_EVENT_BUS: 'memory',
      ORCH_BLOB_STORE: 'local',
    });

    const first = await start(env);
    expect(first.live).toBe(200);
    expect(first.ready).toBe(200);
    // Settings: taken once, with their variable and page named, never the value.
    expect(first.stored).toEqual({
      'agents.gatewayOnly': { value: true, source: 'imported' },
      'data.auditRetentionDays': { value: 90, source: 'imported' },
      'data.fileStoreBytes': { value: 4 * GIB, source: 'imported' },
      'sandboxes.defaultCpus': { value: 4, source: 'imported' },
      'sandboxes.defaultMemoryBytes': { value: 4 * GIB, source: 'imported' },
      'sandboxes.maxRunning': { value: 9, source: 'imported' },
      'signIn.sessionHours': { value: 12, source: 'imported' },
    });
    const imported = first.told('settings imported from the environment');
    expect(imported).toHaveLength(1);
    expect(imported[0]?.level).toBe('warn');
    expect(JSON.stringify(imported[0]?.fields)).toContain('ORCH_SESSION_TTL_HOURS');
    expect(JSON.stringify(imported[0]?.fields)).toContain('Settings › Sign-in');
    expect(JSON.stringify(imported[0]?.fields)).not.toContain('"12"');
    // Constants: the changed values still apply, and are reported as deprecated.
    expect(first.config.streamLimits.perUser).toBe(250);
    expect(first.config.runnerClockSkewSeconds).toBe(600);
    // A value that is not valid is ignored instead of stopping the server.
    expect(first.config.sandbox.monitorIntervalMs).toBe(2000);
    expect(first.settings['data.attachmentRetentionHours']).toBe(0);
    // What the start logs, once. The retention that is not valid is refused
    // as an error: the Data area was not imported before this start.
    const retention = {
      variable: 'ORCH_ATTACHMENT_REFERENCED_TTL_HOURS',
      page: 'Settings › Data › Retention',
    };
    expect(first.marks).toEqual(new Set());
    expect(first.notices).toEqual([
      {
        level: 'warn',
        message: DEPRECATED_MESSAGE,
        fields: {
          variables: [
            { variable: 'ORCH_MAX_USER_STREAMS' },
            { variable: 'ORCH_RUNNER_CLOCK_SKEW_SECONDS' },
          ],
        },
      },
      {
        level: 'error',
        message: REFUSED_MESSAGE,
        fields: { variables: [{ ...retention, applies: 'the default of the setting' }] },
      },
      {
        level: 'warn',
        message: NOT_VALID_MESSAGE,
        fields: { variables: [{ variable: 'ORCH_MONITOR_INTERVAL_MS' }] },
      },
    ]);
    expect(retiredAgentHostVariables(env)).toEqual(['ORCH_AGENT_EXECUTION_MODE']);

    // The next start with the same file changes nothing and repeats nothing.
    const second = await start(env);
    expect(second.live).toBe(200);
    expect(second.stored).toEqual(first.stored);
    expect(second.told('settings imported')).toEqual([]);
    expect(second.told('environment variables ignored')).toEqual([]);
    // The areas are imported now: the app decides, and the same value is only a warning.
    expect([...second.marks].sort()).toEqual(expect.arrayContaining(['agents', 'data', 'signIn']));
    expect(second.notices.map(({ level }) => level)).toEqual(['warn', 'warn']);
    expect(second.notices[1]).toEqual({
      level: 'warn',
      message: NOT_VALID_MESSAGE,
      fields: { variables: [{ variable: 'ORCH_MONITOR_INTERVAL_MS' }, retention] },
    });

    // A setting's variable changed after the import no longer decides: the
    // server says so, naming the page that holds the setting.
    const later = await start({ ...env, ORCH_SESSION_TTL_HOURS: '48' });
    expect(later.settings['signIn.sessionHours']).toBe(12);
    const ignored = later.told('environment variables ignored');
    expect(ignored).toHaveLength(1);
    expect(JSON.stringify(ignored[0]?.fields)).toContain('ORCH_SESSION_TTL_HOURS');
    expect(JSON.stringify(ignored[0]?.fields)).toContain('Settings › Sign-in');

    // The operator removes every variable that left the environment: the
    // settings stay as imported, the constants are the built-in ones.
    const clean = cleaned(env);
    const last = await start(clean);
    expect(last.live).toBe(200);
    expect(last.ready).toBe(200);
    expect(last.stored).toEqual(first.stored);
    expect(last.settings).toMatchObject({
      'signIn.sessionHours': 12,
      'data.auditRetentionDays': 90,
      'data.fileStoreBytes': 4 * GIB,
      'agents.gatewayOnly': true,
      'sandboxes.defaultCpus': 4,
      'sandboxes.maxRunning': 9,
    });
    expect(last.config.streamLimits.perUser).toBe(100);
    expect(last.config.runnerClockSkewSeconds).toBe(300);
    expect(last.notices).toEqual([]);
    expect(last.told('environment variables ignored')).toEqual([]);
  });

  it('logs nothing when the deployment passes defaults and the app holds other values', async () => {
    // The compose file and the chart still give these variables the default
    // they always gave. An operator who set nothing, and changed a setting
    // in the app since, must not read at each start that a variable is
    // ignored: a default says nothing.
    const env = previousRelease();
    const first = await start(env);
    expect(first.notices).toEqual([]);
    const db = createDatabase(database.url, 1);
    try {
      // What saving the pages does: values that are not the defaults.
      await db
        .insertInto('installation_settings')
        .values([
          { key: 'sandboxes.maxRunning', value: JSON.stringify(9), source: 'user' },
          { key: 'sandboxes.isolation', value: JSON.stringify('hardened'), source: 'user' },
          { key: 'agents.gatewayOnly', value: JSON.stringify(true), source: 'user' },
          { key: 'data.auditRetentionDays', value: JSON.stringify(90), source: 'user' },
        ])
        .execute();
    } finally {
      await db.destroy();
    }
    const second = await start(env);
    expect(second.live).toBe(200);
    expect(second.settings).toMatchObject({
      'sandboxes.maxRunning': 9,
      'sandboxes.isolation': 'hardened',
      'agents.gatewayOnly': true,
      'data.auditRetentionDays': 90,
    });
    expect(second.notices).toEqual([]);
    expect(second.refusals).toEqual([]);
    expect(second.told('environment variables ignored')).toEqual([]);
    expect(second.told('settings imported')).toEqual([]);
  });

  it('starts without any of the variables that left the environment', async () => {
    const started = await start(cleaned(previousRelease()));
    expect(started.live).toBe(200);
    expect(started.ready).toBe(200);
    expect(started.notices).toEqual([]);
    expect(started.stored).toEqual({});
    expect(started.settings).toEqual(defaultInstallationSettings());
  });
});

describe('sandbox variables that used to have to agree', () => {
  it('starts with a ceiling left below the starting size', async () => {
    // The operator removed ORCH_SANDBOX_CPUS and ORCH_SANDBOX_MEMORY_MB and
    // left a ceiling of 1 vCPU behind: the previous release stopped here.
    const env = {
      ...cleaned(previousRelease()),
      ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 1, memoryBytes: 8 * GIB }),
    };
    const started = await start(env);
    expect(started.live).toBe(200);
    expect(started.ready).toBe(200);
    expect(started.notices).toEqual([]);
    // The ceiling is never below the starting size (2 vCPU by default).
    expect(started.config.sandbox.resourceMax).toEqual({ cpus: 2, memoryBytes: 8 * GIB });
    expect(started.stored).toEqual({
      'sandboxes.resourceMax': {
        value: { cpus: 2, memoryBytes: 8 * GIB },
        source: 'imported',
      },
    });
  });

  it('starts with hardened Kubernetes isolation that lacks its kubelet PID limit, and says so', async () => {
    // What the chart of the previous release passed for these values.
    const env = {
      ...cleaned(previousRelease()),
      ORCH_SANDBOX_PROVIDER: 'kubernetes',
      ORCH_SANDBOX_PROFILE: 'hardened',
    };
    const first = await start(env);
    expect(first.live).toBe(200);
    expect(first.ready).toBe(200);
    // An error at the start that decides the isolation from the environment:
    // no hardened pod can be created until the limit is declared (the
    // provider refuses each one, kubernetes-sandbox-provider.test.ts).
    expect(first.notices).toEqual([
      {
        level: 'error',
        message: HARDENED_UNGUARDED_MESSAGE,
        fields: {
          variables: [
            { variable: 'ORCH_SANDBOX_PROFILE', page: 'Settings › Sandboxes › Isolation' },
            { variable: 'ORCH_SANDBOX_PIDS_LIMIT', page: 'Settings › Sandboxes › Size' },
          ],
        },
      },
    ]);
    // The isolation asked for is kept, never weakened.
    expect(first.settings['sandboxes.isolation']).toBe('hardened');
    // Afterwards the setting decides, and its page checks the same rule.
    const second = await start(env);
    expect(second.marks.has('sandboxes')).toBe(true);
    expect(second.notices).toEqual([]);
    expect(second.settings['sandboxes.isolation']).toBe('hardened');
  });
});

describe('a wildcard allowlist left in the environment', () => {
  const wildcard = {
    variables: [{ variable: 'ORCH_EGRESS_ALLOWLIST', page: 'Settings › Network › Allowed hosts' }],
  };

  it('is never applied or imported: an error before the Network import, a warning after', async () => {
    // A wildcard would defeat restricted egress. The previous release stopped
    // at start-up for it; this one starts, and must not let it through.
    const env = previousRelease({ ORCH_EGRESS_ALLOWLIST: '*' });
    const builtIn = parseEgressAllowlist(undefined);

    // Before the Network area's import is recorded.
    const first = await start(env);
    expect(first.marks.has('network')).toBe(false);
    expect(first.live).toBe(200);
    expect(first.ready).toBe(200);
    // Not imported: nothing is stored for the setting.
    expect(first.stored).not.toHaveProperty('network.allowedHosts');
    expect(first.settings['network.allowedHosts']).toEqual({ builtIn: true, rules: [] });
    // Not applied: the allowlist in effect is the built-in list, no host more.
    expect(first.config.egress.allowlist).toEqual(builtIn);
    expect(first.egressRules).toEqual(builtIn);
    expect(egressAllowed(first.egressRules, 'example.com', 443)).toBe(false);
    // One error names the variable, says it was refused, and names the page.
    expect(first.notices).toEqual([
      {
        level: 'error',
        message: REFUSED_MESSAGE,
        fields: {
          variables: wildcard.variables.map((variable) => ({
            ...variable,
            applies: 'the built-in list alone',
          })),
        },
      },
    ]);
    // A wildcard asks for everything: the built-in list is stricter, so the start goes on.
    expect(first.refusals).toEqual([]);
    expect(REFUSED_MESSAGE).toContain('refused');
    expect(first.told('settings imported')).toEqual([]);

    // After the import the variable is ignored like any other that moved,
    // and the Network page still refuses a wildcard when an administrator
    // saves one.
    const second = await start(env, async (url) => {
      const api = new ApiClient(url);
      expect((await api.login()).status).toBe(200);
      for (const rules of [['*'], ['*.com'], ['registry.example.com', '*']]) {
        const refused = await api.request('PUT', NETWORK_SETTINGS_PATH, {
          allowedHosts: { builtIn: true, rules },
        });
        expect(refused.status, rules.join(',')).toBe(400);
      }
    });
    expect(second.marks.has('network')).toBe(true);
    expect(second.live).toBe(200);
    expect(second.notices).toEqual([
      { level: 'warn', message: NOT_VALID_MESSAGE, fields: wildcard },
    ]);
    expect(second.stored).not.toHaveProperty('network.allowedHosts');
    expect(second.egressRules).toEqual(builtIn);
    expect(egressAllowed(second.egressRules, 'example.com', 443)).toBe(false);
  });
});

/** Whether the settings tables exist, and what they hold: nothing before a first start. */
async function storedBeforeAnyStart(): Promise<{ migrated: boolean; marks: Set<string> }> {
  const db = createDatabase(database.url, 1);
  try {
    const tables = await sql<{ present: boolean }>`
      select to_regclass('installation_settings') is not null as present
    `.execute(db);
    return {
      migrated: tables.rows[0]?.present === true,
      marks: await readImportMarks(database.url),
    };
  } finally {
    await db.destroy();
  }
}

describe.each([
  {
    // The vendor's own address would receive what was meant for the gateway.
    name: 'a gateway address',
    variable: 'ORCH_MODEL_GATEWAY_ANTHROPIC_URL',
    invalid: 'gateway.internal:8443',
    valid: 'https://gateway.internal:8443/anthropic',
    area: 'agents',
    key: 'agents.anthropicBaseUrl',
    imported: 'https://gateway.internal:8443/anthropic',
    page: 'Settings › Agents and models › Providers',
    expected: /expected an http\(s\) URL/,
  },
  {
    // A Secret key that is present but not filled in: the previous release
    // refused it, and reading it as "not set" would mean the vendor's address.
    name: 'a gateway address set to nothing',
    variable: 'ORCH_MODEL_GATEWAY_ANTHROPIC_URL',
    invalid: '',
    valid: 'https://gateway.internal:8443/anthropic',
    area: 'agents',
    key: 'agents.anthropicBaseUrl',
    imported: 'https://gateway.internal:8443/anthropic',
    page: 'Settings › Agents and models › Providers',
    expected: /expected an http\(s\) URL/,
  },
  {
    // Direct access could be more open than what was asked.
    name: 'model access',
    variable: 'ORCH_MODEL_GATEWAY_ONLY',
    invalid: 'yes',
    valid: 'true',
    area: 'agents',
    key: 'agents.gatewayOnly',
    imported: true,
    page: 'Settings › Agents and models › Model access',
    expected: /expected true or false/,
  },
  {
    // Standard isolation could be weaker than what was asked; hardened
    // isolation, once imported, could stop every later start.
    name: 'the isolation of sandboxes',
    variable: 'ORCH_SANDBOX_PROFILE',
    invalid: 'hardend',
    valid: 'hardened',
    area: 'sandboxes',
    key: 'sandboxes.isolation',
    imported: 'hardened',
    page: 'Settings › Sandboxes › Isolation',
    expected: /expected standard or hardened/,
  },
] as const)(
  '$name that is not valid',
  ({ variable, invalid, valid, area, key, imported, page, expected }) => {
    it('stops the start and stores nothing, starts once corrected, and is ignored after the import', async () => {
      // 1. Before the area's import is recorded, main.ts refuses to start:
      // no value could stand in without being more open than what was asked.
      const wrong = previousRelease({ [variable]: invalid });
      const refusals = startUpRefusals(wrong, await readImportMarks(database.url));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toMatch(new RegExp(`^${variable}: `));
      expect(refusals[0]).toMatch(expected);
      expect(refusals[0]).toContain(page);
      if (invalid !== '') expect(refusals[0]).not.toContain(invalid);
      // The server never ran: no import, no mark, nothing stored. The
      // import stays pending.
      expect(await storedBeforeAnyStart()).toEqual({ migrated: false, marks: new Set() });

      // 2. The operator corrects the variable and starts again: the value
      // is imported, as if the first start had never been tried.
      const corrected = await start(previousRelease({ [variable]: valid }));
      expect(corrected.refusals).toEqual([]);
      expect(corrected.live).toBe(200);
      expect(corrected.ready).toBe(200);
      expect(corrected.marks.has(area)).toBe(false);
      expect(corrected.stored[key]).toEqual({ value: imported, source: 'imported' });
      expect(corrected.notices).toEqual([]);

      // 3. After the import the variable no longer decides: the same value
      // that is not valid starts the server, with a warning naming the page,
      // and the setting keeps what was imported.
      const later = await start(wrong);
      expect(later.marks.has(area)).toBe(true);
      expect(later.refusals).toEqual([]);
      expect(later.live).toBe(200);
      expect(later.notices).toEqual([
        { level: 'warn', message: NOT_VALID_MESSAGE, fields: { variables: [{ variable, page }] } },
      ]);
      expect(later.stored[key]).toEqual({ value: imported, source: 'imported' });
      expect(later.settings[key]).toEqual(imported);
    });

    it('starts when the variable is removed instead of corrected', async () => {
      const wrong = previousRelease({ [variable]: invalid });
      expect(startUpRefusals(wrong, await readImportMarks(database.url))).toHaveLength(1);
      const { [variable]: _removed, ...removed } = wrong;
      const started = await start(removed);
      expect(started.refusals).toEqual([]);
      expect(started.live).toBe(200);
      // Nothing was ever stored for the setting: its default applies.
      expect(started.stored).not.toHaveProperty(key);
      expect(started.settings[key]).toEqual(defaultInstallationSettings()[key]);
    });
  },
);
