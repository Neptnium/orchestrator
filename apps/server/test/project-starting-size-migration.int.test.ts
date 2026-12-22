import { randomUUID } from 'node:crypto';
import {
  type PolicyLayers,
  ProjectSettingsSchema,
  SANDBOX_TIER_RESOURCES,
  type SandboxResourceLimits,
} from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { up } from '../src/db/migrations/0945-project-starting-size.js';
import { resolveSandboxTiers, sandboxResourcesFor } from '../src/organizations/policy-checks.js';
import { createTestDatabase, testConfig } from './harness.js';

const migration = '0945-project-starting-size';
const GIB = 1024 ** 3;

/** The installation's sandbox settings of the test: 2 vCPU, 2 GiB, 512 processes. */
const installation = {
  cpus: 2,
  memoryBytes: 2 * GIB,
  resourceMax: { cpus: 16, memoryBytes: 32 * GIB },
  pidsLimit: 512,
};

/** The workspace: its three tiers and a disk cap. */
const workspace = {
  sandboxResources: {
    default: { cpus: 2, memoryBytes: 4 * GIB },
    autoApproveMax: { cpus: 4, memoryBytes: 8 * GIB },
    approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
    diskBytes: 8 * GIB,
  },
};

/** Effective numbers of a project, memory and disk in GiB: `[cpus, GiB]` per tier. */
interface Effective {
  start: [number, number];
  auto: [number, number];
  approval: [number, number];
  diskGiB: number | undefined;
  pids: number;
}

type Pair = [number, number];
const pair = (tier: { cpus: number; memoryBytes: number }): Pair => [
  tier.cpus,
  tier.memoryBytes / GIB,
];

/*
 * The resolution before this change (`resolveSandboxTiers` and
 * `sandboxResourcesFor` at 5e0bfb1e9): a project's values only lowered the
 * workspace's, and its disk and process caps applied.
 */
function before(layers: PolicyLayers, project: SandboxResourceLimits | undefined): Effective {
  const own = layers[0]?.policy.sandboxResources;
  const tiers = { start: [0, 0] as Pair, auto: [0, 0] as Pair, approval: [0, 0] as Pair };
  SANDBOX_TIER_RESOURCES.forEach((resource, index) => {
    const min = (...values: (number | undefined)[]) =>
      Math.min(...values.map((value) => value ?? Infinity));
    const seed = own?.default?.[resource] ?? installation[resource];
    const approval = min(
      own?.approvalMax?.[resource],
      project?.approvalMax?.[resource],
      installation.resourceMax[resource],
    );
    const auto = min(
      own?.autoApproveMax?.[resource] ?? Math.max(seed, installation[resource]),
      project?.autoApproveMax?.[resource],
      approval,
    );
    const start = min(seed, project?.default?.[resource], auto);
    const scale = resource === 'cpus' ? 1 : GIB;
    tiers.start[index] = start / scale;
    tiers.auto[index] = auto / scale;
    tiers.approval[index] = approval / scale;
  });
  const disk = Math.min(project?.diskBytes ?? Infinity, own?.diskBytes ?? Infinity);
  return {
    ...tiers,
    diskGiB: Number.isFinite(disk) ? Math.min(disk, 10 * GIB) / GIB : undefined,
    pids: Math.min(
      installation.pidsLimit,
      project?.pidsLimit ?? Infinity,
      own?.pidsLimit ?? Infinity,
    ),
  };
}

/** The resolution of this version, from the project's stored settings. */
function after(layers: PolicyLayers, settings: unknown): Effective {
  const size = ProjectSettingsSchema.parse(settings).sandboxResources;
  const { tiers } = resolveSandboxTiers(layers, size, installation);
  const resources = sandboxResourcesFor(
    layers,
    size,
    testConfig('postgres://unused'),
    installation,
  );
  return {
    start: pair(tiers.default),
    auto: pair(tiers.autoApproveMax),
    approval: pair(tiers.approvalMax),
    diskGiB: resources.diskBytes === undefined ? undefined : resources.diskBytes / GIB,
    pids: resources.pidsLimit,
  };
}

