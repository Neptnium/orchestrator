// Migration 0023-source-control-connections on a pull request an earlier
// release left `unsupported` because no git host served its repository
// (`next_sync_at` null, never read again): the migration makes it due, and
// the sync reads it at its next pass through a connection that serves it.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, expect, it } from 'vitest';
import { createDatabase, DATABASE, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import {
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
  const sessionId = randomUUID();
  const db = createDatabase(database.url, 2);
  try {
    const migrations = await migrationProvider.getMigrations();
    const beforeConnections = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name < '0023-source-control-connections'),
    );
    const provider = (selected: typeof migrations) => ({
      getMigrations: () => Promise.resolve(selected),
    });
    const earlier = new Migrator({ db, provider: provider(beforeConnections) });
    expect((await earlier.migrateToLatest()).error).toBeUndefined();
    const ownerId = randomUUID();
    const projectId = randomUUID();
    const repo = 'https://legacy.example.org/acme/tool';
    await sql`
      insert into users (id, email, password_hash) values (${ownerId}, 'legacy@example.test', 'fixture')
    `.execute(db);
    await sql`
      insert into projects (id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial)
      values (${projectId}, ${ownerId}, 'legacy', ${repo}, 'main', 'agent', '#000000', 'L')
    `.execute(db);
    await sql`
      insert into sessions (id, owner_id, project_id, name, driver, repo_url, status, branch)
      values (${sessionId}, ${ownerId}, ${projectId}, 'legacy', 'fake', ${repo}, 'idle', 'agent/legacy')
    `.execute(db);
    await sql`
      insert into pull_requests
        (session_id, host, repo_owner, repo_name, next_sync_at, sync_error, sync_error_kind, sync_error_at)
      values
        (${sessionId}, 'github', 'acme', 'tool', null, ${UNSERVED}, 'unsupported', now() - interval '1 day')
    `.execute(db);

    const throughConnections = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name <= '0024-source-control-github-manifests'),
    );
    const upgraded = new Migrator({ db, provider: provider(throughConnections) });
    expect((await upgraded.migrateToLatest()).error).toBeUndefined();
    const row = await db
      .selectFrom('pull_requests')
      .select(['next_sync_at', 'sync_error_kind'])
      .where('session_id', '=', sessionId)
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
    if (await jobs.hasPending(live, 'pull_request.sync', sessionId)) return undefined;
    const current = await live
      .selectFrom('pull_requests')
      .select(['sync_error_kind'])
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow();
    return current.sync_error_kind === 'unsupported' ? undefined : current;
  }, 'the sync to read the row');
  expect(read.sync_error_kind).toBe('unauthorized');
});
