import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { DataRetention, Me, Project } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { DataRetentionWorker } from '../src/data-lifecycle/data-retention.js';
import { readDataSettings } from '../src/data-lifecycle/installation-data.js';
import { createDatabase, DATABASE, type Db } from '../src/db/database.js';
import { AttachmentRetentionService } from '../src/jobs/attachment-retention.service.js';
import { ModelGatewayService } from '../src/model-gateway/model-gateway.service.js';
import type { RunningServer } from '../src/server.js';
import {
  lockInstallationSettings,
  readInstallationSettings,
  writeInstallationSetting,
} from '../src/settings/installation-settings-store.js';
import { recordModelRequest } from '../src/usage/usage-model-requests.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

/*
 * Removal 11: the retention variables became imported installation settings,
 * and an organization's own period replaces the installation's default
 * instead of being capped by it. Nothing may be deleted earlier than before
 * on an existing installation. For each retention kind, every case pairs an
 * installation value (what the variable said) with an organization period,
 * and checks the rows left after the sweeps against two periods:
 *
 * - before: the shorter of the variable (0 or unset: none) and the
 *   organization's period, what the code did until this change;
 * - after: the organization's period, or the installation's default when the
 *   organization leaves it to inherit.
 *
 * Every row younger than the period before is still there (nothing goes
 * earlier), and exactly the rows younger than the period after are left.
 */

const NONE = Number.POSITIVE_INFINITY;
const AGES = [5, 15, 45, 120, 500] as const;

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let server: RunningServer;
let db: Db;
let owner: ApiClient;
let me: Me;
let organizationId: string;
let project: Project;
let blobDir: string | undefined;

beforeAll(async () => {
  database = await createTestDatabase();
  // An existing installation that set the three variables.
  const config = testConfig(database.url, {
    ORCH_AUDIT_RETENTION_DAYS: '30',
    ORCH_ATTACHMENT_REFERENCED_TTL_HOURS: String(30 * 24),
    ORCH_MODEL_USAGE_RETENTION_DAYS: '30',
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  });
  blobDir = config.blob.dir;
  server = await startTestServer(config, new StubSandboxProvider());
  db = server.app.get<Db>(DATABASE);
  owner = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
  me = await owner.json('GET', '/api/auth/me');
  organizationId = me.currentOrganization?.id ?? '';
  project = await owner.json<Project>('POST', '/api/projects', {
    name: 'Retention periods fixture',
    repoUrl: 'https://example.test/team/periods',
    organizationId,
  });
});

afterAll(async () => {
  await server.close();
  await database?.drop();
  if (blobDir !== undefined) await rm(blobDir, { recursive: true, force: true });
});

/** The period that applied before this change: the shorter one. */
function before(installation: number, organization: number | null): number {
  return Math.min(installation > 0 ? installation : NONE, organization ?? NONE);
}

/** The period that applies now: the organization's, else the installation's. */
function after(installation: number, organization: number | null): number {
  return organization ?? (installation > 0 ? installation : NONE);
}

/**
 * Checks the ages left against both periods.
 * @param left - Ages of the rows left, in days.
 * @param installation - The installation's value, in days (0: none).
 * @param organization - The organization's period, or null.
 */
function expectPeriods(left: number[], installation: number, organization: number | null) {
  const kept = [...left].sort((a, b) => a - b);
  for (const age of AGES) {
    if (age < before(installation, organization)) expect(kept).toContain(age);
  }
  expect(kept).toEqual(AGES.filter((age) => age < after(installation, organization)));
}

async function setOrganization(period: Partial<DataRetention>) {
  const policy: DataRetention = {
    sessions: null,
    attachments: null,
    artifacts: null,
    audit: null,
    usage: null,
    ...period,
  };
  await owner.json('PUT', `/api/organizations/${organizationId}/data/retention`, policy, [204]);
}

async function terminalSession(ageDays = 0) {
  const id = randomUUID();
  const sandboxId = randomUUID();
  await sql`insert into sandboxes (id, owner_id, status, provider, image)
    values (${sandboxId}, ${me.id}, 'stopped', 'stub', 'fixture')`.execute(db);
  await sql`insert into sessions (id, owner_id, name, driver, status, sandbox_id, project_id, last_activity_at)
    values (${id}, ${me.id}, 'periods session', 'fake', 'stopped', ${sandboxId}, ${project.id},
      now() - make_interval(days => ${ageDays}))`.execute(db);
  return id;
}

