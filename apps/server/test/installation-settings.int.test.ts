import { randomUUID } from 'node:crypto';
import {
  type InstallationSettingArea,
  type InstallationSettingKey,
  INSTALLATION_SETTING_AREAS,
  defaultInstallationSettings,
  installationSettingDefinition,
} from '@app/protocol';
import { type RawBuilder, sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonLogger } from '../src/common/logger.js';
import { type Db, DATABASE, createDatabase, migrateToLatest } from '../src/db/database.js';
import * as migration from '../src/db/migrations/0936-installation-settings.js';
import { startServer } from '../src/server.js';
import { areasServedFromStore, environmentSettings } from '../src/settings/areas/index.js';
import {
  importEnvironmentSettings,
  runEnvironmentImport,
} from '../src/settings/environment-import.js';
import {
  lockInstallationSettings,
  readInstallationSettings,
  resetInstallationSetting,
  writeInstallationSetting,
} from '../src/settings/installation-settings-store.js';
import { StubSandboxProvider, createTestDatabase, startTestServer, testConfig } from './harness.js';

/** What the operator of these tests set: every area has a variable that is not its default. */
const OPERATOR = {
  ORCH_SESSION_TTL_HOURS: '12',
  ORCH_SANDBOX_CPUS: '4',
  ORCH_SANDBOX_MEMORY_MB: '4096',
  ORCH_SANDBOX_RESOURCE_MAX: '{"cpus":8,"memoryBytes":17179869184}',
  ORCH_SANDBOX_ALLOWED_REGISTRIES: 'registry.example.com',
  ORCH_EGRESS_ALLOWLIST: 'default,pkgs.example.com:8443',
  ORCH_AUDIT_RETENTION_DAYS: '90',
  ORCH_MODEL_GATEWAY_ANTHROPIC_URL: 'https://gateway.example.com/anthropic',
};

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;

beforeEach(async () => {
  database = await createTestDatabase();
  db = createDatabase(database.url);
  await migrateToLatest(db);
});

afterEach(async () => {
  await db.destroy();
  await database.drop();
});

const rows = async () =>
  Object.fromEntries(
    (
      await db
        .selectFrom('installation_settings')
        .select(['key', 'value', 'source', 'updated_by'])
        .orderBy('key')
        .execute()
    ).map(({ key, ...row }) => [key, row]),
  );

const importAudits = () =>
  db
    .selectFrom('audit_events')
    .select(['actor_kind', 'target_kind', 'outcome', 'metadata'])
    .where('action', '=', 'settings.environment_import')
    .execute();

const config = (overrides: Record<string, string> = {}) => testConfig(database.url, overrides);

async function createAdmin(): Promise<{ id: string }> {
  const organization = randomUUID();
  await db
    .insertInto('organizations')
    .values({ id: organization, name: 'Acme', slug: 'acme', is_default: true })
    .execute();
  return db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'owner@example.com',
      password_hash: 'unused',
      current_organization_id: organization,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}
const ALL = new Set<InstallationSettingArea>(INSTALLATION_SETTING_AREAS);

/** A logger that keeps its lines, for the messages an operator reads. */
class RecordingLogger extends JsonLogger {
  readonly lines: { level: string; message: unknown; fields: unknown }[] = [];
  override child(): this {
    return this;
  }
  override info(message: unknown, fields?: unknown): void {
    this.lines.push({ level: 'info', message, fields });
  }
  override warn(message: unknown, fields?: unknown): void {
    this.lines.push({ level: 'warn', message, fields });
  }
}

/**
 * Runs a statement in a transaction of another connection and keeps that
 * transaction open, as a maintenance session or a slow writer would.
 */
async function hold(statement: RawBuilder<unknown> | 'settings lock') {
  const other = createDatabase(database.url);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  const transaction = other.transaction().execute(async (tx) => {
    if (statement === 'settings lock') await lockInstallationSettings(tx);
    else await statement.execute(tx);
    held();
    await released;
  });
  await holding;
  return async () => {
    release();
    await transaction;
    await other.destroy();
  };
}

/** Settles like the promise, or as `pending` when it has not settled after the delay. */
function soon<T>(promise: Promise<T>, milliseconds: number): Promise<T | 'pending'> {
  return Promise.race([
    promise,
    new Promise<'pending'>((resolve) =>
      setTimeout(() => {
        resolve('pending');
      }, milliseconds),
    ),
  ]);
}

