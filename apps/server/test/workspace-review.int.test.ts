import { randomUUID } from 'node:crypto';
import {
  WorkspaceChangesSchema,
  WorkspaceCommitsSchema,
  WorkspacePatchSchema,
  WorkspaceReviewRepositoriesSchema,
  WorkspaceViewedResultSchema,
  type Me,
  type WorkspaceRequestMessage,
  type WorkspaceResponse,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { secrets } from '../src/common/secrets.js';
import { ApiClient, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const head = 'a'.repeat(40);
const identity = 'b'.repeat(64);
const updatedIdentity = 'c'.repeat(64);
const marker = 'workspace-review-server-redaction-fixture';
let test: Awaited<ReturnType<typeof startSettingsServer>>;

beforeAll(async () => {
  test = await startSettingsServer();
  secrets.add(marker);
});

afterAll(async () => {
  await stopSettingsServer(test);
});

async function peer(organizationId: string): Promise<ApiClient> {
  const id = randomUUID();
  const email = `${id}@example.invalid`;
  const password = 'sample workspace reader password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: 'Workspace reader',
    })
    .execute();
  await test.db
    .insertInto('organization_members')
    .values({
      organization_id: organizationId,
      user_id: id,
      role: 'member',
    })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'member' }),
    )
    .execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return api;
}

it('authorizes review like workspace reads and keeps versioned marks private to each user', async () => {
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  const reader = await peer(owner.currentOrganization!.id);
  const project = await createProject(test.api, { visibility: 'private' });
  const session = await createSession(test.api, { projectId: project.id });
  const path = `/api/sessions/${session.id}/workspace`;
  const { runner, command } = await attach(test, session, ['workspace.rpc']);
  const repo = command.repositories![0]!;
  const selector = `repository=${repo.id}`;
  const viewedUrl = `${path}/viewed?${selector}&path=src%2Findex.ts`;
  const changesUrl = `${path}/changes?${selector}&scope=uncommitted`;

  expect((await new ApiClient(test.server.url).request('GET', changesUrl)).status).toBe(401);
  expect((await reader.request('GET', changesUrl)).status).toBe(404);
  expect((await reader.request('PUT', viewedUrl, { identity })).status).toBe(404);
  expect((await test.api.request('GET', `${path}/commits?repository=${randomUUID()}`)).status).toBe(
    404,
  );
  expect(
    (await test.api.request('GET', `${path}/patch?${selector}&scope=branch&path=..%2Fx`)).status,
  ).toBe(400);

  const repositories = WorkspaceReviewRepositoriesSchema.parse(
    await test.api.json('GET', `${path}/repositories`),
  );
  expect(repositories).toEqual([{ id: repo.id, name: repo.fullName, folder: '' }]);

  const seen: WorkspaceRequestMessage[] = [];
  async function reply<T>(
    http: Promise<Response>,
    makeResponse: (request: WorkspaceRequestMessage) => WorkspaceResponse,
    parse: (data: unknown) => T,
  ): Promise<T> {
    const request = await waitFor(() => {
      const index = runner.received.findIndex((message) => message.type === 'workspace.request');
      return index < 0
        ? undefined
        : (runner.received.splice(index, 1)[0] as WorkspaceRequestMessage);
    }, 'workspace review request');
    seen.push(request);
    runner.send({
      type: 'workspace.response',
      requestId: request.requestId,
      sessionId: session.id,
      result: { status: 'ok', response: makeResponse(request) },
    });
    const response = await http;
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return parse(await response.json());
  }

  const snapshot = { head, workingTree: identity };
  const commits = await reply(
    test.api.request('GET', `${path}/commits?${selector}`),
    () => ({
      op: 'review_commits',
      repository: repo.id,
      snapshot,
      commits: [{ sha: head, subject: `Commit ${marker}` }],
      truncated: false,
    }),
    (value) => WorkspaceCommitsSchema.parse(value),
  );
  expect(commits.commits).toEqual([{ sha: head, subject: 'Commit [redacted]' }]);
  expect(seen.at(-1)?.request).toEqual({
    op: 'review_commits',
    repository: repo.id,
    directory: '',
    baseBranch: 'main',
  });

  const patch = await reply(
    test.api.request(
      'GET',
      `${path}/patch?${selector}&scope=commit&commit=${head}&path=src%2Findex.ts`,
    ),
    () => ({
      op: 'review_patch',
      repository: repo.id,
      snapshot,
      identity,
      path: 'src/index.ts',
      kind: 'text',
      patch: `+${marker}\n`,
    }),
    (value) => WorkspacePatchSchema.parse(value),
  );
  expect(patch.patch).toBe('+[redacted]\n');
  expect(seen.at(-1)?.request).toMatchObject({
    op: 'review_patch',
    comparison: { scope: 'commit', commit: head },
  });

  await test.db
    .updateTable('projects')
    .set({ visibility: 'public' })
    .where('id', '=', project.id)
    .execute();
  async function viewed(api: ApiClient, version = identity): Promise<boolean> {
    const result = await reply(
      api.request('GET', changesUrl),
      () => ({
        op: 'review_changes',
        repository: repo.id,
        snapshot: { head, workingTree: version },
        files: [
          {
            path: 'src/index.ts',
            previousPath: null,
            status: 'modified',
            additions: 2,
            deletions: 1,
            identity: version,
          },
        ],
        truncated: false,
      }),
      (value) => WorkspaceChangesSchema.parse(value),
    );
    return result.files[0]!.viewed;
  }

  expect(await viewed(test.api)).toBe(false);
  expect(
    WorkspaceViewedResultSchema.parse(await test.api.json('PUT', viewedUrl, { identity })).viewed,
  ).toBe(true);
  expect(await viewed(test.api)).toBe(true);
  expect(await viewed(reader)).toBe(false);
  expect(await viewed(test.api, updatedIdentity)).toBe(false);
  expect(
    WorkspaceViewedResultSchema.parse(
      await reader.json('PUT', viewedUrl, { identity: updatedIdentity }),
    ).viewed,
  ).toBe(true);
  expect(await viewed(reader, updatedIdentity)).toBe(true);
  expect(await viewed(test.api, updatedIdentity)).toBe(false);
  expect(WorkspaceViewedResultSchema.parse(await reader.json('DELETE', viewedUrl)).viewed).toBe(
    false,
  );
  expect(await viewed(reader, updatedIdentity)).toBe(false);
  expect(await viewed(test.api)).toBe(true);
});
