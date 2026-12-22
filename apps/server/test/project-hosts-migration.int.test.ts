import { randomUUID } from 'node:crypto';
import { StoredOrganizationPolicySchema, projectsCanAddHosts } from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { up } from '../src/db/migrations/0999-project-hosts-checkbox.js';
import { createTestDatabase } from './harness.js';

const migration = '0999-project-hosts-checkbox';

it('turns the pattern lists of project hosts into "projects can add their own hosts"', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    const migrations = await migrationProvider.getMigrations();
    const prior = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name < migration),
    );
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(prior) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    // One organization per installation: each case in turn.
    const organizationId = randomUUID();
    await sql`insert into organizations (id, name, slug, is_default, policy)
      values (${organizationId}, 'Hosts', 'hosts', true, ${JSON.stringify({
        // A list of patterns: projects could add matching hosts only.
        allowedExtraHosts: ['*.example.com', 'pkgs.corp.test:8443'],
        approvalsToMerge: 1,
      })}::jsonb)`.execute(db);
    const stored = async () =>
      (
        await db
          .selectFrom('organizations')
          .select('policy')
          .where('id', '=', organizationId)
          .executeTakeFirstOrThrow()
      ).policy;
    const can = async () =>
      projectsCanAddHosts(StoredOrganizationPolicySchema.parse(await stored()));
    const migrate = async (policy: object) => {
      await sql`update organizations set policy = ${JSON.stringify(policy)}::jsonb
        where id = ${organizationId}`.execute(db);
      await up(db);
    };

    await migrateToLatest(db);
    expect(await stored()).toEqual({ approvalsToMerge: 1 });
    expect(await can()).toBe(true);

    // The empty list refused every addition: it stays.
    await migrate({ allowedExtraHosts: [], requireRestrictedEgress: true });
    expect(await stored()).toEqual({ allowedExtraHosts: [], requireRestrictedEgress: true });
    expect(await can()).toBe(false);

    // No list: projects could add any host, and still can.
    await migrate({ allowedAgents: ['fake'] });
    expect(await stored()).toEqual({ allowedAgents: ['fake'] });
    expect(await can()).toBe(true);

    // A list a server of the previous version writes afterwards reads the same way.
    expect(
      projectsCanAddHosts(
        StoredOrganizationPolicySchema.parse({ allowedExtraHosts: ['*.example.com'] }),
      ),
    ).toBe(true);
  } finally {
    await db.destroy();
    await database.drop();
  }
});
