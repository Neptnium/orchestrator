import type { CreatedPersonalToken, SessionEvent } from '@app/protocol';
import { expect, it } from 'vitest';
import { ApiClient, ApiHttpError } from '../../../packages/api-client/src/index.js';
import { createProject, startSettingsServer, stopSettingsServer } from './settings-harness.js';

it('uses the real scoped Bearer API and resumes its persisted session event stream', async () => {
  const test = await startSettingsServer();
  try {
    const project = await createProject(test.api);
    const credential = await test.api.json<CreatedPersonalToken>('POST', '/api/auth/tokens', {
      name: 'Typed client integration',
      expiresInDays: 1,
      scopes: ['account.read', 'project.read', 'session.create', 'session.read'],
    });
    const client = new ApiClient({ url: test.server.url, token: credential.token });
    expect((await client.whoami()).email).toBe(test.config.admin?.email);
    expect((await client.listProjects()).map(({ id }) => id)).toContain(project.id);

    const session = await client.createSession({
      name: 'client integration',
      projectId: project.id,
    });
    expect((await client.getSession(session.id)).branch).toBe(session.branch);
    expect((await client.listSessions({ projectId: project.id })).map(({ id }) => id)).toEqual([
      session.id,
    ]);
    const page = await client.listEvents(session.id);
    expect(page.events).toEqual([expect.objectContaining({ seq: 1, type: 'session.created' })]);

    const signal = AbortSignal.timeout(10_000);
    const frames = client.streamSession(session.id, { signal });
    try {
      expect(await frames.next()).toMatchObject({
        value: { type: 'status', data: { id: session.id } },
      });
      for await (const frame of frames) {
        if (frame.type !== 'session-event') continue;
        expect(frame.data).toEqual(page.events[0]);
        break;
      }
    } finally {
      await frames.return();
    }
    const resume = client.streamSession(session.id, { after: page.nextAfter, signal });
    try {
      expect(await resume.next()).toMatchObject({
        value: { type: 'status', data: { id: session.id } },
      });
      await expect(client.stopSession(session.id)).rejects.toMatchObject({ status: 403 });
      expect((await test.api.request('DELETE', `/api/auth/tokens/${credential.id}`)).status).toBe(
        204,
      );
      const drained: SessionEvent[] = [];
      const read = async () => {
        for await (const frame of resume) {
          if (frame.type === 'session-event') drained.push(frame.data);
        }
      };
      await expect(read()).rejects.toBeInstanceOf(ApiHttpError);
      expect(drained).toEqual([]);
      await expect(client.getSession(session.id)).rejects.toMatchObject({ status: 401 });
    } finally {
      await resume.return();
    }
  } finally {
    await stopSettingsServer(test);
  }
});
