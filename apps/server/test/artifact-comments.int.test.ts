import { randomUUID } from 'node:crypto';
import {
  ApiErrorSchema,
  ArtifactCommentsSchema,
  CommandAcceptedSchema,
  formatArtifactThreadPrompt,
  artifactCommentsPath,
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
  const email = `${id}@example.test`;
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

async function artifact(sessionId: string, createdAt: string, mediaType = 'text/markdown') {
  return test.db
    .insertInto('artifacts')
    .values({
      id: randomUUID(),
      session_id: sessionId,
      request_id: randomUUID(),
      name: 'report.md',
      size: 12,
      media_type: mediaType,
      sha256: 'a'.repeat(64),
      created_at: new Date(createdAt),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

async function read(api: ApiClient, path: string) {
  return ArtifactCommentsSchema.parse(await api.json('GET', path));
}

function queuedPrompts(sessionId: string) {
  return test.db
    .selectFrom('runner_commands')
    .select(['id', 'status', 'command'])
    .where('session_id', '=', sessionId)
    .where('kind', '=', 'session.prompt')
    .execute();
}

it('shares feedback with readers, enforces moderation and send permissions, and deletes feedback with the version', async () => {
  const admin = await test.api.json<Me>('GET', '/api/auth/me');
  const organizationId = admin.currentOrganization!.id;
  const owner = await account(organizationId, 'admin', 'Session owner');
  const reader = await account(organizationId, 'viewer', 'Watch collaborator');
  const writer = await account(organizationId, 'member', 'Write collaborator');
  const project = await createProject(owner.api, { visibility: 'private' });
  await test.db
    .insertInto('project_members')
    .values({
      project_id: project.id,
      organization_id: organizationId,
      user_id: writer.id,
      added_by: owner.id,
    })
    .execute();
  const session = await createSession(owner.api, { projectId: project.id, driver: 'fake' });
  await attach(test, session);
  const sessionPath = `/api/sessions/${session.id}`;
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
      user_id: reader.id,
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
  expect(
    (await owner.api.request('POST', `${sessionPath}/collaborators`, { userId: writer.id })).status,
  ).toBe(204);

  const firstTime = '2026-07-14T08:00:00.000Z';
  const first = await artifact(session.id, firstTime);
  const newer = await artifact(session.id, '2026-07-14T09:00:00.000Z');
  const image = await artifact(session.id, '2026-07-14T10:00:00.000Z', 'image/png');
  // Give the unrelated image a different name.
  await test.db
    .updateTable('artifacts')
    .set({ name: 'chart.png' })
    .where('id', '=', image.id)
    .execute();
  const path = artifactCommentsPath(first.id);
  const anchor = { kind: 'lines', start: 2, end: 3, quote: 'section two\nsection three' };
  const draft = { anchor, body: 'Check the figures.' };

  for (const [method, body] of [
    ['GET', undefined],
    ['POST', draft],
  ] as const) {
    expect((await test.other.request(method, path, body)).status).toBe(404);
  }
  expect(await read(reader.api, path)).toEqual({
    threads: [],
    newerArtifactId: newer.id,
    canModerate: false,
    canSend: false,
  });
  expect((await reader.api.request('POST', artifactCommentsPath(image.id), draft)).status).toBe(
    400,
  );
  expect((await reader.api.request('POST', path, draft)).status).toBe(204);
  const [thread] = (await read(reader.api, path)).threads;
  const comment = thread!.comments[0]!;
  expect(thread).toMatchObject({ anchor, sent: null, resolvedAt: null });
  expect(comment).toMatchObject({
    author: { id: reader.id, name: 'Watch collaborator' },
    body: draft.body,
  });
  const threadPath = artifactCommentsPath(first.id, thread!.id);
  const edit = { operation: 'edit', commentId: comment.id, body: 'Verify the totals.' };
  const remove = { operation: 'delete', commentId: comment.id };
  expect((await owner.api.request('PATCH', threadPath, edit)).status).toBe(403);
  expect((await writer.api.request('PATCH', threadPath, remove)).status).toBe(403);
  expect((await reader.api.request('PATCH', threadPath, edit)).status).toBe(204);
  expect(
    (
      await owner.api.request('PATCH', threadPath, {
        operation: 'reply',
        body: 'Also explain the rounding.',
      })
    ).status,
  ).toBe(204);
  expect((await reader.api.request('PATCH', threadPath, { operation: 'resolve' })).status).toBe(
    204,
  );
  expect((await read(owner.api, path)).threads[0]!.resolvedAt).not.toBeNull();
  expect((await reader.api.request('PATCH', threadPath, { operation: 'reopen' })).status).toBe(204);
  const [reopened] = (await read(writer.api, path)).threads;
  expect(reopened).toMatchObject({
    resolvedAt: null,
    comments: [{ body: edit.body }, { body: 'Also explain the rounding.' }],
  });
  expect(reopened!.comments[0]!.editedAt).not.toBeNull();
  expect(
    (
      await reader.api.request('PATCH', artifactCommentsPath(newer.id, thread!.id), {
        operation: 'resolve',
      })
    ).status,
  ).toBe(404);

  const send = `${threadPath}/send`;
  const note = 'Please update the report.';
  const version = { id: first.id, name: 'report.md', createdAt: firstTime };
  const confirmation = { note, preview: formatArtifactThreadPrompt(version, reopened!, note) };
  const refused = await reader.api.request('POST', send, confirmation);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: 'session_write_forbidden' });
  await test.db
    .updateTable('sessions')
    .set({ status: 'stopping' })
    .where('id', '=', session.id)
    .execute();
  const unavailable = await writer.api.request('POST', send, confirmation);
  const ordinary = await writer.api.request('POST', `${sessionPath}/prompts`, {
    text: 'Ordinary prompt',
  });
  expect(unavailable.status).toBe(409);
  expect(ordinary.status).toBe(409);
  // The monitor can finish the stop between the two requests: either state refuses alike.
  const ended = { statusCode: 409, error: 'Conflict', message: /^Session is (stopping|stopped)$/ };
  for (const answer of [await unavailable.json(), await ordinary.json()]) {
    const { statusCode, error, message } = ApiErrorSchema.parse(answer);
    expect({ statusCode, error }).toEqual({ statusCode: ended.statusCode, error: ended.error });
    expect(message).toMatch(ended.message);
  }
  expect((await read(reader.api, path)).threads[0]!.sent).toBeNull();

  await test.db
    .updateTable('sessions')
    .set({ status: 'running' })
    .where('id', '=', session.id)
    .execute();
  // A watch-only reader revises their comment after the writer opens the preview.
  const revised = { ...edit, body: 'Verify the totals against the source.' };
  expect((await reader.api.request('PATCH', threadPath, revised)).status).toBe(204);
  const stale = await writer.api.request('POST', send, confirmation);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: 'artifact_thread_changed' });
  expect(await queuedPrompts(session.id)).toEqual([]);
  expect((await read(writer.api, path)).threads[0]!.sent).toBeNull();

  const [refreshed] = (await read(writer.api, path)).threads;
  const queued = CommandAcceptedSchema.parse(
    await writer.api.json(
      'POST',
      send,
      {
        note,
        preview: formatArtifactThreadPrompt(version, refreshed!, note),
      },
      [202],
    ),
  );
  expect(await queuedPrompts(session.id)).toEqual([
    {
      id: queued.commandId,
      status: 'pending',
      command: {
        kind: 'session.prompt',
        sessionId: session.id,
        commandId: queued.commandId,
        authorId: writer.id,
        text: [
          'Feedback on artifact "report.md"',
          `Version: ${first.id} (created ${firstTime})`,
          'Anchor: Lines 2–3',
          '> section two',
          '> section three',
          '',
          'Comments:',
          '- Watch collaborator wrote:',
          '  > Verify the totals against the source.',
          '- Session owner wrote:',
          '  > Also explain the rounding.',
          '',
          'Note from sender:',
          '  > Please update the report.',
        ].join('\n'),
      },
    },
  ]);
  const audit = await test.db
    .selectFrom('audit_events')
    .select('metadata')
    .where('action', '=', 'session.prompt')
    .where('actor_user_id', '=', writer.id)
    .where('outcome', '=', 'success')
    .execute();
  expect(audit).toEqual([{ metadata: { commandId: queued.commandId } }]);
  expect((await read(reader.api, path)).threads[0]!.sent).toMatchObject({
    by: { id: writer.id, name: 'Write collaborator' },
  });

  expect((await reader.api.request('PATCH', threadPath, remove)).status).toBe(204);
  const [afterDelete] = (await read(owner.api, path)).threads;
  expect(afterDelete!.comments[0]).toMatchObject({ deleted: true, body: null });
  expect((await reader.api.request('PATCH', threadPath, edit)).status).toBe(404);
  const secondId = afterDelete!.comments[1]!.id;
  expect(
    (await test.api.request('PATCH', threadPath, { operation: 'delete', commentId: secondId }))
      .status,
  ).toBe(204);
  const [empty] = (await read(writer.api, path)).threads;
  expect(
    (
      await writer.api.request('POST', send, {
        note,
        preview: formatArtifactThreadPrompt(version, empty!, note),
      })
    ).status,
  ).toBe(400);
  expect((await reader.api.request('POST', path, draft)).status).toBe(204);
  const secondThread = (await read(owner.api, path)).threads.find((row) => row.id !== thread!.id)!;
  expect(
    (
      await owner.api.request('PATCH', artifactCommentsPath(first.id, secondThread.id), {
        ...remove,
        commentId: secondThread.comments[0]!.id,
      })
    ).status,
  ).toBe(204);
  expect((await owner.api.request('DELETE', `/api/artifacts/${first.id}`)).status).toBe(204);
  expect((await reader.api.request('GET', path)).status).toBe(404);
  expect(
    await test.db
      .selectFrom('artifact_comment_threads')
      .select('id')
      .where('artifact_id', '=', first.id)
      .execute(),
  ).toEqual([]);
  expect(
    await test.db
      .selectFrom('artifact_comments')
      .select('id')
      .where('thread_id', 'in', [thread!.id, secondThread.id])
      .execute(),
  ).toEqual([]);
});

it('rejects sending a preview after a reader adds a reply without queuing a prompt', async () => {
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  const viewer = await account(owner.currentOrganization!.id, 'viewer', 'Replying reader');
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id, driver: 'fake' });
  await attach(test, session);
  const createdAt = '2026-07-14T08:00:00.000Z';
  const version = await artifact(session.id, createdAt);
  const path = artifactCommentsPath(version.id);

  expect(
    (
      await test.api.request('POST', path, {
        anchor: { kind: 'artifact' },
        body: 'Check the totals.',
      })
    ).status,
  ).toBe(204);
  const [thread] = (await read(test.api, path)).threads;
  const preview = formatArtifactThreadPrompt({ ...version, name: 'report.md', createdAt }, thread!);
  const threadPath = artifactCommentsPath(version.id, thread!.id);
  expect(
    (
      await viewer.api.request('PATCH', threadPath, {
        operation: 'reply',
        body: 'Also verify the date range.',
      })
    ).status,
  ).toBe(204);

  const response = await test.api.request('POST', `${threadPath}/send`, { preview });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'artifact_thread_changed' });
  expect(await queuedPrompts(session.id)).toEqual([]);
  expect((await read(test.api, path)).threads[0]!.sent).toBeNull();
});
