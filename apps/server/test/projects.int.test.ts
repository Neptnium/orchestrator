// Projects, session metadata, the board and the project stream, through the
// HTTP API against a real Postgres.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type Board,
  BOARD_STAGES,
  BoardSchema,
  type CreateProjectRequest,
  type CreateSessionRequest,
  defaultProjectColor,
  type EventBody,
  type Me,
  type OrchestratorHome,
  type Project,
  type ProjectRepository,
  ProjectSchema,
  type ProjectSessionFrame,
  type ProjectSessionRemovedFrame,
  type ProjectSnapshot,
  ProjectSnapshotSchema,
  type SessionDetail,
  SessionDetailSchema,
  type SessionEvent,
  type SessionSummary,
} from '@app/protocol';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  ProjectSseReader,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const REPO = 'https://example.com/acme/app.git';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: AppConfig;
let provider: StubSandboxProvider;
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let db: Db;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  await api.login();
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'second@example.com',
      password_hash: await hashPassword('second-user-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('second@example.com', 'second-user-password')).status).toBe(200);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function createProject(body: Partial<CreateProjectRequest> = {}): Promise<Project> {
  return api.json<Project>('POST', '/api/projects', {
    name: `project ${randomUUID().slice(0, 8)}`,
    repoUrl: REPO,
    ...body,
  });
}

function createSession(body: Partial<CreateSessionRequest> = {}): Promise<SessionDetail> {
  return api.json<SessionDetail>('POST', '/api/sessions', { name: 'task', ...body });
}

/** Connects a scripted runner to a session's sandbox and consumes its attach command. */
async function attach(session: SessionDetail, capabilities?: string[]) {
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(api.baseUrl, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect([], capabilities);
  const command = await runner.nextCommand('session.attach');
  return { runner, command };
}

const ready: EventBody[] = [
  { type: 'workspace.ready', payload: { path: '/data/workspace', repoUrl: REPO, commit: null } },
  {
    type: 'session.ready',
    payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 't' },
  },
];

const permissionRequested = (turnId: string): EventBody => ({
  type: 'permission.requested',
  payload: {
    turnId,
    requestId: 'r1',
    toolCallId: null,
    title: 'Run ls',
    description: null,
    options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
  },
});

async function openStream(scope: string, client = api): Promise<ProjectSseReader> {
  const reader = new ProjectSseReader();
  await reader.open(`${server.url}/api/projects/${scope}/stream`, client.cookieHeader);
  cleanups.push(() => reader.close());
  await waitFor(() => (reader.of('snapshot').length > 0 ? true : undefined), 'snapshot');
  return reader;
}

function sessionFrames(reader: ProjectSseReader, sessionId: string): SessionSummary[] {
  return reader
    .of<ProjectSessionFrame>('session')
    .filter((frame) => frame.session.id === sessionId)
    .map((frame) => frame.session);
}

function waitForSessionFrame(
  reader: ProjectSseReader,
  sessionId: string,
  check: (session: SessionSummary) => boolean,
  what: string,
  timeoutMs?: number,
): Promise<SessionSummary> {
  return waitFor(
    () => sessionFrames(reader, sessionId).find(check),
    `${what} on the project stream`,
    timeoutMs,
  );
}

