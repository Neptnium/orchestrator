import { sql } from 'kysely';
import type { Db } from '../database.js';

const RESOURCES = ['cpus', 'memoryBytes'] as const;
type Resource = (typeof RESOURCES)[number];
type Tier = Partial<Record<Resource, number>>;

/** Tiers a project could lower before this migration, each capping its starting size. */
const PROJECT_TIERS = ['default', 'autoApproveMax', 'approvalMax'] as const;

/**
 * The installation's starting size when the store has no usable row: the
 * registry defaults of `sandboxes.defaultCpus` and
 * `sandboxes.defaultMemoryBytes`, and of the environment variables they
 * replaced, when this migration was written.
 */
const REGISTRY_DEFAULT: Record<Resource, number> = { cpus: 2, memoryBytes: 2048 * 1024 ** 2 };

const SETTING_KEYS: Record<Resource, string> = {
  cpus: 'sandboxes.defaultCpus',
  memoryBytes: 'sandboxes.defaultMemoryBytes',
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/*
 * The installation's starting value of one resource, read as the server
 * read it (`readEffective` in `sandboxes/sandbox-settings.ts`): once the
 * sandboxes area is imported, or when a row was saved in the app, the row
 * decides (no row: the default); before, the environment variable does.
 */
function installationStart(
  resource: Resource,
  imported: boolean,
  rows: Map<string, { value: unknown; source: string }>,
): number {
  const row = rows.get(SETTING_KEYS[resource]);
  if (imported || (row !== undefined && row.source !== 'environment')) {
    return positive(row?.value) ?? REGISTRY_DEFAULT[resource];
  }
  const variable =
    resource === 'cpus'
      ? Number(process.env.ORCH_SANDBOX_CPUS)
      : Number(process.env.ORCH_SANDBOX_MEMORY_MB) * 1024 ** 2;
  return positive(variable) ?? REGISTRY_DEFAULT[resource];
}

/**
 * Gives the starting size a project keeps once it sets nothing else.
 *
 * @remarks
 * Before, a project's values only lowered the workspace's: its starting
 * size was the lowest of the workspace's starting size (`seed`), its own
 * starting size and its own two maximums, and the workspace's maximums. Now
 * a project's starting size replaces the workspace's, up to the workspace's
 * automatic maximum, and its own maximums are gone. Keeping, per resource,
 * the lowest of its own three values when it is below the workspace's
 * starting size, and nothing otherwise, gives every project the starting
 * size it had: a value at or above the workspace's applied as the
 * workspace's, and now inherits it.
 * @param limits - The project's stored `sandboxResources`.
 * @param seed - The workspace's starting size, per resource.
 * @returns The starting size to store, empty to inherit.
 */
function projectStartingSize(
  limits: Record<string, unknown>,
  seed: Record<Resource, number>,
): Tier {
  const size: Tier = {};
  for (const resource of RESOURCES) {
    const own = PROJECT_TIERS.map((tier) => positive(record(limits[tier])?.[resource])).filter(
      (value) => value !== undefined,
    );
    if (own.length === 0) continue;
    const lowest = Math.min(...own);
    if (lowest < seed[resource]) size[resource] = lowest;
  }
  return size;
}

/**
 * Keeps only the starting size of each project's sandbox resources
 * (`projects.settings.sandboxResources`).
 *
 * @remarks
 * A project's own automatic and approval maximums, disk and process caps no
 * longer apply: the workspace's tiers and limits do (`docs/upgrade.md`).
 * They are removed, and the starting size a project actually had is kept
 * (`projectStartingSize`), read against the workspace's starting size
 * now: the organization's policy, else the installation's.
 *
 * The project rows are locked before they are read, so a server of the
 * previous version saving a project during a rolling upgrade waits and then
 * writes from the rewritten row. A removed field it writes afterwards is
 * ignored when read (`RETIRED_PROJECT_SANDBOX_FIELDS`) and left out of the
 * next save. The policies and installation settings are read from a
 * snapshot, without row locks: the previous version locks an organization
 * before a project, and the opposite order here could deadlock. A starting
 * size saved in the workspace while the migration runs is not seen by it.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  const { rows: projects } = await sql<{
    id: string;
    organization_id: string;
    limits: unknown;
  }>`
    select id, organization_id, settings -> 'sandboxResources' as limits
    from projects
    where settings ? 'sandboxResources'
    order by id
    for update
  `.execute(db);
  if (projects.length === 0) return;

  // One statement without row locks, so one snapshot of the policies, the
  // import's mark and the installation's rows: the import writes its rows
  // and its mark in one transaction, and a policy and a setting saved one
  // after the other are seen together or not at all. No lock: a request of
  // the previous version locks an organization row, then a project row
  // (PATCH /api/projects/:id/access); locking the organization here, after
  // the projects, could deadlock it.
  const { rows: snapshot } = await sql<{
    imported: boolean;
    settings: unknown;
    organizations: unknown;
  }>`
    select
      exists (select 1 from installation_settings_imports where area = 'sandboxes') as imported,
      coalesce(
        (select jsonb_agg(jsonb_build_object('key', key, 'value', value, 'source', source))
          from installation_settings
          where key in (${SETTING_KEYS.cpus}, ${SETTING_KEYS.memoryBytes})),
        '[]'::jsonb
      ) as settings,
      coalesce(
        (select jsonb_agg(jsonb_build_object('id', id, 'policy', policy)) from organizations),
        '[]'::jsonb
      ) as organizations
  `.execute(db);
  const organizations = (
    Array.isArray(snapshot[0]?.organizations) ? snapshot[0].organizations : []
  ) as { id: string; policy: unknown }[];
  const imported = snapshot[0]?.imported === true;
  const settings = (Array.isArray(snapshot[0]?.settings) ? snapshot[0].settings : []) as {
    key: string;
    value: unknown;
    source: string;
  }[];
  const rows = new Map(settings.map(({ key, value, source }) => [key, { value, source }]));
  const installation = Object.fromEntries(
    RESOURCES.map((resource) => [resource, installationStart(resource, imported, rows)]),
  ) as Record<Resource, number>;
  const policies = new Map(organizations.map(({ id, policy }) => [id, record(policy)]));

  for (const project of projects) {
    const own = record(record(policies.get(project.organization_id)?.sandboxResources)?.default);
    const seed = Object.fromEntries(
      RESOURCES.map((resource) => [resource, positive(own?.[resource]) ?? installation[resource]]),
    ) as Record<Resource, number>;
    const size = projectStartingSize(record(project.limits) ?? {}, seed);
    await (
      Object.keys(size).length === 0
        ? sql`update projects set settings = settings - 'sandboxResources' where id = ${project.id}`
        : sql`update projects
          set settings = jsonb_set(settings, '{sandboxResources}', ${JSON.stringify({ default: size })}::jsonb)
          where id = ${project.id}`
    ).execute(db);
  }
}
