import { randomUUID } from 'node:crypto';
import { ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID } from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it, vi } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

it('keeps the oldest organization, preserves project data, and enforces membership', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const kept = randomUUID();
  const dropped = randomUUID();
  const owner = randomUUID();
  const upgraded = randomUUID();
  const detached = randomUUID();
  const project = randomUUID();
  const session = randomUUID();
  const webhook = randomUUID();
  const issuance = randomUUID();
  try {
    const migrations = await migrationProvider.getMigrations();
    const earlier = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => !name.endsWith('-single-organization')),
    );
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    await sql`
      insert into organizations (id, name, slug, is_default, created_at, policy) values
        (${kept}, 'Oldest', 'oldest', false, now() - interval '1 day', '{"maxApprovalMode":"approve_for_me"}'),
        (${dropped}, 'Newer', 'newer', true, now(), '{"requireRestrictedEgress":true}')
    `.execute(db);
    await sql`
      insert into users (id, email, current_organization_id) values
        (${owner}, 'owner@example.test', ${kept}),
        (${upgraded}, 'admin@example.test', ${dropped}),
        (${detached}, 'detached@example.test', null)
    `.execute(db);
    await db
      .insertInto('organization_members')
      .values([
        { organization_id: kept, user_id: owner, role: 'owner' },
        { organization_id: kept, user_id: upgraded, role: 'viewer' },
        { organization_id: dropped, user_id: upgraded, role: 'admin' },
      ])
      .execute();
    await db
      .insertInto('projects')
      .values({
        id: project,
        organization_id: dropped,
        owner_id: upgraded,
        name: 'Moved project',
        repo_url: 'https://example.test/team/project.git',
        default_branch: 'main',
        branch_prefix: 'agent',
        color: '#000000',
        initial: 'M',
      })
      .execute();
    await db
      .insertInto('sessions')
      .values({
        id: session,
        project_id: project,
        owner_id: upgraded,
        name: 'Session',
        driver: 'fake',
        status: 'stopped',
      })
      .execute();
    await sql`
      insert into project_webhooks (id, project_id, origin, events, allow_private, sealed_config, key_id)
      values (${webhook}, ${project}, 'https://example.test', '{}', false, ''::bytea, 'fixture')
    `.execute(db);
    await db
      .insertInto('git_credential_issuances')
      .values({
        id: issuance,
        request_id: randomUUID(),
        session_id: session,
        sandbox_id: randomUUID(),
        owner_id: upgraded,
        project_id: project,
        organization_id: dropped,
        git_host: 'gitlab',
        connection_id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        repository: 'team/project',
        canonical_repository: 'team/project',
        operation: 'fetch',
        access: 'read',
        fresh: false,
        outcome: 'issued',
        provider_token_id: '1',
        provider_token_kind: 'project_access_token',
        provider_project_id: '42',
        provider_expires_at: sql<Date>`now() + interval '1 hour'`,
      })
      .execute();
    await db.insertInto('repository_grant_migration').values({ project_id: project }).execute();
    await db
      .insertInto('repository_grants')
      .values({
        id: randomUUID(),
        organization_id: dropped,
        connection_id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        connection_identity: 'fixture',
        pattern: 'team/project',
      })
      .execute();
    await sql`
      create table fixture_organization_settings (
        organization_id uuid primary key references organizations on delete cascade
      )
    `.execute(db);
    await sql`insert into fixture_organization_settings values (${kept}), (${dropped})`.execute(db);

    expect(await migrateToLatest(db)).toEqual([expect.stringMatching(/-single-organization$/)]);
    expect(await db.selectFrom('organizations').selectAll().execute()).toMatchObject([
      {
        id: kept,
        name: 'Oldest',
        slug: 'oldest',
        is_default: true,
        policy: { maxApprovalMode: 'approve_for_me' },
      },
    ]);
    expect(
      await db
        .selectFrom('organization_members')
        .select(['organization_id', 'user_id', 'role'])
        .execute(),
    ).toEqual(
      expect.arrayContaining([
        { organization_id: kept, user_id: owner, role: 'owner' },
        { organization_id: kept, user_id: upgraded, role: 'admin' },
        { organization_id: kept, user_id: detached, role: 'member' },
      ]),
    );
    expect(await db.selectFrom('projects').select(['id', 'organization_id']).execute()).toEqual([
      { id: project, organization_id: kept },
    ]);
    expect(await db.selectFrom('sessions').select(['id', 'project_id']).execute()).toEqual([
      { id: session, project_id: project },
    ]);
    expect(
      await db
        .selectFrom('git_credential_issuances')
        .select(['project_id', 'organization_id', 'provider_token_id', 'revocation_settled_at'])
        .where('id', '=', issuance)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      project_id: project,
      organization_id: kept,
      provider_token_id: '1',
      revocation_settled_at: null,
    });
    expect((await sql`select id, project_id from project_webhooks`.execute(db)).rows).toEqual([
      { id: webhook, project_id: project },
    ]);
    expect((await sql`select * from fixture_organization_settings`.execute(db)).rows).toEqual([
      { organization_id: kept },
    ]);
    expect(await db.selectFrom('repository_grants').select('id').execute()).toEqual([]);
    expect(
      await db.selectFrom('repository_grant_migration').select('project_id').execute(),
    ).toEqual([]);
    expect(warning).toHaveBeenCalledWith('Single organization migration discarded configuration', {
      keptOrganizationId: kept,
      droppedOrganizationIds: [dropped],
      discardedRows: { repository_grants: 1, fixture_organization_settings: 1 },
      discardedRepositoryGrantBackfills: 1,
    });

    await expect(
      db
        .insertInto('organizations')
        .values({
          id: randomUUID(),
          name: 'Second',
          slug: 'second',
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      db.deleteFrom('organizations').where('id', '=', kept).execute(),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.deleteFrom('organization_members').where('user_id', '=', detached).execute(),
    ).rejects.toMatchObject({ code: '23503' });

    const provisioned = randomUUID();
    await db
      .insertInto('users')
      .values({ id: provisioned, email: 'provisioned@example.test', password_hash: null })
      .execute();
    expect(
      await db
        .selectFrom('organization_members')
        .select(['organization_id', 'role'])
        .where('user_id', '=', provisioned)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      organization_id: kept,
      role: 'member',
    });
  } finally {
    warning.mockRestore();
    await db.destroy();
    await database.drop();
  }
});
