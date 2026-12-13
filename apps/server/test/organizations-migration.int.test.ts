import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  DEFAULT_ORGANIZATION_NAME,
  DEFAULT_ORGANIZATION_SLUG,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type Me,
  type Project,
  type RepositoryGrant,
} from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { FakeGitHub } from './fake-github.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

it('migrates existing accounts and projects once and seeds only their repository grants', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const github = await FakeGitHub.start({ webOrigin: 'https://github.example' });
  const config = testConfig(database.url, {
    ORCH_GITHUB_APP_ID: github.appId,
    ORCH_GITHUB_APP_PRIVATE_KEY: github.privateKeyPem.trim().replaceAll('\n', '\\n'),
    ORCH_GITHUB_API_URL: github.url,
    ORCH_GITHUB_HOST: 'github.example',
  });
  const sandboxes = new StubSandboxProvider();
  let releaseCanonical = (): void => undefined;
  const canonicalReply = new Promise<void>((resolve) => {
    releaseCanonical = resolve;
  });
  try {
    github.addInstallation({ account: 'acme' });
    github.addRepository({ owner: 'acme', name: 'Existing' });
    github.addRepository({ owner: 'acme', name: 'Other' });
    github.failNext({
      method: 'GET',
      path: /\/repos\/acme\/old\/installation$/i,
      status: 301,
      headers: { location: '/repos/acme/Existing/installation' },
    });
    github.failNext({
      method: 'GET',
      path: /\/repos\/acme\/old$/i,
      waitFor: canonicalReply,
      status: 301,
      headers: { location: '/repos/acme/Existing' },
    });

    const name = '0039-organizations';
    const migrations = await migrationProvider.getMigrations();
    expect(migrations[name]).toBeDefined();
    const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
    const prior = new Migrator({ db, provider: { getMigrations: () => Promise.resolve(earlier) } });
    expect((await prior.migrateToLatest()).error).toBeUndefined();
    const adminId = randomUUID();
    const memberId = randomUUID();
    const projectId = randomUUID();
    const passwordHash = await hashPassword(ADMIN_PASSWORD);
    await sql`insert into users (id, email, password_hash, created_at) values
      (${adminId}, ${ADMIN_EMAIL}, ${passwordHash}, now() - interval '1 day'),
      (${memberId}, 'legacy@example.test', ${passwordHash}, now())`.execute(db);
    await sql`insert into projects (id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial)
      values (${projectId}, ${memberId}, 'Existing', 'https://github.example/acme/old', 'main', 'agent', '#000000', 'E')`.execute(
      db,
    );
    const issuanceId = randomUUID();
    await sql`insert into git_credential_issuances
      (id, request_id, session_id, sandbox_id, owner_id, project_id, git_host, connection_id, repository, operation, access, fresh, outcome)
      values (${issuanceId}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${memberId}, ${projectId},
        'github', ${ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID}, 'acme/old', 'fetch', 'read', false, 'issued')`.execute(
      db,
    );
    for (let boot = 0; boot < 2; boot++) {
      const server = await startTestServer(config, sandboxes);
      try {
        expect(await migrateToLatest(db)).toEqual([]);
        const admin = new ApiClient(server.url);
        const account = (await (await admin.login()).json()) as Me;
        expect(account).toMatchObject({
          id: adminId,
          admin: true,
          currentOrganization: {
            name: boot === 0 ? DEFAULT_ORGANIZATION_NAME : 'Renamed deployment',
            slug: DEFAULT_ORGANIZATION_SLUG,
            role: 'owner',
          },
        });
        const organization = account.currentOrganization?.id ?? '';
        const historicalIssuance = () =>
          db
            .selectFrom('git_credential_issuances')
            .select(['organization_id', 'canonical_repository'])
            .where('id', '=', issuanceId)
            .executeTakeFirstOrThrow();
        if (boot === 0) {
          expect(await historicalIssuance()).toEqual({
            organization_id: organization,
            canonical_repository: null,
          });
          expect(
            await admin.json<RepositoryGrant[]>(
              'GET',
              `/api/organizations/${organization}/repository-grants`,
            ),
          ).toMatchObject([{ pattern: 'acme/old' }]);
          releaseCanonical();
        }
        await waitFor(
          async () =>
            (await historicalIssuance()).canonical_repository === 'acme/existing'
              ? true
              : undefined,
          'the canonical grant to be resolved on this start',
        );
        expect(await historicalIssuance()).toEqual({
          organization_id: organization,
          canonical_repository: 'acme/existing',
        });
        const member = new ApiClient(server.url);
        const other = (await (
          await member.login('legacy@example.test', ADMIN_PASSWORD)
        ).json()) as Me;
        expect(other).toMatchObject({
          id: memberId,
          admin: false,
          currentOrganization: { id: organization, role: 'member' },
        });
        expect(await admin.json<Project>('GET', `/api/projects/${projectId}`)).toMatchObject({
          organizationId: organization,
          sourceControl: { connectionId: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID },
        });
        expect(
          await db
            .selectFrom('projects')
            .select('owner_id')
            .where('id', '=', projectId)
            .executeTakeFirstOrThrow(),
        ).toEqual({ owner_id: memberId });
        const grants = await admin.json<RepositoryGrant[]>(
          'GET',
          `/api/organizations/${organization}/repository-grants`,
        );
        expect(grants.map(({ pattern }) => pattern).sort()).toEqual(['acme/existing', 'acme/old']);
        expect(grants).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ pattern: 'acme/existing', stale: false, createdBy: null }),
          ]),
        );
        expect(await db.selectFrom('repository_grant_migration').selectAll().execute()).toEqual([]);
        if (boot === 0) {
          expect(
            await admin.json('PATCH', `/api/organizations/${organization}`, {
              name: 'Renamed deployment',
            }),
          ).toMatchObject({ id: organization, slug: DEFAULT_ORGANIZATION_SLUG });
        }
      } finally {
        releaseCanonical();
        await server.close();
      }
    }
  } finally {
    releaseCanonical();
    await db.destroy();
    await github.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