it('imports the three retention variables of an existing installation', async () => {
  const { values, stored } = await readInstallationSettings(db);
  expect(values).toMatchObject({
    'data.auditRetentionDays': 30,
    'data.attachmentRetentionHours': 720,
    'data.usageRetentionDays': 30,
  });
  expect(stored.get('data.auditRetentionDays')?.source).toBe('imported');
});

it('lets an organization keep audit events longer than the installation, never shorter than before', async () => {
  const audit = server.app.get(AuditService);
  const cases: [number, number | null][] = [
    [30, null],
    [30, 10],
    [30, 90],
    [0, null],
    [0, 10],
  ];
  for (const [installation, organization] of cases) {
    await writeInstallationSetting(db, 'data.auditRetentionDays', installation, me.id);
    await setOrganization({ audit: organization });
    const marker = randomUUID();
    for (const age of AGES) {
      await sql`insert into audit_events (organization_id, occurred_at, actor_kind, action, target_kind, target_id, outcome, metadata)
        values (${organizationId}, now() - make_interval(days => ${age}), 'system', 'project.update',
          'project', ${marker}, 'success', ${JSON.stringify({ age })})`.execute(db);
    }
    await audit.prune();
    const rows = await db
      .selectFrom('audit_events')
      .select('metadata')
      .where('target_id', '=', marker)
      .execute();
    const left = rows.map((row) => (row.metadata as { age: number }).age);
    expectPeriods(left, installation, organization);
  }
});

it('lets an organization keep attachments longer than the installation, never shorter than before', async () => {
  const attachments = server.app.get(AttachmentRetentionService);
  const worker = server.app.get(DataRetentionWorker);
  const cases: [number, number | null][] = [
    [30, null],
    [30, 10],
    [30, 90],
    [0, null],
    [0, 10],
  ];
  const insert = async (age: number, used: boolean) => {
    const id = randomUUID();
    await sql`insert into attachments (id, owner_id, state, sha256, size, name, media_type, referenced_at)
      values (${id}, ${me.id}, 'ready', ${'0'.repeat(64)}, 1, ${`age-${String(age)}`}, 'text/plain',
        now() - make_interval(days => ${age}))`.execute(db);
    if (used) {
      await sql`insert into attachment_organization_usage (attachment_id, organization_id)
        values (${id}, ${organizationId})`.execute(db);
    }
    return id;
  };
  for (const [installation, organization] of cases) {
    await writeInstallationSetting(db, 'data.attachmentRetentionHours', installation * 24, me.id);
    await setOrganization({ attachments: organization });
    const used = new Map<string, number>();
    const unused = new Map<string, number>();
    for (const age of AGES) {
      used.set(await insert(age, true), age);
      unused.set(await insert(age, false), age);
    }
    await attachments.sweep();
    await worker.sweep();
    const ids = [...used.keys(), ...unused.keys()];
    const rows = await db.selectFrom('attachments').select('id').where('id', 'in', ids).execute();
    const present = new Set(rows.map((row) => row.id));
    const ages = (from: Map<string, number>) =>
      [...from].filter(([id]) => present.has(id)).map(([, age]) => age);
    expectPeriods(ages(used), installation, organization);
    // No organization used it: the installation's value alone, as before.
    expectPeriods(ages(unused), installation, null);
  }
});