async function stopAndWait(sessionId: string): Promise<void> {
  await api.json('POST', `/api/sessions/${sessionId}/stop`);
  await waitFor(async () => {
    const detail = await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`);
    return detail.status === 'stopped' ? true : undefined;
  }, 'stopped');
}

describe('projects API', () => {
  it('creates several repositories and changes the primary without rewriting session snapshots', async () => {
    const backend = 'https://example.com/acme/backend.git';
    const repositories = [
      { repoUrl: REPO, defaultBranch: 'main', primary: true },
      { repoUrl: backend, defaultBranch: 'trunk', folderName: 'api', primary: false },
    ];
    const create = { name: 'Frontend and API', repositories };
    expect(
      (await api.request('POST', '/api/projects', { ...create, repositories: [] })).status,
    ).toBe(400);
    for (const primary of [true, false]) {
      expect(
        (
          await api.request('POST', '/api/projects', {
            ...create,
            repositories: repositories.map((repository) => ({ ...repository, primary })),
          })
        ).status,
      ).toBe(400);
    }
    const project = await api.json<Project>('POST', '/api/projects', create);
    expect(project.repoUrl).toBe(REPO);
    const url = `/api/projects/${project.id}/repositories`;
    const stored = await api.json<ProjectRepository[]>('GET', url);
    expect(stored).toMatchObject([
      { repoUrl: REPO, fullName: 'acme/app', folderName: 'app', primary: true, connectionId: null },
      { repoUrl: backend, folderName: 'api', primary: false, defaultBranch: 'trunk' },
    ]);
    const [front, back] = stored;
    if (front === undefined || back === undefined) throw new Error('Expected two repositories');
    const session = await createSession({ projectId: project.id });
    expect(session.repoUrl).toBe(REPO);
    expect((await api.request('DELETE', `${url}/${front.id}`)).status).toBe(409);
    expect(
      (
        await api.request('POST', url, {
          repoUrl: backend,
          folderName: 'APP',
          defaultBranch: 'main',
        })
      ).status,
    ).toBe(409);
    expect((await api.request('PATCH', `${url}/${back.id}`, { folderName: '../api' })).status).toBe(
      400,
    );
    expect((await api.request('PATCH', `${url}/${back.id}`, { folderName: 'App' })).status).toBe(
      409,
    );
    expect((await api.request('PATCH', `${url}/${front.id}`, { primary: false })).status).toBe(400);
    const stream = await openStream(project.id);
    await api.json('PATCH', `${url}/${back.id}`, { folderName: 'backend-source' });
    await waitFor(
      () => stream.of<Project>('project').find((frame) => frame.updatedAt !== project.updatedAt),
      'project frame after editing a secondary repository',
    );
    await api.json('PATCH', `${url}/${back.id}`, { primary: true, folderName: 'backend' });
    expect((await api.request('DELETE', `${url}/${front.id}`)).status).toBe(204);
    expect((await api.request('DELETE', `${url}/${back.id}`)).status).toBe(409);
    expect(await api.json<Project>('GET', `/api/projects/${project.id}`)).toMatchObject({
      repoUrl: backend,
      defaultBranch: 'trunk',
    });
    const snapshot = await db
      .selectFrom('sessions')
      .select(['repo_url', 'repository_snapshot'])
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    expect(snapshot).toEqual({ repo_url: REPO, repository_snapshot: stored });
    const shared = await api.request('POST', '/api/sessions', {
      name: 'Shared',
      projectId: project.id,
      shareSandboxWithSessionId: session.id,
    });
    expect(shared.status).toBe(409);
    expect(await shared.json()).toMatchObject({
      message: 'This sandbox uses a different primary repository',
    });
    const next = await createSession({ projectId: project.id });
    const nextSnapshot = await db
      .selectFrom('sessions')
      .select('repository_snapshot')
      .where('id', '=', next.id)
      .executeTakeFirstOrThrow();
    expect(next.repoUrl).toBe(backend);
    expect(nextSnapshot.repository_snapshot).toEqual([
      { ...back, folderName: 'backend', primary: true },
    ]);
    const audit = await db
      .selectFrom('audit_events')
      .select('metadata')
      .where('target_id', '=', project.id)
      .where('action', '=', 'project.settings_update')
      .execute();
    expect(audit.find(({ metadata }) => metadata.operation === 'update')?.metadata).toMatchObject({
      sections: ['repositories'],
      repositoryId: back.id,
    });
    expect(audit.find(({ metadata }) => metadata.operation === 'remove')?.metadata).toMatchObject({
      sections: ['repositories'],
      repositoryId: front.id,
    });
  });

  it('requires project admin access for repository writes', async () => {
    const project = await createProject({ defaultBranch: 'main' });
    const account = await other.json<Me>('GET', '/api/auth/me');
    if (project.organizationId === undefined) throw new Error('Expected project organization');
    const membership = await db
      .insertInto('organization_members')
      .values({
        organization_id: project.organizationId,
        user_id: account.id,
        role: 'member',
      })
      .onConflict((conflict) => conflict.columns(['organization_id', 'user_id']).doNothing())
      .returning('user_id')
      .executeTakeFirst();
    const url = `/api/projects/${project.id}/repositories`;
    try {
      const [primary] = await other.json<ProjectRepository[]>('GET', url);
      if (primary === undefined) throw new Error('Expected primary repository');
      expect((await other.request('GET', '/api/projects/repository-options')).status).toBe(403);
      expect(
        (await other.request('POST', url, { repoUrl: REPO, folderName: 'another' })).status,
      ).toBe(403);
      expect(
        (await other.request('PATCH', `${url}/${primary.id}`, { folderName: 'another' })).status,
      ).toBe(403);
      expect((await other.request('DELETE', `${url}/${primary.id}`)).status).toBe(403);
    } finally {
      if (membership !== undefined) {
        await db
          .deleteFrom('organization_members')
          .where('organization_id', '=', project.organizationId)
          .where('user_id', '=', account.id)
          .execute();
      }
    }
  });

  it('creates a project with the protocol defaults', async () => {
    const response = await api.request('POST', '/api/projects', {
      name: '  Ünïcode app ',
      repoUrl: REPO,
    });
    expect(response.status).toBe(201);
    const project = ProjectSchema.parse(await response.json());
    expect(project).toMatchObject({
      name: 'Ünïcode app',
      repoUrl: REPO,
      defaultBranch: 'main',
      branchPrefix: 'orch',
      color: defaultProjectColor('Ünïcode app'),
      initial: 'Ü',
      settings: {},
      archivedAt: null,
    });
    expect(await api.json<Project>('GET', `/api/projects/${project.id}`)).toEqual(project);
  });

  it('stores the fields a request gives', async () => {
    const project = await createProject({
      name: 'given',
      defaultBranch: 'develop',
      branchPrefix: 'bots',
      color: '#123abc',
      initial: 'GV',
    });
    expect(project).toMatchObject({
      defaultBranch: 'develop',
      branchPrefix: 'bots',
      color: '#123abc',
      initial: 'GV',
    });
  });

  it.each([
    [{ repoUrl: REPO }],
    [{ name: 'x', repoUrl: 'http://example.com/a.git' }],
    [{ name: 'x', repoUrl: 'https://user:secret@example.com/a.git' }],
    [{ name: 'x', repoUrl: REPO, branchPrefix: 'Has/Slash' }],
    [{ name: 'x', repoUrl: REPO, defaultBranch: 'bad..branch' }],
    [{ name: 'x', repoUrl: REPO, color: 'red' }],
    [{ name: 'x', repoUrl: REPO, initial: 'abc' }],
  ])('refuses an invalid creation request %j', async (body) => {
    expect((await api.request('POST', '/api/projects', body)).status).toBe(400);
  });

  it('requires JSON and a same-origin request to create', async () => {
    const form = await fetch(`${server.url}/api/projects`, {
      method: 'POST',
      headers: { cookie: api.cookieHeader },
      body: new URLSearchParams({ name: 'x', repoUrl: REPO }),
    });
    expect(form.status).toBe(415);
    const crossSite = await api.request(
      'POST',
      '/api/projects',
      { name: 'x', repoUrl: REPO },
      { origin: 'https://evil.example' },
    );
    expect(crossSite.status).toBe(403);
    expect((await new ApiClient(server.url).request('GET', '/api/projects')).status).toBe(401);
  });

  it('lists the user projects by name, archived ones included', async () => {
    const zeta = await createProject({ name: `zeta ${randomUUID()}` });
    const alpha = await createProject({ name: `Alpha ${randomUUID()}` });
    await api.json('PATCH', `/api/projects/${zeta.id}`, { archived: true });
    const names = (await api.json<Project[]>('GET', '/api/projects')).map((p) => p.name);
    const order = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
    expect(names).toEqual([...names].sort((a, b) => order.compare(a, b)));
    expect(names.indexOf('Ünïcode app')).toBeLessThan(names.indexOf(zeta.name));
    expect(names).toContain(alpha.name);
    expect(names).toContain(zeta.name);
  });

  it('updates a project, keeps its repository, and archives and restores it', async () => {
    const project = await createProject();
    const updated = await api.json<Project>('PATCH', `/api/projects/${project.id}`, {
      name: 'renamed',
      defaultBranch: 'trunk',
      branchPrefix: 'ai',
      color: '#00ff00',
      initial: 'R',
      repoUrl: 'https://example.com/other.git',
    });
    expect(updated).toMatchObject({
      name: 'renamed',
      defaultBranch: 'trunk',
      branchPrefix: 'ai',
      color: '#00ff00',
      initial: 'R',
      repoUrl: REPO,
    });
    expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(project.updatedAt));
    expect(
      (
        await api.request('PATCH', `/api/projects/${project.id}`, {
          repoUrl: 'https://example.com/other.git',
        })
      ).status,
    ).toBe(400);
    expect((await api.request('PATCH', `/api/projects/${project.id}`, {})).status).toBe(400);

    const archived = await api.json<Project>('PATCH', `/api/projects/${project.id}`, {
      archived: true,
    });
    expect(archived.archivedAt).not.toBeNull();
    const again = await api.json<Project>('PATCH', `/api/projects/${project.id}`, {
      archived: true,
    });
    expect(again.archivedAt).toBe(archived.archivedAt);
    const restored = await api.json<Project>('PATCH', `/api/projects/${project.id}`, {
      archived: false,
    });
    expect(restored.archivedAt).toBeNull();
  });

  it('answers 404 for an unknown project and 400 for a malformed id', async () => {
    const unknown = randomUUID();
    expect((await api.request('GET', `/api/projects/${unknown}`)).status).toBe(404);
    expect((await api.request('PATCH', `/api/projects/${unknown}`, { name: 'x' })).status).toBe(
      404,
    );
    expect((await api.request('GET', `/api/projects/${unknown}/board`)).status).toBe(404);
    expect((await api.request('GET', `/api/projects/${unknown}/stream`)).status).toBe(404);
    expect((await api.request('GET', '/api/projects/not-a-uuid')).status).toBe(400);
    expect((await api.request('GET', '/api/projects/not-a-uuid/stream')).status).toBe(400);
  });
});

describe('sessions in projects', () => {
  it('refreshes a dormant orchestrator checkout when first started after a primary change', async () => {
    const project = await createProject({ defaultBranch: 'main' });
    const home = `/api/projects/${project.id}/orchestrator`;
    const opened = await api.json<OrchestratorHome>('POST', `${home}/open`, {});
    const dormant = opened.session;
    if (dormant === null) throw new Error('Expected the reserved orchestrator');
    expect(dormant).toMatchObject({ sandboxId: null, lastSeq: 0 });

    const repositoriesPath = `/api/projects/${project.id}/repositories`;
    const backend = 'https://example.com/acme/backend.git';
    const added = await api.json<ProjectRepository>('POST', repositoriesPath, {
      repoUrl: backend,
      defaultBranch: 'trunk',
    });
    await api.json('PATCH', `${repositoriesPath}/${added.id}`, { primary: true });
    const started = await api.json<OrchestratorHome>('POST', home, {});
    expect(started.session?.id).toBe(dormant.id);

    const repositories = await api.json<ProjectRepository[]>('GET', repositoriesPath);
    const saved = await db
      .selectFrom('sessions')
      .select(['repo_url', 'repository_snapshot'])
      .where('id', '=', dormant.id)
      .executeTakeFirstOrThrow();
    expect(saved).toEqual({ repo_url: backend, repository_snapshot: repositories });
    const detail = await api.json<SessionDetail>('GET', `/api/sessions/${dormant.id}`);
    const { command } = await attach(detail, ['git.repositories']);
    expect(command).toMatchObject({ repoUrl: backend, repositories });
  });

  it('clones the project repository, names worker branches uniquely, stores the settings', async () => {
    const project = await createProject({ branchPrefix: 'orch' });
    const first = await createSession({
      name: 'Fix login (v2)',
      projectId: project.id,
      title: 'Fix the login bug',
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
    });
    expect(SessionDetailSchema.parse(first)).toMatchObject({
      projectId: project.id,
      repoUrl: REPO,
      role: 'worker',
      title: 'Fix the login bug',
      branch: 'orch/fix-login-v2/root',
      parentSessionId: null,
      pinnedAt: null,
      archivedAt: null,
      model: 'model-x',
      effort: 'high',
      approvalMode: 'auto',
      activity: 'starting',
      pullRequest: null,
    });
    const second = await createSession({ name: 'fix login v2', projectId: project.id });
    const third = await createSession({ name: 'Fix-Login V2!', projectId: project.id });
    expect([second.branch, third.branch]).toEqual([
      'orch/fix-login-v2-2/root',
      'orch/fix-login-v2-3/root',
    ]);
    const orchestrator = await createSession({
      name: 'lead',
      projectId: project.id,
      role: 'orchestrator',
    });
    expect(orchestrator.branch).toBeNull();
    const reviewer = await createSession({
      name: 'review',
      projectId: project.id,
      role: 'reviewer',
      parentSessionId: orchestrator.id,
    });
    expect(reviewer).toMatchObject({ role: 'reviewer', parentSessionId: orchestrator.id });

    // A new prefix applies to sessions created afterwards.
    await api.json('PATCH', `/api/projects/${project.id}`, { branchPrefix: 'next' });
    const fourth = await createSession({ name: 'Fix login (v2)', projectId: project.id });
    expect(fourth.branch).toBe('next/fix-login-v2/root');

    // The first event and the attach command carry the project's repository.
    const { command } = await attach(first);
    expect(command.repoUrl).toBe(REPO);
    const page = await api.json<{ events: SessionEvent[] }>(
      'GET',
      `/api/sessions/${first.id}/events`,
    );
    expect(page.events[0]).toMatchObject({
      type: 'session.created',
      payload: { repoUrl: REPO, model: 'model-x', effort: 'high', approvalMode: 'auto' },
    });
  });

  it('accepts the project repository again and refuses another one', async () => {
    const project = await createProject();
    expect((await createSession({ projectId: project.id, repoUrl: REPO })).repoUrl).toBe(REPO);
    const response = await api.request('POST', '/api/sessions', {
      name: 'x',
      projectId: project.id,
      repoUrl: 'https://example.com/other.git',
    });
    expect(response.status).toBe(400);
  });

  it('refuses unknown and archived projects and foreign personal parents', async () => {
    const project = await createProject();
    const statusOf = async (body: Partial<CreateSessionRequest>) =>
      (await api.request('POST', '/api/sessions', { name: 'x', ...body })).status;
    expect(await statusOf({ projectId: randomUUID() })).toBe(404);
    expect(await statusOf({ projectId: project.id, parentSessionId: randomUUID() })).toBe(404);
    const theirSession = await other.json<SessionDetail>('POST', '/api/sessions', { name: 'x' });
    expect(await statusOf({ parentSessionId: theirSession.id })).toBe(404);
    const elsewhere = await createSession({});
    expect(await statusOf({ projectId: project.id, parentSessionId: elsewhere.id })).toBe(400);
    await api.json('PATCH', `/api/projects/${project.id}`, { archived: true });
    expect(await statusOf({ projectId: project.id })).toBe(409);
  });

  it('answers 404, not 500, when the parent is deleted while the child is created', async () => {
    const parent = await createSession({ name: 'parent' });
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query('delete from sessions where id = $1', [parent.id]);
      const pending = api.request('POST', '/api/sessions', {
        name: 'child',
        parentSessionId: parent.id,
      });
      // Commit only once the creation waits on the deleted row's lock.
      await waitFor(async () => {
        const { rows } = await client.query<{ waiting: string }>(
          `select count(*) as waiting from pg_stat_activity
           where datname = current_database() and pid <> pg_backend_pid()
             and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')`,
        );
        return Number(rows[0]?.waiting) > 0 ? true : undefined;
      }, 'creation waiting on the parent row');
      await client.query('commit');
      const response = await pending;
      expect(response.status, await response.text()).toBe(404);
    } finally {
      await client.end();
    }
  });

  it('lists sessions by scope and archive state', async () => {
    const project = await createProject();
    const inProject = await createSession({ projectId: project.id });
    const archivedInProject = await createSession({ projectId: project.id });
    await api.json('PATCH', `/api/sessions/${archivedInProject.id}`, { archived: true });
    const loose = await createSession({});
    const ids = async (query: string) =>
      (await api.json<SessionSummary[]>('GET', `/api/sessions${query}`)).map((s) => s.id);

    expect(await ids(`?projectId=${project.id}`)).toEqual([inProject.id]);
    expect(await ids(`?projectId=${project.id}&archived=true`)).toEqual([archivedInProject.id]);
    expect(await ids(`?projectId=${project.id}&archived=false`)).toEqual([inProject.id]);
    const none = await ids('?projectId=none');
    expect(none).toContain(loose.id);
    expect(none).not.toContain(inProject.id);
    const all = await ids('');
    expect(all).toEqual(expect.arrayContaining([inProject.id, loose.id]));
    expect(all).not.toContain(archivedInProject.id);
    expect(all.indexOf(loose.id)).toBeLessThan(all.indexOf(inProject.id));
    expect((await api.request('GET', `/api/sessions?projectId=${randomUUID()}`)).status).toBe(404);
    expect((await api.request('GET', '/api/sessions?projectId=nope')).status).toBe(400);
    expect((await api.request('GET', '/api/sessions?archived=maybe')).status).toBe(400);
  });

  it('updates title, pin and archive state', async () => {
    const session = await createSession({ name: 'short' });
    const titled = await api.json<SessionDetail>('PATCH', `/api/sessions/${session.id}`, {
      title: '  A longer title  ',
    });
    expect(titled.title).toBe('A longer title');
    const pinned = await api.json<SessionDetail>('PATCH', `/api/sessions/${session.id}`, {
      pinned: true,
    });
    expect(pinned.pinnedAt).not.toBeNull();
    const pinnedAgain = await api.json<SessionDetail>('PATCH', `/api/sessions/${session.id}`, {
      pinned: true,
      archived: true,
    });
    expect(pinnedAgain.pinnedAt).toBe(pinned.pinnedAt);
    expect(pinnedAgain.archivedAt).not.toBeNull();
    // Archiving does not stop the session.
    expect(pinnedAgain.status).toBe(session.status);
    const cleared = await api.json<SessionDetail>('PATCH', `/api/sessions/${session.id}`, {
      title: null,
      pinned: false,
      archived: false,
    });
    expect(cleared).toMatchObject({ title: null, pinnedAt: null, archivedAt: null });
    expect((await api.request('PATCH', `/api/sessions/${session.id}`, {})).status).toBe(400);
    expect((await api.request('PATCH', `/api/sessions/${session.id}`, { title: '' })).status).toBe(
      400,
    );
    expect(
      (await api.request('PATCH', `/api/sessions/${randomUUID()}`, { pinned: true })).status,
    ).toBe(404);
  });

  it('projects the activity and last activity with the status', async () => {
    const session = await createSession({});
    const { runner } = await attach(session);
    const activityOf = async () =>
      (await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).activity;
    expect(await activityOf()).toBe('starting');
    const readyEvents = await runner.emit(session.id, 2, ready);
    const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(detail).toMatchObject({ status: 'ready', activity: 'idle' });
    expect(detail.lastActivityAt).toBe(readyEvents.at(-1)?.ts);
    await runner.emit(session.id, 4, [{ type: 'turn.started', payload: { turnId: 't1' } }]);
    expect(await activityOf()).toBe('working');
    await runner.emit(session.id, 5, [permissionRequested('t1')]);
    expect(await activityOf()).toBe('needs_input');
    await runner.emit(session.id, 6, [
      {
        type: 'permission.resolved',
        payload: {
          turnId: 't1',
          requestId: 'r1',
          decision: 'allow',
          optionId: 'allow',
          source: 'user',
        },
      },
      { type: 'turn.completed', payload: { turnId: 't1', stopReason: 'error', usage: null } },
    ]);
    expect(await activityOf()).toBe('failed');
    const pending = await api.json<SessionDetail>('POST', `/api/sessions/${session.id}/stop`);
    expect(pending.activity).toBe('failed');
    expect(Date.parse(pending.lastActivityAt ?? '')).toBeGreaterThan(
      Date.parse(detail.lastActivityAt ?? ''),
    );
    await runner.nextCommand('session.detach');
    await runner.emit(session.id, 8, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
  });
});