describe('start-up', () => {
  it('copies the environment, so the store gives what the configuration gives', async () => {
    const started = config(OPERATOR);
    const server = await startTestServer(started, new StubSandboxProvider());
    try {
      const snapshot = await readInstallationSettings(server.app.get<Db>(DATABASE));
      expect(snapshot.values).toEqual(environmentSettings(started));
      expect(snapshot.invalid).toEqual([]);
      expect(snapshot.values).toMatchObject({
        'signIn.sessionHours': 12,
        'sandboxes.defaultCpus': 4,
        'sandboxes.resourceMax': { cpus: 8, memoryBytes: 17_179_869_184 },
        'network.allowedHosts': {
          builtIn: true,
          rules: [{ host: 'pkgs.example.com', wildcard: false, port: 8443 }],
        },
        'data.auditRetentionDays': 90,
      });
      // Only what differs from a default has a row, and the environment still decides it.
      expect(Object.keys(await rows()).sort()).toEqual(
        [
          'agents.anthropicBaseUrl',
          'data.auditRetentionDays',
          'network.allowedHosts',
          'sandboxes.defaultCpus',
          'sandboxes.defaultMemoryBytes',
          'sandboxes.imageRegistries',
          'sandboxes.maxRunning',
          'sandboxes.resourceMax',
          'signIn.sessionHours',
        ].sort(),
      );
      // The environment still decides, but in the areas read from the store,
      // whose values the start took for good.
      const served = areasServedFromStore();
      const stored = await rows();
      expect(
        Object.fromEntries(Object.entries(stored).map(([key, { source }]) => [key, source])),
      ).toEqual(
        Object.fromEntries(
          Object.keys(stored).map((key) => [
            key,
            served.has(installationSettingDefinition(key as InstallationSettingKey).area)
              ? 'imported'
              : 'environment',
          ]),
        ),
      );
      // A copy changes nothing an administrator can see: no audit event but
      // the one of the areas taken for good.
      expect(await importAudits()).toHaveLength(served.size > 0 ? 1 : 0);
    } finally {
      await server.close();
    }
  });

  it('follows the environment from one start to the next', async () => {
    for (const [cpus, expected] of [
      ['4', 4],
      ['6', 6],
      [undefined, undefined],
    ] as const) {
      const overrides = cpus === undefined ? undefined : { ORCH_SANDBOX_CPUS: cpus };
      // The import each start runs, for an area not read from the store yet
      // (the sandboxes area is: its own start would import it for good).
      await importEnvironmentSettings(db, config(overrides), { served: new Set() });
      expect((await rows())['sandboxes.defaultCpus']?.value).toBe(expected);
    }
  });

  it('starts when the import fails, and says the environment stays in effect', async () => {
    await sql`alter table installation_settings rename to installation_settings_away`.execute(db);
    const logger = new RecordingLogger('error');
    const started = config(OPERATOR);
    const server = await startServer(started, new StubSandboxProvider(), logger);
    try {
      expect((await fetch(`${server.url}/api/health/live`)).status).toBe(200);
      const failure = logger.lines.find(({ message }) =>
        String(message).startsWith('settings could not be imported from the environment'),
      );
      expect(failure?.level).toBe('warn');
      expect(JSON.stringify(failure?.fields)).toContain('installation_settings');
    } finally {
      await server.close();
    }
    // The next start tries again.
    await sql`alter table installation_settings_away rename to installation_settings`.execute(db);
    const again = await startTestServer(started, new StubSandboxProvider());
    await again.close();
    expect((await rows())['sandboxes.defaultCpus']?.value).toBe(4);
  });
});