it('keeps the starting size each project had and drops its other sandbox caps', async () => {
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

    const ownerId = randomUUID();
    const organizationId = randomUUID();
    await sql`insert into organizations (id, name, slug, is_default, policy)
      values (${organizationId}, 'Sizes', 'sizes', true, ${JSON.stringify(workspace)}::jsonb)`.execute(
      db,
    );
    await sql`insert into users (id, email, password_hash, current_organization_id)
      values (${ownerId}, 'starting-size@example.com', 'x', ${organizationId})`.execute(db);
    const insert = async (name: string, settings: object) => {
      const id = randomUUID();
      await sql`insert into projects
        (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color,
          initial, settings)
        values (${id}, ${organizationId}, ${ownerId}, ${name}, 'https://example.com/a.git', 'main',
          'orch', '#7b61ff', 'p', ${JSON.stringify(settings)}::jsonb)`.execute(db);
      return id;
    };
    // One project per removed field, a starting size below and one above the
    // workspace's, and a project that sets nothing.
    const seeded: Record<string, object> = {
      lower: { sandboxResources: { default: { cpus: 1, memoryBytes: 2 * GIB } } },
      higher: { sandboxResources: { default: { cpus: 6, memoryBytes: 6 * GIB } } },
      autoMax: { sandboxResources: { autoApproveMax: { cpus: 1.5 } } },
      approvalMax: { sandboxResources: { approvalMax: { cpus: 3, memoryBytes: 3 * GIB } } },
      disk: { sandboxResources: { diskBytes: 5 * GIB } },
      processes: { sandboxResources: { pidsLimit: 128 } },
      nothing: { egress: { allowedHosts: [] } },
    };
    const ids = new Map<string, string>();
    for (const [name, settings] of Object.entries(seeded))
      ids.set(name, await insert(name, settings));
    const layers: PolicyLayers = [{ scope: 'organization', policy: workspace }];
    const stored = async (name: string) =>
      (
        await sql<{
          settings: unknown;
        }>`select settings from projects where id = ${ids.get(name)!}`.execute(db)
      ).rows[0]?.settings;
    const effectiveBefore = Object.fromEntries(
      Object.entries(seeded).map(([name, settings]) => [
        name,
        before(layers, (settings as { sandboxResources?: SandboxResourceLimits }).sandboxResources),
      ]),
    );

    await migrateToLatest(db);

    const effectiveAfter = Object.fromEntries(
      await Promise.all(
        Object.keys(seeded).map(async (name) => [name, after(layers, await stored(name))] as const),
      ),
    );
    const workspaceTiers = {
      start: [2, 4],
      auto: [4, 8],
      approval: [8, 16],
      diskGiB: 8,
      pids: 512,
    };
    // Every project, before and after: the numbers the PR lists.
    expect(effectiveBefore).toEqual({
      lower: { ...workspaceTiers, start: [1, 2] },
      higher: workspaceTiers,
      autoMax: { ...workspaceTiers, start: [1.5, 4], auto: [1.5, 8] },
      approvalMax: { ...workspaceTiers, start: [2, 3], auto: [3, 3], approval: [3, 3] },
      disk: { ...workspaceTiers, diskGiB: 5 },
      processes: { ...workspaceTiers, pids: 128 },
      nothing: workspaceTiers,
    });
    expect(effectiveAfter).toEqual({
      lower: { ...workspaceTiers, start: [1, 2] },
      higher: workspaceTiers,
      autoMax: { ...workspaceTiers, start: [1.5, 4] },
      approvalMax: { ...workspaceTiers, start: [2, 3] },
      disk: workspaceTiers,
      processes: workspaceTiers,
      nothing: workspaceTiers,
    });
    // The starting size never changes; only the project's own caps go.
    for (const name of Object.keys(seeded)) {
      expect(effectiveAfter[name]?.start, name).toEqual(effectiveBefore[name]?.start);
    }

    expect(await stored('lower')).toEqual(seeded.lower);
    // At or above the workspace's starting size, the value applied as the
    // workspace's: the project now inherits it.
    expect(await stored('higher')).toEqual({});
    expect(await stored('autoMax')).toEqual({ sandboxResources: { default: { cpus: 1.5 } } });
    expect(await stored('approvalMax')).toEqual({
      sandboxResources: { default: { memoryBytes: 3 * GIB } },
    });
    expect(await stored('disk')).toEqual({});
    expect(await stored('processes')).toEqual({});
    expect(await stored('nothing')).toEqual(seeded.nothing);

    // Without a workspace starting size, the installation's decides: a value
    // saved in the app (3 vCPU), else the default memory (2 GiB).
    await sql`update organizations set policy = '{}'::jsonb`.execute(db);
    await sql`insert into installation_settings (key, value, source)
      values ('sandboxes.defaultCpus', '3'::jsonb, 'user')`.execute(db);
    const below = await insert('below', {
      sandboxResources: { default: { cpus: 2.5, memoryBytes: 3 * GIB } },
    });
    const at = await insert('at', {
      sandboxResources: { approvalMax: { cpus: 3 }, pidsLimit: 64 },
    });
    await up(db);
    const read = async (id: string) =>
      (await sql<{ settings: unknown }>`select settings from projects where id = ${id}`.execute(db))
        .rows[0]?.settings;
    expect(await read(below)).toEqual({ sandboxResources: { default: { cpus: 2.5 } } });
    expect(await read(at)).toEqual({});

    // A copy of the environment decides nothing until the sandboxes area is
    // imported (the variable, unset here, does: 2 vCPU); the import's mark
    // and rows are read together, and the row then decides (4 vCPU).
    await sql`update installation_settings set value = '4'::jsonb, source = 'environment'
      where key = 'sandboxes.defaultCpus'`.execute(db);
    const copied = await insert('copied', { sandboxResources: { default: { cpus: 3 } } });
    await up(db);
    expect(await read(copied)).toEqual({});
    // The variable, set: 4 vCPU decides before the import.
    const variable = process.env.ORCH_SANDBOX_CPUS;
    process.env.ORCH_SANDBOX_CPUS = '4';
    try {
      const fromVariable = await insert('variable', { sandboxResources: { default: { cpus: 3 } } });
      await up(db);
      expect(await read(fromVariable)).toEqual({ sandboxResources: { default: { cpus: 3 } } });
    } finally {
      if (variable === undefined) delete process.env.ORCH_SANDBOX_CPUS;
      else process.env.ORCH_SANDBOX_CPUS = variable;
    }
    await sql`insert into installation_settings_imports (area) values ('sandboxes')`.execute(db);
    const imported = await insert('imported', { sandboxResources: { default: { cpus: 3 } } });
    await up(db);
    expect(await read(imported)).toEqual({ sandboxResources: { default: { cpus: 3 } } });
  } finally {
    await db.destroy();
    await database.drop();
  }
});