describe('board', () => {
  it('places the project workers with buildBoard', async () => {
    const project = await createProject();
    const starting = await createSession({ name: 'starting', projectId: project.id });
    const working = await createSession({
      name: 'working',
      projectId: project.id,
      title: 'Working title',
    });
    const asking = await createSession({ name: 'asking', projectId: project.id });
    const archived = await createSession({ name: 'archived', projectId: project.id });
    await api.json('PATCH', `/api/sessions/${archived.id}`, { archived: true });
    await createSession({ name: 'lead', projectId: project.id, role: 'orchestrator' });
    await createSession({ name: 'elsewhere' });

    const workingRunner = (await attach(working)).runner;
    await workingRunner.emit(working.id, 2, [
      ...ready,
      { type: 'turn.started', payload: { turnId: 't1' } },
    ]);
    const askingRunner = (await attach(asking)).runner;
    await askingRunner.emit(asking.id, 2, [
      ...ready,
      { type: 'turn.started', payload: { turnId: 't1' } },
      permissionRequested('t1'),
    ]);

    const response = await api.request('GET', `/api/projects/${project.id}/board`);
    expect(response.status).toBe(200);
    const board: Board = BoardSchema.parse(await response.json());
    expect(board.projectId).toBe(project.id);
    expect(board.columns.map((column) => column.stage)).toEqual([...BOARD_STAGES]);
    const [building, ...rest] = board.columns;
    expect(rest.every((column) => column.cards.length === 0)).toBe(true);
    expect(
      building?.cards.map((card) => ({ id: card.sessionId, state: card.state, title: card.title })),
    ).toEqual([
      { id: starting.id, state: 'starting', title: 'starting' },
      { id: working.id, state: 'working', title: 'Working title' },
      { id: asking.id, state: 'needs_input', title: 'asking' },
    ]);
    expect(building?.cards[1]).toMatchObject({
      branch: 'orch/working/root',
      driver: 'fake',
      pullRequest: null,
      stage: 'building',
    });
  });
});

