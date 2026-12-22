import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { rm } from 'node:fs/promises';
import type { PolicySettings, Project, SessionDetail } from '@app/protocol';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

const tiers = '0922-sandbox-resource-tiers';
const GIB = 1024 ** 3;

it('maps existing CPU and memory limits to the tiers that keep their behaviour', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    const migrations = await migrationProvider.getMigrations();
    const prior = Object.fromEntries(Object.entries(migrations).filter(([name]) => name < tiers));
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(prior) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    const ownerId = randomUUID();
    const organizationId = randomUUID();
    await sql`insert into organizations (id, name, slug, is_default)
      values (${organizationId}, 'Tiers', 'tiers', true)`.execute(db);
    await sql`insert into users (id, email, password_hash, current_organization_id)
      values (${ownerId}, 'tiers-migration@example.com', 'x', ${organizationId})`.execute(db);
    const project = async (settings: unknown) => {
      const id = randomUUID();
      await sql`insert into projects
        (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color,
          initial, settings)
        values (${id}, ${organizationId}, ${ownerId}, ${`p-${id.slice(0, 8)}`}, 'https://example.com/a.git', 'main',
          'orch', '#7b61ff', 'p', ${JSON.stringify(settings)}::jsonb)`.execute(db);
      return id;
    };
    const both = await project({
      sandboxResources: { cpus: 3, memoryBytes: 5 * GIB, pidsLimit: 256 },
    });
    const diskOnly = await project({ sandboxResources: { diskBytes: 10 * GIB } });
    const none = await project({ egress: { allowedHosts: [] } });
    await sql`update instance_policy_defaults set policy = ${JSON.stringify({
      maxApprovalMode: 'ask',
      sandboxResources: { cpus: 5, memoryBytes: 7 * GIB },
    })}::jsonb`.execute(db);
    await sql`update organizations set policy = ${JSON.stringify({
      sandboxResources: { cpus: 4, diskBytes: 20 * GIB },
    })}::jsonb`.execute(db);

    // This migration alone: later ones change the same rows (0938 folds the
    // instance defaults into the organization's policy, checked at the end).
    const through = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name <= tiers),
    );
    const applied = await new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(through) },
    }).migrateToLatest();
    expect(applied.error).toBeUndefined();
    expect(applied.results?.map(({ migrationName }) => migrationName)).toEqual([tiers]);

    const instancePolicy = async () =>
      (await sql<{ policy: unknown }>`select policy from instance_policy_defaults`.execute(db))
        .rows[0]?.policy;
    const organizationPolicies = async () =>
      (await sql<{ policy: unknown }>`select policy from organizations`.execute(db)).rows.map(
        ({ policy }) => policy,
      );
    const migratedInstance = {
      maxApprovalMode: 'ask',
      sandboxResources: { autoApproveMax: { cpus: 5, memoryBytes: 7 * GIB } },
    };
    expect(await instancePolicy()).toEqual(migratedInstance);
    expect(await organizationPolicies()).toEqual([
      { sandboxResources: { approvalMax: { cpus: 4 }, diskBytes: 20 * GIB } },
    ]);
    const settings = async (id: string) =>
      (await sql<{ settings: unknown }>`select settings from projects where id = ${id}`.execute(db))
        .rows[0]?.settings;
    expect(await settings(both)).toEqual({
      sandboxResources: {
        default: { cpus: 3, memoryBytes: 5 * GIB },
        autoApproveMax: { cpus: 3, memoryBytes: 5 * GIB },
        pidsLimit: 256,
      },
    });
    expect(await settings(diskOnly)).toEqual({ sandboxResources: { diskBytes: 10 * GIB } });
    expect(await settings(none)).toEqual({ egress: { allowedHosts: [] } });

    const columns = await sql<{ data_type: string; is_nullable: string }>`
      select data_type, is_nullable from information_schema.columns
      where table_schema = current_schema() and table_name = 'resource_requests'
        and column_name = 'tiers'
    `.execute(db);
    expect(columns.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES' }]);

    // The rest of the migrations keep that behaviour. 0938 folds the instance
    // defaults into the organization's policy: the instance's automatic
    // maximum of 5 vCPU is capped by the organization's approval maximum of
    // 4, as the two layers resolved it, and the instance row is left alone.
    await migrateToLatest(db);
    expect(await organizationPolicies()).toEqual([
      {
        maxApprovalMode: 'ask',
        sandboxResources: {
          autoApproveMax: { cpus: 4, memoryBytes: 7 * GIB },
          approvalMax: { cpus: 4 },
          diskBytes: 20 * GIB,
        },
      },
    ]);
    expect(await instancePolicy()).toEqual(migratedInstance);
  } finally {
    await db.destroy();
    await database.drop();
  }
});

it('keeps an organization cap below the wake floor readable and starts fresh sessions with it', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const provider = new StubSandboxProvider();
  let blobDir: string | undefined;
  let server: Awaited<ReturnType<typeof startTestServer>> | undefined;
  try {
    const migrations = await migrationProvider.getMigrations();
    const prior = Object.fromEntries(Object.entries(migrations).filter(([name]) => name < tiers));
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(prior) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
    // Valid before the tiers: an organization starting and hard cap of 0.05 vCPU.
    await sql`insert into organizations (id, name, slug, is_default, policy)
      values (${randomUUID()}, 'Legacy', 'legacy', true,
        ${JSON.stringify({ sandboxResources: { cpus: 0.05 } })}::jsonb)`.execute(db);

    // The server applies 0922 at startup.
    const config = testConfig(database.url);
    blobDir = config.blob.dir;
    server = await startTestServer(config, provider);
    const api = new ApiClient(server.url);
    await api.login();
    const me = await api.json<{ currentOrganization: { id: string } }>('GET', '/api/auth/me');
    const settings = await api.json<PolicySettings>(
      'GET',
      `/api/organizations/${me.currentOrganization.id}/policies`,
    );
    expect(settings.policy).toEqual({ sandboxResources: { approvalMax: { cpus: 0.05 } } });

    const project = await api.json<Project>('POST', '/api/projects', {
      name: 'Legacy cap',
      repoUrl: 'https://example.com/acme/app.git',
      defaultBranch: 'main',
    });
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      projectId: project.id,
      name: 'Fresh sandbox',
    });
    await waitForSandboxStart(api, session.id);
    // Enforced with the old value: the default is capped by the 0.05 vCPU approval maximum.
    expect(provider.specs.get(session.sandboxId!)?.resources.cpus).toBe(0.05);
  } finally {
    await server?.close();
    await db.destroy();
    await database.drop();
    if (blobDir !== undefined) await rm(blobDir, { force: true, recursive: true });
  }
});