it('takes no organization lock after the project locks, so a request locking both in the other order does not deadlock', async () => {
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
    const ownerId = randomUUID();
    const organizationId = randomUUID();
    const projectId = randomUUID();
    await sql`insert into organizations (id, name, slug, is_default, policy)
      values (${organizationId}, 'Locks', 'locks', true, ${JSON.stringify(workspace)}::jsonb)`.execute(
      db,
    );
    await sql`insert into users (id, email, password_hash, current_organization_id)
      values (${ownerId}, 'starting-size-locks@example.com', 'x', ${organizationId})`.execute(db);
    await sql`insert into projects
      (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color,
        initial, settings)
      values (${projectId}, ${organizationId}, ${ownerId}, 'locks', 'https://example.com/a.git',
        'main', 'orch', '#7b61ff', 'p',
        ${JSON.stringify({ sandboxResources: { pidsLimit: 64 } })}::jsonb)`.execute(db);

    // A request of the previous version (PATCH /api/projects/:id/access):
    // the organization row first, then the project row.
    let organizationHeld!: () => void;
    const held = new Promise<void>((resolve) => (organizationHeld = resolve));
    let proceed!: () => void;
    const go = new Promise<void>((resolve) => (proceed = resolve));
    const request = db.transaction().execute(async (tx) => {
      await sql`select id from organizations where id = ${organizationId} for no key update`.execute(
        tx,
      );
      organizationHeld();
      await go;
      await sql`select id from projects where id = ${projectId} for update`.execute(tx);
    });
    await held;
    let done = false;
    const migrated = db
      .transaction()
      .execute((tx) => up(tx))
      .finally(() => {
        done = true;
      });
    // Set by the migration's callback, which the loop cannot see.
    const finished = () => done;
    // Wait until the migration is done or blocked on a lock the request holds.
    for (let tries = 0; tries < 200 && !finished(); tries++) {
      const { rows } = await sql<{ waiting: number }>`
        select count(*)::int as waiting from pg_stat_activity
        where wait_event_type = 'Lock' and query ilike '%from organizations%'
      `.execute(db);
      if ((rows[0]?.waiting ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    proceed();
    const results = await Promise.allSettled([request, migrated]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    const { rows } = await sql<{ settings: unknown }>`
      select settings from projects where id = ${projectId}`.execute(db);
    expect(rows[0]?.settings).toEqual({});
  } finally {
    await db.destroy();
    await database.drop();
  }
});
