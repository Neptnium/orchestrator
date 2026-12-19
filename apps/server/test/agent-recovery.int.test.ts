import { randomUUID } from 'node:crypto';
import {
  AGENT_AUTH_EXPIRED,
  AgentRecoverySchema,
  CommandAcceptedSchema,
  type AttachmentRef,
  type Me,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  attach,
  createProject,
  createSession,
  history,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

let test: Awaited<ReturnType<typeof startSettingsServer>>;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_SANDBOX_AGENTS_IMAGE: 'agents-image:test' });
});

afterAll(async () => {
  await stopSettingsServer(test);
});

it.each([false, true])(
  'gates sign-in ownership and serializes collaborator retries (organization account: %s)',
  async (organizationOwned) => {
    const owner = await test.api.json<Me>('GET', '/api/auth/me');
    const collaborator = await test.other.json<Me>('GET', '/api/auth/me');
    const organizationId = owner.currentOrganization!.id;
    const project = await createProject(test.api, { visibility: 'public' });
    if (organizationOwned) {
      await test.db
        .updateTable('organizations')
        .set({ allow_sandbox_account_sharing: true })
        .where('id', '=', organizationId)
        .execute();
    }
    await test.db
      .insertInto('organization_members')
      .values({ organization_id: organizationId, user_id: collaborator.id, role: 'member' })
      .onConflict((conflict) =>
        conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'member' }),
      )
      .execute();
    const accountId = randomUUID();
    await test.db
      .insertInto('agent_accounts')
      .values({
        id: accountId,
        user_id: organizationOwned ? null : owner.id,
        organization_id: organizationOwned ? organizationId : null,
        available_to_all: organizationOwned,
        agent: 'codex',
        kind: 'cli_login',
        label: 'Work account',
        sealed: null,
        key_id: null,
        hint: null,
        signed_in: true,
        last_sign_in_at: new Date(0),
      })
      .execute();
    const session = await createSession(test.api, {
      driver: 'codex',
      accountId,
      projectId: project.id,
    });
    const path = `/api/sessions/${session.id}`;
    const { runner, command: attachCommand } = await attach(test, session, ['prompt.attachments']);
    await runner.emit(session.id, attachCommand.nextSeq, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'codex', runnerVersion: 'test' },
      },
    ]);
    expect(
      (await test.api.request('POST', `${path}/collaborators`, { userId: collaborator.id })).status,
    ).toBe(204);

    const upload = await fetch(`${test.server.url}/api/attachments`, {
      method: 'POST',
      headers: {
        cookie: test.api.cookieHeader,
        'content-type': 'text/plain',
        'x-attachment-name': 'example.txt',
      },
      body: 'Example input',
    });
    expect(upload.status).toBe(201);
    const attachment = (await upload.json()) as AttachmentRef;
    const text = 'Read the attached file';
    await test.api.json('POST', `${path}/prompts`, { text, attachmentIds: [attachment.id] });
    const prompt = await runner.nextCommand('session.prompt');
    const turnId = 'auth-failed';
    await runner.emit(session.id, attachCommand.nextSeq + 1, [
      {
        type: 'user.message',
        payload: {
          commandId: prompt.commandId,
          authorId: collaborator.id,
          text: 'Different text reported by the runner',
          attachments: [attachment],
        },
      },
      { type: 'turn.started', payload: { turnId, commandId: prompt.commandId } },
      {
        type: 'agent.error',
        payload: { turnId, code: AGENT_AUTH_EXPIRED, message: 'Sign-in expired', fatal: false },
      },
      { type: 'turn.completed', payload: { turnId, stopReason: 'error', usage: null } },
    ]);
    const failure = (await history(test.api, session.id)).find(
      (event) => event.type === 'agent.error',
    );
    expect(failure?.payload.code).toBe(AGENT_AUTH_EXPIRED);

    const recoveryPath = `${path}/agent-recovery/${turnId}`;
    const read = async (api: typeof test.api) =>
      AgentRecoverySchema.parse(await api.json('GET', recoveryPath));
    expect(await read(test.api)).toMatchObject({
      label: 'Work account',
      signIn: { accountId, organizationId: organizationOwned ? organizationId : null },
      connected: false,
      canRetry: true,
    });
    const collaboratorStatus = await read(test.other);
    expect(collaboratorStatus?.ownerName).toBeTruthy();
    expect(collaboratorStatus).toMatchObject({
      label: 'Work account',
      signIn: null,
      connected: false,
      canRetry: true,
      retryCommandId: null,
    });
    expect((await test.other.request('POST', recoveryPath)).status).toBe(409);
    if (organizationOwned) {
      await test.db
        .updateTable('organization_members')
        .set({ role: 'admin' })
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', collaborator.id)
        .execute();
      expect((await read(test.other))?.signIn).toMatchObject({ accountId, organizationId });
    }

    await test.db
      .updateTable('agent_accounts')
      .set({ last_sign_in_at: sql<Date>`clock_timestamp()` })
      .where('id', '=', accountId)
      .execute();
    expect(await read(test.other)).toMatchObject({ connected: true });
    const responses = await Promise.all([
      test.other.request('POST', recoveryPath),
      test.other.request('POST', recoveryPath),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([202, 202]);
    const [first, second] = await Promise.all(
      responses.map(async (response) => CommandAcceptedSchema.parse(await response.json())),
    );
    expect(first).toEqual(second);
    expect(await runner.nextCommand('session.prompt')).toMatchObject({
      commandId: first!.commandId,
      authorId: collaborator.id,
      text,
      attachments: [attachment],
    });
    expect(await read(test.other)).toMatchObject({ retryCommandId: first!.commandId });
    const rows = await test.db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.prompt')
      .execute();
    expect(rows.map(({ id }) => id).sort()).toEqual([prompt.commandId, first!.commandId].sort());
    const audit = await test.db
      .selectFrom('audit_events')
      .select(['actor_user_id', 'metadata'])
      .where('target_id', '=', session.id)
      .where('action', '=', 'session.prompt')
      .where(sql<string>`metadata->>'commandId'`, '=', first!.commandId)
      .execute();
    expect(audit).toEqual([
      {
        actor_user_id: collaborator.id,
        metadata: {
          commandId: first!.commandId,
          originalAuthorId: owner.id,
          retryOfTurnId: turnId,
        },
      },
    ]);
  },
);
