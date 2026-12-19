import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

const tiers = '0999-sandbox-resource-tiers';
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

    expect(await migrateToLatest(db)).toContain(tiers);

    const instance = await sql<{
      policy: unknown;
    }>`select policy from instance_policy_defaults`.execute(db);
    expect(instance.rows[0]?.policy).toEqual({
      maxApprovalMode: 'ask',
      sandboxResources: { autoApproveMax: { cpus: 5, memoryBytes: 7 * GIB } },
    });
    const organizations = await sql<{ policy: unknown }>`select policy from organizations`.execute(
      db,
    );
    expect(organizations.rows.length).toBeGreaterThan(0);
    for (const { policy } of organizations.rows) {
      expect(policy).toEqual({
        sandboxResources: { approvalMax: { cpus: 4 }, diskBytes: 20 * GIB },
      });
    }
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
  } finally {
    await db.destroy();
    await database.drop();
  }
});
