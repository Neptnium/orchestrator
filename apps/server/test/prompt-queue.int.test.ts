import { randomUUID } from 'node:crypto';
import {
  AttachmentRefSchema,
  queuedPrompts,
  runnerAttachmentPath,
  type Me,
  type RunnerCommand,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AttachmentRetentionService } from '../src/jobs/attachment-retention.service.js';
import { type FakeRunner, waitFor } from './harness.js';
import {
  attach,
  createProject,
  createSession,
  history,
  READY,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ATTACHMENT_REFERENCED_TTL_HOURS: '24' });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

/** Receives a command without acknowledging it, so the test can simulate a racing refusal. */
async function queuedCommand<K extends RunnerCommand['kind']>(
  runner: FakeRunner,
  kind: K,
  except?: string,
): Promise<Extract<RunnerCommand, { kind: K }>> {
  return waitFor(() => {
    const frame = runner.received.find(
      (message) =>
        message.type === 'command' &&
        message.command.kind === kind &&
        message.command.commandId !== except,
    );
    return frame?.type === 'command'
      ? (frame.command as Extract<RunnerCommand, { kind: K }>)
      : undefined;
  }, kind);
}

it('edits only the author’s prompt and lets an invited collaborator reorder and cancel', async () => {
  const owner = await test.api.json<Me>('GET', '/api/auth/me');
  const collaborator = await test.other.json<Me>('GET', '/api/auth/me');
  const organizationId = owner.currentOrganization!.id;
  await test.db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: collaborator.id, role: 'viewer' })
    .onConflict((conflict) =>
      conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'viewer' }),
    )
    .execute();
  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id });
  const path = `/api/sessions/${session.id}`;
  expect(
    (await test.api.request('POST', `${path}/collaborators`, { userId: collaborator.id })).status,
  ).toBe(204);

  const { runner } = await attach(test, session, [
    'prompt.queue_management',
    'session.cancel_prompt',
    'prompt.attachments',
  ]);
  const first = randomUUID();
  const second = randomUUID();
  await runner.emit(session.id, 2, [
    ...READY,
    { type: 'user.message', payload: { commandId: first, authorId: owner.id, text: 'First' } },
    {
      type: 'user.message',
      payload: { commandId: second, authorId: collaborator.id, text: 'Second' },
    },
  ]);
  expect(await test.api.json<SessionDetail>('GET', path)).toMatchObject({
    supportsPromptQueueManagement: true,
  });

  const editPath = `${path}/prompts/${first}`;
  expect((await test.other.request('PATCH', editPath, { text: 'Someone else' })).status).toBe(403);
  expect(
    (await test.api.request('PUT', `${path}/prompts/order`, { promptCommandIds: [first, first] }))
      .status,
  ).toBe(400);
  const editResponse = test.api.request('PATCH', editPath, { text: 'Updated', attachmentIds: [] });
  const edit = await queuedCommand(runner, 'session.edit_prompt');
  expect(edit).toMatchObject({
    actorId: owner.id,
    promptCommandId: first,
    text: 'Updated',
    attachments: [],
  });
  await runner.emit(session.id, 6, [
    {
      type: 'prompt.edited',
      payload: {
        commandId: edit.commandId,
        promptCommandId: first,
        actorId: edit.actorId,
        text: edit.text,
        attachments: [],
      },
    },
  ]);
  runner.send({ type: 'command.ack', commandId: edit.commandId });
  const edited = await editResponse;
  expect(edited.status).toBe(202);
  expect(await edited.json()).toMatchObject({ commandId: edit.commandId });

  const reorderResponse = test.other.request('PUT', `${path}/prompts/order`, {
    promptCommandIds: [second, first],
  });
  const reorder = await queuedCommand(runner, 'session.reorder_prompts');
  expect(reorder).toMatchObject({ actorId: collaborator.id, promptCommandIds: [second, first] });
  await runner.emit(session.id, 7, [
    {
      type: 'prompts.reordered',
      payload: {
        commandId: reorder.commandId,
        actorId: reorder.actorId,
        promptCommandIds: reorder.promptCommandIds,
      },
    },
  ]);
  runner.send({ type: 'command.ack', commandId: reorder.commandId });
  expect((await reorderResponse).status).toBe(202);
  expect(queuedPrompts(await history(test.api, session.id))).toMatchObject([
    { commandId: second, authorId: collaborator.id, text: 'Second' },
    { commandId: first, authorId: owner.id, text: 'Updated' },
  ]);

  for (const promptCommandIds of [[first], [first, randomUUID()]]) {
    const refused = await test.other.request('PUT', `${path}/prompts/order`, { promptCommandIds });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'queue_changed' });
  }
  expect(
    await test.db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.reorder_prompts')
      .execute(),
  ).toEqual([{ id: reorder.commandId }]);

  const staleResponse = test.other.request('PUT', `${path}/prompts/order`, {
    promptCommandIds: [first, second],
  });
  const stale = await queuedCommand(runner, 'session.reorder_prompts', reorder.commandId);
  runner.send({ type: 'command.reject', commandId: stale.commandId, message: 'queue_changed' });
  const staleOrder = await staleResponse;
  expect(staleOrder.status).toBe(409);
  expect(await staleOrder.json()).toMatchObject({ code: 'queue_changed' });

  const secondPath = `${path}/prompts/${second}`;
  const racingResponse = test.other.request('PATCH', secondPath, { text: 'Too late' });
  const racingEdit = await queuedCommand(runner, 'session.edit_prompt', edit.commandId);
  await runner.emit(session.id, 8, [
    { type: 'turn.started', payload: { turnId: 'running', commandId: second } },
  ]);
  runner.send({
    type: 'command.reject',
    commandId: racingEdit.commandId,
    message: 'prompt_already_started',
  });
  const racing = await racingResponse;
  expect(racing.status).toBe(409);
  expect(await racing.json()).toMatchObject({ code: 'prompt_already_started' });

  // An author may already be able to tell from the stored log that a turn started.
  const started = await test.other.request('PATCH', secondPath, { text: 'Too late again' });
  expect(started.status).toBe(409);
  expect(await started.json()).toMatchObject({ code: 'prompt_already_started' });

  // Both writers can cancel another writer's work.
  expect((await test.other.request('DELETE', editPath)).status).toBe(202);
  expect(await runner.nextCommand('session.cancel_prompt')).toMatchObject({
    promptCommandId: first,
    actorId: collaborator.id,
  });
});

