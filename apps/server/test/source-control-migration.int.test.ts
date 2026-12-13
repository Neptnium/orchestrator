// Migration 0023-source-control-connections on a pull request an earlier
// release left `unsupported` because no git host served its repository
// (`next_sync_at` null, never read again): the migration makes it due, and
// the sync reads it at its next pass through a connection that serves it.
import { randomUUID } from 'node:crypto';
import type { Project, SessionDetail } from '@app/protocol';
import { type Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, expect, it } from 'vitest';
import { createDatabase, DATABASE, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as connections from '../src/db/migrations/0023-source-control-connections.js';
import * as manifests from '../src/db/migrations/0024-source-control-github-manifests.js';
import * as gitlab from '../src/db/migrations/0025-gitlab.js';
import * as organizations from '../src/db/migrations/0039-organizations.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

const UNSERVED = 'The repository is not on the configured git host';

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let server: RunningServer | undefined;

afterAll(async () => {
  await server?.close();
  await database?.drop();
});

it('makes due the rows an earlier release left unread, and the sync reads them', async () => {
  database = await createTestDatabase();
  const config = testConfig(database.url);
  // A worker session of a project on a host no git host served.
  server = await startTestServer(config, new StubSandboxProvider());
  const api = new ApiClient(server.url);
  await api.login();
  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'legacy',
    repoUrl: 'https://legacy.example.org/acme/tool',
  });
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'legacy',
    projectId: project.id,
  });
  expect(session.branch).not.toBeNull();
  await server.close();
  server = undefined;

  // Back to the schema before connections, with the row that release wrote.
  const db: Db = createDatabase(database.url, 2);
  try {
    // Let Kysely roll back later dependencies and update its migration history.
    const migrator = new Migrator({ db, provider: migrationProvider });
    expect((await migrator.migrateTo('0039-organizations')).error).toBeUndefined();
    const raw = db as unknown as Kysely<unknown>;
    const migrator = new Migrator({ db, provider: migrationProvider });
    expect((await migrator.migrateTo('0039-organizations')).error).toBeUndefined();
    await organizations.down(db);
    await gitlab.down(raw);
    await manifests.down(raw);
    await connections.down(raw);
    await sql`
      insert into pull_requests
        (session_id, host, repo_owner, repo_name, next_sync_at, sync_error, sync_error_kind, sync_error_at)
      values
        (${session.id}, 'github', 'acme', 'tool', null, ${UNSERVED}, 'unsupported', now() - interval '1 day')
    `.execute(db);

    await connections.up(raw);
    await manifests.up(raw);
    const row = await db
      .selectFrom('pull_requests')
      .select(['next_sync_at', 'sync_error_kind'])
      .where('session_id', '=', session.id)
      .executeTakeFirstOrThrow();
    expect(row.sync_error_kind).toBe('unsupported');
    expect(row.next_sync_at).not.toBeNull();
    expect(row.next_sync_at?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now() + 1_000);

    // A connection for the session's host, added on the new release.
    await db
      .insertInto('source_control_connections')
      .values({
        id: randomUUID(),
        provider: 'github',
        vcs: 'git',
        base_url: 'https://legacy.example.org',
        display_name: 'legacy',
        status: 'connected',
        status_reason: null,
        details: JSON.stringify({ appId: '123' }),
        capabilities: JSON.stringify(['change_requests']),
        limitations: JSON.stringify([]),
        reach: null,
      })
      .execute();
    await gitlab.up(raw);
    await organizations.up(db);
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
  } finally {
    await db.destroy();
  }

  // The new release's next pass reads it through that connection (which has
  // no key: its client is refused, and the row says so).
  server = await startTestServer(config, new StubSandboxProvider());
  const running = server;
  await running.app.get(PullRequestSyncService).tick();
  const jobs = running.app.get(JobsService);
  const live = running.app.get<Db>(DATABASE);
  const read = await waitFor(async () => {
    if (await jobs.hasPending(live, 'pull_request.sync', session.id)) return undefined;
    const current = await live
      .selectFrom('pull_requests')
      .select(['sync_error_kind'])
      .where('session_id', '=', session.id)
      .executeTakeFirstOrThrow();
    return current.sync_error_kind === 'unsupported' ? undefined : current;
  }, 'the sync to read the row');
  expect(read.sync_error_kind).toBe('unauthorized');
});