describe('project stream', () => {
  it('sends a snapshot, then creations, metadata, status, archive and removal', async () => {
    const project = await createProject();
    const existing = await createSession({ name: 'existing', projectId: project.id });
    const archived = await createSession({ name: 'archived', projectId: project.id });
    await api.json('PATCH', `/api/sessions/${archived.id}`, { archived: true });
    await createSession({ name: 'elsewhere' });

    const stream = await openStream(project.id);
    const [snapshot] = stream.of<ProjectSnapshot>('snapshot');
    expect(ProjectSnapshotSchema.parse(snapshot)).toMatchObject({
      project: { id: project.id },
      sessions: [{ id: existing.id }],
      archivedSessionCount: 1,
    });

    const created = await createSession({ name: 'created', projectId: project.id });
    await waitForSessionFrame(stream, created.id, () => true, 'created session');

    await api.json('PATCH', `/api/sessions/${existing.id}`, { title: 'Renamed' });
    await waitForSessionFrame(stream, existing.id, (s) => s.title === 'Renamed', 'title');

    const { runner } = await attach(created);
    await runner.emit(created.id, 2, ready);
    await waitForSessionFrame(stream, created.id, (s) => s.activity === 'idle', 'idle activity');
    await runner.emit(created.id, 4, [{ type: 'turn.started', payload: { turnId: 't1' } }]);
    await waitForSessionFrame(stream, created.id, (s) => s.activity === 'working', 'working');

    await api.json('PATCH', `/api/projects/${project.id}`, { name: 'renamed project' });
    await waitFor(
      () => stream.of<Project>('project').find((p) => p.name === 'renamed project'),
      'project frame',
    );

    await api.json('PATCH', `/api/sessions/${existing.id}`, { archived: true });
    const archivedFrame = await waitFor(
      () =>
        stream
          .of<ProjectSessionFrame>('session')
          .find((f) => f.session.id === existing.id && f.session.archivedAt !== null),
      'archive frame',
    );
    expect(archivedFrame.archivedSessionCount).toBe(2);

    await stopAndWait(existing.id);
    expect((await api.request('DELETE', `/api/sessions/${existing.id}`)).status).toBe(204);
    const removed = await waitFor(
      () =>
        stream
          .of<ProjectSessionRemovedFrame>('session-removed')
          .find((f) => f.sessionId === existing.id),
      'session-removed frame',
    );
    expect(removed.archivedSessionCount).toBe(1);
    expect(sessionFrames(stream, archived.id)).toEqual([]);
  });

  it('reads a scope in one snapshot', async () => {
    const project = await createProject();
    const kept = await createSession({ projectId: project.id });
    const archivedMeanwhile = await createSession({ projectId: project.id });
    const me = await api.json<Me>('GET', '/api/auth/me');
    const read = await server.app.get(SessionsService).readScope(me, project.id, async () => {
      // Committed by another connection between the reads of one refresh.
      await db
        .updateTable('sessions')
        .set({ archived_at: new Date() })
        .where('id', '=', archivedMeanwhile.id)
        .execute();
      return [archivedMeanwhile.id];
    });
    expect(read?.archived).toEqual({ count: 0, ids: [] });
    expect(read?.sessions.map((s) => s.id).sort()).toEqual([kept.id, archivedMeanwhile.id].sort());
    expect(read?.others).toMatchObject([{ id: archivedMeanwhile.id, archivedAt: null }]);
    const after = await server.app.get(SessionsService).readSessions(me, project.id, []);
    expect(after.archivedCount).toBe(1);
  });

  it('recovers a change whose signal was lost with a re-read', async () => {
    const project = await createProject();
    const session = await createSession({ projectId: project.id });
    const stream = await openStream(project.id);
    // Written behind the server's back: no bus signal.
    await db
      .updateTable('sessions')
      .set({ title: 'changed silently' })
      .where('id', '=', session.id)
      .execute();
    await waitForSessionFrame(
      stream,
      session.id,
      (s) => s.title === 'changed silently',
      'silent change',
      15_000,
    );
  });

  it('coalesces the frames of a busy session to one per second', async () => {
    const project = await createProject();
    const session = await createSession({ projectId: project.id });
    const { runner } = await attach(session);
    await runner.emit(session.id, 2, [
      ...ready,
      { type: 'turn.started', payload: { turnId: 't' } },
    ]);
    const stream = await openStream(project.id);
    let seq = 5;
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      await runner.emit(session.id, seq, [
        { type: 'assistant.delta', payload: { turnId: 't', messageId: 'm', text: 'x' } },
      ]);
      seq++;
    }
    const lastSeq = seq - 1;
    await waitForSessionFrame(stream, session.id, (s) => s.lastSeq === lastSeq, 'last state');
    const times = stream.frames
      .filter(
        (frame) =>
          frame.event === 'session' &&
          (frame.data as ProjectSessionFrame).session.id === session.id,
      )
      .map((frame) => frame.at);
    expect(seq - 5).toBeGreaterThan(times.length);
    for (let index = 1; index < times.length; index++) {
      expect((times[index] ?? 0) - (times[index - 1] ?? 0)).toBeGreaterThanOrEqual(900);
    }
  });

  it('streams the project-less sessions of the user for the none scope', async () => {
    const project = await createProject();
    const mine = await createSession({});
    const stream = await openStream('none');
    const [snapshot] = stream.of<ProjectSnapshot>('snapshot');
    expect(snapshot?.project).toBeNull();
    expect(snapshot?.sessions.map((s) => s.id)).toContain(mine.id);
    const theirs = await other.json<SessionDetail>('POST', '/api/sessions', { name: 'theirs' });
    const loose = await createSession({ name: 'loose' });
    const inProject = await createSession({ projectId: project.id });
    await waitForSessionFrame(stream, loose.id, () => true, 'project-less session');
    expect(sessionFrames(stream, theirs.id)).toEqual([]);
    expect(sessionFrames(stream, inProject.id)).toEqual([]);
  });

  it('requires authentication and ends at logout', async () => {
    const project = await createProject();
    const anonymous = new ApiClient(server.url);
    expect((await anonymous.request('GET', '/api/projects/none/stream')).status).toBe(401);

    const client = new ApiClient(server.url);
    await client.login();
    const stream = await openStream(project.id, client);
    expect((await client.request('POST', '/api/auth/logout')).status).toBe(204);
    await waitFor(() => (stream.ended ? true : undefined), 'stream end after logout', 5000);
  });
});

describe('ownership', () => {
  it('shares projects across members and restricts project settings to admins', async () => {
    const project = await createProject();
    const session = await createSession({ projectId: project.id });
    expect(await other.json('GET', `/api/projects/${project.id}`)).toMatchObject({
      id: project.id,
    });
    expect(await other.json('GET', `/api/projects/${project.id}/board`)).toBeDefined();
    expect(await other.json('GET', `/api/sessions?projectId=${project.id}`)).toMatchObject([
      { id: session.id },
    ]);
    expect(
      (await other.request('PATCH', `/api/projects/${project.id}`, { name: 'stolen' })).status,
    ).toBe(403);
    const projects = await other.json<Project[]>('GET', '/api/projects');
    expect(projects.map((p) => p.id)).toContain(project.id);
    const personal = await other.json<SessionSummary[]>('GET', '/api/sessions?projectId=none');
    expect(personal.map((s) => s.id)).not.toContain(session.id);
  });
});
