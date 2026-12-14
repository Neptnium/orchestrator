import { randomUUID } from 'node:crypto';
import { ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID } from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it, vi } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { effectiveEnvironment } from '../src/environment/environment-store.js';
import { createTestDatabase } from './harness.js';

it('keeps the oldest organization, preserves project data, and enforces membership', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const kept = randomUUID();
  const dropped = randomUUID();
  const erased = randomUUID();
  const owner = randomUUID();
  const droppedOwner = randomUUID();
  const upgraded = randomUUID();
  const detached = randomUUID();
  const discardedErasureDeadline = new Date('2026-12-20T12:00:00Z');
  const project = randomUUID();
  const sandbox = randomUUID();
  const session = randomUUID();
  const attachment = randomUUID();
  const agent = randomUUID();
  const continuation = randomUUID();
  const wakeAttempt = randomUUID();
  const retainedExport = randomUUID();
  const discardedExport = randomUUID();
  const personalExport = randomUUID();
  const keptSamlProviders = [randomUUID(), randomUUID()].sort();
  const webhook = randomUUID();
  const issuance = randomUUID();
  try {
    const singleOrganization = '0054-single-organization';
    const migrations = await migrationProvider.getMigrations();
    const earlier = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name < singleOrganization),
    );
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    await sql`
      insert into organizations (id, name, slug, is_default, created_at, policy, retention, delete_at) values
        (${kept}, 'Oldest', 'oldest', false, now() - interval '1 day', '{"maxApprovalMode":"approve_for_me"}',
         '{"sessions":30}', now()),
        (${dropped}, 'Newer', 'newer', true, now(), '{"requireRestrictedEgress":true}',
         '{"sessions":7}', ${discardedErasureDeadline})
    `.execute(db);
    await sql`
      insert into users (id, email, current_organization_id) values
        (${owner}, 'owner@example.test', ${kept}),
        (${droppedOwner}, 'other-owner@example.test', ${dropped}),
        (${upgraded}, 'admin@example.test', ${dropped}),
        (${detached}, 'detached@example.test', null)
    `.execute(db);
    await db
      .insertInto('organization_members')
      .values([
        { organization_id: kept, user_id: owner, role: 'owner' },
        { organization_id: kept, user_id: upgraded, role: 'viewer' },
        { organization_id: dropped, user_id: upgraded, role: 'admin' },
        { organization_id: dropped, user_id: owner, role: 'member' },
        { organization_id: dropped, user_id: droppedOwner, role: 'owner' },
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
        visibility: 'private',
      })
      .execute();
    await sql`insert into project_members (project_id, organization_id, user_id, added_by)
      values (${project}, ${dropped}, ${owner}, ${upgraded})`.execute(db);
    await sql`insert into sandboxes (id, owner_id, status, provider, image, organization_id,
      preview_ports, idle_activity_at, wake_attempt_id)
      values (${sandbox}, ${upgraded}, 'stopped', 'stub', 'fixture', ${dropped}, '{3000}', now(), ${wakeAttempt})`.execute(
      db,
    );
    await db
      .insertInto('sessions')
      .values({
        id: session,
        project_id: project,
        owner_id: upgraded,
        name: 'Session',
        driver: 'fake',
        status: 'stopped',
        sandbox_id: sandbox,
        model_gateway_api: 'openai',
        codex_gateway_only: true,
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
    await db
      .insertInto('saml_providers')
      .values(
        [
          ...keptSamlProviders.map((id) => ({ id, organization_id: kept })),
          { id: randomUUID(), organization_id: dropped },
          { id: randomUUID(), organization_id: null },
        ].map((provider) => ({
          ...provider,
          slug: provider.id,
          display_name: 'Fixture provider',
          issuer: 'https://identity.example.test',
          entry_point: 'https://identity.example.test/saml',
          certificates: [],
          allowed_domains: [],
          email_attribute: 'email',
          revision: randomUUID(),
        })),
      )
      .execute();
    await sql`insert into organization_secrets (organization_id, name, value_length, reference) values
      (${kept}, 'SHARED', 0, '{"provider":"vault","path":"survivor","key":"field"}'),
      (${dropped}, 'SHARED', 0, '{"provider":"vault","path":"original","key":"field"}')`.execute(
      db,
    );
    await sql`insert into project_environment (project_id, name, value_length, reference) values
      (${project}, 'EXTERNAL', 0, '{"provider":"vault","path":"external","key":"field"}')`.execute(
      db,
    );
    await sql`insert into project_environment (project_id, name, value_length, value_encrypted, key_id)
      values (${project}, 'LOCAL', 1, decode('01', 'hex'), 'fixture')`.execute(db);
    await sql`insert into sandbox_environment_redactions
      (sandbox_id, project_id, name, fingerprint, value_encrypted, key_id, seal_scope)
      values (${sandbox}, ${project}, 'SHARED', 'fixture', decode('01', 'hex'), 'fixture', ${`organization:${dropped}`})`.execute(
      db,
    );
    await sql`insert into attachments
      (id, owner_id, blob_owner_id, name, size, media_type, sha256, state)
      values (${attachment}, ${owner}, ${owner}, 'fixture', 1, 'text/plain', ${'a'.repeat(64)}, 'ready')`.execute(
      db,
    );
    await sql`insert into attachment_organization_usage (attachment_id, organization_id, last_used_at)
      values (${attachment}, ${kept}, '2026-12-01T00:00:00Z'), (${attachment}, ${dropped}, '2026-12-02T00:00:00Z')`.execute(
      db,
    );
    await sql`insert into usage_reports (user_id, driver, meters, session_id, project_id, reported_at, seq)
      values (${upgraded}, 'fake', '[]', ${session}, ${project}, now(), 1)`.execute(db);
    await sql`insert into usage_model_requests
      (user_id, session_id, api, operation, outcome, started_at, finished_at)
      values (${upgraded}, ${session}, 'openai', 'responses', 'completed', now(), now())`.execute(
      db,
    );
    await sql`insert into data_exports (id, user_id, organization_id, account_project_ids) values
      (${retainedExport}, ${owner}, ${kept}, null), (${discardedExport}, ${upgraded}, ${dropped}, null),
      (${personalExport}, ${upgraded}, null, array[${project}::uuid])`.execute(db);
    await sql`insert into data_export_chunks (export_id, seq, bytes) values
      (${retainedExport}, 0, decode('01', 'hex')), (${discardedExport}, 0, decode('01', 'hex'))`.execute(
      db,
    );
    await sql`insert into budget_limits (organization_id, scope, scope_id, project_id, member_id, settings) values
      (${kept}, 'organization', ${kept}, null, null, '{"monthlyTokens":100}'),
      (${dropped}, 'organization', ${dropped}, null, null, '{"monthlyTokens":200}'),
      (${dropped}, 'project', ${project}, ${project}, null, '{"monthlyTokens":300}'),
      (${dropped}, 'member', ${upgraded}, null, ${upgraded}, '{"monthlyTokens":400}')`.execute(db);
    await sql`insert into budget_usage_daily values
      ('2026-12-01', ${kept}, ${project}, ${upgraded}, 1, 2, 3, 4),
      ('2026-12-01', ${dropped}, ${project}, ${upgraded}, 4, 3, 2, 1),
      ('2026-12-01', null, null, ${upgraded}, 1, 1, 1, 1),
      ('2026-12-01', ${erased}, ${project}, ${upgraded}, 100, 100, 100, 100)`.execute(db);
    await sql`insert into lifecycle_audit_retention values (${erased}, 7)`.execute(db);
    await sql`insert into budget_usage_rollups values
      ('month', '2026-12-01', ${kept}, 'organization', ${kept}, 1, 2, 3, 4),
      ('month', '2026-12-01', ${dropped}, 'organization', ${dropped}, 4, 3, 2, 1),
      ('day', '2026-12-01', ${dropped}, 'project', ${project}, 4, 3, 2, 1)`.execute(db);
    await sql`insert into budget_usage_pending values
      ('2026-12-01', ${kept}), ('2026-12-01', ${dropped}), ('2026-12-01', null)`.execute(db);
    await sql`insert into agent_accounts (id, user_id, agent, provider, kind, label, sealed, key_id, is_default)
      values (${agent}, ${upgraded}, 'opencode', 'openai', 'api_key', 'fixture', decode('01', 'hex'), 'fixture', true)`.execute(
      db,
    );
    await sql`insert into auth_sessions (token_hash, user_id, expires_at)
      values ('fixture', ${upgraded}, now() + interval '1 hour')`.execute(db);
    await sql`insert into preview_grants
      (id, login_hash, session_id, sandbox_id, generation, port, origin, app_origin, expires_at)
      values ('fixture', 'fixture', ${session}, ${sandbox}, 1, 3000,
        'https://preview.example.test', 'https://app.example.test', now() + interval '1 hour')`.execute(
      db,
    );
    await sql`insert into session_continuations (source_id, id, command_id, start_seq, note, status)
      values (${session}, ${continuation}, ${randomUUID()}, 1, 'Fixture note', 'draft')`.execute(
      db,
    );

    expect((await migrateToLatest(db)).slice(0, 3)).toEqual([
      singleOrganization,
      '0055-agent-accounts',
      '0056-git-tokens',
    ]);
    expect(await db.selectFrom('organizations').selectAll().execute()).toMatchObject([
      {
        id: kept,
        name: 'Oldest',
        slug: 'oldest',
        is_default: true,
        policy: { maxApprovalMode: 'approve_for_me' },
        retention: { sessions: 30 },
        delete_at: null,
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
        { organization_id: kept, user_id: droppedOwner, role: 'owner' },
        { organization_id: kept, user_id: upgraded, role: 'admin' },
        { organization_id: kept, user_id: detached, role: 'member' },
      ]),
    );
    expect(
      await db.selectFrom('projects').select(['id', 'organization_id', 'visibility']).execute(),
    ).toEqual([{ id: project, organization_id: kept, visibility: 'private' }]);
    expect(
      await db
        .selectFrom('sessions')
        .select(['id', 'project_id', 'model_gateway_api', 'codex_gateway_only'])
        .execute(),
    ).toEqual([
      { id: session, project_id: project, model_gateway_api: 'openai', codex_gateway_only: true },
    ]);
    expect(
      await db
        .selectFrom('project_members')
        .select(['project_id', 'organization_id', 'user_id', 'added_by'])
        .execute(),
    ).toEqual(
      expect.arrayContaining([
        { project_id: project, organization_id: kept, user_id: owner, added_by: upgraded },
        { project_id: project, organization_id: kept, user_id: upgraded, added_by: null },
      ]),
    );
    const movedSandbox = await db
      .selectFrom('sandboxes')
      .select(['id', 'organization_id', 'preview_ports', 'idle_activity_at', 'wake_attempt_id'])
      .executeTakeFirstOrThrow();
    expect(movedSandbox.idle_activity_at).toBeInstanceOf(Date);
    expect(movedSandbox).toMatchObject({
      id: sandbox,
      organization_id: kept,
      preview_ports: [3000],
      wake_attempt_id: wakeAttempt,
    });
    expect((await effectiveEnvironment(db, project)).map(({ name }) => name)).toEqual(['LOCAL']);
    expect(
      await db
        .selectFrom('organization_secrets')
        .select(['organization_id', 'name', 'reference'])
        .execute(),
    ).toEqual([
      {
        organization_id: kept,
        name: 'SHARED',
        reference: { provider: 'vault', path: 'survivor', key: 'field' },
      },
    ]);
    expect(
      await db.selectFrom('sandbox_environment_redactions').select('seal_scope').execute(),
    ).toEqual([{ seal_scope: `organization:${dropped}` }]);
    expect(await db.selectFrom('attachment_organization_usage').selectAll().execute()).toEqual([
      { attachment_id: attachment, organization_id: kept, last_used_at: new Date('2026-12-02') },
    ]);
    expect(
      await db.selectFrom('usage_reports').select(['organization_id', 'project_id']).execute(),
    ).toEqual([{ organization_id: kept, project_id: project }]);
    expect(
      await db
        .selectFrom('usage_model_requests')
        .select(['organization_id', 'session_id'])
        .execute(),
    ).toEqual([{ organization_id: kept, session_id: session }]);
    expect(
      await db
        .selectFrom('data_exports')
        .select(['id', 'organization_id', 'account_project_ids'])
        .orderBy('organization_id')
        .execute(),
    ).toEqual([
      { id: retainedExport, organization_id: kept, account_project_ids: null },
      { id: personalExport, organization_id: null, account_project_ids: [project] },
    ]);
    expect(await db.selectFrom('data_export_chunks').select('export_id').execute()).toEqual([
      { export_id: retainedExport },
    ]);
    expect(
      (
        await sql`select organization_id, scope, scope_id, settings from budget_limits order by scope`.execute(
          db,
        )
      ).rows,
    ).toEqual([
      {
        organization_id: kept,
        scope: 'organization',
        scope_id: kept,
        settings: { monthlyTokens: 100 },
      },
      {
        organization_id: kept,
        scope: 'project',
        scope_id: project,
        settings: { monthlyTokens: 300 },
      },
    ]);
    expect(
      (
        await sql`select organization_id, project_id, user_id, input_tokens::int, output_tokens::int,
      turns::int, requests::int from budget_usage_daily
      where organization_id is distinct from ${erased} order by organization_id`.execute(db)
      ).rows,
    ).toEqual([
      {
        organization_id: kept,
        project_id: project,
        user_id: upgraded,
        input_tokens: 5,
        output_tokens: 5,
        turns: 5,
        requests: 5,
      },
      {
        organization_id: null,
        project_id: null,
        user_id: upgraded,
        input_tokens: 1,
        output_tokens: 1,
        turns: 1,
        requests: 1,
      },
    ]);
    expect(
      (
        await sql`select organization_id, scope, scope_id, input_tokens::int, output_tokens::int,
      turns::int, requests::int from budget_usage_rollups order by scope`.execute(db)
      ).rows,
    ).toEqual([
      {
        organization_id: kept,
        scope: 'organization',
        scope_id: kept,
        input_tokens: 5,
        output_tokens: 5,
        turns: 5,
        requests: 5,
      },
      {
        organization_id: kept,
        scope: 'project',
        scope_id: project,
        input_tokens: 4,
        output_tokens: 3,
        turns: 2,
        requests: 1,
      },
    ]);
    expect(
      (
        await sql`select organization_id from budget_usage_pending order by organization_id`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ organization_id: kept }, { organization_id: null }]);
    expect(
      (
        await sql`select organization_id, input_tokens::int from budget_usage_daily
      where organization_id = ${erased}`.execute(db)
      ).rows,
    ).toEqual([{ organization_id: erased, input_tokens: 100 }]);
    expect(
      (await sql`select organization_id, days from lifecycle_audit_retention`.execute(db)).rows,
    ).toEqual([{ organization_id: erased, days: 7 }]);
    expect(
      await db.selectFrom('agent_accounts').select(['id', 'user_id', 'provider']).execute(),
    ).toEqual([{ id: agent, user_id: upgraded, provider: 'openai' }]);
    expect(await db.selectFrom('agent_account_defaults').selectAll().execute()).toEqual([
      { user_id: upgraded, agent: 'opencode', provider: 'openai', account_id: agent },
    ]);
    expect(
      (await sql`select session_id, sandbox_id, port from preview_grants`.execute(db)).rows,
    ).toEqual([{ session_id: session, sandbox_id: sandbox, port: 3000 }]);
    expect(
      (await sql`select id, source_id, note from session_continuations`.execute(db)).rows,
    ).toEqual([{ id: continuation, source_id: session, note: 'Fixture note' }]);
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
      discardedRows: {
        budget_limits: 2,
        data_exports: 1,
        fixture_organization_settings: 1,
        organization_secrets: 1,
        repository_grants: 1,
        saml_providers: 1,
      },
      discardedRepositoryGrantBackfills: 1,
      removedSecretReferences: [
        { projectId: project, name: 'EXTERNAL' },
        { projectId: project, name: 'SHARED' },
      ],
      clearedDeletionDeadline: true,
      discardedErasureDeadlines: [
        { organizationId: dropped, deadline: discardedErasureDeadline.toISOString() },
      ],
    });
    expect(warning).toHaveBeenCalledWith(
      'Single organization migration expands scoped SAML sign-in access',
      { organizationId: kept, providerIds: keptSamlProviders, addedMemberCount: 2 },
    );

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