describe('the import', () => {
  it('leaves a value saved in the app, whatever the environment says', async () => {
    const admin = await createAdmin();
    // While the area is not read from the store: once it is, a differing
    // variable is reported as ignored.
    const mirroring = { served: new Set<InstallationSettingArea>() };
    await importEnvironmentSettings(db, config({ ORCH_SANDBOX_CPUS: '4' }), mirroring);
    expect(await writeInstallationSetting(db, 'sandboxes.defaultCpus', 8, admin.id)).toBe(8);
    const environments: Record<string, string>[] = [{ ORCH_SANDBOX_CPUS: '6' }, {}];
    for (const overrides of environments) {
      const result = await importEnvironmentSettings(db, config(overrides), mirroring);
      expect(result.ignored).toEqual([]);
      expect((await rows())['sandboxes.defaultCpus']).toEqual({
        value: 8,
        source: 'user',
        updated_by: admin.id,
      });
    }
    // The account goes, the value stays.
    await db.deleteFrom('users').where('id', '=', admin.id).execute();
    expect((await rows())['sandboxes.defaultCpus']).toMatchObject({ value: 8, updated_by: null });
  });

  it('takes the values for good once their area is read from the store', async () => {
    const operator = config(OPERATOR);
    // Before the move: no area read from the store.
    await importEnvironmentSettings(db, operator, { served: new Set() });
    const logger = new RecordingLogger('error');
    const first = await runEnvironmentImport(db, operator, logger, {
      served: new Set(['sandboxes']),
    });
    expect(first).toMatchObject({
      mirrored: [],
      imported: [
        'sandboxes.defaultCpus',
        'sandboxes.defaultMemoryBytes',
        'sandboxes.resourceMax',
        'sandboxes.maxRunning',
        'sandboxes.imageRegistries',
      ],
      ignored: [],
    });
    const stored = await rows();
    expect(stored['sandboxes.defaultCpus']).toMatchObject({ value: 4, source: 'imported' });
    expect(stored['signIn.sessionHours']).toMatchObject({ value: 12, source: 'environment' });

    // One audit event, naming settings and variables, never values.
    const audits = await importAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_kind: 'system',
      target_kind: 'instance',
      outcome: 'success',
      metadata: {
        settings: first?.imported,
        variables: [
          'ORCH_SANDBOX_CPUS',
          'ORCH_SANDBOX_MEMORY_MB',
          'ORCH_SANDBOX_RESOURCE_MAX',
          'ORCH_MAX_SANDBOXES',
          'ORCH_SANDBOX_ALLOWED_REGISTRIES',
        ],
      },
    });
    expect(JSON.stringify(audits)).not.toContain('registry.example.com');
    const told = logger.lines.find(({ message }) =>
      String(message).startsWith('settings imported'),
    );
    expect(told?.level).toBe('warn');
    expect(told?.fields).toMatchObject({
      settings: expect.arrayContaining([
        { variable: 'ORCH_SANDBOX_CPUS', page: 'Settings › Sandboxes › Size' },
      ]) as unknown,
    });
    expect(JSON.stringify(logger.lines)).not.toContain('registry.example.com');

    // Later starts: the variable no longer counts, and a contradiction is reported each time.
    const changed = config({ ...OPERATOR, ORCH_SANDBOX_CPUS: '6' });
    for (const _ of [1, 2]) {
      logger.lines.length = 0;
      const next = await runEnvironmentImport(db, changed, logger, {
        served: new Set(['sandboxes']),
      });
      expect(next).toMatchObject({ imported: [], ignored: ['sandboxes.defaultCpus'] });
      expect(logger.lines).toEqual([
        {
          level: 'warn',
          message:
            'environment variables ignored: their settings are changed in the app and hold another value',
          fields: {
            settings: [{ variable: 'ORCH_SANDBOX_CPUS', page: 'Settings › Sandboxes › Size' }],
          },
        },
      ]);
    }
    expect((await rows())['sandboxes.defaultCpus']).toMatchObject({ value: 4, source: 'imported' });
    // Removing the variable, as the message asked, changes nothing either.
    const removed = { ...OPERATOR, ORCH_SANDBOX_CPUS: '2' };
    await importEnvironmentSettings(db, config(removed), { served: new Set(['sandboxes']) });
    expect((await rows())['sandboxes.defaultCpus']).toMatchObject({ value: 4, source: 'imported' });
    expect(await importAudits()).toHaveLength(1);
  });

  it('imports a variable that no earlier start copied', async () => {
    const result = await importEnvironmentSettings(db, config(OPERATOR), { served: ALL });
    expect(result.mirrored).toEqual([]);
    expect(result.imported).toContain('signIn.sessionHours');
    expect(new Set(Object.values(await rows()).map(({ source }) => source))).toEqual(
      new Set(['imported']),
    );
    expect(await importAudits()).toHaveLength(1);
  });

  it('gives the same rows when two servers start at once', async () => {
    const operator = config(OPERATOR);
    const other = createDatabase(database.url);
    try {
      const results = await Promise.all([
        importEnvironmentSettings(db, operator, { served: ALL }),
        importEnvironmentSettings(other, operator, { served: ALL }),
      ]);
      const imported = results.map((result) => result.imported.length).sort((a, b) => a - b);
      expect(imported[0]).toBe(0);
      expect(imported[1]).toBeGreaterThan(0);
      expect((await readInstallationSettings(db)).values).toEqual(environmentSettings(operator));
      expect(await importAudits()).toHaveLength(1);
    } finally {
      await other.destroy();
    }
  });
});