it('lets an organization keep model usage longer than the installation, never shorter than before', async () => {
  const gateway = server.app.get(ModelGatewayService);
  const worker = server.app.get(DataRetentionWorker);
  const sessionId = await terminalSession();
  // Usage readings of agent accounts follow only the organization's period.
  // One account label per reading: a user keeps one reading per agent account.
  const reading = async (age: number) => {
    const label = `periods-${randomUUID()}`;
    await sql`insert into usage_reports (user_id, driver, account_label, meters, session_id, reported_at, seq, organization_id)
      values (${me.id}, 'fake', ${label}, '[]', ${sessionId}, now() - make_interval(days => ${age}), 1, ${organizationId})`.execute(
      db,
    );
    return label;
  };
  const cases: [number, number | null][] = [
    [30, null],
    [30, 10],
    [30, 90],
    [400, null],
  ];
  for (const [installation, organization] of cases) {
    await writeInstallationSetting(db, 'data.usageRetentionDays', installation, me.id);
    await setOrganization({ usage: organization });
    const marker = `periods-${randomUUID()}`;
    const readings = new Map<string, number>();
    for (const age of AGES) {
      const startedAt = new Date(Date.now() - age * 86_400_000);
      await recordModelRequest(db, {
        userId: me.id,
        sessionId,
        accountId: null,
        api: 'anthropic',
        operation: 'messages',
        model: `${marker}-${String(age)}`,
        status: 200,
        outcome: 'completed',
        inputTokens: null,
        outputTokens: null,
        cacheReadInputTokens: null,
        cacheCreationInputTokens: null,
        startedAt,
        finishedAt: startedAt,
      });
      readings.set(await reading(age), age);
    }
    await sql`update usage_model_requests set organization_id = ${organizationId}
      where model like ${`${marker}-%`}`.execute(db);
    await gateway.retain();
    await worker.sweep();
    const rows = await db
      .selectFrom('usage_model_requests')
      .select('model')
      .where('model', 'like', `${marker}-%`)
      .execute();
    expectPeriods(
      rows.map((row) => Number(row.model?.slice(marker.length + 1))),
      installation,
      organization,
    );
    const left = await db
      .selectFrom('usage_reports')
      .select('account_label')
      .where('account_label', 'in', [...readings.keys()])
      .execute();
    // The installation's value never applied to readings, and still does not.
    expectPeriods(
      left.map((row) => readings.get(row.account_label ?? '') ?? -1),
      0,
      organization,
    );
  }
});

it('keeps session history and files for the organization period alone, as before', async () => {
  const worker = server.app.get(DataRetentionWorker);
  // The shortest installation values: none of them reaches sessions or files.
  await writeInstallationSetting(db, 'data.auditRetentionDays', 1, me.id);
  await writeInstallationSetting(db, 'data.attachmentRetentionHours', 1, me.id);
  await writeInstallationSetting(db, 'data.usageRetentionDays', 1, me.id);
  for (const organization of [null, 30]) {
    await setOrganization({ sessions: organization, artifacts: organization });
    const sessions = new Map<string, number>();
    const files = new Map<string, number>();
    const host = await terminalSession();
    await sql`update sessions set status = 'ready' where id = ${host}`.execute(db);
    for (const age of AGES) {
      sessions.set(await terminalSession(age), age);
      const artifact = randomUUID();
      await sql`insert into artifacts (id, session_id, request_id, name, media_type, size, sha256, created_at)
        values (${artifact}, ${host}, ${randomUUID()}, 'file', 'text/plain', 1, ${'0'.repeat(64)},
          now() - make_interval(days => ${age}))`.execute(db);
      files.set(artifact, age);
    }
    for (let round = 0; round < 3; round++) await worker.sweep();
    const liveSessions = await db
      .selectFrom('sessions')
      .select('id')
      .where('id', 'in', [...sessions.keys()])
      .execute();
    expectPeriods(
      liveSessions.map((row) => sessions.get(row.id) ?? -1),
      0,
      organization,
    );
    const liveFiles = await db
      .selectFrom('artifacts')
      .select('id')
      .where('id', 'in', [...files.keys()])
      .where('deleted_at', 'is', null)
      .execute();
    expectPeriods(
      liveFiles.map((row) => files.get(row.id) ?? -1),
      0,
      organization,
    );
  }
});

it('keeps the deprecated audit maximum in both Data answers, for pages loaded before the upgrade', async () => {
  const personal = await owner.json<Record<string, unknown>>('GET', '/api/auth/me/data');
  expect(personal).toHaveProperty('auditMaximumDays', null);
  const organization = await owner.json<Record<string, unknown>>(
    'GET',
    `/api/organizations/${organizationId}/data`,
  );
  expect(organization).toHaveProperty('auditMaximumDays', null);
});

it('refuses a retention default the sweeps cannot apply', async () => {
  for (const [key, value] of [
    ['data.usageRetentionDays', 2_147_483_648],
    ['data.usageRetentionDays', 36_501],
    ['data.auditRetentionDays', 36_501],
    ['data.attachmentRetentionHours', 36_500 * 24 + 1],
  ] as const) {
    const response = await owner.request('PUT', '/api/settings/data', { [key]: value });
    expect([key, response.status]).toEqual([key, 400]);
  }
  await owner.json('PUT', '/api/settings/data', { 'data.usageRetentionDays': 36_500 }, [200]);
  await owner.json('PUT', '/api/settings/data', { 'data.usageRetentionDays': null }, [200]);
});

