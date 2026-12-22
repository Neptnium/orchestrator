import { randomUUID } from 'node:crypto';
import type { Me, PolicySettings } from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Db, createDatabase } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as migration from '../src/db/migrations/0938-merge-instance-policy.js';
import { createTestDatabase, waitForSandboxStart } from './harness.js';
import {
  createSession,
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const NAME = '0938-merge-instance-policy';
const GIB = 1024 ** 3;

describe('the migration', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let db: Db;

  /** A database migrated up to the migration before the fold. */
  async function before(): Promise<void> {
    database = await createTestDatabase();
    db = createDatabase(database.url);
    const migrations = await migrationProvider.getMigrations();
    expect(Object.keys(migrations)).toContain(NAME);
    const earlier = Object.fromEntries(Object.entries(migrations).filter(([name]) => name < NAME));
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
  }

  afterEach(async () => {
    await db.destroy();
    await database.drop();
  });

  const stored = async () =>
    (await sql<{ policy: unknown }>`select policy from organizations`.execute(db)).rows.map(
      ({ policy }) => policy,
    );
  const defaults = async () =>
    (await sql<{ policy: unknown }>`select policy from instance_policy_defaults`.execute(db))
      .rows[0]?.policy;

  async function seed(instance: unknown, organization: unknown): Promise<void> {
    await sql`update instance_policy_defaults set policy = ${JSON.stringify(instance)}::jsonb`.execute(
      db,
    );
    await sql`
      insert into organizations (id, name, slug, is_default, policy)
      values (${randomUUID()}, 'Acme', 'acme', true, ${JSON.stringify(organization)}::jsonb)
    `.execute(db);
  }

  it('writes the stricter value of each field to the organization and keeps the old table', async () => {
    await before();
    const instance = {
      allowedAgents: ['claude-code', 'codex'],
      maxApprovalMode: 'auto',
      requireRestrictedEgress: true,
      allowedExtraHosts: ['*.example.com'],
      sandboxResources: {
        default: { cpus: 2, memoryBytes: 2 * GIB },
        approvalMax: { cpus: 8, memoryBytes: 8 * GIB },
        pidsLimit: 512,
      },
      sandboxConcurrency: { perUser: 5 },
      allowDockerfileBuilds: false,
      approvalsToMerge: 1,
    };
    const team = randomUUID();
    await seed(instance, {
      allowedAgents: ['codex', 'fake'],
      maxApprovalMode: 'approve_for_me',
      allowedExtraHosts: ['pkgs.example.com', 'other.test'],
      sandboxResources: { default: { cpus: 1 }, pidsLimit: 1024 },
      sandboxConcurrency: { perUser: 9, perProject: 2 },
      allowDockerfileBuilds: true,
      approvalsToMerge: 0,
      teamApprovalsToMerge: { [team]: 2 },
    });
    await migration.up(db);
    expect(await stored()).toEqual([
      {
        allowedAgents: ['codex'],
        maxApprovalMode: 'approve_for_me',
        requireRestrictedEgress: true,
        allowedExtraHosts: ['pkgs.example.com'],
        sandboxResources: {
          default: { cpus: 1, memoryBytes: 2 * GIB },
          // The instance default stood in for the automatic maximum: written out.
          autoApproveMax: { cpus: 2, memoryBytes: 2 * GIB },
          approvalMax: { cpus: 8, memoryBytes: 8 * GIB },
          pidsLimit: 512,
        },
        sandboxConcurrency: { perUser: 5, perProject: 2 },
        allowDockerfileBuilds: false,
        approvalsToMerge: 1,
        teamApprovalsToMerge: { [team]: 2 },
      },
    ]);
    // Read-only from now on: a server of the previous version still finds it.
    expect(await defaults()).toEqual(instance);
    // Running it again changes nothing.
    await migration.up(db);
    expect((await stored())[0]).toMatchObject({ allowedAgents: ['codex'], approvalsToMerge: 1 });
  });

  it('stops with instructions when the two host lists share more rules than a policy holds', async () => {
    await before();
    // Each list has a wildcard that covers the 99 hosts of the other: 198 shared rules.
    const hosts = (domain: string) =>
      Array.from({ length: 99 }, (_, i) => `h${String(i)}.${domain}`);
    const organization = { allowedExtraHosts: ['*.b.test', ...hosts('a.test')] };
    await seed({ allowedExtraHosts: ['*.a.test', ...hosts('b.test')] }, organization);
    // A server of the previous version reads at most 100 rules: writing 198
    // would break its policy reads during a rolling update.
    await expect(migration.up(db)).rejects.toThrow(
      'The instance and organization extra-host allowlists share 198 rules, and a policy holds 100. ' +
        'Start the previous version, shorten one of the two lists in Settings, then upgrade again.',
    );
    expect(await stored()).toEqual([organization]);
  });

  it('folds two host lists that share exactly as many rules as a policy holds', async () => {
    await before();
    const hosts = Array.from({ length: 99 }, (_, i) => `h${String(i)}.b.test`);
    await seed(
      { allowedExtraHosts: ['*.a.test', ...hosts] },
      { allowedExtraHosts: ['*.b.test', 'x.a.test'] },
    );
    await migration.up(db);
    const [policy] = (await stored()) as { allowedExtraHosts: string[] }[];
    expect(policy?.allowedExtraHosts).toHaveLength(100);
  });

  it('leaves an organization alone when the instance has no defaults', async () => {
    await before();
    const organization = { allowedAgents: ['codex'], laterField: { kept: true } };
    await seed({}, organization);
    await migration.up(db);
    expect(await stored()).toEqual([organization]);
  });

  it('does nothing before the first organization exists', async () => {
    await before();
    await sql`update instance_policy_defaults set policy = '{"approvalsToMerge":2}'::jsonb`.execute(
      db,
    );
    await migration.up(db);
    expect(await stored()).toEqual([]);
  });
});