it('serves edited attachments only to runners for the session whose command references them', async () => {
  const author = await test.api.json<Me>('GET', '/api/auth/me');
  const upload = async (text: string) => {
    const response = await fetch(`${test.server.url}/api/attachments`, {
      method: 'POST',
      headers: {
        cookie: test.api.cookieHeader,
        'content-type': 'text/plain',
        'x-attachment-name': 'notes.txt',
      },
      body: text,
    });
    expect(response.status).toBe(201);
    return AttachmentRefSchema.parse(await response.json());
  };

  const addEditedAttachment = async (session: SessionDetail, text: string) => {
    const { runner } = await attach(test, session, [
      'prompt.queue_management',
      'prompt.attachments',
    ]);
    const commandId = randomUUID();
    await runner.emit(session.id, 2, [
      ...READY,
      {
        type: 'user.message',
        payload: { commandId, authorId: author.id, text: 'Original prompt' },
      },
    ]);
    const attachment = await upload(text);
    const response = test.api.request('PATCH', `/api/sessions/${session.id}/prompts/${commandId}`, {
      text: 'Read my notes',
      attachmentIds: [attachment.id],
    });
    const edit = await queuedCommand(runner, 'session.edit_prompt');
    expect(edit.attachments).toEqual([attachment]);
    await runner.emit(session.id, 5, [
      {
        type: 'prompt.edited',
        payload: {
          commandId: edit.commandId,
          promptCommandId: commandId,
          actorId: author.id,
          text: edit.text,
          attachments: [attachment],
        },
      },
    ]);
    runner.send({ type: 'command.ack', commandId: edit.commandId });
    expect((await response).status).toBe(202);
    return attachment;
  };

  const project = await createProject(test.api, { visibility: 'public' });
  const session = await createSession(test.api, { projectId: project.id });
  const own = await addEditedAttachment(session, 'Notes for this session');
  expect(
    await test.db
      .selectFrom('session_attachments')
      .selectAll()
      .where('session_id', '=', session.id)
      .where('attachment_id', '=', own.id)
      .executeTakeFirst(),
  ).toEqual({ session_id: session.id, attachment_id: own.id });
  const organizationUsage = await test.db
    .selectFrom('attachment_organization_usage')
    .select('last_used_at')
    .where('attachment_id', '=', own.id)
    .where('organization_id', '=', author.currentOrganization!.id)
    .executeTakeFirst();
  expect(organizationUsage?.last_used_at).toBeInstanceOf(Date);
  const unreferenced = await upload('Unsent notes');
  const otherSession = await createSession(test.api);
  const other = await addEditedAttachment(otherSession, 'Notes for the other session');

  const token = test.provider.tokenOf(session.sandboxId!);
  const download = (sessionId: string, attachmentId: string) =>
    fetch(`${test.server.url}${runnerAttachmentPath(sessionId, attachmentId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  for (const [sessionId, attachmentId] of [
    [session.id, unreferenced.id],
    [session.id, other.id],
    [otherSession.id, other.id],
  ] as const) {
    const denied = await download(sessionId, attachmentId);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ code: 'not_found' });
  }

  // Both files are older than the referenced TTL. The session reference keeps the edited file.
  await test.db
    .updateTable('attachments')
    .set({ referenced_at: new Date('2000-01-01T00:00:00Z') })
    .where('id', 'in', [own.id, unreferenced.id])
    .execute();
  await test.server.app.get(AttachmentRetentionService).sweep();
  expect(
    await test.db
      .selectFrom('attachments')
      .select('id')
      .where('id', 'in', [own.id, unreferenced.id])
      .execute(),
  ).toEqual([{ id: own.id }]);
  const result = await download(session.id, own.id);
  expect(result.status).toBe(200);
  expect(await result.text()).toBe('Notes for this session');
});

it('refuses both mutations without dispatching them to an older runner', async () => {
  const session = await createSession(test.api, {});
  const { runner } = await attach(test, session, ['session.cancel_prompt']);
  await runner.emit(session.id, 2, READY);
  const path = `/api/sessions/${session.id}`;
  expect(await test.api.json<SessionDetail>('GET', path)).not.toHaveProperty(
    'supportsPromptQueueManagement',
  );
  const edit = await test.api.request('PATCH', `${path}/prompts/${randomUUID()}`, { text: 'edit' });
  const reorder = await test.api.request('PUT', `${path}/prompts/order`, { promptCommandIds: [] });
  for (const response of [edit, reorder]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'prompt_queue_unsupported' });
  }
  expect(
    runner.received.some(
      (message) =>
        message.type === 'command' &&
        (message.command.kind === 'session.edit_prompt' ||
          message.command.kind === 'session.reorder_prompts'),
    ),
  ).toBe(false);
});