it('keeps the environment in effect while the first import of the data area has not committed', async () => {
  // An upgrade whose first import times out on the settings lock: no earlier
  // start copied the variable, and the area is not marked as imported.
  const fresh = await createTestDatabase();
  const holder = createDatabase(fresh.url);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  let other: RunningServer | undefined;
  let otherBlobs: string | undefined;
  let holderTransaction: Promise<void> | undefined;
  try {
    const config = testConfig(fresh.url, {
      ORCH_MODEL_USAGE_RETENTION_DAYS: '730',
      ORCH_AUDIT_RETENTION_DAYS: '30',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    });
    otherBlobs = config.blob.dir;
    // The first start migrates; the lock is taken before the second start imports.
    const first = await startTestServer(config, new StubSandboxProvider());
    await first.close();
    await sql`delete from installation_settings`.execute(holder);
    await sql`delete from installation_settings_imports`.execute(holder);
    holderTransaction = holder.transaction().execute(async (tx) => {
      await lockInstallationSettings(tx);
      held();
      await released;
    });
    await holding;
    other = await startTestServer(config, new StubSandboxProvider());
    release();
    await holderTransaction;
    const otherDb = other.app.get<Db>(DATABASE);
    expect(await otherDb.selectFrom('installation_settings_imports').selectAll().execute()).toEqual(
      [],
    );

    const client = new ApiClient(other.url);
    expect((await client.login()).status).toBe(200);
    const self = await client.json<Me>('GET', '/api/auth/me');
    const sessionId = randomUUID();
    await sql`insert into sessions (id, owner_id, name, driver, status, last_activity_at)
      values (${sessionId}, ${self.id}, 'import pending', 'fake', 'stopped', now())`.execute(
      otherDb,
    );
    const startedAt = new Date(Date.now() - 500 * 86_400_000);
    await recordModelRequest(otherDb, {
      userId: self.id,
      sessionId,
      accountId: null,
      api: 'anthropic',
      operation: 'messages',
      model: 'import-pending',
      status: 200,
      outcome: 'completed',
      inputTokens: null,
      outputTokens: null,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      startedAt,
      finishedAt: startedAt,
    });
    await other.app.get(ModelGatewayService).retain();
    // 500 days is within the 730 the environment still says.
    expect(
      await otherDb
        .selectFrom('usage_model_requests')
        .select('model')
        .where('model', '=', 'import-pending')
        .execute(),
    ).toEqual([{ model: 'import-pending' }]);

    // A reset in the app before the import commits stops audit expiry: the
    // environment's 30 days no longer apply, now or after a later import.
    await client.json('PUT', '/api/settings/data', { 'data.auditRetentionDays': null }, [200]);
    const settings = await client.json<{ settings: Record<string, { value: number }> }>(
      'GET',
      '/api/settings/data',
    );
    expect(settings.settings['data.auditRetentionDays']?.value).toBe(0);
    const target = randomUUID();
    await sql`insert into audit_events (organization_id, occurred_at, actor_kind, action, target_kind, target_id, outcome)
      values (null, now() - interval '40 days', 'system', 'audit.export', 'audit_log', ${target}, 'success')`.execute(
      otherDb,
    );
    await other.app.get(AuditService).prune();
    expect(
      await otherDb
        .selectFrom('audit_events')
        .select('id')
        .where('target_id', '=', target)
        .execute(),
    ).toHaveLength(1);
  } finally {
    release();
    await holderTransaction?.catch(() => undefined);
    await other?.close();
    await holder.destroy();
    await fresh.drop();
    if (otherBlobs !== undefined) await rm(otherBlobs, { recursive: true, force: true });
  }
});

it('reads the import marker and the data settings in one statement, one snapshot', async () => {
  // Two statements could see the marker of an import that committed between
  // them without its rows, and fall back to a built-in default.
  let queries = 0;
  const counted = createDatabase(database?.url ?? '', 1, undefined, (event) => {
    if (event.level === 'query') queries += 1;
  });
  try {
    await readDataSettings(counted, testConfig(database?.url ?? ''));
    expect(queries).toBe(1);
  } finally {
    await counted.destroy();
  }
});