describe('one policy layer', () => {
  let test: SettingsTestServer;
  let organization: string;
  const policies = () => `/api/organizations/${organization}/policies`;
  const ALIAS = '/api/settings/policy-defaults';

  beforeAll(async () => {
    test = await startSettingsServer({
      ORCH_SANDBOX_CPUS: '2',
      ORCH_SANDBOX_MEMORY_MB: '2048',
      ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 4, memoryBytes: 8 * GIB }),
    });
    organization = (await test.api.json<Me>('GET', '/api/auth/me')).currentOrganization?.id ?? '';
  });

  afterEach(async () => {
    await test.api.json('PUT', policies(), {});
  });

  afterAll(async () => {
    await stopSettingsServer(test);
  });

  it('accepts 4 vCPU as the automatic maximum when the installation ceiling is 4 vCPU', async () => {
    // What started this work: the organization's value used to be refused
    // as "above the instance value of 2 vCPU", the instance default.
    const saved = await test.api.json<PolicySettings>('PUT', policies(), {
      sandboxResources: { autoApproveMax: { cpus: 4 } },
    });
    expect(saved.policy.sandboxResources).toEqual({ autoApproveMax: { cpus: 4 } });
    expect(saved.instanceDefaults).toEqual({});
    expect(saved.sandboxResourceBounds).toEqual({
      ceiling: { cpus: 4, memoryBytes: 8 * GIB },
      inherited: {
        default: { cpus: 2, memoryBytes: 2 * GIB },
        autoApproveMax: { cpus: 2, memoryBytes: 2 * GIB },
        approvalMax: { cpus: 4, memoryBytes: 8 * GIB },
      },
    });
  });

  it('refuses a tier above the installation ceiling and names it', async () => {
    const response = await test.api.request('PUT', policies(), {
      sandboxResources: { autoApproveMax: { cpus: 5 }, approvalMax: { cpus: 6 } },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'sandbox_resource_tier_above_bound',
      message:
        'The automatic approval maximum CPU (5 vCPU) is above the installation ceiling (4 vCPU). ' +
        'The approval maximum CPU (6 vCPU) is above the installation ceiling (4 vCPU).',
    });
  });

  it("lets the organization raise the default, which was the instance layer's to set", async () => {
    const saved = await test.api.json<PolicySettings>('PUT', policies(), {
      sandboxResources: { default: { cpus: 3, memoryBytes: 4 * GIB } },
    });
    expect(saved.policy.sandboxResources?.default).toEqual({ cpus: 3, memoryBytes: 4 * GIB });
  });

  it('answers the former instance defaults route with the organization policy', async () => {
    const team = randomUUID();
    await test.db
      .insertInto('teams')
      .values({ id: team, organization_id: organization, name: 'Core' })
      .execute();
    await test.api.json('PUT', policies(), {
      approvalsToMerge: 1,
      teamApprovalsToMerge: { [team]: 2 },
    });
    // The alias never carried the team approvals: it does not send what its
    // own PUT refuses, so a script can read, change one field and write back.
    const read = await test.api.json<PolicySettings>('GET', ALIAS);
    expect(read.policy).toEqual({ approvalsToMerge: 1 });
    const written = await test.api.json<PolicySettings>('PUT', ALIAS, {
      ...read.policy,
      maxApprovalMode: 'auto',
    });
    expect(written.policy).toEqual({ approvalsToMerge: 1, maxApprovalMode: 'auto' });
    // The write replaced the organization's policy and kept its team approvals.
    expect((await test.api.json<PolicySettings>('GET', policies())).policy).toEqual({
      approvalsToMerge: 1,
      maxApprovalMode: 'auto',
      teamApprovalsToMerge: { [team]: 2 },
    });
    expect(
      (await test.api.request('PUT', ALIAS, { teamApprovalsToMerge: { [team]: 3 } })).status,
    ).toBe(400);
    // Only an instance administrator, as before.
    expect((await test.other.request('PUT', ALIAS, {})).status).toBe(403);
    // The old table is neither read nor written.
    expect(
      (await sql<{ policy: unknown }>`select policy from instance_policy_defaults`.execute(test.db))
        .rows,
    ).toEqual([{ policy: {} }]);
    await test.db.deleteFrom('teams').where('id', '=', team).execute();
  });

  it('keeps the anonymous artifact links setting for an organization owner, through the alias too', async () => {
    await test.api.json('PUT', policies(), { allowAnonymousArtifactLinks: false });
    // An instance administrator who is an admin of the organization, not an owner.
    const other = await test.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'other@example.com')
      .executeTakeFirstOrThrow();
    const membership = await test.db
      .selectFrom('organization_members')
      .select('role')
      .where('user_id', '=', other.id)
      .executeTakeFirstOrThrow();
    const become = async (role: typeof membership.role, instanceAdmin: boolean) => {
      await test.db
        .updateTable('organization_members')
        .set({ role })
        .where('user_id', '=', other.id)
        .execute();
      await test.db
        .updateTable('users')
        .set({ instance_admin: instanceAdmin })
        .where('id', '=', other.id)
        .execute();
    };
    await become('admin', true);
    try {
      const reopened = await test.other.request('PUT', ALIAS, {
        allowAnonymousArtifactLinks: true,
      });
      expect(reopened.status).toBe(403);
      expect(await reopened.json()).toMatchObject({
        code: 'anonymous_artifact_policy_owner_required',
      });
      // Leaving the field out keeps the owner's choice instead of clearing it.
      const kept = await test.other.json<PolicySettings>('PUT', ALIAS, { maxApprovalMode: 'auto' });
      expect(kept.policy).toEqual({ maxApprovalMode: 'auto', allowAnonymousArtifactLinks: false });
      // An owner changes it through either route.
      const owner = await test.api.json<PolicySettings>('PUT', ALIAS, {
        allowAnonymousArtifactLinks: true,
      });
      expect(owner.policy).toEqual({ allowAnonymousArtifactLinks: true });
    } finally {
      await become(membership.role, false);
    }
  });

  it('applies the policy to a session without a project', async () => {
    await test.api.json('PUT', policies(), { allowedAgents: ['claude-code'] });
    const response = await test.api.request('POST', '/api/sessions', {
      name: 'task',
      driver: 'fake',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: 'policy_violation',
      violations: [{ scope: 'organization', policy: 'allowedAgents' }],
    });
    await test.api.json('PUT', policies(), {});
    expect((await createSession(test.api, { driver: 'fake' })).id).toEqual(expect.any(String));
  });

  it('gives a session without a project the sandbox size, isolation and egress rule of the policy', async () => {
    // Such a session used to follow the instance defaults only. There is one
    // organization per installation, and its policy is the one layer left.
    await test.api.json('PUT', policies(), {
      requireHardenedSandbox: true,
      sandboxResources: { default: { cpus: 1, memoryBytes: GIB }, pidsLimit: 128 },
    });
    const session = await createSession(test.api, { driver: 'fake' });
    expect(session.projectId).toBeNull();
    await waitForSandboxStart(test.api, session.id);
    expect(test.provider.specs.get(session.sandboxId ?? '')).toMatchObject({
      profile: 'hardened',
      resources: { cpus: 1, memoryBytes: GIB, pidsLimit: 128 },
    });

    // This server has open egress: a policy that requires restricted egress
    // refuses the next session, with or without a project.
    await test.api.json('PUT', policies(), { requireRestrictedEgress: true });
    const refused = await test.api.request('POST', '/api/sessions', {
      name: 'task',
      driver: 'fake',
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      code: 'policy_violation',
      violations: [{ scope: 'organization', policy: 'requireRestrictedEgress' }],
    });
  });
});