describe('a lock held by someone else', () => {
  it.each([
    [
      'the settings table',
      () => hold(sql`lock table installation_settings in access exclusive mode`),
    ],
    ['the settings lock', () => hold('settings lock')],
  ])('makes the import give up on %s instead of holding the start', async (_name, take) => {
    const release = await take();
    const logger = new RecordingLogger('error');
    try {
      const result = await soon(
        runEnvironmentImport(db, config(OPERATOR), logger, { lockTimeoutMs: 300 }),
        5000,
      );
      expect(result).toBeNull();
      expect(logger.lines.map(({ level }) => level)).toEqual(['warn']);
    } finally {
      await release();
    }
    // Nothing was written, and the next run does the work.
    expect(await rows()).toEqual({});
    // Mirrored or imported for good, depending on which areas are read from the store.
    const next = await importEnvironmentSettings(db, config(OPERATOR));
    expect([...next.mirrored, ...next.imported]).not.toEqual([]);
  });

  it('makes a save from the app wait for the import, so neither overwrites the other', async () => {
    const admin = await createAdmin();
    await importEnvironmentSettings(db, config({ ORCH_SANDBOX_CPUS: '4' }));
    const release = await hold('settings lock');
    const save = writeInstallationSetting(db, 'sandboxes.defaultCpus', 8, admin.id);
    const reset = resetInstallationSetting(db, 'sandboxes.maxRunning');
    try {
      expect(await soon(save, 300)).toBe('pending');
      expect(await soon(reset, 50)).toBe('pending');
    } finally {
      await release();
    }
    expect(await save).toBe(8);
    expect(await reset).toBe(true);
    expect((await rows())['sandboxes.defaultCpus']).toMatchObject({ value: 8, source: 'user' });
  });

  it('is taken in the transaction of a caller that has one', async () => {
    const admin = await createAdmin();
    const release = await hold('settings lock');
    const save = db
      .transaction()
      .execute((tx) => writeInstallationSetting(tx, 'sandboxes.defaultCpus', 8, admin.id));
    try {
      expect(await soon(save, 300)).toBe('pending');
    } finally {
      await release();
    }
    expect(await save).toBe(8);
  });
});

