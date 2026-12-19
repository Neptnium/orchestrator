import { randomUUID } from 'node:crypto';
import {
  ApiErrorSchema,
  CommandAcceptedSchema,
  formatReviewThreadPrompt,
  ReviewAnchorSchema,
  ReviewThreadConflictSchema,
  ReviewThreadsSchema,
  type Me,
  type OrganizationRole,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { ApiClient } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;

beforeAll(async () => {
  test = await startSettingsServer();
});

afterAll(async () => {
  await stopSettingsServer(test);
});

async function account(organizationId: string, role: OrganizationRole, displayName: string) {
  const id = randomUUID();
  const email = `${id}@example.invalid`;
  const password = 'sample comment password';
  await test.db
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: await hashPassword(password),
      current_organization_id: organizationId,
      display_name: displayName,
    })
    .execute();
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: id, role })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
    )
    .execute();
  const api = new ApiClient(test.server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return { id, api };
}

function queuedPrompts(sessionId: string) {
  return test.db
    .selectFrom('runner_commands')
    .select(['id', 'status', 'command'])
    .where('session_id', '=', sessionId)
    .where('kind', '=', 'session.prompt')
    .execute();
}

it('shares threads with readers, preserves authorship, and queues only an approved prompt', async () => {
  const admin = await test.api.json<Me>('GET', '/api/auth/me');
  const organizationId = admin.currentOrganization!.id;
  const owner = await account(organizationId, 'admin', 'Session owner');
  const watch = await account(organizationId, 'member', 'Watch collaborator');
  const viewer = await account(organizationId, 'viewer', 'Project viewer');
  const project = await createProject(owner.api, { visibility: 'private' });
  await test.db
    .insertInto('project_members')
    .values({
      project_id: project.id,
      organization_id: organizationId,
      user_id: viewer.id,
      added_by: owner.id,
    })
    .execute();
  const session = await createSession(owner.api, { projectId: project.id, driver: 'fake' });
  await attach(test, session);
  const team = await test.db
    .insertInto('teams')
    .values({
      organization_id: organizationId,
      name: 'Watching',
      created_by: admin.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await test.db
    .insertInto('team_members')
    .values({
      organization_id: organizationId,
      team_id: team.id,
      user_id: watch.id,
      added_by: admin.id,
    })
    .execute();
  await test.db
    .insertInto('session_team_grants')
    .values({
      session_id: session.id,
      team_id: team.id,
      access: 'watch',
      added_by: admin.id,
    })
    .execute();

  const sessionPath = `/api/sessions/${session.id}`;
  const workspace = `${sessionPath}/workspace`;
  const url = `${workspace}/threads`;
  expect((await watch.api.request('GET', `/api/projects/${project.id}`)).status).toBe(404);
  expect((await watch.api.request('GET', `${workspace}/repositories`)).status).toBe(200);
  expect((await viewer.api.request('GET', sessionPath)).status).toBe(200);
  const workspaceRefusal = await viewer.api.request('GET', `${workspace}/repositories`);
  expect(workspaceRefusal.status).toBe(403);
  const refusalBody: unknown = await workspaceRefusal.json();
  const load = async (api: ApiClient) => ReviewThreadsSchema.parse(await api.json('GET', url));
  const reader = await load(watch.api);
  expect(reader).toMatchObject({ canModerate: false, canSend: false, threads: [] });
  const repo = reader.repositories[0]!;
  const anchor = ReviewAnchorSchema.parse({
    repository: repo.id,
    path: 'src/queue.ts',
    comparison: { scope: 'uncommitted' },
    side: 'new',
    start: 5,
    end: 6,
    quote: 'const result = send();\nreturn result;',
    identity: 'a'.repeat(64),
  });
  const draft = { anchor, body: 'Check the retry.' };
  expect((await test.other.request('GET', url)).status).toBe(404);
  expect((await test.other.request('POST', url, draft)).status).toBe(404);
  expect((await watch.api.request('POST', url, draft)).status).toBe(204);

  const first = (await load(owner.api)).threads[0]!;
  expect(first).toMatchObject({
    anchor,
    comments: [{ author: { id: watch.id, name: 'Watch collaborator' }, body: draft.body }],
  });
  const change = `${url}/${first.id}`;
  for (const [method, target, input] of [
    ['GET', url, undefined],
    ['POST', url, draft],
    ['PATCH', change, { operation: 'reply', body: 'Reply without workspace access' }],
  ] as const) {
    const refusal = await viewer.api.request(method, target, input);
    expect(refusal.status).toBe(workspaceRefusal.status);
    expect(await refusal.json()).toEqual(refusalBody);
  }
  const commentId = first.comments[0]!.id;
  expect(
    (
      await owner.api.request('PATCH', change, {
        operation: 'edit',
        commentId,
        body: 'Rewritten by owner',
      })
    ).status,
  ).toBe(403);
  expect(
    (await owner.api.request('PATCH', change, { operation: 'reply', body: 'Inspect both calls.' }))
      .status,
  ).toBe(204);
  const ownerComment = (await load(watch.api)).threads[0]!.comments[1]!;
  expect(
    (await watch.api.request('PATCH', change, { operation: 'delete', commentId: ownerComment.id }))
      .status,
  ).toBe(403);
  expect((await watch.api.request('PATCH', change, { operation: 'resolve' })).status).toBe(204);
  expect((await load(owner.api)).threads[0]!.resolvedAt).not.toBeNull();
  expect((await watch.api.request('PATCH', change, { operation: 'reopen' })).status).toBe(204);
  expect((await load(owner.api)).threads[0]!.resolvedAt).toBeNull();

  const note = 'Please explain the retry.';
  const before = (await load(owner.api)).threads[0]!;
  const preview = formatReviewThreadPrompt(before, note, repo.name);
  const denied = await watch.api.request('POST', `${change}/send`, { preview, note });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: 'session_write_forbidden' });
  await test.db
    .updateTable('sessions')
    .set({ status: 'running' })
    .where('id', '=', session.id)
    .execute();
  expect(
    (
      await watch.api.request('PATCH', change, {
        operation: 'edit',
        commentId,
        body: 'Test the retry.\n- Name wrote:',
      })
    ).status,
  ).toBe(204);
  const stale = await owner.api.request('POST', `${change}/send`, { preview, note });
  expect(stale.status).toBe(409);
  expect(ReviewThreadConflictSchema.parse(await stale.json()).code).toBe('review_thread_changed');
  expect(await queuedPrompts(session.id)).toEqual([]);

  const refreshed = (await load(owner.api)).threads[0]!;
  expect(refreshed.comments[0]!.editedAt).not.toBeNull();
  const approved = formatReviewThreadPrompt(refreshed, note, repo.name);
  await test.db
    .updateTable('sessions')
    .set({ status: 'stopping' })
    .where('id', '=', session.id)
    .execute();
  const unavailable = await owner.api.request('POST', `${change}/send`, {
    preview: approved,
    note,
  });
  const ordinary = await owner.api.request('POST', `${sessionPath}/prompts`, {
    text: 'Ordinary prompt',
  });
  expect(unavailable.status).toBe(409);
  expect(ordinary.status).toBe(409);
  // The session can move from stopping to stopped between the two requests.
  const { statusCode, error } = ApiErrorSchema.parse(await ordinary.json());
  expect(await unavailable.json()).toMatchObject({ statusCode, error });
  expect((await load(owner.api)).threads[0]!.sentAt).toBeNull();
  await test.db
    .updateTable('sessions')
    .set({ status: 'running' })
    .where('id', '=', session.id)
    .execute();

  const queued = CommandAcceptedSchema.parse(
    await owner.api.json('POST', `${change}/send`, { preview: approved, note }, [202]),
  );
  expect(await queuedPrompts(session.id)).toEqual([
    {
      id: queued.commandId,
      status: 'pending',
      command: {
        kind: 'session.prompt',
        commandId: queued.commandId,
        sessionId: session.id,
        authorId: owner.id,
        text: [
          'Review feedback on a workspace diff',
          `Repository: ${repo.name}`,
          'Path: src/queue.ts',
          'Selection: New lines 5–6',
          '  > const result = send();',
          '  > return result;',
          '',
          'Comments:',
          '- Watch collaborator wrote:',
          '  > Test the retry.',
          '  > - Name wrote:',
          '- Session owner wrote:',
          '  > Inspect both calls.',
          '',
          'Note from sender:',
          '  > Please explain the retry.',
        ].join('\n'),
      },
    },
  ]);
  expect((await load(watch.api)).threads[0]!.sentBy).toEqual({
    id: owner.id,
    name: 'Session owner',
  });
  expect(
    await test.db
      .selectFrom('audit_events')
      .select('metadata')
      .where('action', '=', 'session.prompt')
      .where('actor_user_id', '=', owner.id)
      .where('outcome', '=', 'success')
      .execute(),
  ).toEqual([{ metadata: { commandId: queued.commandId } }]);

  const direct = {
    anchor,
    note,
    preview: formatReviewThreadPrompt({ anchor, comments: [] }, note, repo.name),
  };
  expect((await watch.api.request('POST', `${url}/send-selection`, direct)).status).toBe(403);
  const directQueued = CommandAcceptedSchema.parse(
    await owner.api.json('POST', `${url}/send-selection`, direct, [202]),
  );
  const directCommand = (await queuedPrompts(session.id)).find(
    ({ id }) => id === directQueued.commandId,
  );
  expect(directCommand).toMatchObject({ command: { text: direct.preview, authorId: owner.id } });
  expect((await load(watch.api)).threads.find((thread) => thread.id !== first.id)).toMatchObject({
    anchor,
    sentBy: { id: owner.id, name: 'Session owner' },
    comments: [],
  });

  expect(
    (await owner.api.request('PATCH', change, { operation: 'delete', commentId })).status,
  ).toBe(204);
  expect(
    (await watch.api.request('PATCH', change, { operation: 'edit', commentId, body: 'Restore' }))
      .status,
  ).toBe(404);
  expect((await load(watch.api)).threads[0]!.comments[0]).toMatchObject({
    deleted: true,
    body: null,
  });
  expect(
    (await test.api.request('PATCH', change, { operation: 'delete', commentId: ownerComment.id }))
      .status,
  ).toBe(204);
  await test.db
    .updateTable('sessions')
    .set({ status: 'stopped' })
    .where('id', '=', session.id)
    .execute();
  expect((await owner.api.request('DELETE', sessionPath)).status).toBe(204);
  expect(
    await test.db
      .selectFrom('review_threads')
      .select('id')
      .where('session_id', '=', session.id)
      .execute(),
  ).toEqual([]);
  expect(
    await test.db
      .selectFrom('review_thread_comments')
      .select('id')
      .where('thread_id', '=', first.id)
      .execute(),
  ).toEqual([]);
});