describe('an area that has moved', () => {
  const served = { served: new Set<InstallationSettingArea>(['signIn']) };

  it('does not import a variable set after the move, when it moved at its default', async () => {
    expect(await importEnvironmentSettings(db, config(), served)).toMatchObject({
      imported: [],
      completed: ['signIn'],
    });
    const later = await importEnvironmentSettings(
      db,
      config({ ORCH_SESSION_TTL_HOURS: '12' }),
      served,
    );
    expect(later).toMatchObject({ imported: [], ignored: ['signIn.sessionHours'], completed: [] });
    expect((await readInstallationSettings(db)).values['signIn.sessionHours']).toBe(720);
    expect(await importAudits()).toEqual([]);
  });

  it('does not bring a variable back after its imported value was reset in the app', async () => {
    const operator = config({ ORCH_SESSION_TTL_HOURS: '12' });
    expect((await importEnvironmentSettings(db, operator, served)).imported).toEqual([
      'signIn.sessionHours',
    ]);
    expect(await resetInstallationSetting(db, 'signIn.sessionHours')).toBe(true);
    const later = await importEnvironmentSettings(db, operator, served);
    expect(later).toMatchObject({ imported: [], ignored: ['signIn.sessionHours'] });
    expect((await readInstallationSettings(db)).values['signIn.sessionHours']).toBe(720);
    expect(await importAudits()).toHaveLength(1);
  });

  it('keeps a reset value through a rollback to a build that reads the configuration', async () => {
    const operator = config({ ORCH_SESSION_TTL_HOURS: '12' });
    await importEnvironmentSettings(db, operator, served);
    await resetInstallationSetting(db, 'signIn.sessionHours');
    // The rollback: same migrations, the area is read from the configuration.
    const rollback = await importEnvironmentSettings(db, operator, { served: new Set() });
    expect(rollback).toMatchObject({ mirrored: [], imported: [], cleared: [] });
    // Nothing of the moved area is written; the harness's sandbox limit, in
    // an area that has not moved, keeps its copy.
    expect(Object.keys(await rows())).toEqual(['sandboxes.maxRunning']);
    // Moving forward again does not import the variable a second time.
    const forward = await importEnvironmentSettings(db, operator, served);
    expect(forward).toMatchObject({ imported: [], ignored: ['signIn.sessionHours'] });
    expect((await readInstallationSettings(db)).values['signIn.sessionHours']).toBe(720);
    expect(await importAudits()).toHaveLength(1);
  });

  it('records the move in its own table, apart from the settings', async () => {
    await importEnvironmentSettings(db, config(), served);
    expect(
      (await db.selectFrom('installation_settings_imports').select('area').execute()).map(
        ({ area }) => area,
      ),
    ).toEqual(['signIn']);
  });
});

describe('the store', () => {
  it('gives the defaults when nothing is stored', async () => {
    const snapshot = await readInstallationSettings(db);
    expect(snapshot.values).toEqual(defaultInstallationSettings());
    expect(snapshot.stored.size).toBe(0);
  });

  it('refuses a value the setting does not accept, and resets to the default', async () => {
    const admin = await createAdmin();
    await expect(
      writeInstallationSetting(db, 'sandboxes.defaultCpus', -1, admin.id),
    ).rejects.toThrow();
    expect(await rows()).toEqual({});
    await writeInstallationSetting(
      db,
      'network.allowedHosts',
      { builtIn: false, rules: [] },
      admin.id,
    );
    const snapshot = await readInstallationSettings(db);
    expect(snapshot.values['network.allowedHosts']).toEqual({ builtIn: false, rules: [] });
    expect(snapshot.stored.get('network.allowedHosts')).toMatchObject({
      source: 'user',
      updatedBy: admin.id,
    });
    expect(await resetInstallationSetting(db, 'network.allowedHosts')).toBe(true);
    expect(await resetInstallationSetting(db, 'network.allowedHosts')).toBe(false);
    expect((await readInstallationSettings(db)).values).toEqual(defaultInstallationSettings());
  });

  it('falls back to the default for a stored value it cannot use, and keeps unknown rows', async () => {
    await sql`
      insert into installation_settings (key, value, source) values
        ('sandboxes.defaultCpus', '"many"', 'user'),
        ('sandboxes.maxRunning', '7', 'user'),
        ('future.setting', '{"a":1}', 'user')
    `.execute(db);
    const snapshot = await readInstallationSettings(db);
    expect(snapshot.invalid).toEqual(['sandboxes.defaultCpus']);
    expect(snapshot.values['sandboxes.defaultCpus']).toBe(2);
    expect(snapshot.values['sandboxes.maxRunning']).toBe(7);
    expect([...snapshot.stored.keys()].sort()).toEqual([
      'sandboxes.defaultCpus',
      'sandboxes.maxRunning',
    ]);
    await importEnvironmentSettings(db, config(OPERATOR));
    expect((await rows())['future.setting']).toMatchObject({ value: { a: 1 } });
  });

  it('accepts only the three sources', async () => {
    await expect(
      sql`insert into installation_settings (key, value, source) values ('a.b', '1', 'guess')`.execute(
        db,
      ),
    ).rejects.toThrow(/check/);
  });

  it('is removed and created again by its migration', async () => {
    await migration.down(db);
    await expect(readInstallationSettings(db)).rejects.toThrow(/installation_settings/);
    await migration.up(db);
    expect((await readInstallationSettings(db)).values).toEqual(defaultInstallationSettings());
  });
});
